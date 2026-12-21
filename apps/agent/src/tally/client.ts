import fs from 'fs';
import path from 'path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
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
const NATIVE_FETCH = globalThis.fetch;

interface TallyHttpError extends Error {
  connectedAndResponded?: boolean;
  isFramingOrStreamError?: boolean;
  isTimeout?: boolean;
  statusCode?: number;
  bytesReceived?: number;
  contentLength?: string;
  code?: string;
}

export function decodeChunkedBody(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const out: Buffer[] = [];
  let offset = 0;
  let decodedAny = false;
  while (offset < buf.length) {
    let lineEnd = buf.indexOf('\r\n', offset);
    let lineSepLen = 2;
    const lfEnd = buf.indexOf('\n', offset);
    if (lineEnd === -1 || (lfEnd !== -1 && lfEnd < lineEnd)) {
      lineEnd = lfEnd;
      lineSepLen = 1;
    }
    if (lineEnd === -1) {
      return decodedAny ? Buffer.concat(out) : buf;
    }
    const sizeLine = buf.subarray(offset, lineEnd).toString('latin1').trim();
    const hexPart = sizeLine.split(';')[0]?.trim() || '';
    if (!/^[0-9a-fA-F]+$/.test(hexPart)) {
      return decodedAny ? Buffer.concat(out) : buf;
    }
    const chunkSize = parseInt(hexPart, 16);
    offset = lineEnd + lineSepLen;
    if (chunkSize === 0) {
      decodedAny = true;
      break;
    }
    const available = buf.length - offset;
    if (available <= 0) break;
    const take = Math.min(chunkSize, available);
    out.push(buf.subarray(offset, offset + take));
    decodedAny = true;
    offset += take;
    if (offset + 1 < buf.length && buf[offset] === 0x0d && buf[offset + 1] === 0x0a) {
      offset += 2;
    } else if (offset < buf.length && buf[offset] === 0x0a) {
      offset += 1;
    }
  }
  return decodedAny ? Buffer.concat(out) : buf;
}

export function decodeTallyXmlBuffer(buf: Buffer): string {
  if (buf.length === 0) return '';
  let text: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const evenLen = (buf.length - 2) & ~1;
    text = buf.subarray(2, 2 + evenLen).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const evenLen = (buf.length - 2) & ~1;
    const swapped = Buffer.from(buf.subarray(2, 2 + evenLen));
    swapped.swap16();
    text = swapped.toString('utf16le');
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    text = buf.subarray(3).toString('utf8');
  } else if (
    buf.length >= 2 &&
    buf[1] === 0x00 &&
    (buf[0] === 0x3c ||
      (buf.length >= 4 &&
        buf[3] === 0x00 &&
        (buf[0] === 0x0d || buf[0] === 0x0a || buf[0] === 0x20 || buf[0] === 0x09)))
  ) {
    const evenLen = buf.length & ~1;
    text = buf.subarray(0, evenLen).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0x00 && buf[1] === 0x3c) {
    const evenLen = buf.length & ~1;
    const swapped = Buffer.from(buf.subarray(0, evenLen));
    swapped.swap16();
    text = swapped.toString('utf16le');
  } else {
    text = buf.toString('utf8');
  }
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
}

export function extractCompleteEnvelope(text: string): string | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  const start = lower.indexOf('<envelope');
  if (start === -1) return null;
  const closeTag = '</envelope>';
  const endIdx = lower.lastIndexOf(closeTag);
  if (endIdx === -1 || endIdx <= start) return null;
  return text.slice(start, endIdx + closeTag.length);
}

function makeTallyHttpError(
  message: string,
  meta: Omit<TallyHttpError, 'name' | 'message' | 'stack'>
): TallyHttpError {
  const err = new Error(message) as TallyHttpError;
  Object.assign(err, meta);
  return err;
}

function formatHttpErrorDetails(err: TallyHttpError): string {
  const parts: string[] = [];
  if (err.statusCode) parts.push(`status=${err.statusCode}`);
  if (typeof err.bytesReceived === 'number') parts.push(`bytes=${err.bytesReceived}`);
  if (err.contentLength) parts.push(`content-length=${err.contentLength}`);
  if (err.code) parts.push(`code=${err.code}`);
  return parts.length > 0 ? `${err.message} (${parts.join(', ')})` : err.message;
}

