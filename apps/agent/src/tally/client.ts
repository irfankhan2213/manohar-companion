import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
  TallyCompanyInfo,
  TallyLedger,
  TallyBill,
  TallyStockItem,
  TallyChallanSync,
  VoucherImportResult,
  VoucherManifestItem,
  TallySyncVoucher,
  TallyGroup,
} from '../types.js';
import {
  buildCompanyInfoQuery,
  buildOpenCompaniesQuery,
  buildLedgersQuery,
  buildBillsQuery,
  buildVouchersQuery,
  buildStockItemsQuery,
  buildVoucherManifestQuery,
  buildVouchersIncrementalQuery,
  buildAllVouchersQuery,
  buildGroupsQuery,
  buildUniversalVoucherXml,
  UniversalVoucherParams,
} from './templates.js';
import {
  parseCompanyInfoResponse,
  parseOpenCompaniesResponse,
  parseLedgersResponse,
  parseBillsResponse,
  parseVouchersResponse,
  parseStockItemsResponse,
  parseVoucherImportResponse,
  parseVoucherManifestResponse,
  parseAllVouchersResponse,
  parseGroupsResponse,
} from './parser.js';
import {
  getMockCompanyInfoXml,
  getMockOpenCompaniesXml,
  getMockLedgersXml,
  getMockBillsXml,
  getMockVouchersXml,
  getMockStockItemsXml,
  getMockVoucherImportResponseXml,
  getMockVoucherManifestXml,
  getMockIncrementalVouchersXml,
} from './mock.js';

const execAsync = promisify(exec);

export interface TallyClientOptions {
  url?: string; // defaults to http://127.0.0.1:25853
  mock?: boolean; // force simulator mode
  timeoutMs?: number;
}

export const CANDIDATE_TALLY_PORTS = [25853, 9000, 9999, 9001, 9002];

export async function parseTallyIniPort(iniPath: string): Promise<number | null> {
  try {
    if (!fs.existsSync(iniPath)) return null;
    const content = fs.readFileSync(iniPath, 'utf8');
    const match = content.match(/^(?:TallyServerPort|TallyPort|TallyODBCPort|Port)\s*=\s*(\d+)/im);
    if (match && match[1]) {
      const port = parseInt(match[1], 10);
      if (port > 0 && port < 65536) return port;
    }
  } catch {}
  return null;
}

