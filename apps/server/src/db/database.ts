import { createRequire } from 'node:module';
import crypto from 'node:crypto';
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
import {
  FIXED_TODAY,
  INITIAL_TENANTS,
  INITIAL_COMPANIES,
  INITIAL_AGENT,
  INITIAL_USERS,
  INITIAL_PARTIES,
  INITIAL_BILLS,
  INITIAL_GODOWNS,
  INITIAL_STOCK,
  INITIAL_BALANCES,
  INITIAL_RULES,
  INITIAL_REPLY_THREADS,
  INITIAL_CHALLANS,
  INITIAL_NOTEBOOKS,
  INITIAL_ACTIVITIES,
  INITIAL_TASKS,
  INITIAL_NOTIFICATIONS,
  INITIAL_LEDGER_SAMPLE,
  Tenant,
  Company,
  User,
  Party,
  Bill,
  Godown,
  StockItem,
  StockBalance,
  Challan,
  Task,
  Notification,
  ReminderRule,
  ReplyThread,
  Notebook,
  ActivityEvent,
  Agent,
} from '@saas/shared';

export interface Database {
  exec(sql: string): void;
  prepare(sql: string): any;
  close(): void;
}

function hashDefaultPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(pin, salt, 32);
  return `scrypt:${salt}:${derivedKey.toString('hex')}`;
}

const NON_ACCOUNTING_VOUCHER_TYPES = new Set([
  'delivery note',
  'receipt note',
  'sales order',
  'purchase order',
  'rejection out',
  'rejection in',
  'stock journal',
  'physical stock',
  'material out',
  'material in',
  'memo',
]);

const TALLY_CONTROL_ENTITY_RE = /&#(?:x0*[0-8bBcCeEfF]|0*[0-8]|1[124-9]|2\d|3[01]);/gi;
const TALLY_CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

export function cleanTallyString(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(TALLY_CONTROL_ENTITY_RE, '')
    .replace(TALLY_CONTROL_CHAR_RE, '')
    .trim();
}

export interface PartyLedgerEffect {
  particulars: string;
  voucherType: string;
  debit: number;
  credit: number;
}

/**
 * Extracts the single net accounting effect for a target ledger from a Tally voucher,
 * ignoring contra ledgers, non-accounting inventory notes, and bill-wise splits.
 */
export function extractPartyLedgerEffect(voucher: any, targetPartyName?: string | null): PartyLedgerEffect | null {
  if (!voucher || voucher.isCancelled || voucher.isOptional) return null;
  const vType = String(voucher.voucherType || 'Sales').trim();
  const vTypeLower = vType.toLowerCase();
  if (NON_ACCOUNTING_VOUCHER_TYPES.has(vTypeLower)) return null;

  let ledgerEntries: any[] = [];
  try {
    ledgerEntries =
      typeof voucher.ledgerEntries === 'string'
        ? JSON.parse(voucher.ledgerEntries || '[]')
        : Array.isArray(voucher.ledgerEntries)
          ? voucher.ledgerEntries
          : [];
  } catch {
    ledgerEntries = [];
  }

  const targetLower = String(targetPartyName || voucher.partyName || '').toLowerCase().trim();
  const vPartyLower = String(voucher.partyName || '').toLowerCase().trim();

  // Prefer exact match on targetPartyName; only fall back to voucher.partyName when targetPartyName
  // is absent from ledgerEntries (e.g. a party renamed after voucher sync).
  const hasExplicitTargetEntry =
    Boolean(targetLower) &&
    ledgerEntries.some((le) => le && le.ledger && String(le.ledger).toLowerCase().trim() === targetLower);
  const effectiveMatchLower = hasExplicitTargetEntry ? targetLower : vPartyLower;

  let partyDebit = 0;
  let partyCredit = 0;
  let matchedPartyEntry = false;
  let opposingLedger: string | null = null;

  for (const le of ledgerEntries) {
    if (!le || !le.ledger) continue;
    const ledLower = String(le.ledger).toLowerCase().trim();
    const matchesParty = Boolean(effectiveMatchLower) && ledLower === effectiveMatchLower;
    if (matchesParty) {
      const amt = Math.abs(Number(le.amount || 0));
      const isDebit = le.isDebit ?? (Number(le.amount || 0) > 0);
      if (amt > 0) {
        matchedPartyEntry = true;
        if (isDebit) partyDebit += amt;
        else partyCredit += amt;
      }
    } else if (!opposingLedger) {
      opposingLedger = String(le.ledger).trim();
    }
  }

  let debit = 0;
  let credit = 0;
  if (matchedPartyEntry) {
    const net = partyDebit - partyCredit;
    if (net > 0) debit = net;
    else if (net < 0) credit = Math.abs(net);
  } else if (!targetPartyName || !targetLower || targetLower === vPartyLower) {
    const fallbackAmt = Math.abs(Number(voucher.amount || 0));
    const isDebit = vTypeLower === 'sales' || vTypeLower === 'payment' || vTypeLower === 'debit note';
    if (isDebit) debit = fallbackAmt;
    else credit = fallbackAmt;
  }

  if (debit === 0 && credit === 0) return null;

  let particulars = opposingLedger || vType;
  if (!opposingLedger) {
    if (vTypeLower === 'sales') particulars = 'Sales Account';
    else if (vTypeLower === 'receipt') particulars = 'Receipt';
    else if (vTypeLower === 'credit note') particulars = 'Credit Note / Sales Return';
    else if (vTypeLower === 'purchase') particulars = 'Purchase Account';
    else if (vTypeLower === 'payment') particulars = 'Payment Account';
  }

  return { particulars, voucherType: vType, debit, credit };
}

const GST_LEDGER_RE = /\b(?:(?:c|s|i|ut)?gst|cess|vat|tax)/i;

/**
 * Extracts non-party GST/tax ledger entries and total tax (paise) from a Tally voucher.
 */
