import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { TallyClient, matchFuzzyCompanyName, normalizeTallyCompanyName } from '../tally/client.js';
import { StateStore } from './state.js';
import {
  TallySyncPayload,
  VoucherImportResult,
  TallyCompanyInfo,
  TallyLedger,
  TallyBill,
  TallyStockItem,
  TallyChallanSync,
  TallySyncVoucher,
  TallyGroup,
  CompanySyncConfig,
} from '../types.js';
import {
  StockAdjustmentVoucherParams,
  DeliveryChallanVoucherParams,
  StockItemMasterParams,
  LedgerMasterParams,
  buildStockJournalVoucherXml,
  buildDeliveryChallanVoucherXml,
  buildStockItemMasterXml,
  buildLedgerMasterXml,
  buildUniversalVoucherXml,
  getIndianFYMonthChunks,
  getCurrentIndianFYDates,
  UniversalVoucherParams,
  UniversalVoucherLedgerEntry,
} from '../tally/templates.js';

export const AGENT_VERSION = '1.5.0';

function normalizeCloudUrl(url?: string): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  const trimmed = url.trim().replace(/\/+$/, '');
  return trimmed || undefined;
}

function isSvCurrentCompanyError(msg?: string): boolean {
  const m = String(msg || '').replace(/&apos;/gi, "'").toLowerCase();
  return m.includes("could not set 'svcurrentcompany'") || m.includes('svcurrentcompany');
}

function formatOutboxDateForTally(rawDate?: unknown): string {
  if (typeof rawDate === 'string') {
    const trimmed = rawDate.trim();
    if (/^\d{8}$/.test(trimmed)) return trimmed;
    const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;
  }
  const now = new Date();
  return (
    String(now.getFullYear()).padStart(4, '0') +
    String(now.getMonth() + 1).padStart(2, '0') +
    String(now.getDate()).padStart(2, '0')
  );
}

function findBestCompanyMatch<T>(
  items: T[],
  targetName: string | undefined,
  getName: (item: T) => string | undefined
): T | undefined {
  if (!targetName) return undefined;
  const norm = normalizeTallyCompanyName(targetName);
  if (!norm) return undefined;

  for (const item of items) {
    const cNorm = normalizeTallyCompanyName(getName(item) || '');
    if (cNorm && cNorm === norm) return item;
  }
  if (norm.length >= 3) {
    for (const item of items) {
      const cNorm = normalizeTallyCompanyName(getName(item) || '');
      if (cNorm.length >= 3 && (cNorm.includes(norm) || norm.includes(cNorm))) {
        return item;
      }
    }
  }
  return undefined;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs: number = 20000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function slugify(text: string): string {
  const ascii = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii) return ascii;
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash) + text.charCodeAt(i);
  }
  return `item-${Math.abs(hash).toString(36)}`;
}

export interface SyncEngineOptions {
  client: TallyClient;
  store: StateStore;
  cloudUrl?: string;
  companyId?: string;
  agentSecretKey?: string;
  pollIntervalMs?: number;
  onSyncComplete?: (payload: TallySyncPayload) => void;
  onSyncError?: (error: Error) => void;
}

export class SyncEngine {
  private client: TallyClient;
  private store: StateStore;
  private cloudUrl?: string;
  private companyId?: string;
  private agentSecretKey?: string;
  private pollIntervalMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private outboxTimer: NodeJS.Timeout | null = null;
  private outboxPollIntervalMs: number = 5000;
  private isRunning: boolean = false;
  private activeSyncPromise: Promise<any> | null = null;
  private outboxSyncPromise: Promise<number> | null = null;
  private syncCount: number = 0;
  private pendingAlterIdResetCompanies: Set<string> = new Set();
  private prioritizedCompany: { companyId?: string; companyName?: string } | null = null;
  private preferredCompany: { companyId?: string; companyName?: string } | null = null;
  private lastTallyActiveCompanyName: string | null = null;
  private heartbeatInFlight: boolean = false;
  private otaInFlight: Promise<boolean> | null = null;
  private localBundleSha256?: string;
  private pendingFullSync: boolean = false;
  private companyLedgersCache: Map<string, TallyLedger[]> = new Map();
  private openCompanyTallyNames: Map<string, string> = new Map();
  private onSyncComplete?: (payload: TallySyncPayload) => void;
  private onSyncError?: (error: Error) => void;

  constructor(options: SyncEngineOptions) {
    this.client = options.client;
    this.store = options.store;
    const saved = options.store.get();
    this.cloudUrl = normalizeCloudUrl(options.cloudUrl || process.env.CLOUD_URL || saved.cloudUrl);
    this.companyId = options.companyId || process.env.COMPANY_ID || saved.companyId;
    this.agentSecretKey = options.agentSecretKey || process.env.AGENT_KEY || saved.agentSecretKey || 'dev-agent-secret-key';
    this.pollIntervalMs = options.pollIntervalMs || saved.pollIntervalMs || 30000;
    this.onSyncComplete = options.onSyncComplete;
    this.onSyncError = options.onSyncError;

    // Initialize local bundle hash at startup so heartbeats always advertise the true running bundle
    const bundleInfo = this.computeLocalBundleSha256();
    if (bundleInfo) {
      this.localBundleSha256 = bundleInfo.sha256;
      if (bundleInfo.isRunningBundled && saved.bundleSha256 !== bundleInfo.sha256) {
        this.store.update({ bundleSha256: bundleInfo.sha256 });
      }
    }
  }

  private resolveLocalBundleInfo(): { mjsPath: string; isRunningBundled: boolean } | null {
    let scriptPath = '';
    try {
      if (typeof import.meta !== 'undefined' && import.meta.url) {
        scriptPath = fileURLToPath(import.meta.url);
      }
    } catch {}
    if (scriptPath && scriptPath.endsWith('tally-agent.mjs') && fs.existsSync(scriptPath)) {
      return { mjsPath: scriptPath, isRunningBundled: true };
    }
    const cwdBundle = path.resolve(process.cwd(), 'tally-agent.mjs');
    if (fs.existsSync(cwdBundle)) {
      return { mjsPath: cwdBundle, isRunningBundled: false };
    }
    return null;
  }