export async function postXmlNativeHttp(
  targetUrl: string,
  xmlPayload: string,
  timeoutMs: number
): Promise<string> {
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bodyBuf = Buffer.from(xmlPayload, 'utf8');

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let headersReceived = false;
    let statusCode: number | undefined;
    let contentLength: string | undefined;
    let ended = false;
    let timedOut = false;
    const chunks: Buffer[] = [];

    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let reqRef: http.ClientRequest | null = null;

    const cleanup = (destroyReq: boolean = false) => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (destroyReq && reqRef && !reqRef.destroyed) {
        try {
          reqRef.destroy();
        } catch {}
      }
    };

    const finishResolve = (value: string, prematureRecovery: boolean = false) => {
      if (settled) return;
      settled = true;
      cleanup(prematureRecovery);
      resolve(value);
    };

    const finishReject = (err: TallyHttpError) => {
      if (settled) return;
      settled = true;
      cleanup(true);
      reject(err);
    };

    const tryRecoverOrReject = (baseMsg: string, code?: string) => {
      if (settled) return;
      const totalBuf = Buffer.concat(chunks);
      const isOkStatus = !statusCode || (statusCode >= 200 && statusCode < 300);
      if (totalBuf.length > 0 && isOkStatus) {
        const recovered = extractCompleteEnvelope(decodeTallyXmlBuffer(totalBuf));
        if (recovered) {
          console.warn(
            `[TallyClient] Recovered complete XML envelope after premature socket close (${totalBuf.length} bytes)`
          );
          finishResolve(recovered, true);
          return;
        }
      }
      const effectiveMsg = timedOut ? `Request timed out after ${timeoutMs}ms` : baseMsg;
      const effectiveCode = timedOut ? 'ETIMEDOUT' : code;
      const lowerMsg = effectiveMsg.toLowerCase();
      const lowerCode = String(effectiveCode || '').toLowerCase();
      const isFramingOrStreamError =
        !timedOut &&
        (headersReceived ||
          totalBuf.length > 0 ||
          lowerCode.startsWith('hpe_') ||
          lowerCode === 'econnreset' ||
          lowerCode === 'epipe' ||
          lowerMsg.includes('aborted') ||
          lowerMsg.includes('terminated') ||
          lowerMsg.includes('socket hang up') ||
          lowerMsg.includes('parse error') ||
          lowerMsg.includes('hpe_'));
      finishReject(
        makeTallyHttpError(effectiveMsg, {
          connectedAndResponded: headersReceived || totalBuf.length > 0,
          isFramingOrStreamError,
          isTimeout: timedOut,
          statusCode,
          bytesReceived: totalBuf.length,
          contentLength,
          code: effectiveCode,
        })
      );
    };

    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname || '/'}${u.search || ''}`,
        method: 'POST',
        insecureHTTPParser: true,
        headers: {
          'Content-Type': 'text/xml;charset=utf-8',
          'Content-Length': String(bodyBuf.length),
          Connection: 'close',
          Accept: 'text/xml, */*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        headersReceived = true;
        statusCode = res.statusCode;
        const clHeader = res.headers['content-length'];
        contentLength = Array.isArray(clHeader) ? clHeader[0] : clHeader;

        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });

        res.on('end', () => {
          ended = true;
          const totalBuf = Buffer.concat(chunks);
          if (statusCode && (statusCode < 200 || statusCode >= 300)) {
            finishReject(
              makeTallyHttpError(`Tally server responded with status ${statusCode}`, {
                connectedAndResponded: true,
                isFramingOrStreamError: false,
                isTimeout: false,
                statusCode,
                bytesReceived: totalBuf.length,
                contentLength,
              })
            );
            return;
          }
          finishResolve(decodeTallyXmlBuffer(totalBuf));
        });

        res.on('aborted', () => {
          tryRecoverOrReject('aborted', 'ECONNRESET');
        });

        res.on('error', (err: any) => {
          tryRecoverOrReject(String(err?.message || 'response stream error'), err?.code);
        });

        res.on('close', () => {
          if (!ended) {
            tryRecoverOrReject('socket closed prematurely', 'ECONNRESET');
          }
        });
      }
    );
    reqRef = req;

    const triggerTimeout = () => {
      if (settled || timedOut) return;
      timedOut = true;
      req.destroy(Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { name: 'AbortError', code: 'ETIMEDOUT' }));
    };

    // Wall-clock deadline guards against trickle/stalled responses where socket idle timeout resets
    overallTimer = setTimeout(triggerTimeout, Math.max(timeoutMs + 2000, Math.round(timeoutMs * 1.5)));
    req.on('timeout', triggerTimeout);

    req.on('error', (err: any) => {
      if (err?.name === 'AbortError') {
        timedOut = true;
      }
      tryRecoverOrReject(String(err?.message || 'socket error'), err?.code);
    });

    req.write(bodyBuf);
    req.end();
  });
}

export async function postXmlRawTcp(
  targetUrl: string,
  xmlPayload: string,
  timeoutMs: number
): Promise<string> {
  const u = new URL(targetUrl);
  if (u.protocol !== 'http:') {
    throw makeTallyHttpError('Raw TCP fallback only supports http:// URLs', {
      connectedAndResponded: false,
      isFramingOrStreamError: false,
    });
  }
  const host = u.hostname;
  const port = parseInt(u.port || '80', 10) || 80;
  const reqPath = `${u.pathname || '/'}${u.search || ''}`;
  const hostHeader = u.host;
  const bodyBuf = Buffer.from(xmlPayload, 'utf8');
  const reqHeader =
    `POST ${reqPath} HTTP/1.1\r\n` +
    `Host: ${hostHeader}\r\n` +
    `Content-Type: text/xml;charset=utf-8\r\n` +
    `Content-Length: ${bodyBuf.length}\r\n` +
    `Connection: close\r\n` +
    `Accept: text/xml, */*\r\n\r\n`;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ host, port });

    const timer = setTimeout(() => {
      timedOut = true;
      socket.destroy(Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    const finalize = (socketErr?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {}
      }

      const rawBuf = Buffer.concat(chunks);
      if (rawBuf.length === 0) {
        const msg = timedOut
          ? `Request timed out after ${timeoutMs}ms`
          : socketErr?.message
            ? `raw TCP failed: ${socketErr.message}`
            : `raw TCP received 0 bytes`;
        reject(
          makeTallyHttpError(msg, {
            connectedAndResponded: false,
            isFramingOrStreamError: !timedOut,
            isTimeout: timedOut,
            bytesReceived: 0,
            code: timedOut ? 'ETIMEDOUT' : socketErr?.code,
          })
        );
        return;
      }

      let sepIdx = rawBuf.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = rawBuf.indexOf('\n\n');
        sepLen = 2;
      }

      let statusCode: number | undefined;
      let isChunked = false;
      let bodyBufOut: Buffer = rawBuf;
      if (sepIdx !== -1) {
        const headerText = rawBuf.subarray(0, sepIdx).toString('latin1');
        const firstLine = headerText.split(/\r?\n/)[0] || '';
        const statusMatch = firstLine.match(/^HTTP\/\d+\.\d+\s+(\d{3})/i);
        if (statusMatch && statusMatch[1]) {
          statusCode = parseInt(statusMatch[1], 10);
          isChunked = /^transfer-encoding\s*:\s*[^\r\n]*chunked/im.test(headerText);
          bodyBufOut = rawBuf.subarray(sepIdx + sepLen);
        }
      }

      if (statusCode && (statusCode < 200 || statusCode >= 300)) {
        reject(
          makeTallyHttpError(`Tally server responded with status ${statusCode}`, {
            connectedAndResponded: true,
            isFramingOrStreamError: false,
            statusCode,
            bytesReceived: rawBuf.length,
          })
        );
        return;
      }

      if (isChunked) {
        bodyBufOut = decodeChunkedBody(bodyBufOut);
      }

      const decoded = decodeTallyXmlBuffer(bodyBufOut);
      const envelope = extractCompleteEnvelope(decoded);
      if (envelope) {
        resolve(envelope);
        return;
      }
      if (statusCode && statusCode >= 200 && statusCode < 300 && decoded.trim()) {
        resolve(decoded);
        return;
      }
      reject(
        makeTallyHttpError(`raw TCP received ${rawBuf.length} bytes without a complete XML envelope`, {
          connectedAndResponded: true,
          isFramingOrStreamError: true,
          isTimeout: timedOut,
          statusCode,
          bytesReceived: rawBuf.length,
          code: socketErr?.code,
        })
      );
    };

    socket.on('connect', () => {
      socket.write(reqHeader);
      socket.write(bodyBuf);
    });

    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    socket.on('end', () => finalize());
    socket.on('close', () => finalize());
    socket.on('error', (err) => finalize(err));
  });
}

function splitDateRange(
  fromDate: string,
  toDate: string
): [{ fromDate: string; toDate: string }, { fromDate: string; toDate: string }] | null {
  if (!/^\d{8}$/.test(fromDate) || !/^\d{8}$/.test(toDate) || fromDate >= toDate) {
    return null;
  }
  const toUtcMs = (d: string) =>
    Date.UTC(parseInt(d.slice(0, 4), 10), parseInt(d.slice(4, 6), 10) - 1, parseInt(d.slice(6, 8), 10));
  const fmt = (ms: number) => {
    const dt = new Date(ms);
    return (
      String(dt.getUTCFullYear()).padStart(4, '0') +
      String(dt.getUTCMonth() + 1).padStart(2, '0') +
      String(dt.getUTCDate()).padStart(2, '0')
    );
  };
  const startMs = toUtcMs(fromDate);
  const endMs = toUtcMs(toDate);
  const dayMs = 86_400_000;
  const diffDays = Math.round((endMs - startMs) / dayMs);
  if (diffDays < 1) return null;
  const midMs = startMs + Math.floor(diffDays / 2) * dayMs;
  const rightStartMs = midMs + dayMs;
  if (rightStartMs > endMs) return null;
  return [
    { fromDate, toDate: fmt(midMs) },
    { fromDate: fmt(rightStartMs), toDate },
  ];
}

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
    if (normalizeTallyCompanyName(cand) === reqNorm) {
      return cand;
    }
  }
  if (reqNorm.length >= 3) {
    for (const cand of activeCompanies) {
      const candNorm = normalizeTallyCompanyName(cand);
      if (candNorm.length >= 3 && (candNorm.includes(reqNorm) || reqNorm.includes(candNorm))) {
        return cand;
      }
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

    let baseProtocol = 'http:';
    let baseHost = '127.0.0.1';
    try {
      const parsedUrl = new URL(this.url);
      baseProtocol = parsedUrl.protocol || 'http:';
      const h = parsedUrl.hostname;
      baseHost = !h || h === 'localhost' ? '127.0.0.1' : h;
    } catch {}

    const probeXml = buildOpenCompaniesQuery();
    const probe = async (port: number): Promise<string | null> => {
      const candidateUrl = `${baseProtocol}//${baseHost}:${port}`;
      if (globalThis.fetch !== NATIVE_FETCH) {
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
      }
      try {
        const text = await postXmlNativeHttp(candidateUrl, probeXml, 800);
        if (text.includes('<ENVELOPE') || text.includes('<COMPANY') || text.includes('<STATICVARIABLES>')) {
          return candidateUrl;
        }
      } catch {}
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
      const useMockedFetch = globalThis.fetch !== NATIVE_FETCH;
      if (useMockedFetch) {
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
      }

      try {
        return await postXmlNativeHttp(this.url, xmlPayload, this.timeoutMs);
      } catch (rawErr: any) {
        if (this.mock) {
          return this.postXml(xmlPayload, false);
        }
        let err: TallyHttpError = rawErr;
        if (
          err.isFramingOrStreamError &&
          !err.isTimeout &&
          this.url.startsWith('http://')
        ) {
          await new Promise((r) => setTimeout(r, 250));
          try {
            return await postXmlRawTcp(this.url, xmlPayload, this.timeoutMs);
          } catch (tcpErr: any) {
            err = tcpErr;
          }
        }
        const errMsg = String(err?.message || '').toLowerCase();
        const isTimeoutOrTerminated =
          Boolean(err.isTimeout) ||
          err.name === 'AbortError' ||
          errMsg.includes('aborted') ||
          errMsg.includes('terminated') ||
          errMsg.includes('econnreset');
        const connectedAndResponded = Boolean(err.connectedAndResponded);
        if (allowPortScan && !connectedAndResponded && !isTimeoutOrTerminated && !err.isFramingOrStreamError) {
          const discovered = await this.discoverActivePort();
          if (discovered) {
            await new Promise((r) => setTimeout(r, 300));
            try {
              return await postXmlNativeHttp(this.url, xmlPayload, this.timeoutMs);
            } catch {
              // Fall through to unified Tally connection error
            }
          }
        }
        if (connectedAndResponded || err.isFramingOrStreamError) {
          throw new Error(`Tally HTTP response interrupted at ${this.url}: ${formatHttpErrorDetails(err)}`);
        }
        throw new Error(`Cannot reach Tally at ${this.url}: ${err.message}. Ensure TallyPrime is open with connectivity enabled on port 25853 (or 9000 / custom configured port).`);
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
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('Cannot reach Tally')) {
        return [];
      }
    }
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
    dateChunks?: Array<{ fromDate: string; toDate: string; voucherTypes?: string[] }>
  ): Promise<{ vouchers: TallySyncVoucher[]; maxAlterId: number }> {
    const typesToFetch = voucherTypes && voucherTypes.length > 0 ? voucherTypes : TallyClient.STANDARD_VOUCHER_TYPES;
    const windows: Array<{ fromDate?: string; toDate?: string; voucherTypes?: string[] }> =
      dateChunks && dateChunks.length > 0 ? dateChunks : [{}];
    const allVouchers: TallySyncVoucher[] = [];
    let maxAlter = minAlterId;
    const seenIds = new Set<string>();

    const fetchWindowWithBisect = async (
      vType: string,
      fromDate?: string,
      toDate?: string,
      zeroByteDepth: number = 0
    ): Promise<void> => {
      try {
        const res = await this.getAllVouchers(minAlterId, companyName, fromDate, toDate, vType);
        if (res.maxAlterId > maxAlter) maxAlter = res.maxAlterId;
        for (const v of res.vouchers) {
          const key = v.id || v.masterId || `${v.voucherType}-${v.voucherNumber}-${v.date}`;
          if (!seenIds.has(key)) {
            seenIds.add(key);
            allVouchers.push(v);
          }
        }
      } catch (error: any) {
        const errMsg = String(error?.message || error || '');
        const lowerErr = errMsg.toLowerCase();
        const isHardNonBisectable =
          lowerErr.includes('econnrefused') ||
          lowerErr.includes('enotfound') ||
          lowerErr.includes('svcurrentcompany') ||
          lowerErr.includes('lineerror') ||
          /status\s*=\s*[45]\d\d/.test(lowerErr) ||
          /responded with status\s+[45]\d\d/.test(lowerErr);
        const isZeroByte = errMsg.includes('bytes=0') || errMsg.includes('0 bytes');
        const isTimeout = lowerErr.includes('timed out') || lowerErr.includes('etimedout');
        const isInterrupted = errMsg.includes('Tally HTTP response interrupted');
        const shouldBisect =
          !this.mock &&
          globalThis.fetch === NATIVE_FETCH &&
          !isHardNonBisectable &&
          ((isInterrupted && (!isZeroByte || zeroByteDepth < 2)) || (isTimeout && zeroByteDepth < 2));
        const halves = shouldBisect && fromDate && toDate ? splitDateRange(fromDate, toDate) : null;
        if (halves) {
          console.warn(
            `[TallyClient] Bisecting ${vType} window ${fromDate}-${toDate} after error: ${errMsg}`
          );
          await new Promise((r) => setTimeout(r, 250));
          const nextZeroDepth = isZeroByte || isTimeout ? zeroByteDepth + 1 : 0;
          await fetchWindowWithBisect(vType, halves[0].fromDate, halves[0].toDate, nextZeroDepth);
          await fetchWindowWithBisect(vType, halves[1].fromDate, halves[1].toDate, nextZeroDepth);
          return;
        }
        throw new Error(
          `Voucher export failed for ${vType} (${fromDate ?? 'start'}–${toDate ?? 'end'}): ${errMsg}`,
          { cause: error }
        );
      }
    };

    for (const vType of typesToFetch) {
      for (const win of windows) {
        if (win.voucherTypes && !win.voucherTypes.includes(vType)) continue;
        await fetchWindowWithBisect(vType, win.fromDate, win.toDate);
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