export function extractVoucherTaxDetails(
  voucher: any,
  targetPartyName?: string | null
): { gstAmount: number; taxEntries: Array<{ ledger: string; amount: number; isDebit?: boolean }> } {
  if (!voucher) return { gstAmount: 0, taxEntries: [] };
  let ledgerEntries: any[] = [];
  try {
    ledgerEntries =
      typeof voucher.ledgerEntries === 'string'
        ? JSON.parse(voucher.ledgerEntries || '[]')
        : Array.isArray(voucher.ledgerEntries)
          ? voucher.ledgerEntries
          : [];
  } catch {
    ledgerEntries = [];
  }

  const targetLower = String(targetPartyName || voucher.partyName || '').toLowerCase().trim();
  const vPartyLower = String(voucher.partyName || '').toLowerCase().trim();
  const taxEntries: Array<{ ledger: string; amount: number; isDebit?: boolean }> = [];
  let gstAmount = 0;

  for (const le of ledgerEntries) {
    if (!le || !le.ledger) continue;
    const ledgerName = String(le.ledger).trim();
    const ledLower = ledgerName.toLowerCase();
    if ((targetLower && ledLower === targetLower) || (vPartyLower && ledLower === vPartyLower)) {
      continue;
    }
    if (!GST_LEDGER_RE.test(ledgerName)) continue;
    const amt = Math.abs(Math.round(Number(le.amount || 0)));
    if (amt <= 0) continue;
    gstAmount += amt;
    taxEntries.push({ ledger: ledgerName, amount: amt, isDebit: Boolean(le.isDebit) });
  }

  return { gstAmount, taxEntries };
}

let dbInstance: any = null;

export function getDB(): any {
  if (!dbInstance) {
    dbInstance = initDatabase();
  }
  return dbInstance;
}

export function pruneDatabaseTelemetry(db: any) {
  try {
    const nowIso = new Date().toISOString();
    // 1. Prune expired auth tokens
    db.prepare('DELETE FROM auth_tokens WHERE expiresAt < ?').run(nowIso);

    // 2. Prune expired pairing codes and pairingCode*/pairingExpiresAt* metadata in agent_state
    const pairingRows = db.prepare("SELECT key, value FROM agent_state WHERE key LIKE 'pairing_%'").all() as Array<{ key: string; value: string }>;
    for (const r of pairingRows) {
      try {
        const parsed = JSON.parse(r.value);
        if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
          db.prepare('DELETE FROM agent_state WHERE key = ?').run(r.key);
        }
      } catch {}
    }
    const pairingExpiryRows = db
      .prepare("SELECT key, value FROM agent_state WHERE key = 'pairingExpiresAt' OR key LIKE 'pairingExpiresAt_%'")
      .all() as Array<{ key: string; value: string }>;
    for (const r of pairingExpiryRows) {
      const expMs = Date.parse(r.value);
      if (Number.isFinite(expMs) && Date.now() > expMs) {
        const codeKey = r.key === 'pairingExpiresAt' ? 'pairingCode' : `pairingCode_${r.key.slice('pairingExpiresAt_'.length)}`;
        db.prepare('DELETE FROM agent_state WHERE key IN (?, ?)').run(r.key, codeKey);
      }
    }

    // 3. Keep only latest 500 sync_batches rows per company to prevent cross-tenant telemetry eviction
    db.prepare(`
      DELETE FROM sync_batches
      WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (PARTITION BY IFNULL(companyId, '') ORDER BY id DESC) AS rn
          FROM sync_batches
        )
        WHERE rn > 500
      )
    `).run();

    // 4. Prune orphaned stock balances where godown branch does not match item company
    db.prepare(`
      DELETE FROM stock_balances
      WHERE rowid IN (
        SELECT b.rowid
        FROM stock_balances b
        JOIN godowns g ON b.godownId = g.id
        JOIN stock_items s ON b.itemId = s.id
        WHERE g.companyId != s.companyId
      )
    `).run();

    // 5. Passive WAL checkpoint to prevent unbounded WAL growth between restarts
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {}

    // 6. Note: activities (audit trail) are deliberately preserved for compliance and statutory record retention (never pruned)
  } catch {}
}