export async function discoverTallyPortFromRegistry(): Promise<number | null> {
  if (process.platform !== 'win32') return null;

  // 1. Try querying Windows Registry for Tally installation path
  const regKeys = [
    'HKLM\\SOFTWARE\\Tally Solutions',
    'HKLM\\SOFTWARE\\WOW6432Node\\Tally Solutions',
    'HKCU\\Software\\Tally Solutions',
  ];

  for (const regKey of regKeys) {
    try {
      const { stdout } = await execAsync(`reg query "${regKey}" /s`, { timeout: 2500 });
      const portMatch = stdout.match(/(?:TallyServerPort|TallyPort|Port)\s+REG_\w+\s+(\d+)/i);
      if (portMatch && portMatch[1]) {
        const port = parseInt(portMatch[1], 10);
        if (port > 0 && port < 65536) return port;
      }
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const pathMatch = line.match(/([a-zA-Z]:\\[^"]+)/);
        if (pathMatch && pathMatch[1]) {
          const candidateDir = pathMatch[1].trim();
          const iniInDir = path.join(candidateDir, 'tally.ini');
          const port = await parseTallyIniPort(iniInDir);
          if (port) return port;
        }
      }
    } catch {}
  }

  // 2. Check standard installation directories on Windows
  const standardPaths = [
    'C:\\Program Files\\TallyPrime\\tally.ini',
    'C:\\Program Files\\Tally.ERP9\\tally.ini',
    'C:\\Program Files (x86)\\TallyPrime\\tally.ini',
    'C:\\Program Files (x86)\\Tally.ERP9\\tally.ini',
    'C:\\TallyPrime\\tally.ini',
    'C:\\Tally.ERP9\\tally.ini',
    'D:\\TallyPrime\\tally.ini',
    'D:\\Tally.ERP9\\tally.ini',
  ];

  for (const p of standardPaths) {
    const port = await parseTallyIniPort(p);
    if (port) return port;
  }

  return null;
}

/**
 * Normalizes a Tally company name by stripping trailing FY suffixes like "- (from 1-Apr-2026)" or "(2026-27)"
 */
export function normalizeTallyCompanyName(name: string): string {
  return (name || '')
    .toLowerCase()
    .replace(/\s*-\s*\(from.*?\)/gi, '')
    .replace(/\s*\(\s*\d{2,4}\s*-\s*\d{2,4}\s*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchFuzzyCompanyName(requestedName: string | undefined, activeCompanies: string[]): string | undefined {
  if (!requestedName) return activeCompanies[0];
  const reqNorm = normalizeTallyCompanyName(requestedName);
  if (!reqNorm) return requestedName;

  for (const cand of activeCompanies) {
    if (cand.toLowerCase().trim() === requestedName.toLowerCase().trim()) {
      return cand;
    }
  }
  for (const cand of activeCompanies) {
    const candNorm = normalizeTallyCompanyName(cand);
    if (candNorm === reqNorm || candNorm.includes(reqNorm) || reqNorm.includes(candNorm)) {
      return cand;
    }
  }
  return requestedName;
}

export class TallyClient {
  private url: string;
  private mock: boolean;
  private timeoutMs: number;
  // TallyPrime's built-in XML HTTP server is non-reentrant; concurrent XML exports crash Tally with
  // "Memory Access Violation". Serialize every live postXml() call strictly one-at-a-time.
  private xmlQueue: Promise<void> = Promise.resolve();

  constructor(options: TallyClientOptions = {}) {
    this.url = options.url || 'http://127.0.0.1:25853';
    this.mock = options.mock ?? false;
    this.timeoutMs = options.timeoutMs || 90000;
  }

  public setMockMode(mock: boolean) {
    this.mock = mock;
  }

  public isMockMode(): boolean {
    return this.mock;
  }

  public getUrl(): string {
    return this.url;
  }

  public setUrl(url: string) {
    if (url && typeof url === 'string') {
      this.url = url.trim();
    }
  }

  public getActivePort(): number {
    try {
      const u = new URL(this.url);
      return parseInt(u.port || '25853', 10) || 25853;
    } catch {
      return 25853;
    }
  }

  /**
   * Automatically scans candidate ports ([25853, 9000, 9999, 9001, 9002], Windows registry, tally.ini)
   */
  public async discoverActivePort(): Promise<string | null> {
    if (this.mock) return this.url;

    const portsToProbe: number[] = [];
    const seenPorts = new Set<number>();

    const addPort = (p?: number | null) => {
      if (p && p > 0 && p < 65536 && !seenPorts.has(p)) {
        seenPorts.add(p);
        portsToProbe.push(p);
      }
    };

    addPort(this.getActivePort());

    try {
      const regPort = await discoverTallyPortFromRegistry();
      if (regPort) addPort(regPort);
    } catch {}

    for (const p of CANDIDATE_TALLY_PORTS) {
      addPort(p);
    }

    const probeXml = buildOpenCompaniesQuery();
    const probe = async (port: number): Promise<string | null> => {
      const candidateUrl = `http://127.0.0.1:${port}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      try {
        const resp = await fetch(candidateUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/xml;charset=utf-8', 'Connection': 'close' },
          body: probeXml,
          signal: controller.signal,
        });
        if (resp.ok) {
          const text = await resp.text();
          if (text.includes('<ENVELOPE') || text.includes('<COMPANY') || text.includes('<STATICVARIABLES>')) {
            return candidateUrl;
          }
        }
      } catch {} finally {
        clearTimeout(timer);
      }
      return null;
    };

    // Probe sequentially so TallyPrime never receives concurrent XML probe requests
    for (const port of portsToProbe) {
      const found = await probe(port);
      if (found) {
        this.url = found;
        return found;
      }
    }
    return null;
  }

  private async postXml(xmlPayload: string, allowPortScan: boolean = true): Promise<string> {
    if (this.mock) {
      // Determine request type from payload
      if (xmlPayload.includes('ListOfOpenCompanies')) return getMockOpenCompaniesXml();
      if (xmlPayload.includes('CompanyInfo')) return getMockCompanyInfoXml();
      if (xmlPayload.includes('VoucherManifestCollection')) {
        return getMockVoucherManifestXml();
      }
      if (xmlPayload.includes('IncrementalVouchersCollection')) {
        const alterMatch = xmlPayload.match(/VoucherAlterFilter">.*?(\d+)/);
        const minAlter = alterMatch && alterMatch[1] ? parseInt(alterMatch[1], 10) : 0;
        return getMockIncrementalVouchersXml(minAlter);
      }
      if (xmlPayload.includes('CustomLedgerCollection')) {
        const alterMatch = xmlPayload.match(/AlterId &gt; (\d+)/);
        const lastAlter = alterMatch && alterMatch[1] ? parseInt(alterMatch[1], 10) : 0;
        return getMockLedgersXml(lastAlter);
      }
      if (xmlPayload.includes('BillsCollection')) return getMockBillsXml();
      if (xmlPayload.includes('CustomVouchersCollection')) return getMockVouchersXml();
      if (xmlPayload.includes('CustomStockCollection')) {
        const alterMatch = xmlPayload.match(/StockAlterFilter">.*?(\d+)/);
        const lastAlter = alterMatch && alterMatch[1] ? parseInt(alterMatch[1], 10) : 0;
        return getMockStockItemsXml(lastAlter);
      }
      if (xmlPayload.includes('TALLYREQUEST>Import</TALLYREQUEST>')) {
        return getMockVoucherImportResponseXml();
      }
      return getMockCompanyInfoXml();
    }

    // Strictly serialize all live HTTP XML calls to TallyPrime (FIFO mutex)
    const runRequest = async (): Promise<string> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let connectedAndResponded = false;
      try {
        const resp = await fetch(this.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml;charset=utf-8',
            'Connection': 'close',
          },
          body: xmlPayload,
          signal: controller.signal,
        });

        connectedAndResponded = true;
        if (!resp.ok) {
          throw new Error(`Tally server responded with status ${resp.status}`);
        }

        return await resp.text();
      } catch (err: any) {
        if (this.mock) {
          return this.postXml(xmlPayload, false);
        }
        const errName = String(err?.name || '');
        const errMsg = String(err?.message || '').toLowerCase();
        const isTimeoutOrTerminated =
          errName === 'AbortError' ||
          errMsg.includes('aborted') ||
          errMsg.includes('terminated') ||
          errMsg.includes('econnreset');
        // Never scan/retry when Tally already connected & timed out, reset socket, or returned HTTP error —
        // re-firing immediately while Tally's TDL engine is busy triggers Memory Access Violation.
        if (allowPortScan && !connectedAndResponded && !isTimeoutOrTerminated) {
          const discovered = await this.discoverActivePort();
          if (discovered) {
            await new Promise((r) => setTimeout(r, 300));
            const retryController = new AbortController();
            const retryTimer = setTimeout(() => retryController.abort(), this.timeoutMs);
            try {
              const retryResp = await fetch(this.url, {
                method: 'POST',
                headers: { 'Content-Type': 'text/xml;charset=utf-8', 'Connection': 'close' },
                body: xmlPayload,
                signal: retryController.signal,
              });
              if (!retryResp.ok) {
                throw new Error(`Tally server responded with status ${retryResp.status}`);
              }
              return await retryResp.text();
            } catch {
              // Fall through to unified Tally connection error
            } finally {
              clearTimeout(retryTimer);
            }
          }
        }
        throw new Error(`Cannot reach Tally at ${this.url}: ${err.message}. Ensure TallyPrime is open with connectivity enabled on port 25853 (or 9000 / custom configured port).`);
      } finally {
        clearTimeout(timer);
      }
    };

    const prev = this.xmlQueue;
    let release!: () => void;
    this.xmlQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const isHeavyExport =
      xmlPayload.includes('AllVouchersCollection') ||
      xmlPayload.includes('VoucherManifestCollection') ||
      xmlPayload.includes('IncrementalVouchersCollection') ||
      xmlPayload.includes('CustomVouchersCollection');
    try {
      return await runRequest();
    } finally {
      // Allow TallyPrime to close the socket and reclaim its TDL memory before the next XML query
      await new Promise((r) => setTimeout(r, isHeavyExport ? 250 : 120));
      release();
    }
  }

  public async ping(): Promise<{ ok: boolean; company?: string; port?: number; error?: string }> {
    if (this.mock) {
      return { ok: true, company: 'Manohar Traders (Mock Mode)', port: 25853 };
    }
    try {
      const openCompanies = await this.getOpenCompanies();
      if (openCompanies.length > 0 && openCompanies[0]?.name) {
        return { ok: true, company: openCompanies[0].name, port: this.getActivePort() };
      }
      const info = await this.getCompanyInfo();
      return { ok: true, company: info.name, port: this.getActivePort() };
    } catch (err: any) {
      return { ok: false, port: this.getActivePort(), error: err.message };
    }
  }

  public async getCompanyInfo(companyName?: string): Promise<TallyCompanyInfo> {
    const xml = await this.postXml(buildCompanyInfoQuery(companyName));
    return parseCompanyInfoResponse(xml);
  }

  public async getOpenCompanies(): Promise<TallyCompanyInfo[]> {
    try {
      const xml = await this.postXml(buildOpenCompaniesQuery());
      const openList = parseOpenCompaniesResponse(xml);
      if (openList.length > 0) {
        return openList;
      }
    } catch {}
    try {
      const xml = await this.postXml(buildCompanyInfoQuery(), false);
      const active = parseCompanyInfoResponse(xml);
      return active?.name ? [active] : [];
    } catch {
      return [];
    }
  }

  public async getLedgers(lastAlterId: number = 0, companyName?: string): Promise<TallyLedger[]> {
    const xml = await this.postXml(buildLedgersQuery(lastAlterId, companyName));
    return parseLedgersResponse(xml);
  }

  public async getBills(today?: string, companyName?: string): Promise<TallyBill[]> {
    const xml = await this.postXml(buildBillsQuery(companyName));
    return parseBillsResponse(xml, today);
  }

  public async getVouchers(today?: string, companyName?: string): Promise<{ challans: TallyChallanSync[]; bills: TallyBill[] }> {
    const xml = await this.postXml(buildVouchersQuery(companyName));
    return parseVouchersResponse(xml, today);
  }

  public async getVoucherManifest(companyName?: string): Promise<VoucherManifestItem[]> {
    const xml = await this.postXml(buildVoucherManifestQuery(companyName));
    return parseVoucherManifestResponse(xml);
  }

  public async getVouchersIncremental(
    minAlterId: number = 0,
    companyName?: string,
    fromDate?: string,
    toDate?: string
  ): Promise<{ challans: TallyChallanSync[]; bills: TallyBill[]; maxAlterId: number }> {
    const xml = await this.postXml(buildVouchersIncrementalQuery(minAlterId, companyName, fromDate, toDate));
    const result = parseVouchersResponse(xml);
    let maxAlter = minAlterId;
    if (result.maxAlterId && result.maxAlterId > maxAlter) {
      maxAlter = result.maxAlterId;
    }
    for (const c of result.challans) {
      if (c.alterId && c.alterId > maxAlter) maxAlter = c.alterId;
    }
    return { ...result, maxAlterId: maxAlter };
  }

  public async getStockItems(lastAlterId: number = 0, companyName?: string): Promise<TallyStockItem[]> {
    const xml = await this.postXml(buildStockItemsQuery(lastAlterId, companyName));
    return parseStockItemsResponse(xml);
  }

  public static readonly STANDARD_VOUCHER_TYPES: readonly string[] = [
    'Sales',
    'Purchase',
    'Payment',
    'Receipt',
    'Journal',
    'Contra',
    'Credit Note',
    'Debit Note',
    'Delivery Note',
    'Receipt Note',
  ];

  public async getAllVouchers(
    minAlterId: number = 0,
    companyName?: string,
    fromDate?: string,
    toDate?: string,
    voucherType?: string
  ): Promise<{ vouchers: TallySyncVoucher[]; maxAlterId: number }> {
    const xml = await this.postXml(buildAllVouchersQuery(minAlterId, companyName, fromDate, toDate, voucherType));
    return parseAllVouchersResponse(xml);
  }

  /**
   * Fetches vouchers chunked by voucher type to prevent Tally memory exhaustion & freezing on large databases
   */
  public async getAllVouchersChunked(
    minAlterId: number = 0,
    companyName?: string,
    voucherTypes?: string[],
    dateChunks?: Array<{ fromDate: string; toDate: string }>
  ): Promise<{ vouchers: TallySyncVoucher[]; maxAlterId: number }> {
    const typesToFetch = voucherTypes && voucherTypes.length > 0 ? voucherTypes : TallyClient.STANDARD_VOUCHER_TYPES;
    const windows: Array<{ fromDate?: string; toDate?: string }> =
      dateChunks && dateChunks.length > 0 ? dateChunks : [{}];
    const allVouchers: TallySyncVoucher[] = [];
    let maxAlter = minAlterId;
    const seenIds = new Set<string>();

    for (const vType of typesToFetch) {
      for (const win of windows) {
        try {
          const res = await this.getAllVouchers(minAlterId, companyName, win.fromDate, win.toDate, vType);
          if (res.maxAlterId > maxAlter) maxAlter = res.maxAlterId;
          for (const v of res.vouchers) {
            const key = v.id || v.masterId || `${v.voucherType}-${v.voucherNumber}-${v.date}`;
            if (!seenIds.has(key)) {
              seenIds.add(key);
              allVouchers.push(v);
            }
          }
        } catch (err: any) {
          const msg = String(err?.message || err);
          console.warn(`[TallyClient] Notice fetching vouchers for type ${vType}${win.fromDate ? ` (${win.fromDate}-${win.toDate})` : ''}: ${msg}`);
          // Stop hammering Tally across remaining date windows on unreachable port or closed socket
          if (msg.includes('Cannot reach Tally') && msg.includes('fetch failed')) {
            return { vouchers: allVouchers, maxAlterId: maxAlter };
          }
          if (msg.toLowerCase().includes('terminated') || msg.toLowerCase().includes('econnreset')) {
            break;
          }
        }
      }
    }

    return { vouchers: allVouchers, maxAlterId: maxAlter };
  }

  public async getGroups(companyName?: string): Promise<TallyGroup[]> {
    const xml = await this.postXml(buildGroupsQuery(companyName));
    return parseGroupsResponse(xml);
  }

  public async postVoucher(voucherXml: string): Promise<VoucherImportResult> {
    const xml = await this.postXml(voucherXml);
    return parseVoucherImportResponse(xml);
  }

  public async importUniversalVoucher(params: UniversalVoucherParams): Promise<VoucherImportResult> {
    const xml = buildUniversalVoucherXml(params);
    return this.postVoucher(xml);
  }
}