  private computeLocalBundleSha256(): { sha256: string; mjsPath: string; isRunningBundled: boolean } | null {
    try {
      const info = this.resolveLocalBundleInfo();
      if (!info) return null;
      const buf = fs.readFileSync(info.mjsPath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      return { sha256, mjsPath: info.mjsPath, isRunningBundled: info.isRunningBundled };
    } catch {
      return null;
    }
  }

  private async waitForActiveWorkToDrain(maxWaitMs: number = 30000): Promise<void> {
    const active: Array<Promise<any>> = [];
    if (this.activeSyncPromise) active.push(this.activeSyncPromise.catch(() => {}));
    if (this.outboxSyncPromise) active.push(this.outboxSyncPromise.catch(() => {}));
    if (active.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.all(active),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Over-The-Air (OTA) silent self-updater for tally-agent.mjs.
   * Compares local bundle SHA-256 with Cloud /api/agent/version and atomically replaces bundle if changed.
   */
  public async checkAndApplyOtaUpdate(): Promise<boolean> {
    if (!this.cloudUrl || this.client.isMockMode()) return false;
    if (this.otaInFlight) return this.otaInFlight;

    this.otaInFlight = (async () => {
      let tmpPath = '';
      try {
        const bundleInfo = this.computeLocalBundleSha256();
        if (!bundleInfo) return false;
        const { mjsPath, sha256: localSha } = bundleInfo;
        this.localBundleSha256 = localSha;
        if (this.store.get().bundleSha256 !== localSha) {
          this.store.update({ bundleSha256: localSha });
        }

        const key = this.agentSecretKey || this.store.get().agentSecretKey || 'dev-agent-secret-key';
        const verRes = await fetchWithTimeout(`${this.cloudUrl}/api/agent/version`, {
          headers: { 'x-agent-key': key },
        }, 15000);
        if (!verRes.ok) return false;
        const verData: any = await verRes.json();
        if (!verData?.sha256 || verData.sha256 === 'unknown' || verData.sha256 === localSha) {
          return false;
        }

        // Download updated bundle
        const bundleRes = await fetchWithTimeout(`${this.cloudUrl}/api/agent/bundle`, {
          headers: { 'x-agent-key': key },
        }, 60000);
        if (!bundleRes.ok) return false;
        const newBuf = Buffer.from(await bundleRes.arrayBuffer());
        const downloadedSha = crypto.createHash('sha256').update(newBuf).digest('hex');
        if (downloadedSha !== verData.sha256 || newBuf.length < 1000) {
          return false;
        }
        // Prevent OTA downgrade if cloud server is still serving an older bundle without extractXmlText
        const downloadedText = newBuf.toString('utf8');
        if (!downloadedText.includes('extractXmlText')) {
          console.log('[OTA] Skipping cloud bundle because it is an older version than local tally-agent.mjs.');
          return false;
        }

        tmpPath = `${mjsPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, newBuf);

        // Create backup copy of currently working bundle before replacing
        try {
          if (fs.existsSync(mjsPath)) {
            const bakPath = `${mjsPath}.bak`;
            try {
              if (fs.existsSync(bakPath)) {
                fs.unlinkSync(bakPath);
              }
            } catch {}
            fs.copyFileSync(mjsPath, bakPath);
          }
        } catch (backupErr: any) {
          console.warn(`[OTA] Failed to create tally-agent.mjs.bak backup: ${backupErr.message}`);
        }

        try {
          fs.renameSync(tmpPath, mjsPath);
        } catch {
          fs.copyFileSync(tmpPath, mjsPath);
        }
        this.localBundleSha256 = downloadedSha;
        this.store.update({ bundleSha256: downloadedSha });
        console.log(`[OTA] Updated tally-agent.mjs to latest cloud bundle (${downloadedSha.slice(0, 8)}).`);
        if (this.isRunning) {
          this.stopPolling();
          await this.waitForActiveWorkToDrain(30000);
          console.log('[OTA] Exiting with code 42 so watchdog supervisor restarts updated agent...');
          process.exit(42);
        }
        return true;
      } catch {
        return false;
      } finally {
        if (tmpPath) {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {}
        }
        this.otaInFlight = null;
      }
    })();

    return this.otaInFlight;
  }

  private findCompanyConfigByName(name: string | undefined, list: CompanySyncConfig[] = []): CompanySyncConfig | undefined {
    return findBestCompanyMatch(list, name, (c) => c.tallyName || c.companyName);
  }

  private async fetchCompanySnapshot(
    queryTarget: string | undefined,
    lastAlterId: number,
    prevActiveIds: string[]
  ): Promise<{
    ledgers: TallyLedger[];
    bills: TallyBill[];
    stockItems: TallyStockItem[];
    challans: TallyChallanSync[];
    vouchers: TallySyncVoucher[];
    groups: TallyGroup[];
    deletedVoucherMasterIds: string[];
    currentVoucherMasterIds: string[];
    maxAlterId: number;
  }> {
    // Run TallyPrime XML exports strictly sequentially — TallyPrime's built-in XML server is
    // single-threaded/non-reentrant and throws "Memory Access Violation" on concurrent exports.
    const manifestResult = await this.client.getVoucherManifest(queryTarget).catch((err: any) => {
      if (isSvCurrentCompanyError(err?.message)) throw err;
      console.warn(`[SyncEngine] Voucher manifest query notice: ${err?.message || err}`);
      return null;
    });
    const ledgers = await this.client.getLedgers(0, queryTarget);
    const bills = await this.client.getBills(undefined, queryTarget).catch((err: any) => {
      if (isSvCurrentCompanyError(err?.message)) throw err;
      console.warn(`[SyncEngine] Bills fetch notice: ${err?.message || err}`);
      return [] as TallyBill[];
    });
    const groups = await this.client.getGroups(queryTarget).catch((err: any) => {
      if (isSvCurrentCompanyError(err?.message)) throw err;
      console.warn(`[SyncEngine] Groups fetch notice: ${err?.message || err}`);
      return [] as TallyGroup[];
    });
    const stockItems = await this.client.getStockItems(0, queryTarget);

    if (queryTarget) {
      this.companyLedgersCache.set(normalizeTallyCompanyName(queryTarget), ledgers);
    }

    let deletedVoucherMasterIds: string[] = [];
    let currentVoucherMasterIds: string[] = [];
    if (manifestResult?.length) {
      currentVoucherMasterIds = Array.from(
        new Set(
          manifestResult
            .flatMap((m) => this.client.isMockMode() ? [m.voucherNumber, m.masterId] : [m.masterId])
            .map((s) => s.trim())
            .filter(Boolean)
        )
      );
      if (prevActiveIds.length > 0) {
        const manifestSet = new Set(currentVoucherMasterIds);
        deletedVoucherMasterIds = prevActiveIds.filter((id: string) => !manifestSet.has(id));
      }
    }

    const relevant = this.client.isMockMode() || !manifestResult?.length
      ? null
      : manifestResult.filter((item) => lastAlterId === 0 || item.alterId > lastAlterId);

    let vouchers: TallySyncVoucher[] = [];
    let challans: TallyChallanSync[] = [];
    let maxAlterId = lastAlterId;
    if (relevant?.length !== 0) {
      const types = new Set<string>();
      const months = new Map<string, Set<string>>();
      for (const item of relevant ?? []) {
        const type = item.voucherTypeName?.trim();
        const month = item.date?.replace(/-/g, '').slice(0, 6);
        if (!type || !month || !/^\d{6}$/.test(month)) continue;
        types.add(type);
        if (!months.has(month)) months.set(month, new Set());
        months.get(month)!.add(type);
      }
      const canTargetWindows = relevant?.length && relevant.every((item) =>
        item.voucherTypeName?.trim() && /^\d{4}-\d{2}-\d{2}$/.test(item.date || ''));
      const windows = canTargetWindows
        ? [...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, voucherTypes]) => {
            const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(4)), 0).getDate();
            return { fromDate: `${month}01`, toDate: `${month}${lastDay}`, voucherTypes: [...voucherTypes] };
          })
        : getIndianFYMonthChunks();
      const result = canTargetWindows || lastAlterId === 0
        ? await this.client.getAllVouchersChunked(lastAlterId, queryTarget, canTargetWindows ? [...types] : undefined, windows)
        : await this.client.getAllVouchers(lastAlterId, queryTarget);
      vouchers = result.vouchers;
      if (relevant) {
        const voucherKey = (id: string | undefined, type: string | undefined, date: string | undefined, number: string) =>
          id || JSON.stringify([type, date, number]);
        const exported = new Map(vouchers.map(v => [voucherKey(v.masterId, v.voucherType, v.date, v.voucherNumber), v.alterId || 0]));
        const missing = relevant.filter(item =>
          (exported.get(voucherKey(item.masterId, item.voucherTypeName, item.date, item.voucherNumber)) ?? -1) < item.alterId);
        if (missing.length) throw new Error(`Tally voucher export omitted ${missing.length} manifest entries. The sync will retry without advancing the checkpoint.`);
      }
      maxAlterId = Math.max(lastAlterId, result.maxAlterId);
    }
    if (this.client.isMockMode() && vouchers.length === 0) {
      const result = await this.client.getVouchers(undefined, queryTarget);
      challans = result.challans;
      maxAlterId = Math.max(maxAlterId, ...ledgers.map(ledger => ledger.alterId), ...stockItems.map(item => item.alterId));
    }

    return {
      ledgers,
      bills,
      stockItems,
      challans,
      vouchers,
      groups,
      deletedVoucherMasterIds,
      currentVoucherMasterIds,
      maxAlterId,
    };
  }

  public async runSyncOnce(): Promise<TallySyncPayload> {
    const startTime = Date.now();
    const currentState = this.store.get();

    this.syncCount += 1;
    if (this.syncCount === 1 || this.syncCount % 20 === 0) {
      await this.checkAndApplyOtaUpdate();
    }

    try {
      // 1. Fetch active Company Info & Discover Open Companies sequentially (safe for TallyPrime)
      const openCompanies: TallyCompanyInfo[] = await this.client.getOpenCompanies().catch(() => [] as TallyCompanyInfo[]);
      let company: TallyCompanyInfo;
      try {
        company = await this.client.getCompanyInfo();
      } catch (err: any) {
        if (openCompanies.length > 0 && openCompanies[0]?.name) {
          company = openCompanies[0];
        } else {
          throw err;
        }
      }

      // If getCompanyInfo returned empty name, take the first real open company from Tally
      if (!company?.name && openCompanies.length > 0 && openCompanies[0]?.name) {
        company = openCompanies[0];
      }

      // If Tally sits on Select Company (no company loaded), abort cleanly instead of wiping cloud data
      if (!company?.name || !company.name.trim()) {
        throw new Error('No company currently open in TallyPrime');
      }

      const openNamesSet = new Set<string>();
      const openCompanyNames: string[] = [];
      this.openCompanyTallyNames.clear();
      for (const oc of [...openCompanies, company]) {
        if (oc?.name) {
          const normKey = normalizeTallyCompanyName(oc.name);
          if (normKey && (!this.openCompanyTallyNames.has(normKey) || oc.tallyName)) {
            this.openCompanyTallyNames.set(normKey, oc.tallyName || oc.name);
          }
        }
      }
      for (const oc of [company, ...openCompanies]) {
        if (oc?.name && !openNamesSet.has(oc.name.toLowerCase())) {
          openNamesSet.add(oc.name.toLowerCase());
          openCompanyNames.push(oc.name);
        }
      }

      const knownList: CompanySyncConfig[] = Array.isArray(currentState.companies) ? [...currentState.companies] : [];

      // If the Web/Mobile app switched company and sent SYNC_NOW for a specific company that is open in Tally,
      // promote it to primary sync target immediately instead of waiting behind other companies.
      if (
        this.lastTallyActiveCompanyName &&
        company?.name &&
        normalizeTallyCompanyName(company.name) !== normalizeTallyCompanyName(this.lastTallyActiveCompanyName) &&
        !this.prioritizedCompany
      ) {
        // Active company was switched directly inside TallyPrime — follow Tally's active company
        this.preferredCompany = null;
      }
      if (company?.name) {
        this.lastTallyActiveCompanyName = company.name;
      }

      const prioritized = this.prioritizedCompany || this.preferredCompany;
      this.prioritizedCompany = null;
      if (prioritized && openCompanyNames.length > 0) {
        const matchedCfgForPriority = prioritized.companyId
          ? knownList.find((c) => c.companyId === prioritized.companyId)
          : undefined;
        const targetNames = [
          prioritized.companyName,
          matchedCfgForPriority?.tallyName,
          matchedCfgForPriority?.companyName,
        ].filter(Boolean) as string[];
        let matchedOpen: TallyCompanyInfo | undefined;
        for (const tn of targetNames) {
          matchedOpen = findBestCompanyMatch(openCompanies, tn, (oc) => oc.tallyName || oc.name);
          if (matchedOpen?.name) break;
        }
        if (matchedOpen?.name) {
          company = matchedOpen;
        } else {
          // Preferred company is no longer open in Tally — drop sticky preference
          this.preferredCompany = null;
        }
      }

      const targetCompany = company?.name;
      const exactPrimaryTallyName =
        company?.tallyName ||
        (targetCompany ? this.openCompanyTallyNames.get(normalizeTallyCompanyName(targetCompany)) : undefined) ||
        targetCompany;
      const activePort = this.client.getActivePort();

      // Always map the active Tally company to the paired companyId (or a previously synced entry for this Tally company)
      const matchedConfig = this.findCompanyConfigByName(targetCompany, knownList);
      const isPairedNameMatching =
        !currentState.companyName ||
        normalizeTallyCompanyName(currentState.companyName) === normalizeTallyCompanyName(targetCompany || '');
      const primaryCompanyId = matchedConfig?.companyId || (isPairedNameMatching ? (this.companyId || currentState.companyId) : undefined);

      // If Tally's open company name differs from the last synced companyName in state (e.g. Web App had a different name),
      // start from AlterID 0 (or matchedConfig.lastAlterId) so ALL ledgers and stock items are exported
      const isSameAsPreviousSync =
        Boolean(currentState.companyName && targetCompany) &&
        normalizeTallyCompanyName(currentState.companyName || '') === normalizeTallyCompanyName(targetCompany || '');
      // Replay the current financial year once to recover gaps from older bundle checkpoints.
      const checkpointPeriod = `2:${getCurrentIndianFYDates().fromDate}`;
      const previousPeriod = isSameAsPreviousSync ? currentState.voucherCheckpointPeriod : matchedConfig?.voucherCheckpointPeriod;
      const canUseCheckpoint = this.client.isMockMode() || previousPeriod === checkpointPeriod;
      const lastAlterId = canUseCheckpoint
        ? (isSameAsPreviousSync ? currentState.lastAlterId : matchedConfig?.lastAlterId) || 0
        : 0;

      if (company?.name) {
        this.store.update({
          tallyPort: activePort,
          openTallyCompanies: openCompanyNames.length > 0 ? openCompanyNames : [company.name],
        });
      }

      const queryTarget = exactPrimaryTallyName;

      // 2. CRITICAL RACE FIX: Pull ALL queued mobile outbox items (masters, stock adjustments, challans & vouchers)
      // across the entire tenant FIRST and route each to its open Tally company BEFORE reading closing stock & ledger balances!
      if (this.cloudUrl) {
        const effectiveOpenCompanies =
          openCompanyNames.length > 0
            ? openCompanyNames
            : (targetCompany ? [targetCompany] : undefined);
        await this.pullOutboxFromCloud('all', undefined, effectiveOpenCompanies);
      }

      // 3-6. Parallel Tally snapshot fetch for primary company
      if (openCompanyNames.length > 1 && queryTarget) {
        const verifiedPrimary = await this.client.getCompanyInfo(queryTarget).catch(() => null);
        if (
          verifiedPrimary?.name &&
          normalizeTallyCompanyName(verifiedPrimary.name) !== normalizeTallyCompanyName(queryTarget)
        ) {
          throw new Error(
            `Tally active company mismatch: expected "${queryTarget}" but received "${verifiedPrimary.name}"`
          );
        }
      }
      const prevActiveIds = canUseCheckpoint
        ? (matchedConfig?.activeVoucherMasterIds || (isSameAsPreviousSync ? currentState.activeVoucherMasterIds : undefined) || [])
        : [];
      const snap = await this.fetchCompanySnapshot(queryTarget, lastAlterId, prevActiveIds);

      const nowIso = new Date().toISOString();
      const payload: TallySyncPayload = {
        company,
        ledgers: snap.ledgers,
        bills: snap.bills,
        stockItems: snap.stockItems,
        challans: snap.challans,
        vouchers: snap.vouchers,
        groups: snap.groups,
        deletedVoucherMasterIds: snap.deletedVoucherMasterIds,
        maxAlterId: snap.maxAlterId,
        syncedAt: nowIso,
        durationMs: Date.now() - startTime,
      };

      // 7. Push fresh Tally snapshot to SaaS Cloud
      let resolvedPrimaryId = primaryCompanyId;
      if (this.cloudUrl) {
        const pushResultId = await this.pushToCloud(payload, primaryCompanyId);
        if (pushResultId) resolvedPrimaryId = pushResultId;
      }

      // Record primary company sync in knownList
      const syncedNamesNorm = new Set<string>();
      const syncedCompanyIds = new Set<string>();
      if (targetCompany) syncedNamesNorm.add(normalizeTallyCompanyName(targetCompany));
      if (resolvedPrimaryId) syncedCompanyIds.add(resolvedPrimaryId);

      const isPrimaryAlterResetRequested =
        this.pendingAlterIdResetCompanies.has('all') ||
        Boolean(resolvedPrimaryId && this.pendingAlterIdResetCompanies.has(resolvedPrimaryId));

      if (resolvedPrimaryId && targetCompany) {
        const existingIdx = knownList.findIndex(
          (c) => c.companyId === resolvedPrimaryId || normalizeTallyCompanyName(c.tallyName || c.companyName) === normalizeTallyCompanyName(targetCompany)
        );
        const updatedEntry: CompanySyncConfig = {
          companyId: resolvedPrimaryId,
          companyName: targetCompany,
          tallyName: exactPrimaryTallyName || targetCompany,
          lastAlterId: isPrimaryAlterResetRequested ? 0 : snap.maxAlterId,
          voucherCheckpointPeriod: checkpointPeriod,
          lastSyncedAt: nowIso,
          activeVoucherMasterIds: snap.currentVoucherMasterIds.length > 0 ? snap.currentVoucherMasterIds : prevActiveIds,
        };
        if (existingIdx >= 0) {
          knownList[existingIdx] = updatedEntry;
        } else {
          knownList.push(updatedEntry);
        }
      }
      this.onSyncComplete?.(payload);

      // 8. Multi-company secondary sync loop:
      const additionalTargets: Array<{ companyId?: string; tallyName: string; lastAlterId: number }> = [];

      for (const openCompName of openCompanyNames) {
        const openNorm = normalizeTallyCompanyName(openCompName);
        if (!openNorm || syncedNamesNorm.has(openNorm)) continue;
        const matchedCfg = this.findCompanyConfigByName(openCompName, knownList);
        const candidateId =
          matchedCfg?.companyId && !syncedCompanyIds.has(matchedCfg.companyId)
            ? matchedCfg.companyId
            : undefined;
        additionalTargets.push({
          companyId: candidateId,
          tallyName: this.openCompanyTallyNames.get(openNorm) || openCompName,
          lastAlterId: matchedCfg?.lastAlterId || 0,
        });
        if (candidateId) syncedCompanyIds.add(candidateId);
        syncedNamesNorm.add(openNorm);
      }

      for (const extra of additionalTargets) {
        try {
          const extraTarget = extra.tallyName;
          const matchedCfg = this.findCompanyConfigByName(extraTarget, knownList);
          if (this.cloudUrl && extra.companyId) {
            await this.pullOutboxFromCloud(extra.companyId, extraTarget);
          }
          const verifiedInfo = await this.client.getCompanyInfo(extraTarget).catch(() => null);
          const matchedOpenComp = openCompanies.find(
            (oc) => oc?.name && normalizeTallyCompanyName(oc.name) === normalizeTallyCompanyName(extraTarget)
          );
          const extraInfo =
            verifiedInfo?.name && normalizeTallyCompanyName(verifiedInfo.name) === normalizeTallyCompanyName(extraTarget)
              ? verifiedInfo
              : null;
          if (extraInfo?.name && matchedOpenComp) {
            const canUseExtraCheckpoint = this.client.isMockMode() || matchedCfg?.voucherCheckpointPeriod === checkpointPeriod;
            const previousExtraIds = canUseExtraCheckpoint ? matchedCfg?.activeVoucherMasterIds || [] : [];
            const extraSnap = await this.fetchCompanySnapshot(
              extraTarget,
              canUseExtraCheckpoint ? extra.lastAlterId || 0 : 0,
              previousExtraIds
            );
            const extraPayload: TallySyncPayload = {
              company: extraInfo,
              ledgers: extraSnap.ledgers,
              bills: extraSnap.bills,
              stockItems: extraSnap.stockItems,
              challans: extraSnap.challans,
              vouchers: extraSnap.vouchers,
              groups: extraSnap.groups,
              deletedVoucherMasterIds: extraSnap.deletedVoucherMasterIds,
              maxAlterId: extraSnap.maxAlterId,
              syncedAt: nowIso,
              durationMs: Date.now() - startTime,
            };
            let resolvedExtraId = extra.companyId;
            if (this.cloudUrl) {
              const cloudId = await this.pushToCloud(extraPayload, extra.companyId, { isSecondary: true });
              if (cloudId) resolvedExtraId = cloudId;
              // If newly mapped by cloud, pull its outbox too
              if (!extra.companyId && resolvedExtraId) {
                await this.pullOutboxFromCloud(resolvedExtraId, extraTarget);
              }
            }
            if (resolvedExtraId) {
              const isExtraResetRequested =
                this.pendingAlterIdResetCompanies.has('all') ||
                this.pendingAlterIdResetCompanies.has(resolvedExtraId);
              const idx = knownList.findIndex(
                (c) => c.companyId === resolvedExtraId || normalizeTallyCompanyName(c.tallyName || c.companyName) === normalizeTallyCompanyName(extraInfo.name)
              );
              const entry: CompanySyncConfig = {
                companyId: resolvedExtraId,
                companyName: extraInfo.name,
                tallyName: extraTarget,
                lastAlterId: isExtraResetRequested ? 0 : extraSnap.maxAlterId,
                voucherCheckpointPeriod: checkpointPeriod,
                lastSyncedAt: nowIso,
                activeVoucherMasterIds: extraSnap.currentVoucherMasterIds.length > 0 ? extraSnap.currentVoucherMasterIds : previousExtraIds,
              };
              if (idx >= 0) knownList[idx] = entry;
              else knownList.push(entry);
            }
            this.onSyncComplete?.(extraPayload);
          }
        } catch (extraErr: any) {
          console.warn(`[SyncEngine] Secondary company "${extra.tallyName}" sync notice: ${extraErr?.message || extraErr}`);
        }
      }

      // 9. Update local state after successful cloud push (merging any server-discovered companies added during pushToCloud)
      const latestCompanies = Array.isArray(this.store.get().companies) ? this.store.get().companies! : [];
      for (const lc of latestCompanies) {
        if (!lc?.companyId) continue;
        if (!knownList.some((k) => k.companyId === lc.companyId)) {
          knownList.push(lc);
        }
      }
      const newAlterId = isPrimaryAlterResetRequested ? 0 : snap.maxAlterId;
      this.pendingAlterIdResetCompanies.clear();
      if (resolvedPrimaryId) {
        this.companyId = resolvedPrimaryId;
      }
      this.store.update({
        ...(resolvedPrimaryId ? { companyId: resolvedPrimaryId } : {}),
        companyName: company.name,
        lastAlterId: newAlterId,
        voucherCheckpointPeriod: checkpointPeriod,
        lastSyncedAt: nowIso,
        status: 'online',
        tallyPort: activePort,
        openTallyCompanies: openCompanyNames.length > 0 ? openCompanyNames : [company.name],
        companies: knownList.length > 0 ? knownList : currentState.companies,
        activeVoucherMasterIds: snap.currentVoucherMasterIds.length > 0 ? snap.currentVoucherMasterIds : prevActiveIds,
      });

      return payload;
    } catch (err: any) {
      this.openCompanyTallyNames.clear();
      this.store.update({ status: 'offline', openTallyCompanies: [] });
      // Always notify SaaS Cloud that the agent process is online and connected,
      // even when local Tally XML port (e.g. 127.0.0.1:25853) is closed or unreachable.
      if (this.cloudUrl) {
        await this.sendCloudHeartbeat(false, err?.message || 'Local Tally unreachable');
      }
      this.onSyncError?.(err);
      throw err;
    }
  }

  private resolveHeartbeatTarget(
    state: ReturnType<StateStore['get']>,
    overrideTarget?: { companyId?: string; companyName?: string }
  ): { companyId?: string; companyName?: string } {
    if (overrideTarget && (overrideTarget.companyId || overrideTarget.companyName)) {
      return {
        companyId: overrideTarget.companyId,
        companyName: overrideTarget.companyName,
      };
    }
    const knownList: CompanySyncConfig[] = Array.isArray(state.companies) ? state.companies : [];
    if (state.companyName) {
      const byName = this.findCompanyConfigByName(state.companyName, knownList);
      if (byName) {
        return {
          companyId: byName.companyId,
          companyName: state.companyName,
        };
      }
    }
    const configuredId = this.companyId || state.companyId;
    if (configuredId) {
      const byId = knownList.find((c) => c.companyId === configuredId);
      if (byId) {
        return {
          companyId: configuredId,
          companyName: byId.companyName || byId.tallyName,
        };
      }
    }
    return {
      companyId: configuredId,
      companyName: state.companyName,
    };
  }

  private buildHeartbeatPayload(
    tallyOk: boolean,
    tallyError?: string,
    overrideTarget?: { companyId?: string; companyName?: string }
  ): Record<string, any> {
    const state = this.store.get();
    const target = this.resolveHeartbeatTarget(state, overrideTarget);
    const openTallyCompanies = tallyOk
      ? (state.openTallyCompanies && state.openTallyCompanies.length > 0
          ? state.openTallyCompanies
          : (target.companyName ? [target.companyName] : []))
      : [];
    return {
      companyId: target.companyId,
      companyName: target.companyName,
      version: AGENT_VERSION,
      tallyStatus: tallyOk ? 'online' : 'offline',
      tallyError: tallyError || null,
      tallyPort: this.client.getActivePort(),
      openTallyCompanies,
      bundleSha256: this.localBundleSha256 || state.bundleSha256 || undefined,
    };
  }

  public async sendCloudHeartbeat(
    tallyOk: boolean,
    tallyError?: string,
    overrideTarget?: { companyId?: string; companyName?: string }
  ): Promise<void> {
    if (!this.cloudUrl || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    const state = this.store.get();
    const key = this.agentSecretKey || state.agentSecretKey || 'dev-agent-secret-key';
    const bodyObj = this.buildHeartbeatPayload(tallyOk, tallyError, overrideTarget);
    try {
      const res = await fetchWithTimeout(`${this.cloudUrl}/api/agent/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-agent-key': key,
        },
        body: JSON.stringify(bodyObj),
      }, 15000);
      if (res.ok) {
        const syncRes: any = await res.json().catch(() => ({}));
        if (Array.isArray(syncRes?.commands) && syncRes.commands.length > 0) {
          this.handleCloudCommands(syncRes.commands);
        }
        if (typeof syncRes?.pendingOutboxCount === 'number' && syncRes.pendingOutboxCount > 0 && this.isRunning) {
          void this.triggerFastOutboxSync();
        }
        this.store.update({
          cloudStatus: 'connected',
          lastCloudSyncAt: new Date().toISOString(),
        });
      }
    } catch {}
    finally {
      this.heartbeatInFlight = false;
    }
  }

  /**
   * Immediately pulls queued challans/masters/stock adjustments from cloud without waiting
   * for the full 30s Tally snapshot or resetting AlterID.
   */
  public async triggerFastOutboxSync(): Promise<number> {
    if (!this.cloudUrl) return 0;
    if (this.outboxSyncPromise) return this.outboxSyncPromise;
    if (this.activeSyncPromise) {
      // A full sync (which runs pullOutboxFromCloud at Step 2) is already active
      try { await this.activeSyncPromise; } catch {}
      return 0;
    }

    this.outboxSyncPromise = (async () => {
      try {
        const openList = await this.client.getOpenCompanies().catch(() => [] as TallyCompanyInfo[]);
        for (const oc of openList) {
          if (oc?.name) {
            const norm = normalizeTallyCompanyName(oc.name);
            if (norm) this.openCompanyTallyNames.set(norm, oc.tallyName || oc.name);
          }
        }
        const openNames = openList.map((c) => c.name).filter(Boolean);
        if (openNames.length === 0) {
          const fallbackInfo = await this.client.getCompanyInfo().catch(() => null);
          if (fallbackInfo?.name) {
            openNames.push(fallbackInfo.name);
            const norm = normalizeTallyCompanyName(fallbackInfo.name);
            if (norm) this.openCompanyTallyNames.set(norm, fallbackInfo.tallyName || fallbackInfo.name);
          }
        }
        if (openNames.length === 0) {
          return 0;
        }
        this.store.update({ openTallyCompanies: openNames });
        return await this.pullOutboxFromCloud('all', undefined, openNames);
      } catch {
        return 0;
      } finally {
        this.outboxSyncPromise = null;
      }
    })();

    return this.outboxSyncPromise;
  }

  /**
   * Handle remote commands delivered from SaaS cloud (e.g. RESET_ALTER_ID, SYNC_NOW, FORCE_OTA_UPDATE, RESTART_AGENT, SET_CONFIG, EXEC_TALLY_XML).
   */
  public handleCloudCommands(commands: Array<{ type: string; companyId?: string; companyName?: string; fullPull?: boolean; [key: string]: any }>): void {
    for (const cmd of commands) {
      if (cmd.type === 'SYNC_NOW') {
        const targetDesc = cmd.companyName || cmd.companyId ? `company ${cmd.companyName || cmd.companyId}` : 'all companies';
        console.log(`[SyncEngine] [REMOTE COMMAND] Received SYNC_NOW for ${targetDesc}.${cmd.fullPull ? ' Prioritizing full company sync...' : ' Running immediate outbox sync...'}`);
        if (cmd.companyId || cmd.companyName) {
          this.prioritizedCompany = { companyId: cmd.companyId, companyName: cmd.companyName };
          this.preferredCompany = { companyId: cmd.companyId, companyName: cmd.companyName };
        } else {
          this.preferredCompany = null;
        }
        if (cmd.fullPull && this.isRunning) {
          this.pendingFullSync = true;
          if (!this.activeSyncPromise) {
            this.triggerPollNow();
          }
        } else {
          void this.triggerFastOutboxSync();
        }
      } else if (cmd.type === 'RESET_ALTER_ID') {
        const targetDesc = cmd.companyId ? `company ${cmd.companyId}` : 'all companies';
        console.log(`[SyncEngine] [REMOTE COMMAND] Received ${cmd.type} for ${targetDesc}. Resetting lastAlterId to 0.`);
        if (this.activeSyncPromise) {
          this.pendingAlterIdResetCompanies.add(cmd.companyId || 'all');
        }
        const currentState = this.store.get();
        if (!cmd.companyId || cmd.companyId === this.companyId || cmd.companyId === currentState.companyId) {
          this.store.update({ lastAlterId: 0 });
        }
        if (Array.isArray(currentState.companies)) {
          const updated = currentState.companies.map((c) => {
            if (!cmd.companyId || c.companyId === cmd.companyId) {
              return { ...c, lastAlterId: 0 };
            }
            return c;
          });
          this.store.update({ companies: updated });
        }
      } else if (cmd.type === 'SET_CONFIG') {
        console.log('[SyncEngine] [REMOTE COMMAND] Received SET_CONFIG:', JSON.stringify(cmd));
        const updates: Record<string, any> = {};
        if (typeof cmd.tallyUrl === 'string' && cmd.tallyUrl.trim()) {
          updates.tallyUrl = cmd.tallyUrl.trim();
        }
        if (typeof cmd.tallyPort === 'number' && cmd.tallyPort > 0) {
          updates.tallyPort = cmd.tallyPort;
          updates.tallyUrl = `http://127.0.0.1:${cmd.tallyPort}`;
        }
        if (typeof cmd.companyId === 'string' && cmd.companyId.trim()) {
          this.companyId = cmd.companyId.trim();
          updates.companyId = this.companyId;
        }
        if (typeof cmd.companyName === 'string' && cmd.companyName.trim()) {
          updates.companyName = cmd.companyName.trim();
        }
        if (typeof cmd.cloudUrl === 'string' && cmd.cloudUrl.trim()) {
          this.cloudUrl = normalizeCloudUrl(cmd.cloudUrl);
          if (this.cloudUrl) updates.cloudUrl = this.cloudUrl;
        }
        if (typeof cmd.pollIntervalMs === 'number' && cmd.pollIntervalMs >= 5000) {
          this.pollIntervalMs = cmd.pollIntervalMs;
          updates.pollIntervalMs = cmd.pollIntervalMs;
        }
        if (updates.tallyUrl) {
          this.client.setUrl(updates.tallyUrl);
        }
        if (Object.keys(updates).length > 0) {
          this.store.update(updates);
        }
      } else if (cmd.type === 'FORCE_OTA_UPDATE') {
        console.log('[SyncEngine] [REMOTE COMMAND] Received FORCE_OTA_UPDATE. Checking for latest bundle immediately...');
        void this.checkAndApplyOtaUpdate();
      } else if (cmd.type === 'RESTART_AGENT') {
        console.log('[SyncEngine] [REMOTE COMMAND] Received RESTART_AGENT. Exiting with code 42 for supervisor restart...');
        if (this.isRunning) {
          this.stopPolling();
          void this.waitForActiveWorkToDrain(30000).finally(() => {
            process.exit(42);
          });
        }
      } else if (cmd.type === 'EXEC_TALLY_XML' && typeof cmd.xml === 'string' && cmd.xml.trim()) {
        console.log('[SyncEngine] [REMOTE COMMAND] Received EXEC_TALLY_XML. Posting custom XML to TallyPrime...');
        void this.client.postVoucher(cmd.xml).catch((err) => {
          console.error('[SyncEngine] [REMOTE COMMAND] EXEC_TALLY_XML failed:', err?.message || err);
        });
      }
    }
  }

  public async pushToCloud(
    payload: TallySyncPayload,
    targetCompanyId?: string,
    options?: { isSecondary?: boolean }
  ): Promise<string | undefined> {
    if (!this.cloudUrl) return targetCompanyId;

    const state = this.store.get();
    const companyName = payload.company?.name || state.companyName;
    const knownList: CompanySyncConfig[] = Array.isArray(state.companies) ? [...state.companies] : [];
    const matchedCfg = this.findCompanyConfigByName(companyName, knownList);
    const isNameMatchingState =
      Boolean(companyName && state.companyName) &&
      normalizeTallyCompanyName(state.companyName || '') === normalizeTallyCompanyName(companyName || '');
    const companyId = targetCompanyId || matchedCfg?.companyId || (isNameMatchingState ? (this.companyId || state.companyId) : undefined);
    const key = this.agentSecretKey || state.agentSecretKey || 'dev-agent-secret-key';
    const companyPrefix = companyId ? `${slugify(companyId)}-` : (companyName ? `${slugify(companyName)}-` : '');

    // Map ALL ledgers (Sundry Debtors, Creditors, Cash, Bank, Taxes, Capital, etc.) to Parties
    // with company-scoped IDs to prevent cross-company collisions and enable full Balance Sheet & P&L parity
    const parties = payload.ledgers.map((l) => {
      const parentLower = (l.parent || '').toLowerCase();
      const isCreditor = l.isSundryCreditor || parentLower.includes('creditor') || parentLower.includes('supplier');
      const isDebtor = l.isSundryDebtor || parentLower.includes('debtor') || parentLower.includes('customer');
      const isCash = parentLower.includes('cash');
      const isBank = parentLower.includes('bank');
      const isTax = parentLower.includes('duties') || parentLower.includes('tax');
      const isCapital = parentLower.includes('capital');
      const isLoan = parentLower.includes('loan');
      const isExpense = parentLower.includes('expense');
      const isIncome = parentLower.includes('income') || parentLower.includes('sales');

      let partyType: string = 'other';
      if (isCreditor) partyType = 'creditor';
      else if (isDebtor) partyType = 'debtor';
      else if (isCash) partyType = 'cash';
      else if (isBank) partyType = 'bank';
      else if (isTax) partyType = 'tax';
      else if (isCapital) partyType = 'capital';
      else if (isLoan) partyType = 'loan';
      else if (isExpense) partyType = 'expense';
      else if (isIncome) partyType = 'income';

      return {
        id: `p-${companyPrefix}${slugify(l.name)}`,
        name: l.name,
        city: '',
        phones: l.phone ? [l.phone] : [],
        customPhones: [], // Ensure local custom numbers are NEVER pushed back to Tally
        parentGroup: l.parent || (isCreditor ? 'Sundry Creditors' : isDebtor ? 'Sundry Debtors' : 'Other'),
        partyType,
        gstin: l.gstin || null,
        creditDays: l.creditDays || 30,
        notes: `Imported from Tally (${l.parent || 'Ledger'})`,
        closingBalance: l.closingBalance || 0,
        billWiseTracking: l.billWiseTracking,
        openingBalance: l.openingBalance,
      };
    });

    const bills = payload.bills.map((b) => ({
      id: `b-${companyPrefix}${slugify(b.partyName)}-${slugify(b.billNo)}`,
      partyId: `p-${companyPrefix}${slugify(b.partyName)}`,
      partyName: b.partyName,
      billNo: b.billNo,
      date: b.billDate,
      dueDate: b.dueDate || null,
      amount: b.openingAmount,
      pending: b.pendingAmount,
      source: 'tally_bill',
    }));

    // Map stock items with company-scoped IDs (preserve signed closingValue for negative stock)
    const stockItems = payload.stockItems.map((s) => ({
      id: `s-${companyPrefix}${slugify(s.name)}`,
      name: s.name,
      partNo: s.partNo || null,
      unit: s.baseUnits || 'pcs',
      group: s.parent || 'General',
      rate: s.closingRate || 0,
      closingQty: s.closingQty || 0,
      closingValue: s.closingValue || 0,
      reorderLevel: 5,
      alias: null,
    }));

    // Map past Delivery Challans and Purchase Challans from Tally
    const challans = (payload.challans || []).map((c) => {
      const rawUnique = String(c.masterId || c.guid || '').trim();
      const uniqueSlug = rawUnique.replace(/[^a-zA-Z0-9_-]/g, '');
      return {
        id: uniqueSlug
          ? `ch-tally-${companyPrefix}${uniqueSlug}`
          : `ch-${companyPrefix}${slugify(c.number || Math.random().toString())}-${c.date || ''}`,
        partyId: `p-${companyPrefix}${slugify(c.partyName)}`,
        partyName: c.partyName,
        number: c.number,
        date: c.date,
        type: c.type,
        status: c.status || 'synced',
        lines: c.lines || [],
        roundOff: c.roundOff || 0,
        notes: c.notes,
        vehicleNo: c.vehicleNo,
        masterId: c.masterId,
        guid: c.guid,
      };
    });

    const rawPayloadObj = {
      companyId,
      companyName,
      alterId: payload.maxAlterId,
      reconcilePaidBills: bills.length > 0,
      reconcileStock: payload.stockItems.length > 0,
      parties,
      bills,
      stockItems,
      challans,
      vouchers: payload.vouchers || [],
      groups: payload.groups || [],
      deletedVoucherMasterIds: payload.deletedVoucherMasterIds,
      deleteVouchersByMasterIdOnly: !this.client.isMockMode(),
    };
    const jsonStr = JSON.stringify(rawPayloadObj);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-agent-key': key,
    };

    let requestBody: any = jsonStr;
    if (jsonStr.length > 50 * 1024) {
      headers['Content-Encoding'] = 'gzip';
      requestBody = zlib.gzipSync(Buffer.from(jsonStr, 'utf-8'));
    }

    const pushRes = await fetchWithTimeout(`${this.cloudUrl}/api/sync/push`, {
      method: 'POST',
      headers,
      body: requestBody,
    }, 60000);

    if (!pushRes.ok) {
      const err = await pushRes.text();
      throw new Error(`Cloud sync push failed (${pushRes.status}): ${err}`);
    }

    const pushData: any = await pushRes.json().catch(() => ({}));
    if (Array.isArray(pushData?.commands) && pushData.commands.length > 0) {
      this.handleCloudCommands(pushData.commands);
    }

    // Merge any server-discovered tenant companies into local state
    if (Array.isArray(pushData?.tenantCompanies) && pushData.tenantCompanies.length > 0) {
      const currentList: CompanySyncConfig[] = Array.isArray(this.store.get().companies)
        ? [...(this.store.get().companies || [])]
        : [];
      for (const tc of pushData.tenantCompanies) {
        if (!tc?.companyId) continue;
        const exists = currentList.some((c) => c.companyId === tc.companyId);
        if (!exists) {
          currentList.push({
            companyId: tc.companyId,
            companyName: tc.companyName || tc.tallyName || 'Tally Company',
            tallyName: tc.tallyName || tc.companyName,
            lastAlterId: 0,
          });
        }
      }
      this.store.update({ companies: currentList });
    }

    const resolvedId = pushData?.companyId || companyId;
    const resolvedName = pushData?.companyName || companyName;
    if (options?.isSecondary) {
      this.store.update({
        cloudStatus: 'connected',
        lastCloudSyncAt: new Date().toISOString(),
      });
    } else {
      this.store.update({
        cloudStatus: 'connected',
        ...(resolvedId ? { companyId: resolvedId } : {}),
        companyName: resolvedName || this.store.get().companyName,
        lastCloudSyncAt: new Date().toISOString(),
        lastSyncStats: {
          partiesUpdated: pushData.partiesUpdated || 0,
          billsUpdated: pushData.billsUpdated || 0,
          stockUpdated: pushData.stockUpdated || 0,
        },
      });
    }

    // Ping agent state with the exact matched (companyId, companyName) pair just pushed
    await this.sendCloudHeartbeat(true, undefined, {
      companyId: resolvedId,
      companyName: resolvedName,
    });
    return resolvedId;
  }

  private async ensureLedgersCached(companyName?: string): Promise<void> {
    if (!companyName) return;
    const norm = normalizeTallyCompanyName(companyName);
    if (!norm || this.companyLedgersCache.has(norm)) return;
    try {
      const ledgers = await this.client.getLedgers(0, companyName);
      this.companyLedgersCache.set(norm, ledgers);
    } catch {}
  }

  public async pullOutboxFromCloud(
    targetCompanyId?: string,
    overrideCompanyName?: string,
    openCompanyNames?: string[]
  ): Promise<number> {
    if (!this.cloudUrl) return 0;
    const companyId = targetCompanyId || this.companyId || this.store.get().companyId;
    const key = this.agentSecretKey || this.store.get().agentSecretKey || 'dev-agent-secret-key';

    const pullUrl = companyId && companyId !== 'all'
      ? `${this.cloudUrl}/api/sync/pull?companyId=${encodeURIComponent(companyId)}`
      : `${this.cloudUrl}/api/sync/pull`;

    const pullRes = await fetchWithTimeout(pullUrl, {
      headers: {
        'x-agent-key': key,
      },
    }, 20000);

    if (!pullRes.ok) return 0;
    const cmdHeader = pullRes.headers.get('x-agent-commands');
    if (cmdHeader) {
      try {
        const cmds = JSON.parse(cmdHeader);
        if (Array.isArray(cmds) && cmds.length > 0) {
          this.handleCloudCommands(cmds);
        }
      } catch {}
    }
    const queuedItems: any[] = await pullRes.json();
    let syncedCount = 0;

    const openList = openCompanyNames || this.store.get().openTallyCompanies || (overrideCompanyName ? [overrideCompanyName] : []);

    const canDropSvCompany = (targetComp?: string): boolean =>
      openList.length === 1 &&
      Boolean(openList[0]) &&
      normalizeTallyCompanyName(openList[0]!) === normalizeTallyCompanyName(targetComp || '');

    for (const item of queuedItems) {
      try {
        const formattedDate = formatOutboxDateForTally(item.date);

        let targetCompanyName = overrideCompanyName || item.companyName || this.store.get().companyName;

        // Multi-company verification: check if item's target company is actually loaded in TallyPrime
        if (openList.length > 0 && item.companyName) {
          const matchedOpen = findBestCompanyMatch(openList, item.companyName, (oc) => oc);
          if (matchedOpen) {
            targetCompanyName = this.openCompanyTallyNames.get(normalizeTallyCompanyName(matchedOpen)) || matchedOpen;
          } else if (openList.length > 0 && !overrideCompanyName) {
            console.log(
              `[SyncEngine] Outbox item ${item.number || item.name || item.id} is for company "${item.companyName}", but open in Tally: [${openList.join(
                ', '
              )}]. Waiting for "${item.companyName}" to be open in Tally.`
            );
            continue;
          }
        } else if (targetCompanyName) {
          targetCompanyName = this.openCompanyTallyNames.get(normalizeTallyCompanyName(targetCompanyName)) || targetCompanyName;
        }

        let result: VoucherImportResult;
        if (item.kind === 'stock_item') {
          const stockParams: StockItemMasterParams = {
            action: item.action === 'Create' ? 'Create' : 'Alter',
            name: item.name || item.itemName,
            oldName: item.oldName,
            unit: item.unit || 'pcs',
            group: item.group || item.itemGroup,
            partNo: item.partNo,
            alias: item.alias,
            hsnCode: item.hsnCode,
            gstRate: typeof item.gstRate === 'number' ? item.gstRate : undefined,
            description: item.description,
            rateRupees: typeof item.rate === 'number' ? item.rate / 100 : undefined,
            companyName: targetCompanyName,
          };
          result = await this.pushStockItemMaster(stockParams);
          if ((!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message) && canDropSvCompany(targetCompanyName)) {
            console.warn(`[SyncEngine] Retrying stock_item ${item.id} without SVCURRENTCOMPANY (single open company matches)`);
            result = await this.pushStockItemMaster({ ...stockParams, companyName: undefined });
          }
        } else if (item.kind === 'party' || item.kind === 'ledger') {
          const ledgerParams: LedgerMasterParams = {
            action: item.action === 'Create' ? 'Create' : 'Alter',
            name: item.name || item.partyName,
            oldName: item.oldName,
            parentGroup: item.parentGroup || (item.partyType === 'creditor' ? 'Sundry Creditors' : 'Sundry Debtors'),
            phone: item.phone || (Array.isArray(item.phones) ? item.phones[0] : undefined),
            city: item.city,
            gstin: item.gstin,
            creditDays: typeof item.creditDays === 'number' ? item.creditDays : undefined,
            openingBalanceRupees: typeof item.openingBalance === 'number' ? item.openingBalance / 100 : undefined,
            companyName: targetCompanyName,
          };
          result = await this.pushLedgerMaster(ledgerParams);
          if ((!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message) && canDropSvCompany(targetCompanyName)) {
            console.warn(`[SyncEngine] Retrying ledger ${item.id} without SVCURRENTCOMPANY (single open company matches)`);
            result = await this.pushLedgerMaster({ ...ledgerParams, companyName: undefined });
          }
        } else if (item.kind === 'stock_journal') {
          const sjParams: StockAdjustmentVoucherParams = {
            companyName: targetCompanyName,
            date: formattedDate,
            voucherNumber: item.number || item.id,
            narration: item.narration || item.reason || `Mobile Stock Adjustment (${item.id})`,
            itemName: item.itemName || item.refId,
            godownName: item.godownName || 'Main Location',
            qty: item.deltaQty ?? item.qty ?? 0,
            unit: item.unit || 'pcs',
            rateRupees: (item.rate || 0) / 100,
            guid: `manohar-sj-${item.outboxId || item.id}`,
          };
          result = await this.pushStockAdjustment(sjParams);
          if ((!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message) && canDropSvCompany(targetCompanyName)) {
            console.warn(`[SyncEngine] Retrying stock_journal ${item.id} without SVCURRENTCOMPANY (single open company matches)`);
            result = await this.pushStockAdjustment({ ...sjParams, companyName: undefined });
          }
        } else if (item.kind === 'challan') {
          await this.ensureLedgersCached(targetCompanyName);
          const isPurchase = item.type === 'receipt_note' || item.type === 'purchase';
          const rawSalesLedger = item.salesLedgerName || item.salesLedger;
          const salesLedger = (rawSalesLedger && this.hasLedger(targetCompanyName, rawSalesLedger))
            ? rawSalesLedger
            : this.resolveSalesLedger(targetCompanyName);
          const rawPurchLedger = item.purchaseLedgerName || item.purchaseLedger;
          const purchaseLedger = (rawPurchLedger && this.hasLedger(targetCompanyName, rawPurchLedger))
            ? rawPurchLedger
            : this.resolvePurchaseLedger(targetCompanyName);
          const ledgerToUse = isPurchase ? purchaseLedger : salesLedger;
          const rawRoundOffLedger = item.roundOffLedgerName;
          const roundOffLedger = (rawRoundOffLedger && this.hasLedger(targetCompanyName, rawRoundOffLedger))
            ? rawRoundOffLedger
            : this.resolveRoundOffLedger(targetCompanyName);
          const rawGstLedger = item.gstLedgerName;
          const gstLedger = (rawGstLedger && this.hasLedger(targetCompanyName, rawGstLedger))
            ? rawGstLedger
            : this.resolveGstLedger(targetCompanyName);
          const baseNarration = String(item.narration || '').trim();
          const idTag = `(${item.id})`;
          const narration = baseNarration
            ? (baseNarration.includes(idTag) ? baseNarration : `${baseNarration} ${idTag}`)
            : `Mobile Challan ${idTag}`;
          const challanAction: 'Create' | 'Alter' = item.action === 'Alter' ? 'Alter' : 'Create';
          const challanParams: DeliveryChallanVoucherParams = {
            action: challanAction,
            companyName: targetCompanyName,
            date: formattedDate,
            voucherNumber: item.number || item.id,
            partyName: item.partyName || item.partyId,
            narration,
            vehicleNo: item.vehicleNo,
            voucherType: item.type || 'delivery',
            salesLedgerName: ledgerToUse,
            gstAmountRupees: typeof item.gstAmount === 'number' ? item.gstAmount / 100 : 0,
            gstLedgerName: gstLedger,
            roundOffRupees: typeof item.roundOff === 'number' ? item.roundOff / 100 : 0,
            roundOffLedgerName: roundOffLedger,
            guid: `manohar-ch-${item.id}`,
            items: (item.lines || []).map((l: any) => ({
              itemName: l.itemName || l.description || l.itemId,
              itemDescription: l.itemDescription,
              godownName: item.godownName || l.godownName || 'Main Location',
              qty: l.qty || 1,
              unit: l.unit || 'pcs',
              rateRupees: (l.rate || 0) / 100,
            })),
          };

          result = await this.pushDeliveryChallan(challanParams);
          if (challanAction === 'Alter' && (!result.success || result.errors > 0)) {
            const retryErrLower = String(result.message || '').toLowerCase();
            const isDup =
              retryErrLower.includes('duplicate guid') ||
              retryErrLower.includes('already exists') ||
              retryErrLower.includes('remoteid already exists');
            if (!isDup && !isSvCurrentCompanyError(result.message)) {
              console.warn(`[SyncEngine] Alter failed for challan ${item.id} (${result.message}); retrying as Create`);
              result = await this.pushDeliveryChallan({ ...challanParams, action: 'Create' });
            }
          }
          if ((!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message) && canDropSvCompany(targetCompanyName)) {
            console.warn(`[SyncEngine] Retrying challan ${item.id} without SVCURRENTCOMPANY (single open company matches)`);
            result = await this.pushDeliveryChallan({ ...challanParams, companyName: undefined });
          }
        } else {
          // Universal Voucher write (Receipt, Payment, Sales, Purchase, Journal) - Livekeeping Parity
          await this.ensureLedgersCached(targetCompanyName);
          const rawVType = (item.voucherType || item.type || item.kind || '').toLowerCase();
          const tallyVchType: UniversalVoucherParams['voucherType'] =
            rawVType === 'receipt'
              ? 'Receipt'
              : rawVType === 'payment'
                ? 'Payment'
                : rawVType === 'purchase'
                  ? 'Purchase'
                  : rawVType === 'journal'
                    ? 'Journal'
                    : rawVType === 'contra'
                      ? 'Contra'
                      : rawVType === 'credit_note' || rawVType === 'credit note'
                        ? 'Credit Note'
                        : rawVType === 'debit_note' || rawVType === 'debit note'
                          ? 'Debit Note'
                          : 'Sales';

          const vchParams: UniversalVoucherParams = {
            companyName: targetCompanyName,
            voucherType: tallyVchType,
            voucherNumber: item.number || item.voucherNumber || item.id,
            date: formattedDate,
            partyLedgerName: item.partyName || item.partyLedgerName,
            narration: item.narration || `Mobile ${tallyVchType} (${item.id})`,
            guid: `manohar-vch-${item.outboxId || item.id}`,
            ledgerEntries: item.ledgerEntries && item.ledgerEntries.length > 0 ? item.ledgerEntries : this.buildDefaultLedgerEntries(item, targetCompanyName),
            inventoryEntries: (item.lines || item.inventoryEntries || []).map((l: any) => ({
              itemName: l.itemName || l.description || l.itemId,
              godownName: l.godownName || item.godownName || 'Main Location',
              qty: l.qty || 1,
              unit: l.unit || 'pcs',
              rateRupees: typeof l.rateRupees === 'number' ? l.rateRupees : (l.rate || 0) / 100,
              amountRupees: typeof l.amountRupees === 'number' ? l.amountRupees : (l.amount || 0) / 100,
            })),
          };
          result = await this.pushUniversalVoucher(vchParams);
          if ((!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message) && canDropSvCompany(targetCompanyName)) {
            console.warn(`[SyncEngine] Retrying voucher ${item.id} without SVCURRENTCOMPANY (single open company matches)`);
            result = await this.pushUniversalVoucher({ ...vchParams, companyName: undefined });
          }
        }

        const errMsgLower = String(result.message || '').toLowerCase();
        const isAlreadyImportedDuplicate =
          errMsgLower.includes('duplicate guid') ||
          errMsgLower.includes('already exists') ||
          errMsgLower.includes('remoteid already exists');
        const isWaitingCompany = (!result.success || result.errors > 0) && isSvCurrentCompanyError(result.message);
        const status =
          (result.success && result.errors === 0) || isAlreadyImportedDuplicate
            ? 'synced'
            : isWaitingCompany
              ? 'queued'
              : 'failed';
        const failureReason =
          status === 'failed'
            ? result.message || 'Tally XML import error'
            : status === 'queued'
              ? `Waiting: open company "${item.companyName || targetCompanyName}" in TallyPrime`
              : null;
        await fetchWithTimeout(`${this.cloudUrl}/api/sync/ack`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-agent-key': key,
          },
          body: JSON.stringify({
            challanId: item.kind === 'challan' ? item.id : undefined,
            outboxId: item.outboxId || item.id,
            voucherId: item.id,
            kind: item.kind || 'challan',
            status,
            failureReason,
          }),
        }, 15000);

        if (status === 'synced') syncedCount++;
      } catch (err: any) {
        const msg = String(err?.message || 'Tally XML import error');
        const lowerMsg = msg.toLowerCase();
        console.error(`[SyncEngine] Failed to import item ${item.id} to Tally:`, msg);
        // If Tally is temporarily unreachable/busy, leave queued so next poll retries automatically
        const isTransientNetworkError =
          msg.includes('Cannot reach Tally') ||
          msg.includes('Tally HTTP response interrupted') ||
          lowerMsg.includes('econnrefused') ||
          lowerMsg.includes('econnreset') ||
          lowerMsg.includes('epipe') ||
          lowerMsg.includes('etimedout') ||
          lowerMsg.includes('timed out') ||
          lowerMsg.includes('terminated') ||
          lowerMsg.includes('socket hang up') ||
          lowerMsg.includes('fetch failed') ||
          lowerMsg.includes('aborted');
        if (isTransientNetworkError) {
          try {
            await fetchWithTimeout(`${this.cloudUrl}/api/sync/ack`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-agent-key': key,
              },
              body: JSON.stringify({
                challanId: item.kind === 'challan' ? item.id : undefined,
                outboxId: item.outboxId || item.id,
                voucherId: item.id,
                kind: item.kind || 'challan',
                status: 'queued',
                failureReason: msg,
              }),
            }, 10000);
          } catch {}
          continue;
        }
        try {
          await fetchWithTimeout(`${this.cloudUrl}/api/sync/ack`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-agent-key': key,
            },
            body: JSON.stringify({
              challanId: item.kind === 'challan' ? item.id : undefined,
              outboxId: item.outboxId || item.id,
              voucherId: item.id,
              kind: item.kind || 'challan',
              status: 'failed',
              failureReason: msg,
            }),
          }, 15000);
        } catch {}
      }
    }

    return syncedCount;
  }

  private buildDefaultLedgerEntries(item: any, targetCompanyName?: string): UniversalVoucherLedgerEntry[] {
    const vType = (item.voucherType || item.type || item.kind || '').toLowerCase();
    const amountRupees = typeof item.amountRupees === 'number' ? item.amountRupees : ((item.amount || 0) / 100);
    const partyName = item.partyName || item.partyLedgerName || 'Cash';
    const secondLedger = item.secondLedger || item.bankLedger || 'Cash';
    const effectiveCompanyName = targetCompanyName || item.companyName;

    if (vType === 'receipt') {
      return [
        { ledgerName: secondLedger, amount: amountRupees, isDeemedPositive: true },
        {
          ledgerName: partyName,
          amount: amountRupees,
          isDeemedPositive: false,
          isPartyLedger: true,
          billAllocations: item.billAllocations || (item.billRef ? [{ billRef: item.billRef, billType: item.billType || 'Agst Ref', amount: amountRupees }] : undefined),
        },
      ];
    } else if (vType === 'payment') {
      return [
        {
          ledgerName: partyName,
          amount: amountRupees,
          isDeemedPositive: true,
          isPartyLedger: true,
          billAllocations: item.billAllocations || (item.billRef ? [{ billRef: item.billRef, billType: item.billType || 'Agst Ref', amount: amountRupees }] : undefined),
        },
        { ledgerName: secondLedger, amount: amountRupees, isDeemedPositive: false },
      ];
    } else if (vType === 'purchase') {
      const purchLedger = item.purchaseLedger || item.purchaseLedgerName || this.resolvePurchaseLedger(effectiveCompanyName);
      return [
        { ledgerName: purchLedger, amount: amountRupees, isDeemedPositive: true },
        { ledgerName: partyName, amount: amountRupees, isDeemedPositive: false, isPartyLedger: true },
      ];
    } else {
      const sLedger = item.salesLedger || item.salesLedgerName || this.resolveSalesLedger(effectiveCompanyName);
      return [
        { ledgerName: partyName, amount: amountRupees, isDeemedPositive: true, isPartyLedger: true },
        { ledgerName: sLedger, amount: amountRupees, isDeemedPositive: false },
      ];
    }
  }

  public hasLedger(companyName: string | undefined, ledgerName: string): boolean {
    if (!ledgerName) return false;
    const norm = companyName ? normalizeTallyCompanyName(companyName) : '';
    const cached = this.companyLedgersCache.get(norm) || [];
    if (cached.length === 0) return true;
    const lower = ledgerName.trim().toLowerCase();
    return cached.some((l) => l.name && l.name.trim().toLowerCase() === lower);
  }

  public resolveSalesLedger(companyName?: string): string {
    const norm = companyName ? normalizeTallyCompanyName(companyName) : '';
    const cached = this.companyLedgersCache.get(norm) || [];
    const salesAcc = cached.find((l) => l.parent && l.parent.toLowerCase().includes('sales account'));
    if (salesAcc) return salesAcc.name;
    const salesExact = cached.find((l) => l.name && l.name.toLowerCase() === 'sales');
    if (salesExact) return salesExact.name;
    const salesNamed = cached.find((l) => l.name && (l.name.toLowerCase() === 'sales account' || l.name.toLowerCase() === 'sales a/c'));
    if (salesNamed) return salesNamed.name;
    return 'Sales';
  }

  public resolvePurchaseLedger(companyName?: string): string {
    const norm = companyName ? normalizeTallyCompanyName(companyName) : '';
    const cached = this.companyLedgersCache.get(norm) || [];
    const purchAcc = cached.find((l) => l.parent && l.parent.toLowerCase().includes('purchase account'));
    if (purchAcc) return purchAcc.name;
    const purchNamed = cached.find((l) => l.name && (l.name.toLowerCase() === 'purchase' || l.name.toLowerCase() === 'purchase account' || l.name.toLowerCase() === 'purchase a/c'));
    if (purchNamed) return purchNamed.name;
    return 'PURCHASE';
  }

  public resolveRoundOffLedger(companyName?: string): string {
    const norm = companyName ? normalizeTallyCompanyName(companyName) : '';
    const cached = this.companyLedgersCache.get(norm) || [];
    const exact = cached.find((l) => l.name && l.name.trim().toLowerCase() === 'round off');
    if (exact) return exact.name;
    const alt = cached.find((l) => {
      const n = (l.name || '').trim().toLowerCase();
      return n === 'round of' || n === 'rounding off' || n === 'round-off';
    });
    if (alt) return alt.name;
    const partial = cached.find((l) => {
      const n = (l.name || '').trim().toLowerCase();
      return n.includes('round off') || n.includes('round of');
    });
    if (partial) return partial.name;
    return 'Round Off';
  }

  public resolveGstLedger(companyName?: string): string {
    const norm = companyName ? normalizeTallyCompanyName(companyName) : '';
    const cached = this.companyLedgersCache.get(norm) || [];
    const exactGst = cached.find((l) => l.name && l.name.trim().toLowerCase() === 'gst');
    if (exactGst) return exactGst.name;
    const exactIgst = cached.find((l) => l.name && l.name.trim().toLowerCase() === 'igst');
    if (exactIgst) return exactIgst.name;
    const dutyGst = cached.find((l) => {
      const p = (l.parent || '').toLowerCase();
      const n = (l.name || '').toLowerCase();
      return p.includes('duties') && n.includes('gst');
    });
    if (dutyGst) return dutyGst.name;
    const anyGst = cached.find((l) => l.name && l.name.toLowerCase().includes('gst'));
    if (anyGst) return anyGst.name;
    return 'GST';
  }

  // Push a Stock Item Master (Create/Alter) to Tally
  public async pushStockItemMaster(params: StockItemMasterParams): Promise<VoucherImportResult> {
    const xml = buildStockItemMasterXml(params);
    return await this.client.postVoucher(xml);
  }

  // Push a Party / Ledger Master (Create/Alter) to Tally
  public async pushLedgerMaster(params: LedgerMasterParams): Promise<VoucherImportResult> {
    const xml = buildLedgerMasterXml(params);
    return await this.client.postVoucher(xml);
  }

  // Push a universal voucher (Receipt, Payment, Sales, Purchase, Journal) to Tally
  public async pushUniversalVoucher(params: UniversalVoucherParams): Promise<VoucherImportResult> {
    const xml = buildUniversalVoucherXml(params);
    return await this.client.postVoucher(xml);
  }

  // Push a stock adjustment to Tally
  public async pushStockAdjustment(params: StockAdjustmentVoucherParams): Promise<VoucherImportResult> {
    const xml = buildStockJournalVoucherXml(params);
    return await this.client.postVoucher(xml);
  }

  // Push a delivery challan to Tally
  public async pushDeliveryChallan(params: DeliveryChallanVoucherParams): Promise<VoucherImportResult> {
    const xml = buildDeliveryChallanVoucherXml(params);
    return await this.client.postVoucher(xml);
  }

  private triggerPollNow(): void {
    if (!this.isRunning || this.activeSyncPromise) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const poll = async () => {
      if (this.outboxSyncPromise) {
        try { await this.outboxSyncPromise; } catch {}
      }
      this.pendingFullSync = false;
      try {
        const p = this.runSyncOnce();
        this.activeSyncPromise = p;
        await p;
      } catch (err: any) {
        console.log(`[${new Date().toLocaleTimeString()}] [SyncEngine] Retrying in ${Math.round(this.pollIntervalMs / 1000)}s...`);
      } finally {
        this.activeSyncPromise = null;
      }

      if (this.isRunning) {
        if (this.pollTimer) {
          clearTimeout(this.pollTimer);
          this.pollTimer = null;
        }
        const nextDelay = this.pendingFullSync ? 500 : this.pollIntervalMs;
        this.pollTimer = setTimeout(poll, nextDelay);
      }
    };
    void poll();
  }

  public startPolling(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    // Fast lightweight outbox/heartbeat loop (every 5s) so newly queued challans & company switches sync immediately
    const fastOutboxPoll = async () => {
      if (!this.isRunning) return;
      if (!this.activeSyncPromise && !this.outboxSyncPromise && !this.heartbeatInFlight && this.cloudUrl) {
        this.heartbeatInFlight = true;
        try {
          const state = this.store.get();
          const key = this.agentSecretKey || state.agentSecretKey || 'dev-agent-secret-key';
          const tallyOk = state.status === 'online';
          const bodyObj = this.buildHeartbeatPayload(tallyOk);
          const res = await fetchWithTimeout(`${this.cloudUrl}/api/agent/sync`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-agent-key': key,
            },
            body: JSON.stringify(bodyObj),
          }, 15000);
          if (res.ok) {
            const syncRes: any = await res.json().catch(() => ({}));
            this.store.update({
              cloudStatus: 'connected',
              lastCloudSyncAt: new Date().toISOString(),
            });
            if (Array.isArray(syncRes?.commands) && syncRes.commands.length > 0) {
              this.handleCloudCommands(syncRes.commands);
            }
            if (typeof syncRes?.pendingOutboxCount === 'number' && syncRes.pendingOutboxCount > 0) {
              this.heartbeatInFlight = false;
              await this.triggerFastOutboxSync();
            }
          }
        } catch {}
        finally {
          this.heartbeatInFlight = false;
        }
      }
      if (this.isRunning) {
        if (this.outboxTimer) {
          clearTimeout(this.outboxTimer);
          this.outboxTimer = null;
        }
        this.outboxTimer = setTimeout(fastOutboxPoll, this.outboxPollIntervalMs);
      }
    };

    // Run first sync immediately, and start fast outbox watcher
    this.triggerPollNow();
    if (this.outboxTimer) clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(fastOutboxPoll, this.outboxPollIntervalMs);
  }

  public stopPolling(): void {
    this.isRunning = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer);
      this.outboxTimer = null;
    }
  }

  public getStatus() {
    return {
      isRunning: this.isRunning,
      state: this.store.get(),
      isMock: this.client.isMockMode(),
    };
  }
}