export function initDatabase(dbPath: string = 'manohar.sqlite'): any {
  const db = new DatabaseSync(dbPath);
  dbInstance = db;

  // SQLite Performance & Concurrency Optimization Pragmas (set busy_timeout first so concurrent startups never fail with SQLITE_BUSY)
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch {}
  if (dbPath !== ':memory:') {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA wal_autocheckpoint = 1000;');
      db.exec('PRAGMA mmap_size = 33554432;');
    } catch {}
  }
  try {
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA cache_size = -16000;');
    db.exec('PRAGMA temp_store = MEMORY;');
  } catch {}

  // 1. Create Tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT,
      ownerName TEXT,
      ownerPhone TEXT,
      status TEXT DEFAULT 'active',
      plan TEXT DEFAULT 'pro',
      maxCompanies INTEGER DEFAULT 5,
      maxUsers INTEGER DEFAULT 15,
      trialEndsAt TEXT,
      isDemo INTEGER DEFAULT 0,
      createdAt TEXT
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token TEXT PRIMARY KEY,
      userId TEXT,
      tenantId TEXT,
      role TEXT,
      expiresAt TEXT,
      createdAt TEXT
    );

    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      tenantId TEXT,
      name TEXT,
      tallyName TEXT,
      financialYear TEXT,
      gstin TEXT,
      address TEXT,
      phone TEXT,
      lastSyncedAt TEXT,
      agentStatus TEXT
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      tenantId TEXT,
      name TEXT,
      phone TEXT,
      pin TEXT DEFAULT '1234',
      role TEXT,
      customRoleName TEXT,
      customPermissions TEXT,
      companyIds TEXT,
      active INTEGER
    );

    CREATE TABLE IF NOT EXISTS parties (
      id TEXT PRIMARY KEY,
      tenantId TEXT,
      companyId TEXT,
      name TEXT,
      city TEXT,
      phones TEXT,
      customPhones TEXT DEFAULT '[]',
      parentGroup TEXT DEFAULT 'Sundry Debtors',
      partyType TEXT DEFAULT 'debtor',
      gstin TEXT,
      creditDays INTEGER,
      collectorId TEXT,
      remindersPaused INTEGER,
      notes TEXT,
      promiseToPay TEXT,
      closingBalance INTEGER DEFAULT 0,
      openingBalance INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bills (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      partyId TEXT,
      billNo TEXT,
      date TEXT,
      dueDate TEXT,
      dueDays INTEGER,
      amount INTEGER,
      pending INTEGER,
      source TEXT
    );

    CREATE TABLE IF NOT EXISTS ledger_lines (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      partyId TEXT,
      date TEXT,
      particulars TEXT,
      voucherType TEXT,
      voucherNo TEXT,
      debit INTEGER,
      credit INTEGER
    );

    CREATE TABLE IF NOT EXISTS godowns (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      name TEXT
    );

    CREATE TABLE IF NOT EXISTS stock_items (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      name TEXT,
      partNo TEXT,
      unit TEXT,
      itemGroup TEXT,
      rate INTEGER,
      purchaseRate INTEGER DEFAULT 0,
      closingValue INTEGER DEFAULT 0,
      reorderLevel REAL,
      alias TEXT,
      hsnCode TEXT,
      gstRate REAL DEFAULT 0,
      description TEXT,
      customValues TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS stock_balances (
      itemId TEXT,
      godownId TEXT,
      qty REAL,
      PRIMARY KEY (itemId, godownId)
    );

    CREATE TABLE IF NOT EXISTS challans (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      type TEXT,
      number TEXT,
      date TEXT,
      partyId TEXT,
      godownId TEXT,
      lines TEXT,
      gstAmount INTEGER DEFAULT 0,
      roundOff INTEGER DEFAULT 0,
      vehicleNo TEXT,
      lrNo TEXT,
      transporter TEXT,
      narration TEXT,
      status TEXT,
      failureReason TEXT,
      createdBy TEXT
    );

    CREATE TABLE IF NOT EXISTS outbox_items (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      kind TEXT,
      refId TEXT,
      status TEXT,
      attempts INTEGER DEFAULT 1,
      lastError TEXT,
      payload TEXT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      title TEXT,
      description TEXT,
      assignedToUserId TEXT,
      assignedByUserId TEXT,
      challanId TEXT,
      photoUrl TEXT,
      status TEXT,
      priority TEXT,
      createdAt TEXT,
      completedAt TEXT
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      userId TEXT,
      companyId TEXT,
      title TEXT,
      body TEXT,
      taskId TEXT,
      challanId TEXT,
      photoUrl TEXT,
      read INTEGER,
      createdAt TEXT
    );

    CREATE TABLE IF NOT EXISTS reminder_rules (
      tenantId TEXT PRIMARY KEY,
      enabled INTEGER,
      whatsappEnabled INTEGER DEFAULT 0,
      defaultDueDays INTEGER,
      steps TEXT,
      quietHours TEXT,
      minAmount INTEGER,
      stopWhenPaid INTEGER
    );

    CREATE TABLE IF NOT EXISTS reminder_messages (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      partyId TEXT,
      billId TEXT,
      template TEXT,
      sentAt TEXT,
      status TEXT,
      failureReason TEXT
    );

    CREATE TABLE IF NOT EXISTS reminder_replies (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      partyId TEXT,
      unread INTEGER,
      lastCustomerMessageAt TEXT,
      messages TEXT
    );

    CREATE TABLE IF NOT EXISTS notebooks (
      id TEXT PRIMARY KEY,
      companyId TEXT,
      userId TEXT,
      title TEXT,
      content TEXT DEFAULT '',
      tables TEXT DEFAULT '[]',
      columns TEXT,
      rows TEXT,
      updatedAt TEXT,
      updatedBy TEXT
    );

    CREATE TABLE IF NOT EXISTS activities (
      id TEXT PRIMARY KEY,
      tenantId TEXT,
      companyId TEXT,
      actorId TEXT,
      action TEXT,
      target TEXT,
      at TEXT,
      device TEXT
    );

    CREATE TABLE IF NOT EXISTS agent_state (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companyId TEXT,
      syncedAt TEXT,
      alterId INTEGER,
      vouchersCount INTEGER,
      ledgersCount INTEGER,
      stockCount INTEGER
    );

    CREATE TABLE IF NOT EXISTS tally_vouchers (
      id TEXT PRIMARY KEY,
      companyId TEXT NOT NULL,
      voucherType TEXT NOT NULL,
      voucherNumber TEXT NOT NULL,
      date TEXT NOT NULL,
      partyName TEXT,
      partyId TEXT,
      amount INTEGER NOT NULL DEFAULT 0,
      narration TEXT,
      alterId INTEGER DEFAULT 0,
      masterId TEXT,
      isCancelled INTEGER DEFAULT 0,
      isOptional INTEGER DEFAULT 0,
      ledgerEntries TEXT DEFAULT '[]',
      inventoryEntries TEXT DEFAULT '[]',
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tally_groups (
      id TEXT PRIMARY KEY,
      companyId TEXT NOT NULL,
      name TEXT NOT NULL,
      parent TEXT,
      primaryGroup TEXT,
      isRevenue INTEGER DEFAULT 0,
      isDeemedPositive INTEGER DEFAULT 0,
      alterId INTEGER DEFAULT 0
    );
  `);

  try {
    db.prepare('ALTER TABLE notebooks ADD COLUMN userId TEXT').run();
  } catch {}
  try {
    db.prepare("ALTER TABLE notebooks ADD COLUMN content TEXT DEFAULT ''").run();
  } catch {}
  try {
    db.prepare("ALTER TABLE notebooks ADD COLUMN tables TEXT DEFAULT '[]'").run();
  } catch {}

  try {
    db.prepare('ALTER TABLE outbox_items ADD COLUMN payload TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE reminder_rules ADD COLUMN whatsappEnabled INTEGER DEFAULT 0').run();
  } catch {}

  try {
    db.prepare("ALTER TABLE users ADD COLUMN pin TEXT DEFAULT '1234'").run();
  } catch {}

  try {
    db.prepare('ALTER TABLE users ADD COLUMN customRoleName TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE users ADD COLUMN customPermissions TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE companies ADD COLUMN address TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE companies ADD COLUMN phone TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE stock_items ADD COLUMN purchaseRate INTEGER DEFAULT 0').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE stock_items ADD COLUMN hsnCode TEXT').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE stock_items ADD COLUMN gstRate REAL DEFAULT 0').run();
  } catch {}

  try {
    db.prepare('ALTER TABLE stock_items ADD COLUMN description TEXT').run();
  } catch {}

  try {
    db.prepare("ALTER TABLE stock_items ADD COLUMN customValues TEXT DEFAULT '{}'").run();
  } catch {}

  try {
    db.prepare('ALTER TABLE stock_items ADD COLUMN closingValue INTEGER DEFAULT 0').run();
  } catch {}

  try {
    db.prepare("ALTER TABLE tenants ADD COLUMN plan TEXT DEFAULT 'pro'").run();
  } catch {}
  try {
    db.prepare('ALTER TABLE tenants ADD COLUMN maxCompanies INTEGER DEFAULT 5').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE tenants ADD COLUMN maxUsers INTEGER DEFAULT 15').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE tenants ADD COLUMN trialEndsAt TEXT').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE tenants ADD COLUMN isDemo INTEGER DEFAULT 0').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE parties ADD COLUMN closingBalance INTEGER DEFAULT 0').run();
  } catch {}
  try {
    db.prepare("ALTER TABLE parties ADD COLUMN customPhones TEXT DEFAULT '[]'").run();
  } catch {}
  try {
    db.prepare("ALTER TABLE parties ADD COLUMN parentGroup TEXT DEFAULT 'Sundry Debtors'").run();
  } catch {}
  try {
    db.prepare("ALTER TABLE parties ADD COLUMN partyType TEXT DEFAULT 'debtor'").run();
  } catch {}
  try {
    db.prepare('ALTER TABLE parties ADD COLUMN openingBalance INTEGER DEFAULT 0').run();
  } catch {}
  try {
    // Correctly migrate parties where Tally imported note or parentGroup indicates Sundry Creditors
    db.prepare(`
      UPDATE parties 
      SET partyType = 'creditor', parentGroup = 'Sundry Creditors' 
      WHERE (notes LIKE '%Creditor%' OR notes LIKE '%Supplier%' OR parentGroup LIKE '%Creditor%')
        AND (partyType != 'creditor' OR parentGroup != 'Sundry Creditors')
    `).run();
  } catch {}
  try {
    // Legacy pending values were sometimes allocated from the party balance at startup.
    // Track the balance actually reported by Tally separately from those historical values.
    db.prepare('ALTER TABLE bills ADD COLUMN reportedPending INTEGER').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE parties ADD COLUMN billWiseTracking INTEGER').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE challans ADD COLUMN roundOff INTEGER DEFAULT 0').run();
  } catch {}
  try {
    db.prepare('ALTER TABLE challans ADD COLUMN gstAmount INTEGER DEFAULT 0').run();
  } catch {}

  // One-time safe cleanup: remove cross-company double-prefixed stock duplicates (e.g. c1_s-c1-...)
  // that are not referenced by any challan lines or queued/failed outbox items.
  try {
    const doublePrefixed = db
      .prepare("SELECT id, companyId FROM stock_items WHERE companyId IS NOT NULL AND id LIKE companyId || '_s-%'")
      .all() as Array<{ id: string; companyId: string }>;
    if (doublePrefixed.length > 0) {
      const referencedIds = new Set<string>();
      const challanRows = db.prepare('SELECT lines FROM challans').all() as Array<{ lines: string }>;
      for (const ch of challanRows) {
        try {
          const parsed = JSON.parse(ch.lines || '[]');
          if (Array.isArray(parsed)) {
            for (const line of parsed) {
              if (line?.itemId) referencedIds.add(String(line.itemId));
            }
          }
        } catch {}
      }
      const outboxRows = db
        .prepare("SELECT refId FROM outbox_items WHERE kind IN ('stock_item', 'stock_journal') AND status IN ('queued', 'failed')")
        .all() as Array<{ refId: string }>;
      for (const ob of outboxRows) {
        if (ob.refId) referencedIds.add(ob.refId);
      }

      const delItemStmt = db.prepare('DELETE FROM stock_items WHERE id = ?');
      const delBalStmt = db.prepare('DELETE FROM stock_balances WHERE itemId = ?');
      for (const row of doublePrefixed) {
        if (!referencedIds.has(row.id)) {
          delItemStmt.run(row.id);
          delBalStmt.run(row.id);
        }
      }
      db.prepare('DELETE FROM stock_balances WHERE itemId NOT IN (SELECT id FROM stock_items)').run();
    }
  } catch {}

  // Historical rows without a company can be recovered when linked masters agree.
  db.exec(`
    UPDATE challans AS c
    SET companyId = COALESCE(
      (SELECT p.companyId FROM parties p JOIN companies co ON co.id = p.companyId WHERE p.id = c.partyId),
      (SELECT g.companyId FROM godowns g JOIN companies co ON co.id = g.companyId WHERE g.id = c.godownId)
    )
    WHERE NULLIF(c.companyId, '') IS NULL AND NOT EXISTS (
      SELECT 1 FROM parties p JOIN godowns g ON g.id = c.godownId
      WHERE p.id = c.partyId AND NULLIF(p.companyId, '') <> NULLIF(g.companyId, '')
    )
  `);
  db.exec("UPDATE challans SET status = 'synced' WHERE status = 'delivered'");

  // Clean unstripped Tally XML control entities (e.g. "&#4; Primary" or raw \x04) from synced masters
  try {
    const dirtyParties = db.prepare("SELECT id, parentGroup FROM parties WHERE parentGroup LIKE '%&#%' OR instr(parentGroup, char(4)) > 0").all() as Array<{ id: string; parentGroup: string }>;
    if (dirtyParties.length > 0) {
      const upd = db.prepare('UPDATE parties SET parentGroup = ? WHERE id = ?');
      for (const r of dirtyParties) upd.run(cleanTallyString(r.parentGroup), r.id);
    }
    const dirtyGroups = db.prepare("SELECT id, parent, primaryGroup FROM tally_groups WHERE parent LIKE '%&#%' OR primaryGroup LIKE '%&#%' OR instr(COALESCE(parent,''), char(4)) > 0 OR instr(COALESCE(primaryGroup,''), char(4)) > 0").all() as Array<{ id: string; parent: string | null; primaryGroup: string | null }>;
    if (dirtyGroups.length > 0) {
      const upd = db.prepare('UPDATE tally_groups SET parent = ?, primaryGroup = ? WHERE id = ?');
      for (const r of dirtyGroups) upd.run(r.parent ? cleanTallyString(r.parent) : null, r.primaryGroup ? cleanTallyString(r.primaryGroup) : null, r.id);
    }
    const dirtyStock = db.prepare("SELECT id, itemGroup FROM stock_items WHERE itemGroup LIKE '%&#%' OR instr(COALESCE(itemGroup,''), char(4)) > 0").all() as Array<{ id: string; itemGroup: string }>;
    if (dirtyStock.length > 0) {
      const upd = db.prepare('UPDATE stock_items SET itemGroup = ? WHERE id = ?');
      for (const r of dirtyStock) upd.run(cleanTallyString(r.itemGroup) || 'General', r.id);
    }
  } catch {}

  // Correct sign on closingValue for negative-quantity stock items previously flattened with Math.abs()
  try {
    db.exec(`
      UPDATE stock_items
      SET closingValue = -ABS(closingValue)
      WHERE closingValue > 0
        AND (
          SELECT COALESCE(SUM(sb.qty), 0)
          FROM stock_balances sb
          JOIN godowns g ON sb.godownId = g.id
          WHERE sb.itemId = stock_items.id AND g.companyId = stock_items.companyId
        ) < 0
    `);
  } catch {}

  // Normalize stale seeded agent version 1.4.2 -> 1.5.0 and double-encoded users.companyIds ("\"all\"")
  try {
    db.prepare("UPDATE agent_state SET value = '1.5.0' WHERE key = 'version' AND value = '1.4.2'").run();
    const userRows = db.prepare('SELECT id, companyIds FROM users').all() as Array<{ id: string; companyIds: string | null }>;
    const updCompIds = db.prepare('UPDATE users SET companyIds = ? WHERE id = ?');
    for (const u of userRows) {
      if (!u.companyIds) continue;
      let val: any = u.companyIds;
      let depth = 0;
      while (typeof val === 'string' && depth < 4) {
        const trimmed = val.trim();
        if (trimmed === 'all') {
          val = 'all';
          break;
        }
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed === val) break;
          val = parsed;
          depth++;
        } catch {
          break;
        }
      }
      const normalized = val === 'all' ? 'all' : Array.isArray(val) ? JSON.stringify(val) : null;
      if (normalized && normalized !== u.companyIds) {
        updCompIds.run(normalized, u.id);
      }
    }
  } catch {}

  try {
    // Backfill any Delivery Notes / Receipt Notes from tally_vouchers into challans using stable masterId keys
    const tallyChallanVouchers = db.prepare(`
      SELECT id, companyId, voucherType, voucherNumber, date, partyName, partyId, masterId, narration, inventoryEntries
      FROM tally_vouchers
      WHERE voucherType IN ('Delivery Note', 'Receipt Note') AND isCancelled = 0 AND isOptional = 0
    `).all() as any[];

    if (tallyChallanVouchers.length > 0) {
      const insertChallanStmt = db.prepare(`
        INSERT OR IGNORE INTO challans (id, companyId, type, number, date, partyId, godownId, lines, roundOff, narration, status, createdBy)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'synced', 'tally_sync')
      `);

      for (const v of tallyChallanVouchers) {
        const isDelivery = v.voucherType === 'Delivery Note';
        const chType = isDelivery ? 'delivery' : 'purchase';
        const ref = (v.narration || '').match(/\((ch-[^)]+)\)/)?.[1];
        const matchChallanId = ref && db.prepare('SELECT id FROM challans WHERE id = ? AND companyId = ?').get(ref, v.companyId) ? ref : undefined;
        const numSlug = String(v.voucherNumber || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'vch';
        const rawUniqueKey = String(v.masterId || v.id || '').trim();
        const uniqueSlug = rawUniqueKey.replace(/[^a-zA-Z0-9_-]/g, '');
        const legacyDateChId = `ch-tally-${v.companyId}-${numSlug}-${v.date || ''}`;
        const safeChId =
          matchChallanId ||
          (uniqueSlug ? `ch-tally-${v.companyId}-${uniqueSlug}` : legacyDateChId);

        let rawInv: any[] = [];
        try {
          rawInv = typeof v.inventoryEntries === 'string' ? JSON.parse(v.inventoryEntries) : (v.inventoryEntries || []);
        } catch {
          rawInv = [];
        }

        const parsedLines = Array.isArray(rawInv) ? rawInv.map((inv: any) => {
          const iName = inv.item || inv.itemName || 'Item';
          const iSlug = iName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'item';
          return {
            itemId: `s-${v.companyId}-${iSlug}`,
            description: iName,
            itemDescription: '',
            qty: Math.abs(Number(inv.qty || 1)),
            unit: String(inv.unit || 'pcs'),
            rate: Math.round(Number(inv.rate || 0)),
            amount: Math.round(Number(inv.amount || 0)),
          };
        }) : [];

        insertChallanStmt.run(
          safeChId,
          v.companyId,
          chType,
          v.voucherNumber,
          v.date,
          v.partyId,
          `g-${v.companyId}-main`,
          JSON.stringify(parsedLines),
          v.narration || null
        );

        if (uniqueSlug && safeChId !== legacyDateChId) {
          const legacyRow = db.prepare("SELECT id FROM challans WHERE id = ? AND createdBy = 'tally_sync'").get(legacyDateChId) as any;
          if (legacyRow) {
            db.prepare('UPDATE tasks SET challanId = ? WHERE challanId = ?').run(safeChId, legacyDateChId);
            db.prepare('UPDATE notifications SET challanId = ? WHERE challanId = ?').run(safeChId, legacyDateChId);
            db.prepare('DELETE FROM challans WHERE id = ?').run(legacyDateChId);
          }
        }
      }
    }
  } catch {}

  // One-time / idempotent deduplication of legacy duplicate bills (e.g. b-<comp>-p-<other>-... alongside canonical ID)
  try {
    const dupBillGroups = db.prepare(`
      SELECT companyId, partyId, LOWER(TRIM(billNo)) AS billNorm
      FROM bills
      WHERE billNo IS NOT NULL AND TRIM(billNo) != ''
      GROUP BY companyId, partyId, LOWER(TRIM(billNo))
      HAVING COUNT(*) > 1
    `).all() as Array<{ companyId: string; partyId: string; billNorm: string }>;

    if (dupBillGroups.length > 0) {
      const selGroupStmt = db.prepare(`
        SELECT id FROM bills
        WHERE companyId IS ? AND partyId IS ? AND LOWER(TRIM(billNo)) = ?
        ORDER BY CASE WHEN id NOT LIKE '%-p-c-%' AND id NOT LIKE '%\\_b-%' ESCAPE '\\' THEN 0 ELSE 1 END, pending DESC, rowid ASC
      `);
      const delBillStmt = db.prepare('DELETE FROM bills WHERE id = ?');
      db.exec('BEGIN');
      try {
        for (const g of dupBillGroups) {
          const rows = selGroupStmt.all(g.companyId, g.partyId, g.billNorm) as Array<{ id: string }>;
          for (let i = 1; i < rows.length; i++) {
            delBillStmt.run(rows[i]!.id);
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
      }
    }
  } catch {}

  // One-time cleanup & rebuild of ledger_lines across ALL matched ledgers (primary + contra/Cash/Bank/Sales/Purchase/GST)
  try {
    const migratedFlag = db.prepare("SELECT value FROM agent_state WHERE key = 'migrated_clean_ledger_lines_v2'").get() as any;
    if (!migratedFlag) {
      db.exec('BEGIN');
      try {
        db.prepare("DELETE FROM ledger_lines WHERE id LIKE 'll-%'").run();
        const allParties = db.prepare('SELECT id, companyId, name FROM parties WHERE companyId IS NOT NULL AND name IS NOT NULL').all() as Array<{ id: string; companyId: string; name: string }>;
        const partyByCompAndName = new Map<string, { id: string; name: string }>();
        const partyNameById = new Map<string, string>();
        for (const p of allParties) {
          partyNameById.set(p.id, p.name);
          const key = `${p.companyId}::${String(p.name).trim().toLowerCase()}`;
          if (!partyByCompAndName.has(key)) {
            partyByCompAndName.set(key, { id: p.id, name: p.name });
          }
        }
        const vchRows = db.prepare(`
          SELECT id, companyId, voucherType, voucherNumber, date, partyName, partyId, amount, narration, isCancelled, isOptional, ledgerEntries
          FROM tally_vouchers
          WHERE isCancelled = 0 AND isOptional = 0
        `).all() as any[];
        const insertLedgerStmt = db.prepare(`
          INSERT OR REPLACE INTO ledger_lines (id, companyId, partyId, date, particulars, voucherType, voucherNo, debit, credit)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const v of vchRows) {
          const targets = new Map<string, string>();
          if (v.partyId) {
            targets.set(v.partyId, partyNameById.get(v.partyId) || v.partyName || '');
          }
          let entries: any[] = [];
          try {
            entries = typeof v.ledgerEntries === 'string' ? JSON.parse(v.ledgerEntries || '[]') : Array.isArray(v.ledgerEntries) ? v.ledgerEntries : [];
          } catch {
            entries = [];
          }
          for (const le of entries) {
            if (!le || !le.ledger) continue;
            const matched = partyByCompAndName.get(`${v.companyId}::${String(le.ledger).trim().toLowerCase()}`);
            if (matched && !targets.has(matched.id)) {
              targets.set(matched.id, matched.name);
            }
          }
          let idx = 0;
          for (const [targetPartyId, targetName] of targets.entries()) {
            const effect = extractPartyLedgerEffect(v, targetName);
            if (!effect) continue;
            insertLedgerStmt.run(
              `ll-${v.id}-${idx++}`,
              v.companyId,
              targetPartyId,
              v.date,
              effect.particulars,
              effect.voucherType,
              v.voucherNumber,
              effect.debit,
              effect.credit
            );
          }
        }
        db.prepare(`
          DELETE FROM ledger_lines
          WHERE rowid NOT IN (
            SELECT MIN(rowid)
            FROM ledger_lines
            GROUP BY COALESCE(companyId, ''), COALESCE(partyId, ''), COALESCE(date, ''), COALESCE(voucherType, ''), COALESCE(voucherNo, ''), COALESCE(debit, 0), COALESCE(credit, 0)
          )
        `).run();
        db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('migrated_clean_ledger_lines_v1', ?)").run(new Date().toISOString());
        db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('migrated_clean_ledger_lines_v2', ?)").run(new Date().toISOString());
        db.exec('COMMIT');
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
      }
    }
  } catch {}

  // 2. Create Indexes safely after column migrations
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bills_company ON bills (companyId);
      CREATE INDEX IF NOT EXISTS idx_bills_date ON bills (date);
      CREATE INDEX IF NOT EXISTS idx_bills_party ON bills (partyId);
      CREATE INDEX IF NOT EXISTS idx_bills_comp_party_bill ON bills (companyId, partyId, billNo);
      CREATE INDEX IF NOT EXISTS idx_ledger_party ON ledger_lines (partyId);
      CREATE INDEX IF NOT EXISTS idx_ledger_comp_date ON ledger_lines (companyId, date);
      CREATE INDEX IF NOT EXISTS idx_tally_vch_company_date ON tally_vouchers (companyId, date);
      CREATE INDEX IF NOT EXISTS idx_tally_vch_type ON tally_vouchers (companyId, voucherType);
      CREATE INDEX IF NOT EXISTS idx_tally_vch_party ON tally_vouchers (companyId, partyId);
      CREATE INDEX IF NOT EXISTS idx_tally_vch_comp_master ON tally_vouchers (companyId, masterId);
      CREATE INDEX IF NOT EXISTS idx_tally_vch_comp_vno ON tally_vouchers (companyId, voucherNumber);
      CREATE INDEX IF NOT EXISTS idx_parties_company ON parties (companyId);
      CREATE INDEX IF NOT EXISTS idx_parties_tenant ON parties (tenantId);
      CREATE INDEX IF NOT EXISTS idx_stock_company ON stock_items (companyId);
      CREATE INDEX IF NOT EXISTS idx_challans_company ON challans (companyId);
      CREATE INDEX IF NOT EXISTS idx_challans_date ON challans (date);
      CREATE INDEX IF NOT EXISTS idx_challans_party ON challans (partyId);
      CREATE INDEX IF NOT EXISTS idx_tasks_company ON tasks (companyId);
      CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to ON tasks (assignedToUserId);
      CREATE INDEX IF NOT EXISTS idx_tasks_assigned_by ON tasks (assignedByUserId);
      CREATE INDEX IF NOT EXISTS idx_tasks_challan ON tasks (challanId);
      CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (userId);
      CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications (userId, read);
      CREATE INDEX IF NOT EXISTS idx_notifications_company ON notifications (companyId);
      CREATE INDEX IF NOT EXISTS idx_users_phone ON users (phone);
      CREATE INDEX IF NOT EXISTS idx_users_tenant ON users (tenantId);
      CREATE INDEX IF NOT EXISTS idx_notebooks_user ON notebooks (userId);
      CREATE INDEX IF NOT EXISTS idx_notebooks_user_comp ON notebooks (userId, companyId);
      CREATE INDEX IF NOT EXISTS idx_sync_batches_company ON sync_batches (companyId, syncedAt);
      CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires ON auth_tokens (expiresAt);
      CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens (userId);
      CREATE INDEX IF NOT EXISTS idx_auth_tokens_tenant ON auth_tokens (tenantId);
      CREATE INDEX IF NOT EXISTS idx_tally_groups_company ON tally_groups (companyId);
      CREATE INDEX IF NOT EXISTS idx_outbox_comp_status_kind ON outbox_items (companyId, status, kind);
      CREATE INDEX IF NOT EXISTS idx_outbox_refid ON outbox_items (refId);
      CREATE INDEX IF NOT EXISTS idx_stock_balances_godown ON stock_balances (godownId);
      CREATE INDEX IF NOT EXISTS idx_godowns_company ON godowns (companyId);
      CREATE INDEX IF NOT EXISTS idx_companies_tenant ON companies (tenantId);
      CREATE INDEX IF NOT EXISTS idx_activities_tenant_at ON activities (tenantId, at);
      CREATE INDEX IF NOT EXISTS idx_reminder_messages_comp ON reminder_messages (companyId, sentAt);
      CREATE INDEX IF NOT EXISTS idx_reminder_replies_party ON reminder_replies (partyId);
      CREATE INDEX IF NOT EXISTS idx_reminder_replies_comp_party ON reminder_replies (companyId, partyId);
      CREATE INDEX IF NOT EXISTS idx_parties_comp_name ON parties (companyId, name);
      CREATE INDEX IF NOT EXISTS idx_stock_comp_name ON stock_items (companyId, name);
    `);
  } catch {}

  // Prune expired tokens, pairing codes, and unbounded sync_batches telemetry
  pruneDatabaseTelemetry(db);
  if (dbPath !== ':memory:') {
    setInterval(() => {
      try {
        pruneDatabaseTelemetry(db);
      } catch {}
    }, 6 * 60 * 60 * 1000).unref();
  }

  // Ensure dev user and platform tenant exist in database (with scrypt-hashed PIN)
  try {
    const insTenant = db.prepare(`
      INSERT OR IGNORE INTO tenants (id, name, ownerName, ownerPhone, status, createdAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insTenant.run('platform', 'Platform Management', 'Dev Admin', '+91 99999 00000', 'active', '2026-04-01T00:00:00Z');

    const devPin = process.env.DEV_ADMIN_PIN || '0000';
    db.prepare(`
      INSERT OR IGNORE INTO users (id, tenantId, name, phone, pin, role, companyIds, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('u-dev', 'platform', 'Dev Admin', '+91 99999 00000', hashDefaultPin(devPin), 'dev', 'all', 1);
  } catch {}

  // 2. In automated test environment, populate test fixtures if empty
  if (process.env.NODE_ENV === 'test') {
    const count = db.prepare('SELECT count(*) as cnt FROM companies').get() as { cnt: number };
    if (count.cnt === 0) {
      seedDatabase(db);
    }
  }

  return db;
}

export function seedDatabase(db: any) {
  // Tenants
  const insertTenant = db.prepare(`
    INSERT OR IGNORE INTO tenants (id, name, ownerName, ownerPhone, status, createdAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const t of INITIAL_TENANTS) {
    insertTenant.run(t.id, t.name, t.ownerName, t.ownerPhone, t.status, t.createdAt);
  }

  // Companies
  const insertCompany = db.prepare(`
    INSERT OR IGNORE INTO companies (id, tenantId, name, tallyName, financialYear, gstin, address, phone, lastSyncedAt, agentStatus)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of INITIAL_COMPANIES) {
    insertCompany.run(
      c.id,
      c.tenantId,
      c.name,
      c.tallyName,
      c.financialYear,
      c.gstin || null,
      c.address || null,
      c.phone || null,
      c.lastSyncedAt,
      c.agentStatus
    );
  }

  // Users (hash seeded PINs with scrypt on insert)
  const insertUser = db.prepare(`
    INSERT OR IGNORE INTO users (id, tenantId, name, phone, pin, role, companyIds, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const u of INITIAL_USERS) {
    const rawPin = u.pin || (u.role === 'dev' ? '0000' : '1234');
    const storedPin = rawPin.startsWith('scrypt:') ? rawPin : hashDefaultPin(rawPin);
    insertUser.run(
      u.id,
      u.tenantId,
      u.name,
      u.phone,
      storedPin,
      u.role,
      JSON.stringify(u.companyIds),
      u.active ? 1 : 0
    );
  }

  // Parties
  const insertParty = db.prepare(`
    INSERT OR IGNORE INTO parties (id, tenantId, companyId, name, city, phones, customPhones, parentGroup, partyType, gstin, creditDays, collectorId, remindersPaused, notes, promiseToPay)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const p of INITIAL_PARTIES) {
    insertParty.run(
      p.id,
      p.tenantId,
      p.companyId,
      p.name,
      p.city,
      JSON.stringify(p.phones),
      JSON.stringify(p.customPhones || []),
      p.parentGroup || 'Sundry Debtors',
      p.partyType || 'debtor',
      p.gstin || null,
      p.creditDays,
      p.collectorId || null,
      p.remindersPaused ? 1 : 0,
      p.notes,
      p.promiseToPay || null
    );
  }

  // Bills
  const insertBill = db.prepare(`
    INSERT OR IGNORE INTO bills (id, companyId, partyId, billNo, date, dueDate, dueDays, amount, pending, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const b of INITIAL_BILLS) {
    insertBill.run(b.id, b.companyId, b.partyId, b.billNo, b.date, b.dueDate, b.dueDays || 30, b.amount, b.pending, b.source);
  }

  // Ledger Lines (seed sample ledger lines for initial parties)
  const insertLedger = db.prepare(`
    INSERT OR IGNORE INTO ledger_lines (id, companyId, partyId, date, particulars, voucherType, voucherNo, debit, credit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  if (Array.isArray(INITIAL_LEDGER_SAMPLE) && INITIAL_PARTIES.length > 0) {
    const firstParty = INITIAL_PARTIES[0]!;
    INITIAL_LEDGER_SAMPLE.forEach((line, idx) => {
      insertLedger.run(
        `ll-${firstParty.id}-${idx + 1}`,
        firstParty.companyId,
        firstParty.id,
        line.date,
        line.particulars,
        line.voucherType,
        line.voucherNo,
        line.debit,
        line.credit
      );
    });
  }

  // Godowns
  const insertGodown = db.prepare(`
    INSERT OR IGNORE INTO godowns (id, companyId, name)
    VALUES (?, ?, ?)
  `);
  for (const g of INITIAL_GODOWNS) {
    insertGodown.run(g.id, g.companyId, g.name);
  }

  // Stock Items
  const insertStock = db.prepare(`
    INSERT OR IGNORE INTO stock_items (id, companyId, name, partNo, unit, itemGroup, rate, reorderLevel, alias, hsnCode, gstRate)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const s of INITIAL_STOCK) {
    insertStock.run(
      s.id,
      s.companyId,
      s.name,
      s.partNo || null,
      s.unit,
      s.group,
      s.rate,
      s.reorderLevel,
      s.alias || null,
      (s as any).hsnCode || null,
      typeof (s as any).gstRate === 'number' ? (s as any).gstRate : 18
    );
  }

  // Stock Balances
  const insertBalance = db.prepare(`
    INSERT OR IGNORE INTO stock_balances (itemId, godownId, qty)
    VALUES (?, ?, ?)
  `);
  for (const b of INITIAL_BALANCES) {
    insertBalance.run(b.itemId, b.godownId, b.qty);
  }

  // Challans
  const insertChallan = db.prepare(`
    INSERT OR IGNORE INTO challans (id, companyId, type, number, date, partyId, godownId, lines, roundOff, vehicleNo, lrNo, transporter, narration, status, failureReason, createdBy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const ch of INITIAL_CHALLANS) {
    insertChallan.run(
      ch.id,
      ch.companyId,
      ch.type,
      ch.number,
      ch.date,
      ch.partyId,
      ch.godownId || null,
      JSON.stringify(ch.lines),
      ch.roundOff || 0,
      ch.vehicleNo || null,
      ch.lrNo || null,
      ch.transporter || null,
      ch.narration || null,
      ch.status,
      ch.failureReason || null,
      ch.createdBy
    );
  }

  // Tasks
  const insertTask = db.prepare(`
    INSERT OR IGNORE INTO tasks (id, companyId, title, description, assignedToUserId, assignedByUserId, challanId, photoUrl, status, priority, createdAt, completedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const t of INITIAL_TASKS) {
    insertTask.run(
      t.id,
      t.companyId,
      t.title,
      t.description || null,
      t.assignedToUserId,
      t.assignedByUserId,
      t.challanId || null,
      t.photoUrl || null,
      t.status,
      t.priority,
      t.createdAt,
      t.completedAt || null
    );
  }

  // Notifications
  const insertNotification = db.prepare(`
    INSERT OR IGNORE INTO notifications (id, userId, companyId, title, body, taskId, challanId, photoUrl, read, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const n of INITIAL_NOTIFICATIONS) {
    insertNotification.run(
      n.id,
      n.userId,
      n.companyId,
      n.title,
      n.body,
      n.taskId || null,
      n.challanId || null,
      n.photoUrl || null,
      n.read ? 1 : 0,
      n.createdAt
    );
  }

  // Reminder Rules
  const insertRules = db.prepare(`
    INSERT OR IGNORE INTO reminder_rules (tenantId, enabled, defaultDueDays, steps, quietHours, minAmount, stopWhenPaid)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertRules.run(
    INITIAL_RULES.tenantId,
    INITIAL_RULES.enabled ? 1 : 0,
    INITIAL_RULES.defaultDueDays || 30,
    JSON.stringify(INITIAL_RULES.steps),
    JSON.stringify(INITIAL_RULES.quietHours),
    INITIAL_RULES.minAmount,
    1
  );

  // Reminder Replies
  const insertReply = db.prepare(`
    INSERT OR IGNORE INTO reminder_replies (id, companyId, partyId, unread, lastCustomerMessageAt, messages)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const r of INITIAL_REPLY_THREADS) {
    insertReply.run(r.id, r.companyId, r.partyId, r.unread, r.lastCustomerMessageAt, JSON.stringify(r.messages));
  }

  // Notebooks
  const insertNotebook = db.prepare(`
    INSERT OR IGNORE INTO notebooks (id, companyId, userId, title, columns, rows, updatedAt, updatedBy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const nb of INITIAL_NOTEBOOKS) {
    insertNotebook.run(
      nb.id,
      nb.companyId,
      (nb as any).userId || nb.updatedBy || 'u1',
      nb.title,
      JSON.stringify(nb.columns),
      JSON.stringify(nb.rows),
      nb.updatedAt,
      nb.updatedBy
    );
  }

  // Activities
  const insertActivity = db.prepare(`
    INSERT OR IGNORE INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const a of INITIAL_ACTIVITIES) {
    insertActivity.run(a.id, a.tenantId, a.companyId || null, a.actorId, a.action, a.target, a.at, a.device);
  }

  // Agent State
  const insertAgentState = db.prepare(`
    INSERT OR IGNORE INTO agent_state (key, value)
    VALUES (?, ?)
  `);
  insertAgentState.run('version', INITIAL_AGENT.version);
  insertAgentState.run('status', INITIAL_AGENT.status);
  insertAgentState.run('lastSeenAt', INITIAL_AGENT.lastSeenAt);
  for (const t of INITIAL_TENANTS) {
    insertAgentState.run(`version_${t.id}`, INITIAL_AGENT.version);
    insertAgentState.run(`status_${t.id}`, INITIAL_AGENT.status);
    insertAgentState.run(`lastSeenAt_${t.id}`, INITIAL_AGENT.lastSeenAt);
  }
}
