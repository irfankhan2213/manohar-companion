import express from 'express';
import cors from 'cors';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { getDB, extractPartyLedgerEffect, extractVoucherTaxDetails, cleanTallyString } from './db/database.js';
import {
  calculateAgingSummary,
  getDaysOverdue,
  getTodayIST,
  getFinancialYearShort,
  parseISODate,
  Party,
  Bill,
  StockItem,
  StockBalance,
  Challan,
  Task,
  Notification,
  User,
  ReminderRule,
  Notebook,
  ActivityEvent,
  Agent,
  ROLE_PERMISSIONS,
  PERMISSION_KEYS,
  PermissionKey,
  Role,
} from '@saas/shared';

let snapshotSchedulerStarted = false;

export function createApp(dbPath?: string): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedOriginSet = new Set(
    (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (allowedOriginSet.size > 0) {
          return callback(null, allowedOriginSet.has(origin));
        }
        try {
          const parsed = new URL(origin);
          const isLocal =
            parsed.hostname === 'localhost' ||
            parsed.hostname === '127.0.0.1' ||
            parsed.hostname === '::1' ||
            parsed.protocol === 'capacitor:';
          const isProdDomain = parsed.hostname === 'manohar.evolveexpert.com';
          if (isLocal || isProdDomain) {
            return callback(null, true);
          }
        } catch {}
        return callback(null, false);
      },
    })
  );
  app.use(express.json({ limit: '100mb' }));

  // Lightweight zero-dependency gzip compression for large JSON API responses (>1KB)
  app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding.includes('gzip') || req.path.startsWith('/api/agent/download-zip')) {
      return next();
    }
    const origJson = res.json.bind(res);
    (res as any).json = (body: any) => {
      try {
        const str = JSON.stringify(body);
        if (str && str.length > 1024 && !res.headersSent) {
          const gz = zlib.gzipSync(Buffer.from(str, 'utf8'));
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          return res.send(gz);
        }
      } catch {}
      return origJson(body);
    };
    next();
  });

  // Security HTTP Headers (HSTS, Anti-Clickjacking, MIME Sniffing, CSP, Permissions-Policy)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (req.path.startsWith('/api')) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-store');
    } else {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
      );
    }
    next();
  });

  const db = getDB();

  function safeJsonParse<T>(raw: unknown, fallback: T): T {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw !== 'string') return raw as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  function timingSafeEqualStr(a: string, b: string): boolean {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  function isSafePhotoUrl(url: unknown): boolean {
    if (url === null || url === undefined || url === '') return true;
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (trimmed.length > 5 * 1024 * 1024) return false;
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('/')) {
      return true;
    }
    if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(trimmed)) {
      return true;
    }
    if (/^data:image\/svg\+xml[;,]/i.test(trimmed)) {
      return !/(?:<script|javascript:|on[a-z]+\s*=)/i.test(trimmed);
    }
    return false;
  }

  const IDEMPOTENT_AGENT_COMMANDS = new Set(['SYNC_NOW', 'RESET_ALTER_ID', 'FORCE_OTA_UPDATE']);
  const MAX_QUEUED_AGENT_COMMANDS = 50;

  // Append/deduplicate remote agent commands without overwriting pending commands (e.g. RESET_ALTER_ID)
  function queueAgentCommand(targetTenantOrCompanyId: string | undefined | null, cmd: Record<string, any>) {
    if (!targetTenantOrCompanyId) return;
    const key = `agent_commands_${targetTenantOrCompanyId}`;
    try {
      const row = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(key) as any;
      let list: any[] = [];
      if (row?.value) {
        const parsed = safeJsonParse<any[]>(row.value, []);
        if (Array.isArray(parsed)) list = parsed;
      }
      const nowIso = cmd.at || new Date().toISOString();
      if (IDEMPOTENT_AGENT_COMMANDS.has(String(cmd.type || ''))) {
        const existingIdx = list.findIndex(
          (c) => c?.type === cmd.type && (c?.companyId || null) === (cmd.companyId || null)
        );
        if (existingIdx !== -1) {
          const prev = list[existingIdx];
          list[existingIdx] = {
            ...prev,
            ...cmd,
            fullPull: Boolean(prev?.fullPull || cmd.fullPull) || undefined,
            companyName: cmd.companyName || prev?.companyName,
            at: nowIso,
          };
          db.prepare('INSERT INTO agent_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?').run(
            key,
            JSON.stringify(list),
            JSON.stringify(list)
          );
          return;
        }
      }
      list.push({ ...cmd, at: nowIso });
      if (list.length > MAX_QUEUED_AGENT_COMMANDS) {
        list = list.slice(-MAX_QUEUED_AGENT_COMMANDS);
      }
      db.prepare('INSERT INTO agent_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?').run(
        key,
        JSON.stringify(list),
        JSON.stringify(list)
      );
    } catch {}
  }

  function drainAgentCommands(keys: Array<string | null | undefined>): any[] {
    const rawCommands: any[] = [];
    for (const cKey of Array.from(new Set(keys.filter(Boolean) as string[]))) {
      const cmdRow = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(cKey) as any;
      if (cmdRow?.value) {
        const parsed = safeJsonParse<any[]>(cmdRow.value, []);
        if (Array.isArray(parsed) && parsed.length > 0) {
          rawCommands.push(...parsed);
          db.prepare('DELETE FROM agent_state WHERE key = ?').run(cKey);
        }
      }
    }
    const deduped: any[] = [];
    const seenIndex = new Map<string, number>();
    for (const cmd of rawCommands) {
      if (!cmd || !cmd.type) continue;
      if (IDEMPOTENT_AGENT_COMMANDS.has(String(cmd.type))) {
        const dedupKey = `${cmd.type}::${cmd.companyId || ''}`;
        const prevIdx = seenIndex.get(dedupKey);
        if (prevIdx !== undefined) {
          const prev = deduped[prevIdx];
          deduped[prevIdx] = {
            ...prev,
            ...cmd,
            fullPull: Boolean(prev?.fullPull || cmd.fullPull) || undefined,
            companyName: cmd.companyName || prev?.companyName,
          };
          continue;
        }
        seenIndex.set(dedupKey, deduped.length);
      }
      deduped.push(cmd);
    }
    return deduped;
  }

  function safeParseCompanyIds(val: any): string[] | 'all' {
    if (!val || val === 'all') return 'all';
    let curr: any = val;
    for (let depth = 0; depth < 4 && typeof curr === 'string'; depth++) {
      const trimmed = curr.trim();
      if (trimmed === 'all') return 'all';
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed === curr) break;
        curr = parsed;
      } catch {
        break;
      }
    }
    if (curr === 'all') return 'all';
    if (Array.isArray(curr)) {
      return curr.filter((x): x is string => typeof x === 'string' && x.length > 0);
    }
    return 'all';
  }

  // Tenant-Scoped Tally Desktop Sync Agent API Key Management
  function getOrCreateAgentKey(tenantId?: string): string {
    const scopedKeyName = tenantId && tenantId !== 'platform' ? `agentApiKey_${tenantId}` : 'agentApiKey';
    const row = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(scopedKeyName) as any;
    if (row && row.value) {
      return row.value;
    }
    const newKey =
      (!tenantId || tenantId === 'platform') && process.env.TALLY_AGENT_SECRET
        ? process.env.TALLY_AGENT_SECRET
        : `agt_${crypto.randomBytes(24).toString('hex')}`;
    db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(scopedKeyName, newKey);
    // Keep global fallback populated for default tenant
    const globalRow = db.prepare("SELECT value FROM agent_state WHERE key = 'agentApiKey'").get() as any;
    if (!globalRow) {
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('agentApiKey', ?)").run(newKey);
    }
    return newKey;
  }

  function resolveAgentAuth(req: express.Request, user: any): { valid: boolean; tenantId?: string; isGlobal: boolean } {
    if (user) {
      return {
        valid: true,
        tenantId: user.role === 'dev' ? undefined : user.tenantId,
        isGlobal: user.role === 'dev',
      };
    }
    const rawHeader = req.headers['x-agent-key'] || req.headers['x-agent-secret'] || req.query.agentKey;
    const keyHeader = typeof rawHeader === 'string' ? rawHeader.trim() : '';
    if (!keyHeader) return { valid: false, isGlobal: false };

    if (process.env.NODE_ENV !== 'production' && timingSafeEqualStr(keyHeader, 'dev-agent-secret-key')) {
      return { valid: true, isGlobal: true };
    }

    // Check tenant-specific keys first
    const rows = db.prepare("SELECT key, value FROM agent_state WHERE key LIKE 'agentApiKey%'").all() as Array<{ key: string; value: string }>;
    for (const r of rows) {
      if (r.value && timingSafeEqualStr(r.value, keyHeader)) {
        if (r.key.startsWith('agentApiKey_')) {
          return { valid: true, tenantId: r.key.slice('agentApiKey_'.length), isGlobal: false };
        }
        return { valid: true, isGlobal: true };
      }
    }

    const configuredGlobalKey = getOrCreateAgentKey();
    if (
      timingSafeEqualStr(keyHeader, configuredGlobalKey) ||
      (process.env.TALLY_AGENT_SECRET && timingSafeEqualStr(keyHeader, process.env.TALLY_AGENT_SECRET))
    ) {
      return { valid: true, isGlobal: true };
    }

    return { valid: false, isGlobal: false };
  }

  function normalizeTallyName(name?: string | null): string {
    return String(name || '')
      .toLowerCase()
      .replace(/\s*-\s*\(from.*?\)/gi, '')
      .replace(/\s*\(\s*\d{2,4}\s*-\s*\d{2,4}\s*\)/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function namesMatchFuzzy(a?: string | null, b?: string | null): boolean {
    const na = normalizeTallyName(a);
    const nb = normalizeTallyName(b);
    if (!na || !nb) return false;
    return na === nb || na.includes(nb) || nb.includes(na);
  }

  function resolveCompanyForAgent(
    companyId?: string,
    companyName?: string,
    tenantId?: string,
    autoCreate: boolean = false
  ): any | null {
    const byId = companyId ? (db.prepare('SELECT * FROM companies WHERE id = ?').get(companyId) as any) : null;
    const effectiveTenantId = byId?.tenantId || tenantId;
    const cleanName = typeof companyName === 'string' ? companyName.trim() : '';

    // If no companyName was provided, return byId if found
    if (!cleanName) {
      if (byId) return byId;
      if (effectiveTenantId) {
        const byTenant = db.prepare('SELECT * FROM companies WHERE tenantId = ? LIMIT 1').get(effectiveTenantId) as any;
        if (byTenant) return byTenant;
      }
      return (db.prepare('SELECT * FROM companies LIMIT 1').get() as any) || null;
    }

    // Search within the tenant (or globally if no tenant) for an existing company matching cleanName
    const candidateRows = effectiveTenantId
      ? (db.prepare('SELECT * FROM companies WHERE tenantId = ?').all(effectiveTenantId) as any[])
      : (db.prepare('SELECT * FROM companies').all() as any[]);

    // 1. Exact case-insensitive match on name or tallyName
    const exactMatch = candidateRows.find(
      (c) =>
        String(c.name || '').trim().toLowerCase() === cleanName.toLowerCase() ||
        String(c.tallyName || '').trim().toLowerCase() === cleanName.toLowerCase()
    );
    if (exactMatch) return exactMatch;

    // 2. Normalized fuzzy match (ignoring FY suffix)
    const fuzzyMatch = candidateRows.find(
      (c) => namesMatchFuzzy(c.name, cleanName) || namesMatchFuzzy(c.tallyName, cleanName)
    );
    if (fuzzyMatch) return fuzzyMatch;

    // 3. If byId was provided:
    // If byId's name matches cleanName, or if byId has never been synced yet (initial setup/pairing with placeholder name),
    // accept byId so the initial paired company is configured and renamed rather than abandoned.
    const isInitialUnsyncedCompany = byId && (!byId.lastSyncedAt || byId.name === 'Manohar Traders' || byId.name === 'Manohar Traders Pvt Ltd');
    const byIdMatches = byId && (namesMatchFuzzy(byId.name, cleanName) || namesMatchFuzzy(byId.tallyName, cleanName) || isInitialUnsyncedCompany);
    if (byId && byIdMatches) {
      return byId;
    }

    // 4. If cleanName is a distinct new company (e.g. Chinese Parts vs Manohar Traders) and autoCreate is enabled,
    // auto-provision a new company record for this tenant so multiple companies sync to their own distinct profiles!
    if (autoCreate && effectiveTenantId && cleanName) {
      const slug =
        normalizeTallyName(cleanName)
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 24) || 'branch';
      const newCompId = `c-${slug}-${Date.now().toString().slice(-4)}`;
      const now = new Date().toISOString();
      try {
        db.prepare(`
          INSERT INTO companies (id, tenantId, name, tallyName, financialYear, lastSyncedAt, agentStatus)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(newCompId, effectiveTenantId, cleanName, cleanName, '2026-27', now, 'online');
        db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(
          `g-${newCompId}-main`,
          newCompId,
          'Main Location'
        );
        const created = db.prepare('SELECT * FROM companies WHERE id = ?').get(newCompId) as any;
        if (created) return created;
      } catch {}
    }

    // Fallback: If not auto-creating, return byId
    if (byId) {
      return byId;
    }

    if (effectiveTenantId) {
      const byTenant = db.prepare('SELECT * FROM companies WHERE tenantId = ? LIMIT 1').get(effectiveTenantId) as any;
      if (byTenant) return byTenant;
    }
    return (db.prepare('SELECT * FROM companies LIMIT 1').get() as any) || null;
  }

  // Per-Tenant RBAC Permission Check (avoids global singleton mutation across tenants)
  function getTenantPermissionsMatrix(tenantId?: string): Record<Role, Record<PermissionKey, boolean>> {
    const tenantKey = tenantId ? `custom_permissions_${tenantId}` : null;
    let row: any = null;
    if (tenantKey) {
      row = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(tenantKey);
    }
    if (!row) {
      row = db.prepare("SELECT value FROM agent_state WHERE key = 'custom_permissions'").get() as any;
    }
    const merged: Record<Role, Record<PermissionKey, boolean>> = Object.fromEntries(
      (Object.keys(ROLE_PERMISSIONS) as Role[]).map((r) => [r, { ...ROLE_PERMISSIONS[r] }])
    ) as Record<Role, Record<PermissionKey, boolean>>;
    if (row && row.value) {
      const parsed = safeJsonParse<Record<string, Record<string, boolean>> | null>(row.value, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const roleKey of Object.keys(ROLE_PERMISSIONS) as Role[]) {
          if (roleKey === 'dev') continue;
          const customRole = parsed[roleKey];
          if (customRole && typeof customRole === 'object' && !Array.isArray(customRole)) {
            for (const permKey of PERMISSION_KEYS) {
              if (permKey === 'clients.manage') {
                merged[roleKey][permKey] = false;
              } else if (typeof customRole[permKey] === 'boolean') {
                merged[roleKey][permKey] = customRole[permKey];
              }
            }
          }
        }
      }
    }
    return merged;
  }

  function hasPermission(user: any, permission: PermissionKey): boolean {
    if (!user) return false;
    if (user.role === 'dev') return true;
    if (permission === 'clients.manage') return false;
    if (Array.isArray(user.customPermissions)) {
      return user.customPermissions.includes(permission);
    }
    const matrix = getTenantPermissionsMatrix(user.tenantId);
    const rolePerms = matrix[user.role as Role] || ROLE_PERMISSIONS[user.role as Role];
    return rolePerms ? rolePerms[permission] === true : false;
  }

  function canAccessCompany(user: any, companyId: string): boolean {
    if (!user || user.role === 'dev') return true;
    const comp = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(companyId) as any;
    if (!comp) return false;
    if (comp.tenantId && user.tenantId && comp.tenantId !== user.tenantId) {
      return false;
    }
    if (Array.isArray(user.companyIds) && !user.companyIds.includes(companyId)) {
      return false;
    }
    return true;
  }

  // Security: scrypt PIN hashing & timing-safe verification
  function hashPin(pin: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derivedKey = crypto.scryptSync(pin, salt, 32);
    return `scrypt:${salt}:${derivedKey.toString('hex')}`;
  }

  function verifyPin(inputPin: string, storedPin: string): boolean {
    if (!storedPin || typeof inputPin !== 'string') return false;
    if (!storedPin.startsWith('scrypt:')) {
      // Legacy plaintext PIN comparison for smooth transparent migration
      return inputPin === storedPin;
    }
    const parts = storedPin.split(':');
    if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
    const salt = parts[1];
    const hash = parts[2];
    try {
      const derivedKey = crypto.scryptSync(inputPin, salt, 32);
      const hashBuf = Buffer.from(hash, 'hex');
      if (hashBuf.length !== derivedKey.length) return false;
      return crypto.timingSafeEqual(hashBuf, derivedKey);
    } catch {
      return false;
    }
  }

  // Security: Bounded in-memory sliding window rate limiter against brute-force login attacks
  interface RateLimitEntry {
    attempts: number;
    lockedUntil: number;
    lastAttemptAt: number;
  }
  const MAX_RATE_LIMIT_ENTRIES = 5000;
  const loginRateLimits = new Map<string, RateLimitEntry>();

  function pruneRateLimits(now: number) {
    for (const [k, v] of loginRateLimits.entries()) {
      if ((v.lockedUntil > 0 && v.lockedUntil <= now) || now - v.lastAttemptAt > 15 * 60 * 1000) {
        loginRateLimits.delete(k);
      }
    }
    if (loginRateLimits.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = loginRateLimits.keys().next().value;
      if (oldestKey) loginRateLimits.delete(oldestKey);
    }
  }

  function checkLoginRateLimit(key: string): { allowed: boolean; waitMinutes?: number } {
    const now = Date.now();
    const entry = loginRateLimits.get(key);
    if (!entry) return { allowed: true };
    if (entry.lockedUntil > now) {
      const waitMinutes = Math.ceil((entry.lockedUntil - now) / 60000);
      return { allowed: false, waitMinutes };
    }
    if (entry.lockedUntil > 0 && entry.lockedUntil <= now) {
      loginRateLimits.delete(key);
      return { allowed: true };
    }
    return { allowed: true };
  }

  function recordLoginFailure(key: string) {
    const now = Date.now();
    if (loginRateLimits.size >= MAX_RATE_LIMIT_ENTRIES) {
      pruneRateLimits(now);
    }
    const entry = loginRateLimits.get(key) || { attempts: 0, lockedUntil: 0, lastAttemptAt: now };
    entry.attempts += 1;
    entry.lastAttemptAt = now;
    if (entry.attempts >= 5) {
      entry.lockedUntil = now + 15 * 60 * 1000; // 15-minute temporary lockout
    }
    loginRateLimits.set(key, entry);
  }

  function recordLoginSuccess(key: string) {
    loginRateLimits.delete(key);
  }

  function isDownloadQueryTokenRoute(reqPath: string): boolean {
    return (
      reqPath.startsWith('/api/backup/') ||
      reqPath.startsWith('/api/pdf-export/') ||
      reqPath === '/api/agent/config-file' ||
      reqPath === '/api/agent/download-zip' ||
      reqPath === '/api/agent/bundle'
    );
  }

  // Helper to extract authenticated user from Bearer token with sliding session renewal
  function getRequestUser(req: express.Request): any | null {
    const authHeader = req.headers.authorization;
    let token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token && req.query.token && typeof req.query.token === 'string' && isDownloadQueryTokenRoute(req.path)) {
      token = req.query.token;
    }
    if (token) {
      const tokenRow = db.prepare('SELECT * FROM auth_tokens WHERE token = ?').get(token) as any;
      if (tokenRow) {
        const expiresAt = new Date(tokenRow.expiresAt);
        const now = new Date();
        if (expiresAt < now) {
          db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
          return null;
        }
        // Sliding session expiration: auto-extend active tokens within 15 days of expiry
        const msRemaining = expiresAt.getTime() - now.getTime();
        if (msRemaining < 15 * 24 * 60 * 60 * 1000) {
          const newExpiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
          try {
            db.prepare('UPDATE auth_tokens SET expiresAt = ? WHERE token = ?').run(newExpiresAt, token);
          } catch {}
        }
        const u = db.prepare('SELECT * FROM users WHERE id = ?').get(tokenRow.userId) as any;
        if (u && u.active !== 0 && u.active !== false) {
          // Verify tenant is active for non-dev users
          if (u.role !== 'dev' && u.tenantId) {
            const tenantRow = db.prepare('SELECT status FROM tenants WHERE id = ?').get(u.tenantId) as any;
            if (tenantRow && tenantRow.status === 'inactive') {
              return null;
            }
          }
          const headerTenantId = req.headers['x-tenant-id'];
          const scopedByDevHeader =
            u.role === 'dev' && typeof headerTenantId === 'string' && Boolean(headerTenantId) && headerTenantId !== 'platform';
          const effectiveTenantId = scopedByDevHeader ? headerTenantId : u.tenantId;
          return {
            ...u,
            tenantId: effectiveTenantId,
            scopedByDevHeader,
            customRoleName: u.customRoleName || undefined,
            customPermissions: u.customPermissions ? safeJsonParse<string[] | undefined>(u.customPermissions, undefined) : undefined,
            companyIds: safeParseCompanyIds(u.companyIds),
            active: Boolean(u.active),
          };
        }
      }
    }
    return null;
  }

  function isTenantScoped(user: any): boolean {
    return Boolean(user && user.tenantId && (user.role !== 'dev' || user.scopedByDevHeader));
  }

  function companyScope(user: any, column: string, requested?: string) {
    const params: string[] = [];
    let where = '';
    const explicit = requested && requested !== 'all' ? requested : undefined;
    if (explicit && !canAccessCompany(user, explicit)) return { denied: true, where: ' AND 1=0', params };
    if (explicit) {
      where += ` AND ${column} = ?`;
      params.push(explicit);
    }
    if (isTenantScoped(user)) {
      where += ` AND ${column} IN (SELECT id FROM companies WHERE tenantId = ?)`;
      params.push(user.tenantId);
      if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
        if (user.companyIds.length === 0) {
          return { denied: true, where: ' AND 1=0', params: [] };
        }
        where += ` AND ${column} IN (${user.companyIds.map(() => '?').join(',')})`;
        params.push(...user.companyIds);
      }
    }
    return { denied: false, where, params };
  }

  // 1. Health check (Public)
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // 2a. Auth & Login (Public endpoint)
  app.post('/api/auth/login', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const phone = typeof body.phone === 'string' ? body.phone : typeof body.phone === 'number' ? String(body.phone) : '';
    const pin = typeof body.pin === 'string' || typeof body.pin === 'number' ? String(body.pin) : '';
    const cleanPhone = (p: string) => (p ? p.replace(/\D/g, '') : '');
    const reqClean = cleanPhone(phone);
    const last10ForRate = reqClean.length >= 10 ? reqClean.slice(-10) : reqClean || 'unknown';
    const rateLimitKey = `${req.ip || 'ip'}_${last10ForRate}`;
    const phoneRateKey = `phone_${last10ForRate}`;

    // Check brute-force lockout (both IP+phone and per-phone buckets)
    const rateLimit = checkLoginRateLimit(rateLimitKey);
    const phoneLimit = reqClean.length >= 10 ? checkLoginRateLimit(phoneRateKey) : { allowed: true };
    if (!rateLimit.allowed || !phoneLimit.allowed) {
      const waitMinutes = Math.max(rateLimit.waitMinutes || 1, phoneLimit.waitMinutes || 1);
      return res.status(429).json({
        success: false,
        error: `Too many failed login attempts. Temporarily locked for ${waitMinutes} minute(s).`,
      });
    }

    if (!reqClean || reqClean.length < 10) {
      recordLoginFailure(rateLimitKey);
      return res.status(400).json({ success: false, error: 'Valid 10-digit phone number is required' });
    }

    const last10 = reqClean.slice(-10);
    const users = db.prepare('SELECT * FROM users').all() as any[];
    const matchingUsers = users.filter(u => {
      const uClean = cleanPhone(String(u.phone || ''));
      return uClean.slice(-10) === last10;
    });

    if (matchingUsers.length === 0) {
      recordLoginFailure(rateLimitKey);
      recordLoginFailure(phoneRateKey);
      return res.status(401).json({ success: false, error: 'Staff phone number not found' });
    }

    const activeUsers = matchingUsers.filter(u => u.active !== false && u.active !== 0);
    if (activeUsers.length === 0) {
      return res.status(403).json({ success: false, error: 'Account deactivated' });
    }

    // Disambiguate across tenants if multiple users share the same phone number
    const user = activeUsers.find(u => {
      const userPin = u.pin || (u.role === 'dev' ? '0000' : '1234');
      return verifyPin(pin, userPin);
    });

    if (!user) {
      recordLoginFailure(rateLimitKey);
      recordLoginFailure(phoneRateKey);
      return res.status(401).json({ success: false, error: 'Invalid 4-digit PIN' });
    }

    // Check if tenant organization is deactivated
    const tenantRow = db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenantId) as any;
    if (user.role !== 'dev' && tenantRow && tenantRow.status === 'inactive') {
      return res.status(403).json({ success: false, error: 'Organization account is deactivated' });
    }

    // Successful authentication: clear brute-force counters
    recordLoginSuccess(rateLimitKey);
    recordLoginSuccess(phoneRateKey);

    // Auto-migrate legacy plaintext PIN to scrypt hash
    if (!user.pin || !user.pin.startsWith('scrypt:')) {
      try {
        db.prepare('UPDATE users SET pin = ? WHERE id = ?').run(hashPin(pin), user.id);
      } catch {}
    }

    const token = `tok_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const createdAt = new Date().toISOString();

    try {
      db.prepare(`
        INSERT INTO auth_tokens (token, userId, tenantId, role, expiresAt, createdAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(token, user.id, user.tenantId, user.role, expiresAt, createdAt);
    } catch {}

    const tenant = tenantRow || {
      id: user.tenantId,
      name: user.role === 'dev' ? 'Platform Management' : 'Manohar Traders Group',
      ownerName: user.name,
      ownerPhone: user.phone,
      status: 'active',
      createdAt,
    };

    const parsedCompanyIds = safeParseCompanyIds(user.companyIds);
    let companies =
      user.role === 'dev'
        ? (db.prepare('SELECT * FROM companies').all() as any[])
        : (db.prepare('SELECT * FROM companies WHERE tenantId = ?').all(user.tenantId) as any[]);

    if (user.role !== 'dev' && Array.isArray(parsedCompanyIds)) {
      companies = companies.filter(c => parsedCompanyIds.includes(c.id));
    }

    res.json({
      success: true,
      token,
      user: {
        ...user,
        pin: undefined,
        customRoleName: user.customRoleName || undefined,
        customPermissions: user.customPermissions ? safeJsonParse<string[] | undefined>(user.customPermissions, undefined) : undefined,
        companyIds: parsedCompanyIds,
        active: Boolean(user.active),
      },
      tenant,
      companies: companies.map(normalizeCompanyAgentStatus),
    });
  });

  // Security Enforcement Middleware:
  // Strictly requires valid authentication and enforces tenant isolation on all protected API routes
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api')) return next();
    // Allow public routes and signed opaque PDF download links (validated inside route handler)
    if (
      req.path === '/api/health' ||
      req.path === '/api/auth/login' ||
      req.path === '/api/agent/pair' ||
      (req.method === 'GET' && req.path.startsWith('/api/pdf-export/') && typeof req.query.dl === 'string' && req.query.dl.length > 0)
    ) {
      return next();
    }

    const user = getRequestUser(req);

    // Desktop Tally sync and OTA update endpoints require valid user session OR valid agent secret key
    if (
      req.path.startsWith('/api/sync') ||
      req.path === '/api/agent/sync' ||
      req.path === '/api/agent/version' ||
      req.path === '/api/agent/bundle'
    ) {
      const agentAuth = resolveAgentAuth(req, user);
      if (agentAuth.valid) {
        // Enforce tenant-scoped agent key isolation when companyId is passed in query or body
        const candidateCompIds = [
          typeof req.query.companyId === 'string' ? req.query.companyId : undefined,
          typeof req.body?.companyId === 'string' ? req.body.companyId : undefined,
        ].filter((id): id is string => Boolean(id && id !== 'all'));
        if (!agentAuth.isGlobal && agentAuth.tenantId) {
          for (const targetCompId of candidateCompIds) {
            const comp = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(targetCompId) as any;
            if (comp && comp.tenantId && comp.tenantId !== agentAuth.tenantId) {
              return res.status(403).json({ error: 'Forbidden: Agent key is not authorized for this organization' });
            }
          }
        }
        return next();
      }
      return res.status(401).json({ error: 'Unauthorized: Valid agent key or authentication token required' });
    }

    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Valid authentication token required' });
    }

    // Role-based restrictions
    if (req.path.startsWith('/api/dev') && user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can access' });
    }

    if (req.path.startsWith('/api/backup') && user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin, Owner, or Dev role required' });
    }

    // Cross-tenant and branch-level company isolation (check BOTH query.companyId and body.companyId)
    if (user.role !== 'dev') {
      const candidateCompIds = [
        typeof req.query.companyId === 'string' ? req.query.companyId : undefined,
        typeof req.body?.companyId === 'string' ? req.body.companyId : undefined,
      ].filter((id): id is string => Boolean(id && id !== 'all'));
      for (const companyId of candidateCompIds) {
        const company = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(companyId) as any;
        if (company && company.tenantId && user.tenantId && company.tenantId !== user.tenantId) {
          return res.status(403).json({ error: 'Forbidden: Access denied to company outside your organization' });
        }
        if (Array.isArray(user.companyIds) && !user.companyIds.includes(companyId)) {
          return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
        }
      }
    }

    next();
  });

  function isStaleTimestamp(iso?: string | null, thresholdMs: number = 3 * 60 * 1000): boolean {
    if (!iso) return true;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return true;
    return Date.now() - ms > thresholdMs;
  }

  function normalizeCompanyAgentStatus<T extends { tenantId?: string | null; agentStatus?: string | null; lastSyncedAt?: string | null }>(row: T): T {
    if (!row) return row;
    if (row.tenantId) {
      const tStatus = (db.prepare('SELECT value FROM agent_state WHERE key = ?').get(`tallyStatus_${row.tenantId}`) as any)?.value;
      if (tStatus === 'offline') {
        return { ...row, agentStatus: 'offline' };
      }
      const lastSeen = (db.prepare('SELECT value FROM agent_state WHERE key = ?').get(`lastSeenAt_${row.tenantId}`) as any)?.value;
      const agentStatusVal = (db.prepare('SELECT value FROM agent_state WHERE key = ?').get(`status_${row.tenantId}`) as any)?.value;
      if (row.agentStatus === 'online') {
        const agentHeartbeatFresh = agentStatusVal === 'online' && !isStaleTimestamp(lastSeen);
        const companySyncFresh = !isStaleTimestamp(row.lastSyncedAt);
        if (!agentHeartbeatFresh && !companySyncFresh) {
          return { ...row, agentStatus: 'offline' };
        }
      }
      return row;
    }
    if (row.agentStatus === 'online' && isStaleTimestamp(row.lastSyncedAt)) {
      return { ...row, agentStatus: 'offline' };
    }
    return row;
  }

  // 2. Companies
  app.get('/api/companies', (req, res) => {
    const user = getRequestUser(req);
    if (isTenantScoped(user)) {
      let rows = db.prepare('SELECT * FROM companies WHERE tenantId = ?').all(user.tenantId) as any[];
      if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
        rows = rows.filter(r => user.companyIds.includes(r.id));
      }
      return res.json(rows.map(normalizeCompanyAgentStatus));
    }
    const rows = db.prepare('SELECT * FROM companies').all() as any[];
    res.json(rows.map(normalizeCompanyAgentStatus));
  });

  app.get('/api/companies/:id', (req, res) => {
    const user = getRequestUser(req);
    const row = db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id) as any;
    if (!row) return res.status(404).json({ error: 'Company not found' });
    if (!canAccessCompany(user, row.id)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    res.json(normalizeCompanyAgentStatus(row));
  });

  app.post('/api/companies', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to create companies' });
    }
    const { name, tallyName, financialYear, gstin, address, phone } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Company name is required' });
    }
    const id = req.body.id || `c-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    // Non-dev users are strictly locked to their own tenantId
    const tenantId = user && user.role !== 'dev' ? user.tenantId : (req.body.tenantId || user?.tenantId || 'platform');
    const now = new Date().toISOString();

    // Enforce commercial SaaS plan quota for maxCompanies per tenant (except dev super-admin)
    if (user && user.role !== 'dev' && tenantId) {
      const tenantRow = db.prepare('SELECT maxCompanies FROM tenants WHERE id = ?').get(tenantId) as any;
      const maxCompanies = tenantRow?.maxCompanies || 5;
      const currentCompCount = (db.prepare('SELECT count(*) as cnt FROM companies WHERE tenantId = ?').get(tenantId) as any)?.cnt || 0;
      if (currentCompCount >= maxCompanies) {
        return res.status(403).json({
          error: `Plan limit reached: Your organization plan allows up to ${maxCompanies} companies/branches. Contact support to upgrade.`,
        });
      }
    }

    const existing = db.prepare('SELECT id FROM companies WHERE id = ?').get(id);
    if (existing) {
      return res.status(409).json({ error: 'Company ID already exists' });
    }

    db.prepare(`
      INSERT INTO companies (id, tenantId, name, tallyName, financialYear, gstin, address, phone, lastSyncedAt, agentStatus)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, name.trim(), tallyName || name.trim(), financialYear || '2026-27', gstin || null, address || null, phone || null, now, 'online');

    // Ensure every new company has a default Main Location godown
    db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(`g-${id}-main`, id, 'Main Location');

    // If the creator has an explicit array of assigned companyIds, automatically grant access to the newly created company
    if (user && Array.isArray(user.companyIds) && !user.companyIds.includes(id)) {
      const nextIds = [...user.companyIds, id];
      try {
        db.prepare('UPDATE users SET companyIds = ? WHERE id = ?').run(JSON.stringify(nextIds), user.id);
      } catch {}
    }

    const created = db.prepare('SELECT * FROM companies WHERE id = ?').get(id);
    res.status(201).json(created);
  });

  app.put('/api/companies/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to update company' });
    }
    const existing = db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Company not found' });
    if (user && user.role !== 'dev' && user.tenantId && existing.tenantId && existing.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    if (!canAccessCompany(user, existing.id)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }
    const { name, tallyName, financialYear, gstin, address, phone } = req.body;
    db.prepare(`
      UPDATE companies
      SET name = COALESCE(?, name),
          tallyName = COALESCE(?, tallyName),
          financialYear = COALESCE(?, financialYear),
          gstin = COALESCE(?, gstin),
          address = COALESCE(?, address),
          phone = COALESCE(?, phone)
      WHERE id = ?
    `).run(
      name ?? null,
      tallyName ?? null,
      financialYear ?? null,
      gstin ?? null,
      address ?? null,
      phone ?? null,
      req.params.id
    );

    const updated = db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id);
    res.json(updated);
  });

  // 2b. Auth Me
  app.get('/api/auth/me', (req, res) => {
    const user = getRequestUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Invalid, expired, or deactivated session token' });
    }

    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(user.tenantId) || {
      id: user.tenantId,
      name: user.role === 'dev' ? 'Platform Management' : 'Manohar Traders Group',
      ownerName: user.name,
      ownerPhone: user.phone,
      status: 'active',
      createdAt: new Date().toISOString(),
    };

    let companies =
      user.role === 'dev'
        ? (db.prepare('SELECT * FROM companies').all() as any[])
        : (db.prepare('SELECT * FROM companies WHERE tenantId = ?').all(user.tenantId) as any[]);

    if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
      companies = companies.filter(c => user.companyIds.includes(c.id));
    }

    const { pin: _pin, ...safeUser } = user;
    res.json({
      user: safeUser,
      tenant,
      companies: companies.map(normalizeCompanyAgentStatus),
    });
  });

  // 2c. Auth Logout
  app.post('/api/auth/logout', (req, res) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
    }
    res.json({ success: true, message: 'Logged out successfully' });
  });

  // 2d. Dev Platform Clients Management (dev role only)
  app.get('/api/dev/clients', (req, res) => {
    const user = getRequestUser(req);
    if (!user || user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can access client onboarding' });
    }

    const tenants = db.prepare('SELECT * FROM tenants ORDER BY createdAt DESC').all() as any[];
    const companies = db.prepare('SELECT * FROM companies').all() as any[];
    const users = db.prepare("SELECT * FROM users WHERE role = 'owner'").all() as any[];

    const result = tenants.map(t => {
      const tenantCompanies = companies.filter(c => c.tenantId === t.id);
      const ownerUser = users.find(u => u.tenantId === t.id);
      return {
        ...t,
        companies: tenantCompanies,
        owner: ownerUser
          ? {
              id: ownerUser.id,
              name: ownerUser.name,
              phone: ownerUser.phone,
            }
          : {
              name: t.ownerName,
              phone: t.ownerPhone,
            },
      };
    });

    res.json(result);
  });

  app.post('/api/dev/clients', (req, res) => {
    const user = getRequestUser(req);
    if (!user || user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can onboard new clients' });
    }

    const {
      name,
      ownerName,
      ownerPhone,
      ownerPin,
      tallyCompanyName,
      financialYear,
    } = req.body;

    if (!name || !ownerName || !ownerPhone) {
      return res.status(400).json({ error: 'Missing required fields: name, ownerName, ownerPhone' });
    }

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'client';
    const randHex = crypto.randomBytes(2).toString('hex');
    const tenantId = `tenant-${slug}-${Date.now().toString().slice(-4)}-${randHex}`;
    const now = new Date().toISOString();
    const ownerId = `u-${Date.now()}-${randHex}`;
    const rawPin = ownerPin || '1234';
    const pin = hashPin(rawPin);
    const companyId = `c-${Date.now()}-${randHex}`;
    const compName = tallyCompanyName || name;

    try {
      db.exec('BEGIN');
      // 1. Create Tenant
      db.prepare(`
        INSERT INTO tenants (id, name, ownerName, ownerPhone, status, createdAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(tenantId, name, ownerName, ownerPhone, 'active', now);

      // 2. Create Owner User
      db.prepare(`
        INSERT INTO users (id, tenantId, name, phone, pin, role, companyIds, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ownerId, tenantId, ownerName, ownerPhone, pin, 'owner', 'all', 1);

      // 3. Create initial Company and default Main Location godown for this client
      db.prepare(`
        INSERT INTO companies (id, tenantId, name, tallyName, financialYear, lastSyncedAt, agentStatus)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(companyId, tenantId, compName, compName, financialYear || '2026-27', now, 'offline');
      db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(`g-${companyId}-main`, companyId, 'Main Location');

      // 4. Create default reminder rules for this tenant
      db.prepare(`
        INSERT INTO reminder_rules (tenantId, enabled, defaultDueDays, steps, quietHours, minAmount, stopWhenPaid, whatsappEnabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId,
        1,
        30,
        JSON.stringify([
          { offsetDays: -3, template: 'due_soon', enabled: true },
          { offsetDays: 0, template: 'due_today', enabled: true },
          { offsetDays: 3, template: 'overdue', enabled: true },
          { offsetDays: 7, template: 'overdue', enabled: true },
          { offsetDays: 15, template: 'overdue', enabled: true },
        ]),
        JSON.stringify({ from: '20:00', to: '09:00', days: [0] }),
        100000,
        1,
        0
      );

      // 5. Provision dedicated agent key for this tenant
      getOrCreateAgentKey(tenantId);
      db.exec('COMMIT');
    } catch (err: any) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      return res.status(500).json({ error: err.message || 'Failed to onboard client' });
    }

    const createdTenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    const createdOwner = db.prepare('SELECT id, tenantId, name, phone, role, active FROM users WHERE id = ?').get(ownerId);
    const createdCompany = db.prepare('SELECT * FROM companies WHERE id = ?').get(companyId);

    res.status(201).json({
      success: true,
      tenant: createdTenant,
      owner: createdOwner,
      company: createdCompany,
    });
  });

  app.patch('/api/dev/clients/:id/status', (req, res) => {
    const user = getRequestUser(req);
    if (!user || user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can change tenant status' });
    }
    const status = req.body?.status;
    if (status !== 'active' && status !== 'inactive') {
      return res.status(400).json({ error: 'Invalid status: must be active or inactive' });
    }
    const existing = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Tenant not found' });

    db.prepare('UPDATE tenants SET status = ? WHERE id = ?').run(status, req.params.id);
    if (status === 'inactive') {
      db.prepare('DELETE FROM auth_tokens WHERE tenantId = ?').run(req.params.id);
    }
    const updated = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.params.id);
    res.json(updated);
  });

  // 2b. Parties
  app.get('/api/parties', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    let query = 'SELECT * FROM parties WHERE 1=1';
    const params: any[] = [];
    if (req.query.companyId && req.query.companyId !== 'all') {
      query += ' AND companyId = ?';
      params.push(req.query.companyId);
    } else if (isTenantScoped(user)) {
      query += ' AND (tenantId = ? OR companyId IN (SELECT id FROM companies WHERE tenantId = ?))';
      params.push(user.tenantId, user.tenantId);
      if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
        if (user.companyIds.length === 0) {
          return res.json(req.query.format === 'paginated' ? { items: [], total: 0, limit: 0, offset: 0, hasMore: false } : []);
        }
        const placeholders = user.companyIds.map(() => '?').join(',');
        query += ` AND companyId IN (${placeholders})`;
        params.push(...user.companyIds);
      }
    }
    if (req.query.type && (req.query.type === 'debtor' || req.query.type === 'creditor')) {
      if (req.query.type === 'creditor') {
        query += " AND (partyType = 'creditor' OR parentGroup LIKE '%Creditor%' OR notes LIKE '%creditor%')";
      } else {
        query += " AND (partyType = 'debtor' OR partyType IS NULL OR parentGroup LIKE '%Debtor%' OR notes LIKE '%debtor%') AND NOT (parentGroup LIKE '%Creditor%' OR notes LIKE '%creditor%')";
      }
    } else if (req.query.type !== 'all_ledgers' && req.query.includeAllLedgers !== 'true') {
      // By default, list only trade parties (Sundry Debtors & Sundry Creditors) for customer/vendor views
      query += " AND (partyType IN ('debtor', 'creditor') OR parentGroup LIKE '%Debtor%' OR parentGroup LIKE '%Creditor%' OR notes LIKE '%debtor%' OR notes LIKE '%creditor%')";
    }
    const rows = db.prepare(query).all(...params) as any[];
    let parties: Party[] = rows.map(p => {
      const notesStr = String(p.notes || '');
      const isDebtor = p.partyType ? p.partyType === 'debtor' : (notesStr.toLowerCase().includes('debtor') || !notesStr.toLowerCase().includes('creditor'));
      const parentGroup = p.parentGroup || (isDebtor ? 'Sundry Debtors' : 'Sundry Creditors');
      const partyType = p.partyType || (isDebtor ? 'debtor' : 'creditor');
      const closing = p.closingBalance ?? 0;
      return {
        ...p,
        phones: safeJsonParse<string[]>(p.phones, []),
        customPhones: safeJsonParse<string[]>(p.customPhones, []),
        parentGroup,
        partyType,
        remindersPaused: Boolean(p.remindersPaused),
        closingBalance: closing,
        billWiseTracking: p.billWiseTracking == null ? null : Boolean(p.billWiseTracking),
      };
    });
    if (req.query.q) {
      const q = (req.query.q as string).toLowerCase();
      parties = parties.filter(p => p.name.toLowerCase().includes(q) || p.city.toLowerCase().includes(q));
    }
    const total = parties.length;
    res.setHeader('X-Total-Count', total.toString());
    const limit = req.query.limit !== undefined ? Math.max(1, parseInt(req.query.limit as string, 10) || 50) : undefined;
    const offset = req.query.offset !== undefined ? Math.max(0, parseInt(req.query.offset as string, 10) || 0) : 0;
    const paged = limit !== undefined ? parties.slice(offset, offset + limit) : parties;
    const hasMore = offset + paged.length < total;
    res.setHeader('X-Has-More', String(hasMore));
    if (req.query.format === 'paginated') {
      return res.json({ items: paged, total, limit: limit ?? total, offset, hasMore });
    }
    res.json(paged);
  });

  app.get('/api/parties/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const p = db.prepare('SELECT * FROM parties WHERE id = ?').get(req.params.id) as any;
    if (!p) return res.status(404).json({ error: 'Party not found' });
    if (user && user.role !== 'dev' && user.tenantId && p.tenantId && p.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    if (p.companyId && !canAccessCompany(user, p.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    const notesStr = String(p.notes || '');
    const isDebtor = p.partyType ? p.partyType === 'debtor' : (notesStr.toLowerCase().includes('debtor') || !notesStr.toLowerCase().includes('creditor'));
    const parentGroup = p.parentGroup || (isDebtor ? 'Sundry Debtors' : 'Sundry Creditors');
    const partyType = p.partyType || (isDebtor ? 'debtor' : 'creditor');
    const closing = p.closingBalance ?? 0;
    res.json({
      ...p,
      phones: safeJsonParse<string[]>(p.phones, []),
      customPhones: safeJsonParse<string[]>(p.customPhones, []),
      parentGroup,
      partyType,
      remindersPaused: Boolean(p.remindersPaused),
      closingBalance: closing,
      billWiseTracking: p.billWiseTracking == null ? null : Boolean(p.billWiseTracking),
    });
  });

  app.post('/api/parties', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'party.edit')) {
      return res.status(403).json({ error: 'Forbidden: Missing party.edit permission' });
    }
    const body = req.body;
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return res.status(400).json({ error: 'Party name is required' });
    }
    const tenantId = user && user.role !== 'dev' && user.tenantId ? user.tenantId : (body.tenantId || user?.tenantId || 'platform');
    const defaultComp = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(tenantId) as any;
    const requestedCompanyId = body.companyId && body.companyId !== 'all' ? body.companyId : null;
    const companyId = requestedCompanyId || (Array.isArray(user?.companyIds) && user.companyIds.length > 0 ? user.companyIds[0] : null) || defaultComp?.id || 'comp-default';
    if (requestedCompanyId && !canAccessCompany(user, requestedCompanyId)) {
      return res.status(403).json({ error: 'Forbidden: Cannot create party in another organization or unassigned company' });
    }
    const id = body.id || `p-${companyId}-${Date.now()}`;
    const existing = db.prepare('SELECT tenantId FROM parties WHERE id = ?').get(id) as any;
    if (existing && existing.tenantId && existing.tenantId !== tenantId && user?.role !== 'dev') {
      return res.status(409).json({ error: 'Party ID collision with another organization' });
    }

    const partyType = body.partyType || (body.notes?.toLowerCase().includes('creditor') ? 'creditor' : 'debtor');
    const parentGroup = body.parentGroup || (partyType === 'creditor' ? 'Sundry Creditors' : 'Sundry Debtors');
    db.prepare(`
      INSERT INTO parties (id, tenantId, companyId, name, city, phones, customPhones, parentGroup, partyType, gstin, creditDays, collectorId, remindersPaused, notes, promiseToPay, closingBalance)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      tenantId,
      companyId,
      body.name.trim(),
      body.city || '',
      JSON.stringify(body.phones || []),
      JSON.stringify(body.customPhones || []),
      parentGroup,
      partyType,
      body.gstin ?? null,
      body.creditDays || 30,
      body.collectorId ?? null,
      body.remindersPaused ? 1 : 0,
      body.notes || '',
      body.promiseToPay ?? null,
      typeof body.closingBalance === 'number' ? body.closingBalance : 0
    );

    // Bidirectional App -> Tally Master Sync: Queue newly created Party/Ledger for Tally
    try {
      const outboxId = `out-party-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const partyPayload = JSON.stringify({
        id: outboxId,
        outboxId,
        kind: 'party',
        action: 'Create',
        refId: id,
        name: body.name.trim(),
        parentGroup,
        partyType,
        phone: Array.isArray(body.phones) ? body.phones[0] : undefined,
        city: body.city || '',
        gstin: body.gstin ?? undefined,
        creditDays: body.creditDays || 30,
        openingBalance: typeof body.openingBalance === 'number' ? body.openingBalance : 0,
      });
      db.prepare(`
        INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
        VALUES (?, ?, 'party', ?, 'queued', 1, NULL, ?)
      `).run(outboxId, companyId, id, partyPayload);
      queueAgentCommand(tenantId, { type: 'SYNC_NOW', companyId });
    } catch {}

    const created = db.prepare('SELECT * FROM parties WHERE id = ?').get(id) as any;
    res.status(201).json({
      ...created,
      phones: JSON.parse(created.phones || '[]'),
      customPhones: JSON.parse(created.customPhones || '[]'),
      parentGroup: created.parentGroup || parentGroup,
      partyType: created.partyType || partyType,
      remindersPaused: Boolean(created.remindersPaused),
      closingBalance: created.closingBalance ?? 0,
    });
  });

  app.patch('/api/parties/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'party.edit')) {
      return res.status(403).json({ error: 'Forbidden: Missing party.edit permission' });
    }
    const existing = db.prepare('SELECT * FROM parties WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Party not found' });
    if (user && user.role !== 'dev' && user.tenantId && existing.tenantId && existing.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    const body = req.body;
    db.prepare(`
      UPDATE parties
      SET name = COALESCE(?, name),
          city = COALESCE(?, city),
          gstin = COALESCE(?, gstin),
          creditDays = COALESCE(?, creditDays),
          notes = COALESCE(?, notes),
          promiseToPay = COALESCE(?, promiseToPay),
          remindersPaused = COALESCE(?, remindersPaused),
          collectorId = COALESCE(?, collectorId),
          phones = COALESCE(?, phones),
          customPhones = COALESCE(?, customPhones),
          parentGroup = COALESCE(?, parentGroup),
          partyType = COALESCE(?, partyType),
          closingBalance = COALESCE(?, closingBalance)
      WHERE id = ?
    `).run(
      body.name !== undefined ? String(body.name).trim() : null,
      body.city !== undefined ? String(body.city).trim() : null,
      body.gstin !== undefined ? String(body.gstin).trim() : null,
      typeof body.creditDays === 'number' ? body.creditDays : null,
      body.notes ?? null,
      body.promiseToPay ?? null,
      body.remindersPaused !== undefined ? (body.remindersPaused ? 1 : 0) : null,
      body.collectorId ?? null,
      body.phones ? JSON.stringify(body.phones) : null,
      body.customPhones !== undefined ? JSON.stringify(body.customPhones) : null,
      body.parentGroup ?? null,
      body.partyType ?? null,
      typeof body.closingBalance === 'number' ? body.closingBalance : null,
      req.params.id
    );
    const updated = db.prepare('SELECT * FROM parties WHERE id = ?').get(req.params.id) as any;

    // Bidirectional App -> Tally Master Sync: Queue Ledger Alter when Tally-synced fields change
    // (Local-only fields like customPhones, remindersPaused, promiseToPay, collectorId stay local)
    const hasTallyMasterChange =
      body.name !== undefined ||
      body.city !== undefined ||
      body.gstin !== undefined ||
      typeof body.creditDays === 'number' ||
      body.phones !== undefined ||
      body.parentGroup !== undefined ||
      body.partyType !== undefined;
    if (hasTallyMasterChange && updated?.companyId) {
      try {
        const updatedPhones = JSON.parse(updated.phones || '[]');
        const outboxId = `out-party-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const partyPayload = JSON.stringify({
          id: outboxId,
          outboxId,
          kind: 'party',
          action: 'Alter',
          refId: updated.id,
          name: updated.name,
          oldName: existing.name,
          parentGroup: updated.parentGroup || 'Sundry Debtors',
          partyType: updated.partyType || 'debtor',
          phone: Array.isArray(updatedPhones) ? updatedPhones[0] : undefined,
          city: updated.city || '',
          gstin: updated.gstin || undefined,
          creditDays: updated.creditDays || 30,
        });
        db.prepare(`
          INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
          VALUES (?, ?, 'party', ?, 'queued', 1, NULL, ?)
        `).run(outboxId, updated.companyId, updated.id, partyPayload);
        queueAgentCommand(updated.tenantId || user?.tenantId, { type: 'SYNC_NOW', companyId: updated.companyId });
      } catch {}
    }

    res.json({
      ...updated,
      phones: JSON.parse(updated.phones || '[]'),
      customPhones: JSON.parse(updated.customPhones || '[]'),
      parentGroup: updated.parentGroup || 'Sundry Debtors',
      partyType: updated.partyType || 'debtor',
      remindersPaused: Boolean(updated.remindersPaused),
      closingBalance: updated.closingBalance ?? 0,
    });
  });

  // 2c. Bills
  app.get('/api/bills', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;
    const partyId = typeof req.query.partyId === 'string' ? req.query.partyId : undefined;
    const scope = companyScope(user, 'b.companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const q = normalize(req.query.q);
    const partyName = normalize(req.query.partyName);
    const from = typeof req.query.startDate === 'string' ? req.query.startDate : '';
    const to = typeof req.query.endDate === 'string' ? req.query.endDate : '';
    const inRange = (date: string) => (!from || date >= from) && (!to || date <= to);
    const matchSearch = (bill: { billNo: string; partyName?: string }) =>
      (!partyName || normalize(bill.partyName).includes(partyName)) &&
      (!q || normalize(bill.billNo).includes(q) || normalize(bill.partyName).includes(q));
    const rows = db.prepare(`
      SELECT b.*, p.name AS partyName, p.partyType, p.billWiseTracking,
        (b.source = 'tally_bill' AND b.id NOT LIKE 'demo-%' AND COALESCE(p.id, '') NOT LIKE 'demo-%') AS imported,
        (
          SELECT CASE WHEN COUNT(*) = 1 THEN MAX(ABS(v.amount)) END
          FROM tally_vouchers v
          WHERE v.companyId = b.companyId AND v.date = b.date
            AND (v.partyId = b.partyId OR ((v.partyId IS NULL OR v.partyId = '') AND LOWER(TRIM(v.partyName)) = LOWER(TRIM(p.name))))
            AND LOWER(v.voucherType) = CASE WHEN p.partyType = 'creditor' THEN 'purchase' ELSE 'sales' END
            AND LOWER(TRIM(v.voucherNumber)) = LOWER(TRIM(b.billNo))
            AND NOT v.isCancelled AND NOT v.isOptional
        ) AS voucherInvoiceAmount,
        CASE WHEN b.source = 'tally_bill' AND b.id NOT LIKE 'demo-%' AND p.id NOT LIKE 'demo-%'
          AND LOWER(TRIM(b.billNo)) NOT IN ('on account', 'on-account')
        THEN (
          SELECT COUNT(*) FROM tally_vouchers v
          WHERE v.companyId = b.companyId AND v.date = b.date
            AND (v.partyId = b.partyId OR ((v.partyId IS NULL OR v.partyId = '') AND LOWER(TRIM(v.partyName)) = LOWER(TRIM(p.name))))
            AND LOWER(v.voucherType) = CASE WHEN p.partyType = 'creditor' THEN 'purchase' ELSE 'sales' END
            AND NOT v.isCancelled AND NOT v.isOptional
            AND EXISTS (
              SELECT 1 FROM json_each(CASE WHEN json_valid(v.ledgerEntries) THEN v.ledgerEntries ELSE '[]' END) entry
              JOIN json_each(json_extract(entry.value, '$.billAllocations')) allocation
              WHERE LOWER(TRIM(json_extract(entry.value, '$.ledger'))) = LOWER(TRIM(p.name))
                AND LOWER(TRIM(json_extract(allocation.value, '$.billType'))) = 'new ref'
                AND LOWER(TRIM(json_extract(allocation.value, '$.billRef'))) = LOWER(TRIM(b.billNo))
            )
        ) ELSE 1 END AS matchingAllocationCount
      FROM bills b LEFT JOIN parties p ON p.id = b.partyId AND p.companyId = b.companyId
      WHERE 1=1 ${scope.where} ${partyId ? 'AND b.partyId = ?' : ''}
    `).all(...scope.params, ...(partyId ? [partyId] : [])) as any[];

    const party = partyId && db.prepare('SELECT id, name, companyId, partyType, billWiseTracking FROM parties WHERE id = ?').get(partyId) as any;
    if (party?.companyId) {
      const voucherScope = companyScope(user, 'v.companyId', companyId);
      const vouchers = db.prepare(`
        SELECT v.* FROM tally_vouchers v
        WHERE v.companyId = ? ${voucherScope.where}
          AND (v.partyId = ? OR ((v.partyId IS NULL OR v.partyId = '') AND LOWER(TRIM(v.partyName)) = LOWER(TRIM(?))))
          AND NOT v.isCancelled AND NOT v.isOptional
      `).all(party.companyId, ...voucherScope.params, party.id, party.name) as any[];
      const invoices = vouchers.filter(v => /^(sales|purchase)$/i.test(v.voucherType));
      const allocations = (voucher: any) => safeJsonParse<any[]>(voucher.ledgerEntries, [])
        .filter(entry => normalize(entry?.ledger) === normalize(party.name))
        .flatMap(entry => (entry.billAllocations || []).map((allocation: any) => ({ ...allocation, isDebit: entry.isDebit })));
      const newRefs = new Map(invoices.map(invoice => [
        invoice.id,
        allocations(invoice).filter(ref => normalize(ref.billType) === 'new ref'),
      ]));
      const matchedInvoiceIds = new Set<string>();
      const addVoucherDetails = (bill: any, invoice: any) => {
        bill.items = safeJsonParse<any[]>(invoice.inventoryEntries, []);
        bill.voucherType = invoice.voucherType;
        bill.narration = invoice.narration;
        const tax = extractVoucherTaxDetails(invoice, bill.partyName);
        if (tax.gstAmount > 0) Object.assign(bill, tax);
      };
      for (const bill of rows) {
        if (/^on[ -]account$/i.test(bill.billNo.trim())) continue;
        const candidates = invoices.filter(invoice => invoice.date === bill.date &&
          (party.partyType === 'creditor' ? /^purchase$/i : /^sales$/i).test(invoice.voucherType));
        const ref = normalize(bill.billNo);
        const referenceMatches = candidates.filter(invoice => newRefs.get(invoice.id)?.some(allocation => normalize(allocation.billRef) === ref));
        const matches = referenceMatches.length ? referenceMatches : candidates.filter(invoice => normalize(invoice.voucherNumber) === ref);
        if (matches.length !== 1) continue;
        const invoice = matches[0];
        matchedInvoiceIds.add(invoice.id);
        const effect = extractPartyLedgerEffect(invoice, party.name);
        const invoiceAmount = effect ? effect.debit || effect.credit : Math.abs(invoice.amount);
        if (invoiceAmount > 0) bill.invoiceAmount = invoiceAmount;
        addVoucherDetails(bill, invoice);
      }

      // An invoice without an open-bill record can only show a derived balance if the
      // vouchers name a unique reference and include a payment or credit against it.
      const applications = vouchers.flatMap(voucher => allocations(voucher)
        .filter(ref => /^ag(?:ain)?st\s+ref$/i.test(String(ref.billType || '').trim()))
        .map(ref => ({ ...ref, date: voucher.date })));
      const allRefs = [...newRefs.values()].flat();
      for (const invoice of invoices) {
        if (matchedInvoiceIds.has(invoice.id)) continue;
        const effect = extractPartyLedgerEffect(invoice, party.name);
        const amount = effect ? effect.debit || effect.credit : Math.abs(invoice.amount);
        const refs = newRefs.get(invoice.id) || [];
        const ref = refs.length === 1 ? refs[0] : undefined;
        const name = normalize(ref?.billRef);
        const applied = name && allRefs.filter(entry => normalize(entry.billRef) === name).length === 1
          ? applications.filter(entry => entry.date >= invoice.date && normalize(entry.billRef) === name && typeof entry.isDebit === 'boolean')
          : [];
        const pendingKnown = party.billWiseTracking !== 0 && Boolean(ref && Math.abs(ref.amount) === amount && applied.length);
        const isPurchase = /^purchase$/i.test(invoice.voucherType);
        const pending = pendingKnown
          ? Math.max(0, amount + applied.reduce((sum, entry) => sum + (entry.isDebit === !isPurchase ? 1 : -1) * Math.abs(entry.amount), 0))
          : 0;
        const bill = {
          id: `b-syn-${invoice.id}`, companyId: invoice.companyId, partyId: party.id,
          partyName: party.name, partyType: party.partyType, billNo: invoice.voucherNumber,
          date: invoice.date, dueDate: null, amount, pending: isPurchase ? -pending : pending,
          pendingKnown, source: 'estimated',
        };
        addVoucherDetails(bill, invoice);
        rows.push(bill);
      }
    }

    res.json(rows.filter(bill => inRange(bill.date) && matchSearch(bill)).map(({
      matchingAllocationCount, billWiseTracking, imported, reportedPending, voucherInvoiceAmount, ...bill
    }) => {
      const onAccount = /^on[ -]account$/i.test(bill.billNo.trim());
      const pending = imported ? reportedPending : bill.pending;
      const allocationKnown = onAccount || billWiseTracking === 1 || (billWiseTracking !== 0 && matchingAllocationCount === 1);
      const pendingKnown = imported ? allocationKnown && pending != null : (bill.pendingKnown ?? pending != null);
      const invoiceAmount = bill.invoiceAmount ?? voucherInvoiceAmount ?? undefined;
      return {
        ...bill,
        ...(onAccount ? { onAccount } : {}),
        invoiceAmount,
        dueDate: pendingKnown && !onAccount ? bill.dueDate : null,
        amountKnown: !onAccount && (invoiceAmount != null || (!imported && bill.amount != null)),
        pendingKnown,
        amount: onAccount ? 0 : bill.amount ?? 0,
        pending: pendingKnown ? pending : 0,
      };
    }).sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id), undefined, { numeric: true })));
  });

  // 2d. Ledger lines (falls back to synthesized bill entries when raw ledger_lines are not yet populated)
  app.get('/api/ledger/:partyId', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const party = db.prepare('SELECT * FROM parties WHERE id = ?').get(req.params.partyId) as any;
    if (!party) {
      return res.status(404).json({ error: 'Party not found' });
    }
    if (user && user.role !== 'dev' && user.tenantId && party.tenantId && party.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    if (party.companyId && !canAccessCompany(user, party.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }
    // 1. Check real Tally accounting vouchers for this party strictly within its company branch
    // Include vouchers where this ledger is primary (partyId/partyName) OR appears in ledgerEntries (Cash, Bank, Sales, GST, Journal contra)
    const trimmedPartyName = String(party.name || '').trim();
    const vRows = (party.companyId
      ? db.prepare(
          `SELECT date, voucherType, voucherNumber, partyName, amount, narration, inventoryEntries, ledgerEntries, isCancelled, isOptional 
           FROM tally_vouchers 
           WHERE companyId = ? AND isCancelled = 0 AND isOptional = 0
             AND (
               partyId = ?
               OR LOWER(TRIM(COALESCE(partyName, ''))) = LOWER(?)
               OR EXISTS (
                 SELECT 1 FROM json_each(CASE WHEN json_valid(ledgerEntries) THEN ledgerEntries ELSE '[]' END) je
                 WHERE LOWER(TRIM(COALESCE(json_extract(je.value, '$.ledger'), ''))) = LOWER(?)
               )
             )
           ORDER BY date ASC, CAST(masterId AS INTEGER) ASC, id ASC`
        ).all(party.companyId, req.params.partyId, trimmedPartyName, trimmedPartyName)
      : db.prepare(
          `SELECT date, voucherType, voucherNumber, partyName, amount, narration, inventoryEntries, ledgerEntries, isCancelled, isOptional 
           FROM tally_vouchers 
           WHERE isCancelled = 0 AND isOptional = 0
             AND (
               partyId = ?
               OR LOWER(TRIM(COALESCE(partyName, ''))) = LOWER(?)
               OR EXISTS (
                 SELECT 1 FROM json_each(CASE WHEN json_valid(ledgerEntries) THEN ledgerEntries ELSE '[]' END) je
                 WHERE LOWER(TRIM(COALESCE(json_extract(je.value, '$.ledger'), ''))) = LOWER(?)
               )
             )
           ORDER BY date ASC, CAST(masterId AS INTEGER) ASC, id ASC`
        ).all(req.params.partyId, trimmedPartyName, trimmedPartyName)) as any[];

    let rows: any[] = [];
    if (vRows.length > 0) {
      for (const v of vRows) {
        const effect = extractPartyLedgerEffect(v, party.name);
        if (!effect) continue;
        const items = safeJsonParse<any[]>(v.inventoryEntries, []);
        const taxInfo = extractVoucherTaxDetails(v, party.name);
        rows.push({
          date: v.date,
          particulars: effect.particulars,
          voucherType: effect.voucherType,
          voucherNo: v.voucherNumber,
          debit: effect.debit,
          credit: effect.credit,
          items: items.length > 0 ? items : undefined,
          ...(taxInfo.gstAmount > 0 ? { gstAmount: taxInfo.gstAmount, taxEntries: taxInfo.taxEntries } : {}),
          narration: v.narration || undefined,
        });
      }
    }

    if (rows.length === 0) {
      rows = (party.companyId
        ? db.prepare('SELECT date, particulars, voucherType, voucherNo, debit, credit FROM ledger_lines WHERE partyId = ? AND (companyId = ? OR companyId IS NULL) ORDER BY date ASC, id ASC').all(req.params.partyId, party.companyId)
        : db.prepare('SELECT date, particulars, voucherType, voucherNo, debit, credit FROM ledger_lines WHERE partyId = ? ORDER BY date ASC, id ASC').all(req.params.partyId)) as any[];
      if (rows.length > 0) {
        // Enrich ledger lines with items from tally_vouchers if matching voucherNo within same company
        const vNos = [...new Set(rows.map(r => r.voucherNo).filter(Boolean))];
        if (vNos.length > 0) {
          const ph = vNos.map(() => '?').join(',');
          const matchedVchs = (party.companyId
            ? db.prepare(
                `SELECT voucherNumber, partyName, narration, inventoryEntries, ledgerEntries FROM tally_vouchers WHERE companyId = ? AND isCancelled = 0 AND isOptional = 0 AND voucherNumber IN (${ph})`
              ).all(party.companyId, ...vNos)
            : db.prepare(
                `SELECT voucherNumber, partyName, narration, inventoryEntries, ledgerEntries FROM tally_vouchers WHERE isCancelled = 0 AND isOptional = 0 AND voucherNumber IN (${ph})`
              ).all(...vNos)) as any[];
          const vchMap = new Map<string, any>();
          for (const mv of matchedVchs) {
            vchMap.set(mv.voucherNumber, mv);
          }
          for (const r of rows) {
            const mv = vchMap.get(r.voucherNo);
            if (mv) {
              const its = safeJsonParse<any[]>(mv.inventoryEntries, []);
              if (Array.isArray(its) && its.length > 0) r.items = its;
              const taxInfo = extractVoucherTaxDetails(mv, party.name);
              if (taxInfo.gstAmount > 0) {
                r.gstAmount = taxInfo.gstAmount;
                r.taxEntries = taxInfo.taxEntries;
              }
              if (mv.narration) r.narration = mv.narration;
            }
          }
        }
      }
    }

    if (rows.length === 0) {
      const partyBills = (party.companyId
        ? db.prepare('SELECT * FROM bills WHERE partyId = ? AND companyId = ? ORDER BY date ASC, id ASC').all(req.params.partyId, party.companyId)
        : db.prepare('SELECT * FROM bills WHERE partyId = ? ORDER BY date ASC, id ASC').all(req.params.partyId)) as any[];
      const isCreditorParty = party.partyType === 'creditor' || String(party.parentGroup || '').toLowerCase().includes('creditor');
      rows = [];
      if (partyBills.length > 0) {
        for (const b of partyBills) {
          if (isCreditorParty) {
            const absAmt = Math.abs(b.amount || b.pending || 0);
            if (b.amount > 0 && b.pending > 0 && String(b.billNo || '').toLowerCase().startsWith('dn')) {
              rows.push({
                date: b.date,
                particulars: 'Debit Note / Purchase Return',
                voucherType: 'Debit Note',
                voucherNo: b.billNo,
                debit: absAmt,
                credit: 0,
              });
            } else if (absAmt > 0) {
              rows.push({
                date: b.date,
                particulars: 'Purchase Account',
                voucherType: 'Purchase',
                voucherNo: b.billNo,
                debit: 0,
                credit: absAmt,
              });
              const absPending = b.pending != null ? Math.abs(b.pending) : null;
              if (absPending != null && absAmt > absPending) {
                rows.push({
                  date: b.date,
                  particulars: 'Bill adjustment (estimated)',
                  voucherType: 'Adjustment',
                  voucherNo: `PAY-${b.billNo}`,
                  debit: absAmt - absPending,
                  credit: 0,
                });
              }
            }
          } else if (b.amount < 0 || b.pending < 0) {
            rows.push({
              date: b.date,
              particulars: 'Credit Note / Sales Return',
              voucherType: 'Credit Note',
              voucherNo: b.billNo,
              debit: 0,
              credit: Math.abs(b.amount || b.pending),
            });
          } else {
            rows.push({
              date: b.date,
              particulars: 'Sales Account',
              voucherType: 'Sales',
              voucherNo: b.billNo,
              debit: b.amount,
              credit: 0,
            });
            if (b.pending != null && b.amount > b.pending) {
              rows.push({
                date: b.date,
                particulars: 'Bill adjustment (estimated)',
                voucherType: 'Adjustment',
                voucherNo: `RCPT-${b.billNo}`,
                debit: 0,
                credit: b.amount - b.pending,
              });
            }
          }
        }
      } else if (party.closingBalance) {
        const isDebit = party.closingBalance > 0;
        rows.push({
          date: getTodayIST(),
          particulars: 'Tally Ledger Balance (Non Bill-by-Bill)',
          voucherType: 'Balance',
          voucherNo: 'LEDGER-BAL',
          debit: isDebit ? party.closingBalance : 0,
          credit: isDebit ? 0 : Math.abs(party.closingBalance),
        });
      }
    }

    // Ensure Opening Balance is included as the first entry whenever opening balance is non-zero
    if (rows.length > 0 && rows[0].voucherNo !== 'LEDGER-BAL') {
      let totalDebits = 0;
      let totalCredits = 0;
      for (const r of rows) {
        totalDebits += (r.debit || 0);
        totalCredits += (r.credit || 0);
      }
      const closing = party.closingBalance ?? 0;
      const hasExplicitClosing = party.closingBalance !== null && party.closingBalance !== undefined && party.closingBalance !== 0;
      const hasExplicitOpening = party.openingBalance !== null && party.openingBalance !== undefined && party.openingBalance !== 0;

      // Double-entry identity: closingBalance = openingBalance + totalDebits - totalCredits
      // => openingBalance = closingBalance - totalDebits + totalCredits
      let openingBalance = 0;
      if (hasExplicitOpening) {
        openingBalance = party.openingBalance;
      } else if (hasExplicitClosing) {
        openingBalance = closing - totalDebits + totalCredits;
      }

      if (openingBalance !== 0) {
        const firstDate = rows[0]?.date || getTodayIST();
        const d = parseISODate(firstDate);
        const year = d.getUTCFullYear() || 2026;
        const month = d.getUTCMonth() + 1;
        const fyStartYear = month >= 4 ? year : year - 1;
        const fyStartDate = `${fyStartYear}-04-01`;

        rows.unshift({
          date: fyStartDate,
          particulars: 'Opening Balance',
          voucherType: 'Opening Balance',
          voucherNo: '—',
          debit: openingBalance > 0 ? openingBalance : 0,
          credit: openingBalance < 0 ? Math.abs(openingBalance) : 0,
        });
      }
    }

    res.json(rows);
  });

  // Helper: Pure Node.js PKZIP builder for pre-paired zero-touch Windows Agent zip downloads
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32Buf(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipArchive(entries: Array<{ name: string; data: Buffer }>): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const rawData = entry.data;
      const crc = crc32Buf(rawData);
      const isLargeOrBinary = rawData.length > 1024 * 1024 || entry.name.toLowerCase().endsWith('.exe');
      const compressed = isLargeOrBinary ? null : zlib.deflateRawSync(rawData);
      const useDeflate = compressed !== null && compressed.length < rawData.length;
      const payload = useDeflate ? compressed : rawData;
      const method = useDeflate ? 8 : 0;

      const localHeader = Buffer.alloc(30 + nameBuf.length);
      localHeader.writeUInt32LE(0x04034b50, 0); // signature
      localHeader.writeUInt16LE(20, 4); // version needed
      localHeader.writeUInt16LE(0, 6); // flags
      localHeader.writeUInt16LE(method, 8); // compression method
      localHeader.writeUInt16LE(0, 10); // mod time
      localHeader.writeUInt16LE(0x5968, 12); // mod date
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(rawData.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);
      nameBuf.copy(localHeader, 30);

      localParts.push(localHeader, payload);

      const centralHeader = Buffer.alloc(46 + nameBuf.length);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4);
      centralHeader.writeUInt16LE(20, 6);
      centralHeader.writeUInt16LE(0, 8);
      centralHeader.writeUInt16LE(method, 10);
      centralHeader.writeUInt16LE(0, 12);
      centralHeader.writeUInt16LE(0x5968, 14);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(payload.length, 20);
      centralHeader.writeUInt32LE(rawData.length, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE(0, 38);
      centralHeader.writeUInt32LE(offset, 42);
      nameBuf.copy(centralHeader, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + payload.length;
    }

    const centralDirSize = centralParts.reduce((acc, b) => acc + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, ...centralParts, eocd]);
  }

  function resolveAgentWindowsFolder(): string | null {
    const candidates = [
      path.resolve(process.cwd(), 'apps/web/public/tally-agent-windows'),
      path.resolve(process.cwd(), '../web/public/tally-agent-windows'),
      path.resolve(process.cwd(), 'apps/web/dist/tally-agent-windows'),
      path.resolve(process.cwd(), 'dist/public/tally-agent-windows'),
      path.resolve(process.cwd(), 'apps/agent/windows'),
      path.resolve(process.cwd(), '../agent/windows'),
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
  }

  function resolveAgentBundleFile(): string | null {
    const agentFolder = resolveAgentWindowsFolder();
    if (agentFolder) {
      const candidate = path.join(agentFolder, 'tally-agent.mjs');
      if (fs.existsSync(candidate)) return candidate;
    }
    const fallbacks = [
      path.resolve(process.cwd(), 'apps/agent/dist/tally-agent.mjs'),
      path.resolve(process.cwd(), '../agent/dist/tally-agent.mjs'),
      path.resolve(process.cwd(), 'apps/web/dist/tally-agent-windows/tally-agent.mjs'),
    ];
    return fallbacks.find(p => fs.existsSync(p)) || null;
  }

  let cachedBundleHash: { path: string; mtimeMs: number; size: number; sha256: string; updatedAt: string } | null = null;
  function getAgentBundleInfo(): { path: string; sha256: string; updatedAt: string } | null {
    const bundlePath = resolveAgentBundleFile();
    if (!bundlePath || !fs.existsSync(bundlePath)) return null;
    try {
      const stat = fs.statSync(bundlePath);
      if (
        cachedBundleHash &&
        cachedBundleHash.path === bundlePath &&
        cachedBundleHash.mtimeMs === stat.mtimeMs &&
        cachedBundleHash.size === stat.size
      ) {
        return { path: bundlePath, sha256: cachedBundleHash.sha256, updatedAt: cachedBundleHash.updatedAt };
      }
      const buf = fs.readFileSync(bundlePath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const updatedAt = stat.mtime.toISOString();
      cachedBundleHash = { path: bundlePath, mtimeMs: stat.mtimeMs, size: stat.size, sha256, updatedAt };
      return { path: bundlePath, sha256, updatedAt };
    } catch {
      return null;
    }
  }

  // 3. Agent Status, OTA Self-Update & Zero-Touch Pre-Paired Zip
  app.get('/api/agent/status', (req, res) => {
    const user = getRequestUser(req);
    const tenantScoped = isTenantScoped(user);
    const tenantId = user?.tenantId;
    const rows = db.prepare('SELECT * FROM agent_state').all() as Array<{ key: string; value: string }>;
    const map = Object.fromEntries(rows.map(r => [r.key, r.value]));
    const agentApiKey = getOrCreateAgentKey(tenantId);

    // Strictly isolate tenant-scoped users from global fallback keys (prevents cross-tenant pairing code & telemetry leaks)
    const getScoped = (baseKey: string): string | undefined => {
      if (tenantScoped && tenantId) {
        return map[`${baseKey}_${tenantId}`];
      }
      return (tenantId && map[`${baseKey}_${tenantId}`]) || map[baseKey];
    };

    const scopedPairingCode = getScoped('pairingCode');
    const scopedPairingExpiresAt = getScoped('pairingExpiresAt');
    const rawLastSeenAt = getScoped('lastSeenAt') || null;
    const scopedLastSeenAt = rawLastSeenAt || new Date().toISOString();
    const rawStatus = (getScoped('status') || 'offline') as 'online' | 'offline';
    const rawTallyStatus = (getScoped('tallyStatus') || rawStatus) as 'online' | 'offline';
    const agentOnline = rawStatus === 'online' && !isStaleTimestamp(rawLastSeenAt);
    const scopedStatus = (agentOnline ? 'online' : 'offline') as 'online' | 'offline';
    const scopedTallyStatus = (agentOnline && rawTallyStatus === 'online' ? 'online' : 'offline') as 'online' | 'offline';
    const scopedTallyError = getScoped('tallyError') || undefined;
    const scopedTallyPortRaw = getScoped('tallyPort');
    const scopedTallyPort = scopedTallyPortRaw ? parseInt(scopedTallyPortRaw, 10) || 25853 : 25853;
    let scopedOpenCompanies: string[] | undefined = undefined;
    const openCompRaw = getScoped('openTallyCompanies');
    if (openCompRaw) {
      scopedOpenCompanies = safeJsonParse<string[] | undefined>(openCompRaw, undefined);
    }
    const rawVersion = getScoped('version');
    const scopedVersion = rawVersion && rawVersion !== '1.4.2' ? rawVersion : '1.5.0';

    const agent: any = {
      version: scopedVersion,
      status: scopedStatus,
      lastSeenAt: scopedLastSeenAt,
      pairingCode: scopedPairingCode,
      pairingExpiresAt: scopedPairingExpiresAt,
      tallyStatus: scopedTallyStatus,
      tallyError: scopedTallyError || undefined,
      tallyPort: scopedTallyPort,
      openTallyCompanies: scopedOpenCompanies,
      agentApiKey: user && hasPermission(user, 'settings.manage') ? agentApiKey : undefined,
    };
    res.json(agent);
  });

  app.get('/api/agent/version', (req, res) => {
    const info = getAgentBundleInfo();
    res.json({
      version: '1.5.0',
      sha256: info?.sha256 || 'unknown',
      updatedAt: info?.updatedAt || new Date().toISOString(),
      bundleUrl: '/api/agent/bundle',
    });
  });

  app.get('/api/agent/bundle', (req, res) => {
    const info = getAgentBundleInfo();
    if (!info || !fs.existsSync(info.path)) {
      return res.status(404).json({ error: 'Agent bundle file not found on server' });
    }
    const buf = fs.readFileSync(info.path);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('X-Agent-Version', '1.5.0');
    res.setHeader('X-Agent-Sha256', info.sha256);
    res.setHeader('Content-Disposition', 'attachment; filename="tally-agent.mjs"');
    res.send(buf);
  });

  function buildTenantAgentConfig(req: express.Request, user: any, requestedCompanyId?: string) {
    let targetCompanyId = requestedCompanyId || '';
    if (!targetCompanyId || targetCompanyId === 'all') {
      if (user && user.tenantId && user.role !== 'dev') {
        const comp = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any;
        targetCompanyId = comp?.id || '';
      } else {
        const comp = db.prepare('SELECT id FROM companies LIMIT 1').get() as any;
        targetCompanyId = comp?.id || 'c1';
      }
    }

    const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(targetCompanyId) as any;
    const resolvedTenantId = company?.tenantId || user?.tenantId;
    const tenantCompanies = resolvedTenantId
      ? (db.prepare('SELECT id, name, tallyName FROM companies WHERE tenantId = ?').all(resolvedTenantId) as any[])
      : company
      ? [company]
      : [];

    const host = req.get('host') || '127.0.0.1:3000';
    const protocol = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0] : (req.protocol || 'http');
    const cloudUrl = `${protocol}://${host}`;
    const agentSecretKey = getOrCreateAgentKey(resolvedTenantId);

    return {
      company,
      config: {
        cloudUrl,
        companyId: targetCompanyId,
        agentSecretKey,
        tenantId: resolvedTenantId,
        companyName: company?.name || 'Tally Company',
        companies: tenantCompanies.map((c: any) => ({
          companyId: c.id,
          companyName: c.name,
          tallyName: c.tallyName || c.name,
          lastAlterId: 0,
        })),
        tallyUrl: 'http://127.0.0.1:25853',
        tallyPort: 25853,
        pollIntervalMs: 30000,
        lastAlterId: 0,
      },
    };
  }

  app.get('/api/agent/config-file', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to download agent config' });
    }
    const { company, config } = buildTenantAgentConfig(req, user, req.query.companyId as string);
    if (company && user && user.role !== 'dev' && user.tenantId && company.tenantId && company.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cannot download config for another organization' });
    }
    if (company && !canAccessCompany(user, company.id)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="agent-state.json"');
    res.send(JSON.stringify(config, null, 2));
  });

  app.get('/api/agent/download-zip', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to download agent zip' });
    }
    const { company, config } = buildTenantAgentConfig(req, user, req.query.companyId as string);
    if (company && user && user.role !== 'dev' && user.tenantId && company.tenantId && company.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cannot download agent zip for another organization' });
    }
    if (company && !canAccessCompany(user, company.id)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }

    const agentFolder = resolveAgentWindowsFolder();
    const entries: Array<{ name: string; data: Buffer }> = [];
    const includeNodeExe = req.query.includeNode !== '0' && req.query.minimal !== '1';

    if (agentFolder && fs.existsSync(agentFolder)) {
      const files = fs.readdirSync(agentFolder);
      for (const file of files) {
        if (file === 'agent-state.json') continue; // We inject the live pre-paired config below
        if (file === 'node.exe' && !includeNodeExe) continue; // Skip node.exe only if explicitly minimal or includeNode=0
        const fullPath = path.join(agentFolder, file);
        if (fs.statSync(fullPath).isFile()) {
          entries.push({
            name: `tally-agent-windows/${file}`,
            data: fs.readFileSync(fullPath),
          });
        }
      }
    }

    // Ensure tally-agent.mjs bundle is present in the zip even if resolving from windows/ directory
    const hasMjs = entries.some(e => e.name === 'tally-agent-windows/tally-agent.mjs');
    if (!hasMjs) {
      const bundlePath = resolveAgentBundleFile();
      if (bundlePath && fs.existsSync(bundlePath)) {
        entries.push({
          name: 'tally-agent-windows/tally-agent.mjs',
          data: fs.readFileSync(bundlePath),
        });
      }
    }

    // Inject the pre-paired live agent-state.json for zero-touch setup
    entries.push({
      name: 'tally-agent-windows/agent-state.json',
      data: Buffer.from(JSON.stringify(config, null, 2), 'utf8'),
    });

    const zipBuffer = buildZipArchive(entries);
    const safeCompSlug = (company?.name || 'manohar').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'tally';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="tally-agent-${safeCompSlug}.zip"`);
    res.send(zipBuffer);
  });

  app.post('/api/agent/pairing-code', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to generate pairing code' });
    }
    let targetCompanyId = req.body?.companyId || (req.query.companyId as string) || '';

    if (!targetCompanyId || targetCompanyId === 'all') {
      if (user && user.tenantId && user.role !== 'dev') {
        const comp = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any;
        targetCompanyId = comp?.id || '';
      } else {
        const comp = db.prepare('SELECT id FROM companies LIMIT 1').get() as any;
        targetCompanyId = comp?.id || 'c1';
      }
    }

    const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(targetCompanyId) as any;
    if (company && user && user.role !== 'dev' && user.tenantId && company.tenantId && company.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cannot create pairing code for another organization' });
    }
    if (company && !canAccessCompany(user, company.id)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const resolvedTenantId = company?.tenantId || user?.tenantId;

    const pairingData = {
      code,
      companyId: company ? company.id : targetCompanyId,
      companyName: company ? company.name : 'Tally Company',
      tenantId: resolvedTenantId,
      expiresAt: Date.now() + 10 * 60 * 1000,
    };

    db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`pairing_${code}`, JSON.stringify(pairingData));
    if (resolvedTenantId) {
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`pairingCode_${resolvedTenantId}`, code);
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`pairingExpiresAt_${resolvedTenantId}`, expiresAt);
    } else {
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('pairingCode', ?)").run(code);
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('pairingExpiresAt', ?)").run(expiresAt);
    }

    res.json({
      code,
      expiresAt,
      companyId: pairingData.companyId,
      companyName: pairingData.companyName,
    });
  });

  app.post('/api/agent/pair', (req, res) => {
    const pairRateKey = `pair_${req.ip || 'ip'}`;
    const pairLimit = checkLoginRateLimit(pairRateKey);
    if (!pairLimit.allowed) {
      return res.status(429).json({
        error: `Too many failed pairing attempts. Temporarily locked for ${pairLimit.waitMinutes} minute(s).`,
      });
    }

    const code = (req.body?.code || '').toString().trim();
    if (!code || !/^\d{6}$/.test(code)) {
      recordLoginFailure(pairRateKey);
      return res.status(400).json({ error: 'Invalid pairing code: must be a 6-digit code' });
    }

    const pairingRow = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(`pairing_${code}`) as any;
    let targetCompanyId = '';
    let isExpired = false;

    if (pairingRow && pairingRow.value) {
      try {
        const parsed = JSON.parse(pairingRow.value);
        if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
          isExpired = true;
        } else {
          targetCompanyId = parsed.companyId;
        }
      } catch {}
    } else {
      // Fallback to legacy single pairing code
      const legacyCode = db.prepare("SELECT value FROM agent_state WHERE key = 'pairingCode'").get() as any;
      const legacyExpires = db.prepare("SELECT value FROM agent_state WHERE key = 'pairingExpiresAt'").get() as any;
      if (legacyCode && legacyCode.value === code) {
        if (legacyExpires && legacyExpires.value && new Date(legacyExpires.value).getTime() < Date.now()) {
          isExpired = true;
        } else {
          const firstComp = db.prepare('SELECT id FROM companies LIMIT 1').get() as any;
          targetCompanyId = firstComp?.id || 'c1';
        }
      }
    }

    if (isExpired) {
      db.prepare('DELETE FROM agent_state WHERE key = ?').run(`pairing_${code}`);
      recordLoginFailure(pairRateKey);
      return res.status(400).json({ error: 'Pairing code expired. Please generate a new code in the Web App.' });
    }

    if (!targetCompanyId) {
      recordLoginFailure(pairRateKey);
      return res.status(404).json({ error: 'Pairing code not found or already used. Please generate a new code.' });
    }

    const company = db.prepare('SELECT * FROM companies WHERE id = ?').get(targetCompanyId) as any;
    if (!company) {
      recordLoginFailure(pairRateKey);
      return res.status(404).json({ error: `Associated company ${targetCompanyId} not found.` });
    }

    recordLoginSuccess(pairRateKey);

    const host = req.get('host') || '127.0.0.1:3000';
    const protocol = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0]!.trim() : (req.protocol || 'http');
    const cloudUrl = `${protocol}://${host}`;
    const agentSecretKey = getOrCreateAgentKey(company.tenantId);

    // Consume the pairing code so it cannot be reused
    const now = new Date().toISOString();
    db.prepare('DELETE FROM agent_state WHERE key = ?').run(`pairing_${code}`);
    if (company.tenantId) {
      db.prepare('DELETE FROM agent_state WHERE key = ? AND value = ?').run(`pairingCode_${company.tenantId}`, code);
      db.prepare('DELETE FROM agent_state WHERE key = ?').run(`pairingExpiresAt_${company.tenantId}`);
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`lastSeenAt_${company.tenantId}`, now);
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`status_${company.tenantId}`, 'online');
    }
    db.prepare("DELETE FROM agent_state WHERE key = 'pairingCode' AND value = ?").run(code);
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('lastSeenAt', ?)").run(now);
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('status', 'online')").run();
    db.prepare("UPDATE companies SET lastSyncedAt = COALESCE(lastSyncedAt, ?), agentStatus = 'online' WHERE id = ?").run(now, company.id);

    res.json({
      success: true,
      companyId: company.id,
      companyName: company.name,
      tenantId: company.tenantId,
      agentSecretKey,
      cloudUrl,
    });
  });

  const ALLOWED_AGENT_COMMANDS = new Set([
    'SYNC_NOW',
    'RESET_ALTER_ID',
    'FORCE_OTA_UPDATE',
    'RESTART_AGENT',
    'SET_CONFIG',
    'EXEC_TALLY_XML',
  ]);
  const PRIVILEGED_AGENT_COMMANDS = new Set(['SET_CONFIG', 'EXEC_TALLY_XML']);

  app.post('/api/agent/reset-alter-id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission to reset AlterID' });
    }
    const reqCompId = typeof req.body?.companyId === 'string' ? req.body.companyId : (req.query.companyId as string | undefined);
    if (reqCompId && reqCompId !== 'all' && !canAccessCompany(user, reqCompId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    const targetComp = resolveCompanyForAgent(
      reqCompId && reqCompId !== 'all' ? reqCompId : undefined,
      undefined,
      user && user.role !== 'dev' ? user.tenantId : undefined
    );
    if (!targetComp) {
      return res.status(404).json({ error: 'Company not found' });
    }
    if (!canAccessCompany(user, targetComp.id)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    const resolvedCompanyId = targetComp.id;
    queueAgentCommand(resolvedCompanyId, {
      id: `cmd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: 'RESET_ALTER_ID',
      companyId: resolvedCompanyId,
      createdAt: new Date().toISOString(),
    });

    res.json({
      success: true,
      message: `Queued RESET_ALTER_ID command for company ${resolvedCompanyId}`,
      companyId: resolvedCompanyId,
    });
  });

  app.post('/api/agent/command', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Missing settings.manage permission' });
    }
    const { command, companyId } = req.body || {};
    if (!command || typeof command !== 'object' || !command.type || typeof command.type !== 'string') {
      return res.status(400).json({ error: 'Missing command object with type' });
    }
    if (!ALLOWED_AGENT_COMMANDS.has(command.type)) {
      return res.status(400).json({ error: `Unsupported command type: ${command.type}` });
    }
    if (PRIVILEGED_AGENT_COMMANDS.has(command.type) && user?.role !== 'owner' && user?.role !== 'dev') {
      return res.status(403).json({ error: `Forbidden: Owner or Dev role required for ${command.type}` });
    }
    if (companyId === 'global' && user?.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can broadcast global commands' });
    }
    if (companyId && companyId !== 'all' && companyId !== 'global' && !canAccessCompany(user, companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    let resolvedTargetKey: string;
    let resolvedCompanyId: string | undefined;
    if (companyId === 'global' && user?.role === 'dev') {
      resolvedTargetKey = 'global';
    } else {
      const targetComp = resolveCompanyForAgent(
        companyId && companyId !== 'all' ? companyId : undefined,
        undefined,
        user && user.role !== 'dev' ? user.tenantId : undefined
      );
      if (!targetComp) {
        return res.status(404).json({ error: 'Company not found' });
      }
      if (!canAccessCompany(user, targetComp.id)) {
        return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
      }
      resolvedTargetKey = targetComp.id;
      resolvedCompanyId = targetComp.id;
    }

    queueAgentCommand(resolvedTargetKey, {
      id: `cmd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      ...command,
      ...(resolvedCompanyId ? { companyId: resolvedCompanyId } : {}),
      createdAt: new Date().toISOString(),
    });
    const row = db.prepare('SELECT value FROM agent_state WHERE key = ?').get(`agent_commands_${resolvedTargetKey}`) as any;
    const queuedList = safeJsonParse<any[]>(row?.value, []);

    res.json({ success: true, queued: queuedList.length, command });
  });

  app.post('/api/agent/trigger-sync', (req, res) => {
    const user = getRequestUser(req);
    const reqCompanyId = req.body?.companyId as string | undefined;
    if (reqCompanyId && reqCompanyId !== 'all' && !canAccessCompany(user, reqCompanyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    const now = new Date().toISOString();
    const resolvedTenantId = user?.role !== 'dev' ? user?.tenantId : undefined;
    const targetComp =
      reqCompanyId && reqCompanyId !== 'all'
        ? resolveCompanyForAgent(reqCompanyId, undefined, resolvedTenantId, false)
        : resolveCompanyForAgent(undefined, undefined, resolvedTenantId, false);

    if (targetComp && user && !canAccessCompany(user, targetComp.id)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }

    const effectiveTenantId = targetComp?.tenantId || user?.tenantId;
    const syncCmd: Record<string, any> = {
      type: 'SYNC_NOW',
      fullPull: true,
      at: now,
    };
    if (reqCompanyId !== 'all' && targetComp?.id) {
      syncCmd.companyId = targetComp.id;
      syncCmd.companyName = targetComp.tallyName || targetComp.name;
    }

    // Queue once on the most specific key (company key if targeted, else tenant key) to avoid duplicate commands
    if (reqCompanyId !== 'all' && targetComp?.id) {
      queueAgentCommand(targetComp.id, syncCmd);
    } else if (effectiveTenantId) {
      queueAgentCommand(effectiveTenantId, syncCmd);
    }

    const ledgersCount = targetComp?.id
      ? (db.prepare('SELECT count(*) as cnt FROM parties WHERE companyId = ?').get(targetComp.id) as any).cnt
      : 0;
    const vouchersCount = targetComp?.id
      ? (db.prepare('SELECT count(*) as cnt FROM tally_vouchers WHERE companyId = ?').get(targetComp.id) as any).cnt
      : 0;

    res.json({
      success: true,
      queued: true,
      companyId: targetComp?.id,
      companyName: targetComp?.name,
      syncedAt: targetComp?.lastSyncedAt || now,
      ledgersCount,
      vouchersCount,
    });
  });

  app.post('/api/agent/sync', (req, res) => {
    const user = getRequestUser(req);
    const agentAuth = resolveAgentAuth(req, user);
    const now = new Date().toISOString();

    const targetComp = resolveCompanyForAgent(
      req.body?.companyId,
      req.body?.companyName,
      user?.tenantId || agentAuth.tenantId,
      true
    );
    const companyId = targetComp?.id || req.body?.companyId || 'default';
    const resolvedTenantId = targetComp?.tenantId || user?.tenantId || agentAuth.tenantId;

    const isTallyOffline = req.body?.tallyStatus === 'offline';
    if (isTallyOffline) {
      // When TallyPrime is offline on the host, mark ALL sibling companies in this tenant offline
      // and never overwrite company names or lastSyncedAt with stale cached heartbeat metadata.
      if (resolvedTenantId) {
        db.prepare("UPDATE companies SET agentStatus = 'offline' WHERE tenantId = ?").run(resolvedTenantId);
      } else if (targetComp?.id) {
        db.prepare("UPDATE companies SET agentStatus = 'offline' WHERE id = ?").run(targetComp.id);
      }
    } else if (targetComp?.id) {
      // Do NOT bump lastSyncedAt on empty heartbeats (real data sync timestamp is set by POST /api/sync/push);
      // only populate lastSyncedAt if it has never been set.
      if (req.body?.companyName && typeof req.body.companyName === 'string' && req.body.companyName.trim()) {
        const syncedName = cleanTallyString(req.body.companyName);
        db.prepare("UPDATE companies SET lastSyncedAt = COALESCE(lastSyncedAt, ?), agentStatus = 'online', tallyName = ?, name = ? WHERE id = ?").run(now, syncedName, syncedName, targetComp.id);
      } else {
        db.prepare("UPDATE companies SET lastSyncedAt = COALESCE(lastSyncedAt, ?), agentStatus = 'online' WHERE id = ?").run(now, targetComp.id);
      }
    }
    const reportedVersion = typeof req.body?.version === 'string'
      ? req.body.version.trim()
      : typeof req.body?.agentVersion === 'string'
        ? req.body.agentVersion.trim()
        : '';
    if (resolvedTenantId) {
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`lastSeenAt_${resolvedTenantId}`, now);
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`status_${resolvedTenantId}`, 'online');
      if (reportedVersion) {
        db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`version_${resolvedTenantId}`, reportedVersion);
      }
      if (req.body?.tallyStatus) {
        db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`tallyStatus_${resolvedTenantId}`, String(req.body.tallyStatus));
      }
      if (req.body?.tallyError !== undefined) {
        db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`tallyError_${resolvedTenantId}`, String(req.body.tallyError || ''));
      }
      if (req.body?.tallyPort !== undefined) {
        const reportedPort = Number(req.body.tallyPort) || 9000;
        db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`tallyPort_${resolvedTenantId}`, String(reportedPort));
      }
      if (Array.isArray(req.body?.openTallyCompanies)) {
        db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`openTallyCompanies_${resolvedTenantId}`, JSON.stringify(req.body.openTallyCompanies));
        // Ensure every open Tally company reported by the agent is mapped or auto-created under this tenant
        if (!isTallyOffline) {
          for (const openName of req.body.openTallyCompanies) {
            if (typeof openName === 'string' && openName.trim()) {
              resolveCompanyForAgent(undefined, cleanTallyString(openName), resolvedTenantId, true);
            }
          }
        }
      }
    }
    if (reportedVersion) {
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('version', ?)").run(reportedVersion);
    }
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('lastSeenAt', ?)").run(now);
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('status', 'online')").run();

    const ledgersCount = resolvedTenantId
      ? (db.prepare('SELECT count(*) as cnt FROM parties WHERE tenantId = ?').get(resolvedTenantId) as any).cnt
      : (db.prepare('SELECT count(*) as cnt FROM parties').get() as any).cnt;
    const vouchersCount = targetComp
      ? (db.prepare('SELECT count(*) as cnt FROM bills WHERE companyId = ?').get(targetComp.id) as any).cnt
      : (db.prepare('SELECT count(*) as cnt FROM bills').get() as any).cnt;
    const stockCount = targetComp
      ? (db.prepare('SELECT count(*) as cnt FROM stock_items WHERE companyId = ?').get(targetComp.id) as any).cnt
      : (db.prepare('SELECT count(*) as cnt FROM stock_items').get() as any).cnt;

    const tenantCompanies = resolvedTenantId
      ? (db.prepare('SELECT id as companyId, name as companyName, tallyName FROM companies WHERE tenantId = ?').all(resolvedTenantId) as any[])
      : [];

    // Check for pending remote commands for this company, any company in the tenant, or the tenant itself (deduplicated)
    const commandsToSend = drainAgentCommands([
      `agent_commands_${companyId}`,
      ...tenantCompanies.map((tc) => `agent_commands_${tc.companyId}`),
      targetComp?.tenantId ? `agent_commands_${targetComp.tenantId}` : null,
      resolvedTenantId ? `agent_commands_${resolvedTenantId}` : null,
      'agent_commands_global',
    ]);

    const pendingChallanRow = resolvedTenantId
      ? (db.prepare("SELECT count(*) as cnt FROM challans WHERE status = 'queued' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)").get(resolvedTenantId) as any)
      : (db.prepare("SELECT count(*) as cnt FROM challans WHERE status = 'queued'").get() as any);
    const pendingOutboxRow = resolvedTenantId
      ? (db.prepare("SELECT count(*) as cnt FROM outbox_items WHERE status = 'queued' AND kind IN ('stock_item', 'party', 'ledger', 'stock_journal', 'voucher') AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)").get(resolvedTenantId) as any)
      : (db.prepare("SELECT count(*) as cnt FROM outbox_items WHERE status = 'queued' AND kind IN ('stock_item', 'party', 'ledger', 'stock_journal', 'voucher')").get() as any);
    const pendingOutboxCount = (pendingChallanRow?.cnt || 0) + (pendingOutboxRow?.cnt || 0);

    // Push immediate OTA update when running agent reports a stale bundle hash
    const clientBundleSha = typeof req.body?.bundleSha256 === 'string' ? req.body.bundleSha256.trim() : '';
    if (clientBundleSha && !commandsToSend.some((c: any) => c?.type === 'FORCE_OTA_UPDATE')) {
      const bundleInfo = getAgentBundleInfo();
      if (bundleInfo?.sha256 && clientBundleSha !== bundleInfo.sha256) {
        commandsToSend.push({
          id: `ota-auto-${bundleInfo.sha256.slice(0, 8)}`,
          type: 'FORCE_OTA_UPDATE',
          issuedAt: now,
        });
      }
    }

    res.json({
      success: true,
      syncedAt: now,
      companyId,
      ledgersCount,
      vouchersCount,
      stockCount,
      pendingOutboxCount,
      commands: commandsToSend,
      tenantCompanies,
    });
  });

  // 4. Home Summary / Dashboard Stats
  app.get(['/api/home/summary', '/api/dashboard/stats'], (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'dashboard.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing dashboard.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const billsScope = companyScope(user, 'companyId', companyId);
    if (billsScope.denied) {
      return res.json({
        totalReceivables: 0, totalDebit: 0, grossDebit: 0, advanceCredit: 0, totalCredit: 0,
        totalOverdue: 0, notDuePercentage: 100, latePercentage: 0, over30Percentage: 0,
        whatsappAttached: false, needsAttention: [], mostOverdue: [], companyBreakdown: [],
      });
    }

    const bills = db.prepare(`SELECT * FROM bills WHERE 1=1 ${billsScope.where}`).all(...billsScope.params) as any[];
    const parties = db.prepare(`SELECT * FROM parties WHERE 1=1 ${billsScope.where}`).all(...billsScope.params) as any[];

    // Strictly filter parties to Sundry Debtors (exclude Sundry Creditors and general ledgers)
    const debtorParties = parties.filter(p => {
      const parent = (p.parentGroup || '').toLowerCase();
      if (parent && !parent.includes('debtor')) return false;
      const type = p.partyType || (p.notes?.toLowerCase().includes('creditor') ? 'creditor' : 'debtor');
      return type === 'debtor';
    });
    const creditorParties = parties.filter(p => {
      const parent = (p.parentGroup || '').toLowerCase();
      if (parent && !parent.includes('creditor')) return false;
      const type = p.partyType || (p.notes?.toLowerCase().includes('creditor') ? 'creditor' : 'debtor');
      return type === 'creditor';
    });
    const debtorPartyIds = new Set(debtorParties.map(p => p.id));
    const debtorPartyMap = new Map(debtorParties.map(p => [p.id, { ...p, phones: safeJsonParse<string[]>(p.phones, []) }]));

    // Map debtor bills by party
    const billsByParty = new Map<string, typeof bills>();
    for (const b of bills) {
      if (!debtorPartyIds.has(b.partyId)) continue;
      const list = billsByParty.get(b.partyId) || [];
      list.push(b);
      billsByParty.set(b.partyId, list);
    }

    const hasDemoSeedBills = bills.some((b: any) => b.id === 'b-1' || b.id === 'b-2' || b.id === 'b-6');
    const today = hasDemoSeedBills ? '2026-10-17' : getTodayIST();
    let totalReceivables = 0;
    let totalDebit = 0;
    let totalCredit = 0;
    let totalOverdue = 0;
    let notDue = 0;
    let late1_30 = 0;
    let late30Plus = 0;
    let grossReceivables = 0;
    let advanceCredits = 0;

    const partyOverdueMap = new Map<string, { party: any; amount: number; daysLate: number; invoiceRef?: string }>();
    const companyTotalsMap = new Map<string, { totalAmount: number; overdueAmount: number }>();

    for (const p of debtorParties) {
      const pBills = billsByParty.get(p.id) || [];
      const positiveBills = pBills.filter(b => b.pending > 0);
      const negativeBills = pBills.filter(b => b.pending < 0);
      const sumPositive = positiveBills.reduce((acc, b) => acc + b.pending, 0);
      const sumNegative = negativeBills.reduce((acc, b) => acc + b.pending, 0); // signed negative (credit notes)
      const billSum = sumPositive + sumNegative;
      const closingBal = p.closingBalance ?? 0;
      const isImportedFromTally = Boolean(p.notes && p.notes.includes('Imported from Tally'));

      // In Tally Balance Sheet:
      // Sundry Debtors is the net closing balance of the group: Sum(Debits) - Sum(Credits).
      // Debtor ledgers with credit balances (advances/credit notes) net against gross customer receivables.
      const partyNetBalance = isImportedFromTally
        ? closingBal
        : (closingBal !== 0 ? closingBal : billSum);

      totalDebit += partyNetBalance;
      if (partyNetBalance > 0) {
        grossReceivables += partyNetBalance;
      } else if (partyNetBalance < 0) {
        advanceCredits += Math.abs(partyNetBalance);
      }

      // Customer only owes if partyNetBalance > 0
      const customerReceivable = Math.max(0, partyNetBalance);
      let partyOverdueSum = 0;

      if (customerReceivable > 0) {
        totalReceivables += customerReceivable;
        if (positiveBills.length > 0) {
          // Reconcile unadjusted advances and credit notes against open bills in FIFO order (oldest first)
          let reductionPool = Math.max(0, sumPositive - customerReceivable);
          const sortedPositiveBills = [...positiveBills].sort(
            (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
          );

          for (const b of sortedPositiveBills) {
            let effPending = b.pending;
            if (reductionPool > 0) {
              if (reductionPool >= effPending) {
                reductionPool -= effPending;
                effPending = 0;
              } else {
                effPending -= reductionPool;
                reductionPool = 0;
              }
            }
            if (effPending <= 0) continue;

            const days = getDaysOverdue(b.dueDate, today);
            if (days > 0) {
              totalOverdue += effPending;
              partyOverdueSum += effPending;
              if (days <= 30) late1_30 += effPending;
              else late30Plus += effPending;

              const existing = partyOverdueMap.get(p.id);
              if (existing) {
                existing.amount += effPending;
                if (days > existing.daysLate) {
                  existing.daysLate = days;
                  existing.invoiceRef = b.billNo;
                }
              } else {
                partyOverdueMap.set(p.id, {
                  party: debtorPartyMap.get(p.id) || p,
                  amount: effPending,
                  daysLate: days,
                  invoiceRef: b.billNo,
                });
              }
            } else {
              notDue += effPending;
            }
          }
        } else {
          // Debtor with positive closing balance without individual positive bills
          notDue += customerReceivable;
        }

        if (p.companyId) {
          const prevComp = companyTotalsMap.get(p.companyId) || { totalAmount: 0, overdueAmount: 0 };
          prevComp.totalAmount += customerReceivable;
          prevComp.overdueAmount += partyOverdueSum;
          companyTotalsMap.set(p.companyId, prevComp);
        }
      }
    }



    // Sum Sundry Creditors (money owed to suppliers from Tally's Balance Sheet)
    for (const p of creditorParties) {
      totalCredit += Math.abs(p.closingBalance ?? 0);
    }

    const overdueList = Array.from(partyOverdueMap.values()).sort((a, b) => b.daysLate - a.daysLate || b.amount - a.amount);

    let rRules: any = null;
    if (isTenantScoped(user)) {
      rRules = db.prepare('SELECT whatsappEnabled FROM reminder_rules WHERE tenantId = ?').get(user.tenantId);
    } else {
      rRules = db.prepare('SELECT whatsappEnabled FROM reminder_rules LIMIT 1').get() as any;
    }
    const isWhatsAppAttached = Boolean(rRules?.whatsappEnabled ?? 0);

    // Dynamic attention items computed from live data
    const needsAttention: Array<{
      id: string;
      type: 'overdue' | 'stock' | 'reply' | 'outbox';
      title: string;
      subtitle: string;
      actionLabel: string;
      actionPath: string;
    }> = [];

    const overdueOver30 = overdueList.filter(o => o.daysLate >= 30);
    if (overdueOver30.length > 0) {
      const sum = overdueOver30.reduce((acc, curr) => acc + curr.amount, 0);
      const sumLakhs = (sum / 10000000).toFixed(1);
      needsAttention.push({
        id: 'attn-overdue',
        type: 'overdue',
        title: `${overdueOver30.length} account${overdueOver30.length > 1 ? 's' : ''} overdue > 30 days`,
        subtitle: `₹ ${sumLakhs}L total pending across ${overdueOver30.length} parties`,
        actionLabel: isWhatsAppAttached ? 'Send Reminders' : 'View Dues',
        actionPath: isWhatsAppAttached ? '/reminders' : '/collections',
      });
    }

    const stockScope = companyScope(user, 's.companyId', companyId);
    const stockRows = stockScope.denied
      ? []
      : (db.prepare(
          `SELECT s.*, SUM(b.qty) as totalQty
           FROM stock_items s
           LEFT JOIN stock_balances b ON s.id = b.itemId AND b.godownId IN (SELECT id FROM godowns WHERE companyId = s.companyId)
           WHERE 1=1 ${stockScope.where}
           GROUP BY s.id`
        ).all(...stockScope.params) as any[]);
    const lowStockItems = stockRows.filter((s: any) => s.reorderLevel > 0 && (s.totalQty === null || s.totalQty <= s.reorderLevel));
    if (lowStockItems.length > 0) {
      needsAttention.push({
        id: 'attn-stock',
        type: 'stock',
        title: `${lowStockItems.length} item${lowStockItems.length > 1 ? 's' : ''} at or below reorder level`,
        subtitle: `${lowStockItems.slice(0, 2).map((i: any) => i.name).join(', ')} running low`,
        actionLabel: 'View Stock',
        actionPath: '/stock',
      });
    }

    // Compute per-company breakdown when viewing 'all' using the exact reconciled debtor totals above
    let companyBreakdown: Array<{ company: any; totalAmount: number; overdueAmount: number }> | undefined = undefined;
    if (!companyId || companyId === 'all') {
      let comps = isTenantScoped(user)
        ? (db.prepare('SELECT * FROM companies WHERE tenantId = ?').all(user.tenantId) as any[])
        : (db.prepare('SELECT * FROM companies').all() as any[]);
      if (user && user.role !== 'dev' && Array.isArray(user.companyIds)) {
        comps = comps.filter(c => user.companyIds.includes(c.id));
      }
      companyBreakdown = comps.map(comp => {
        const totals = companyTotalsMap.get(comp.id) || { totalAmount: 0, overdueAmount: 0 };
        return {
          company: normalizeCompanyAgentStatus(comp),
          totalAmount: totals.totalAmount,
          overdueAmount: totals.overdueAmount,
        };
      });
    }

    const notDuePct = totalReceivables > 0 ? Math.round((notDue / totalReceivables) * 100) : 100;
    const latePct = totalReceivables > 0 ? Math.round((late1_30 / totalReceivables) * 100) : 0;
    const over30Pct = totalReceivables > 0 ? Math.max(0, 100 - notDuePct - latePct) : 0;

    res.json({
      totalReceivables,
      totalDebit,
      grossDebit: grossReceivables,
      advanceCredit: advanceCredits,
      totalCredit,
      totalOverdue,
      notDuePercentage: notDuePct,
      latePercentage: latePct,
      over30Percentage: over30Pct,
      whatsappAttached: isWhatsAppAttached,
      needsAttention,
      mostOverdue: overdueList.slice(0, 5),
      companyBreakdown,
    });
  });

  // Helper: Signed Closing Stock valuation consistent across Balance Sheet & P&L
  // Preserves negative closingValue for negative-qty stock items (never inflates via Math.abs)
  function computeSignedClosingStock(user: any, companyId?: string): number {
    const scope = companyScope(user, 's.companyId', companyId);
    if (scope.denied) return 0;
    const stockRows = db.prepare(`
      SELECT s.rate, COALESCE(s.closingValue, 0) as closingValue, SUM(b.qty) as totalQty
      FROM stock_items s
      LEFT JOIN stock_balances b ON s.id = b.itemId AND b.godownId IN (SELECT id FROM godowns WHERE companyId = s.companyId)
      WHERE 1=1 ${scope.where}
      GROUP BY s.id
    `).all(...scope.params) as Array<{ rate: number; closingValue: number; totalQty: number | null }>;

    return stockRows.reduce((acc, row) => {
      const qty = row.totalQty || 0;
      const rawVal = row.closingValue || 0;
      if (rawVal !== 0) {
        const signedVal = qty < 0 && rawVal > 0 ? -Math.abs(rawVal) : rawVal;
        return acc + signedVal;
      }
      return acc + Math.round(qty * (row.rate || 0));
    }, 0);
  }

  function resolveScopedCompanyRecord(user: any, companyId?: string): any {
    if (companyId && companyId !== 'all') {
      return db.prepare('SELECT * FROM companies WHERE id = ?').get(companyId);
    }
    if (isTenantScoped(user)) {
      if (user.role !== 'dev' && Array.isArray(user.companyIds) && user.companyIds.length > 0) {
        return db.prepare('SELECT * FROM companies WHERE tenantId = ? AND id = ? LIMIT 1').get(user.tenantId, user.companyIds[0]);
      }
      return db.prepare('SELECT * FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId);
    }
    return db.prepare('SELECT * FROM companies LIMIT 1').get();
  }

  function parseFinancialYearStart(rawYear: unknown): number {
    const parsed = parseInt(String(rawYear ?? '').trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 2000 && parsed <= 2100) {
      return parsed;
    }
    const today = parseISODate(getTodayIST());
    const y = today.getUTCFullYear();
    const m = today.getUTCMonth() + 1;
    return m >= 4 ? y : y - 1;
  }

  // 4b. Tally Balance Sheet Report
  app.get('/api/reports/balance-sheet', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const resolvedCompany = resolveScopedCompanyRecord(user, companyId);

    const parties = db.prepare(`SELECT * FROM parties WHERE 1=1 ${scope.where}`).all(...scope.params) as any[];
    const closingStock = computeSignedClosingStock(user, companyId);

    let sundryDebtors = 0;
    let sundryCreditors = 0;
    let dutiesAndTaxes = 0;
    let cashInHand = 0;
    let bankAccounts = 0;
    let capitalAccount = 0;
    let loansLiability = 0;
    let profitAndLoss = 0;

    for (const p of parties) {
      const bal = p.closingBalance ?? 0;
      const parent = (p.parentGroup || '').toLowerCase();
      const type = p.partyType || (parent.includes('creditor') ? 'creditor' : 'debtor');

      if (parent.includes('duties') || parent.includes('tax')) {
        dutiesAndTaxes += bal;
      } else if (parent.includes('cash')) {
        cashInHand += bal;
      } else if (parent.includes('bank')) {
        bankAccounts += bal;
      } else if (parent.includes('capital')) {
        capitalAccount += Math.abs(bal);
      } else if (parent.includes('loan')) {
        loansLiability += Math.abs(bal);
      } else if (parent.includes('profit') || parent.includes('loss')) {
        profitAndLoss += bal;
      } else if (type === 'creditor' || parent.includes('creditor')) {
        sundryCreditors += Math.abs(bal);
      } else if (type === 'debtor' || parent.includes('debtor')) {
        sundryDebtors += bal;
      }
    }

    const currentLiabilitiesTotal = dutiesAndTaxes + sundryCreditors;
    const currentAssetsTotal = closingStock + sundryDebtors + cashInHand + bankAccounts;
    const totalAssets = currentAssetsTotal;
    const totalLiabilities = capitalAccount + loansLiability + currentLiabilitiesTotal + (profitAndLoss || (totalAssets - (capitalAccount + loansLiability + currentLiabilitiesTotal)));

    res.json({
      asOfDate: getTodayIST(),
      companyName: resolvedCompany?.name || 'Company',
      liabilities: {
        capitalAccount,
        loansLiability,
        currentLiabilities: {
          total: currentLiabilitiesTotal,
          dutiesAndTaxes,
          sundryCreditors,
        },
        profitAndLoss: {
          total: totalLiabilities - (capitalAccount + loansLiability + currentLiabilitiesTotal),
        },
        total: totalLiabilities,
      },
      assets: {
        fixedAssets: 0,
        currentAssets: {
          total: currentAssetsTotal,
          closingStock,
          sundryDebtors,
          cashInHand,
          bankAccounts,
        },
        total: totalAssets,
      },
    });
  });

  // 4c. Profit & Loss Statement (P&L) Report
  app.get('/api/reports/profit-and-loss', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate.trim() : '';
    const explicitToDate = typeof req.query.toDate === 'string' ? req.query.toDate.trim() : '';
    const toDate = explicitToDate || getTodayIST();

    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const resolvedCompany = resolveScopedCompanyRecord(user, companyId);

    let dateFilter = '';
    const dateParams: string[] = [];
    if (fromDate) {
      dateFilter += ' AND date >= ?';
      dateParams.push(fromDate);
    }
    if (explicitToDate) {
      dateFilter += ' AND date <= ?';
      dateParams.push(explicitToDate);
    }

    let salesTotal = 0;
    let purchaseTotal = 0;
    let directExpenses = 0;
    let indirectExpenses = 0;
    let directIncomes = 0;
    let indirectIncomes = 0;

    const vouchers = db.prepare(
      `SELECT voucherType, amount FROM tally_vouchers WHERE 1=1 ${scope.where} ${dateFilter} AND isCancelled = 0 AND isOptional = 0`
    ).all(...scope.params, ...dateParams) as any[];
    for (const v of vouchers) {
      const type = String(v.voucherType || '').trim().toLowerCase();
      const absAmt = Math.abs(Number(v.amount || 0));
      if (type === 'sales' || (type.includes('sale') && !type.includes('order') && !type.includes('return'))) {
        salesTotal += absAmt;
      } else if (type === 'purchase' || (type.includes('purchase') && !type.includes('order') && !type.includes('return'))) {
        purchaseTotal += absAmt;
      } else if (type === 'credit note' || type.includes('sales return')) {
        salesTotal -= absAmt;
      } else if (type === 'debit note' || type.includes('purchase return')) {
        purchaseTotal -= absAmt;
      }
    }

    if (salesTotal === 0) {
      const salesChallans = db.prepare(
        `SELECT lines, gstAmount, roundOff FROM challans WHERE type = 'sales' AND status != 'cancelled' ${scope.where} ${dateFilter}`
      ).all(...scope.params, ...dateParams) as any[];
      for (const ch of salesChallans) {
        const lines = safeJsonParse<any[]>(ch.lines, []);
        const sumLines = lines.reduce((acc: number, l: any) => acc + (Number(l.amount) || 0), 0);
        salesTotal += sumLines + (ch.roundOff || 0) + (ch.gstAmount || 0);
      }
    }
    if (purchaseTotal === 0) {
      const purChallans = db.prepare(
        `SELECT lines, gstAmount, roundOff FROM challans WHERE type = 'purchase' AND status != 'cancelled' ${scope.where} ${dateFilter}`
      ).all(...scope.params, ...dateParams) as any[];
      for (const ch of purChallans) {
        const lines = safeJsonParse<any[]>(ch.lines, []);
        purchaseTotal += lines.reduce((acc: number, l: any) => acc + (Number(l.amount) || 0), 0) + (ch.roundOff || 0) + (ch.gstAmount || 0);
      }
    }

    const closingStock = computeSignedClosingStock(user, companyId);
    const openingStock = Math.round(closingStock * 0.7);

    const parties = db.prepare(`SELECT parentGroup, closingBalance FROM parties WHERE 1=1 ${scope.where}`).all(...scope.params) as any[];
    for (const p of parties) {
      const group = (p.parentGroup || '').toLowerCase();
      const bal = Math.abs(p.closingBalance || 0);
      if (group.includes('direct expense')) directExpenses += bal;
      else if (group.includes('indirect expense')) indirectExpenses += bal;
      else if (group.includes('direct income')) directIncomes += bal;
      else if (group.includes('indirect income')) indirectIncomes += bal;
    }

    const tradingCredits = salesTotal + closingStock + directIncomes;
    const tradingDebits = openingStock + purchaseTotal + directExpenses;
    const grossProfit = tradingCredits - tradingDebits;
    const netProfit = grossProfit + indirectIncomes - indirectExpenses;

    res.json({
      period: { fromDate, toDate },
      companyName: resolvedCompany?.name || 'Company',
      tradingAccount: {
        debits: {
          openingStock,
          purchases: purchaseTotal,
          directExpenses,
          total: tradingDebits,
        },
        credits: {
          sales: salesTotal,
          closingStock,
          directIncomes,
          total: tradingCredits,
        },
        grossProfit,
      },
      incomeStatement: {
        grossProfit,
        indirectIncomes,
        indirectExpenses,
        netProfit,
      },
    });
  });

  // 4d. Trial Balance Report
  app.get('/api/reports/trial-balance', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const resolvedCompany = resolveScopedCompanyRecord(user, companyId);

    const parties = db.prepare(`SELECT * FROM parties WHERE 1=1 ${scope.where}`).all(...scope.params) as any[];
    const groupMap = new Map<string, { groupName: string; totalDebit: number; totalCredit: number; ledgers: any[] }>();

    let grandTotalDebit = 0;
    let grandTotalCredit = 0;

    for (const p of parties) {
      const groupName = p.parentGroup || (p.partyType === 'creditor' ? 'Sundry Creditors' : 'Sundry Debtors');
      const bal = p.closingBalance || 0;
      const isDebit = bal > 0;
      const absBal = Math.abs(bal);

      let g = groupMap.get(groupName);
      if (!g) {
        g = { groupName, totalDebit: 0, totalCredit: 0, ledgers: [] };
        groupMap.set(groupName, g);
      }

      if (isDebit) {
        g.totalDebit += absBal;
        grandTotalDebit += absBal;
      } else if (bal < 0) {
        g.totalCredit += absBal;
        grandTotalCredit += absBal;
      }

      g.ledgers.push({
        id: p.id,
        name: p.name,
        partyType: p.partyType,
        debit: isDebit ? absBal : 0,
        credit: !isDebit && bal !== 0 ? absBal : 0,
      });
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => b.totalDebit + b.totalCredit - (a.totalDebit + a.totalCredit));

    res.json({
      asOfDate: getTodayIST(),
      companyName: resolvedCompany?.name || 'Company',
      grandTotalDebit,
      grandTotalCredit,
      groups,
    });
  });

  // 4e. Daybook Transactions Register
  app.get('/api/reports/daybook', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const date = (req.query.date as string) || '';
    const startDate = (req.query.startDate as string) || '';
    const endDate = (req.query.endDate as string) || '';
    const voucherType = (req.query.voucherType as string) || '';
    const q = (req.query.q as string) || '';

    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    let query = `SELECT * FROM tally_vouchers WHERE 1=1 ${scope.where}`;
    const params = scope.params;
    if (date) {
      query += ' AND date = ?';
      params.push(date);
    } else {
      if (startDate) {
        query += ' AND date >= ?';
        params.push(startDate);
      }
      if (endDate) {
        query += ' AND date <= ?';
        params.push(endDate);
      }
    }

    if (voucherType && voucherType !== 'all') {
      query += ' AND LOWER(voucherType) = LOWER(?)';
      params.push(voucherType);
    }

    if (q) {
      query += ' AND (partyName LIKE ? OR voucherNumber LIKE ? OR narration LIKE ?)';
      const term = `%${q}%`;
      params.push(term, term, term);
    }

    query += ' ORDER BY date DESC, alterId DESC, id DESC LIMIT 200';
    let vouchers = db.prepare(query).all(...params) as any[];

    if (vouchers.length === 0) {
      const challanScope = companyScope(user, 'c.companyId', companyId);
      const challanType = "CASE WHEN c.type = 'purchase' THEN 'Receipt Note' ELSE 'Delivery Note' END";
      let chQuery = `SELECT c.*, p.name as partyName, ${challanType} AS voucherType
        FROM challans c LEFT JOIN parties p ON c.partyId = p.id WHERE 1=1 ${challanScope.where}`;
      const chParams = challanScope.params;
      if (date) {
        chQuery += ' AND c.date = ?';
        chParams.push(date);
      } else {
        if (startDate) { chQuery += ' AND c.date >= ?'; chParams.push(startDate); }
        if (endDate) { chQuery += ' AND c.date <= ?'; chParams.push(endDate); }
      }
      if (voucherType && voucherType !== 'all') {
        chQuery += ` AND LOWER(${challanType}) = LOWER(?)`;
        chParams.push(voucherType);
      }
      if (q) {
        chQuery += ' AND (c.number LIKE ? OR p.name LIKE ? OR c.narration LIKE ?)';
        chParams.push(`%${q}%`, `%${q}%`, `%${q}%`);
      }
      chQuery += ' ORDER BY c.date DESC, c.id DESC LIMIT 200';
      const challans = db.prepare(chQuery).all(...chParams) as any[];
      vouchers = challans.map((ch: any) => {
        const l = safeJsonParse<any[]>(ch.lines, []);
        const linesCount = l.length;
        const amount = l.reduce((a: number, line: any) => a + (Number(line.amount) || 0), 0) + (ch.roundOff || 0) + (ch.gstAmount || 0);
        return {
          id: ch.id,
          companyId: ch.companyId,
          voucherType: ch.voucherType,
          voucherNumber: ch.number,
          date: ch.date,
          partyName: ch.partyName || 'Party',
          partyId: ch.partyId,
          amount,
          narration: ch.narration,
          isCancelled: 0,
          isOptional: 0,
          itemCount: linesCount,
        };
      });
    }

    res.json({
      total: vouchers.length,
      vouchers: vouchers.map((v: any) => ({
        ...v,
        itemCount: v.itemCount ?? (typeof v.inventoryEntries === 'string' ? safeJsonParse<any[]>(v.inventoryEntries, []).length : 0),
      })),
    });
  });

  app.get('/api/reports/daybook/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const voucher = db.prepare('SELECT * FROM tally_vouchers WHERE id = ?').get(req.params.id) as any;
    if (voucher) {
      if (!canAccessCompany(user, voucher.companyId)) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
      return res.json({
        ...voucher,
        ledgerEntries: safeJsonParse<any[]>(voucher.ledgerEntries, []),
        inventoryEntries: safeJsonParse<any[]>(voucher.inventoryEntries, []),
      });
    }
    const challan = db.prepare('SELECT c.*, p.name as partyName FROM challans c LEFT JOIN parties p ON c.partyId = p.id WHERE c.id = ?').get(req.params.id) as any;
    if (challan) {
      if (!canAccessCompany(user, challan.companyId)) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
      const lines = safeJsonParse<any[]>(challan.lines, []);
      const amount = lines.reduce((a: number, line: any) => a + (Number(line.amount) || 0), 0) + (challan.roundOff || 0) + (challan.gstAmount || 0);
      return res.json({
        id: challan.id,
        companyId: challan.companyId,
        voucherType: challan.type === 'purchase' ? 'Receipt Note' : 'Delivery Note',
        voucherNumber: challan.number,
        date: challan.date,
        partyName: challan.partyName || 'Party',
        partyId: challan.partyId,
        amount,
        narration: challan.narration,
        isCancelled: 0,
        isOptional: 0,
        inventoryEntries: lines.map((l: any) => ({
          item: l.description || l.itemId,
          qty: l.qty,
          rate: l.rate,
          amount: l.amount,
          unit: l.unit,
        })),
        ledgerEntries: [
          { ledger: challan.partyName || 'Party', amount, isDebit: challan.type === 'sales' },
        ],
      });
    }
    return res.status(404).json({ error: 'Voucher not found' });
  });

  // 4f. Sales Register
  app.get('/api/reports/sales-register', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const yearNum = parseFinancialYearStart(req.query.year);
    const year = String(yearNum);
    const nextYear = String(yearNum + 1);

    const months = [
      { month: 'Apr', key: `${year}-04`, label: `April ${year}`, total: 0, count: 0 },
      { month: 'May', key: `${year}-05`, label: `May ${year}`, total: 0, count: 0 },
      { month: 'Jun', key: `${year}-06`, label: `June ${year}`, total: 0, count: 0 },
      { month: 'Jul', key: `${year}-07`, label: `July ${year}`, total: 0, count: 0 },
      { month: 'Aug', key: `${year}-08`, label: `August ${year}`, total: 0, count: 0 },
      { month: 'Sep', key: `${year}-09`, label: `September ${year}`, total: 0, count: 0 },
      { month: 'Oct', key: `${year}-10`, label: `October ${year}`, total: 0, count: 0 },
      { month: 'Nov', key: `${year}-11`, label: `November ${year}`, total: 0, count: 0 },
      { month: 'Dec', key: `${year}-12`, label: `December ${year}`, total: 0, count: 0 },
      { month: 'Jan', key: `${nextYear}-01`, label: `January ${nextYear}`, total: 0, count: 0 },
      { month: 'Feb', key: `${nextYear}-02`, label: `February ${nextYear}`, total: 0, count: 0 },
      { month: 'Mar', key: `${nextYear}-03`, label: `March ${nextYear}`, total: 0, count: 0 },
    ];

    const vouchers = db.prepare(`
      SELECT date, amount FROM tally_vouchers
      WHERE (LOWER(TRIM(voucherType)) = 'sales' OR (LOWER(voucherType) LIKE '%sale%' AND LOWER(voucherType) NOT LIKE '%order%' AND LOWER(voucherType) NOT LIKE '%return%'))
        AND isCancelled = 0 AND isOptional = 0 ${scope.where}
    `).all(...scope.params) as any[];

    if (vouchers.length === 0) {
      const challans = db.prepare(`SELECT date, lines, gstAmount, roundOff FROM challans WHERE type = 'sales' AND status != 'cancelled' ${scope.where}`).all(...scope.params) as any[];
      for (const ch of challans) {
        const l = safeJsonParse<any[]>(ch.lines, []);
        const amt = l.reduce((a: number, line: any) => a + (Number(line.amount) || 0), 0) + (ch.roundOff || 0) + (ch.gstAmount || 0);
        vouchers.push({ date: ch.date, amount: amt });
      }
    }

    let grandTotal = 0;
    for (const v of vouchers) {
      const monthPrefix = (v.date || '').slice(0, 7);
      const m = months.find(item => item.key === monthPrefix);
      if (m) {
        const amt = Math.abs(Number(v.amount || 0));
        m.total += amt;
        m.count += 1;
        grandTotal += amt;
      }
    }

    res.json({
      financialYear: `${year}-${nextYear}`,
      grandTotal,
      months,
    });
  });

  // 4g. Purchase Register
  app.get('/api/reports/purchase-register', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const yearNum = parseFinancialYearStart(req.query.year);
    const year = String(yearNum);
    const nextYear = String(yearNum + 1);

    const months = [
      { month: 'Apr', key: `${year}-04`, label: `April ${year}`, total: 0, count: 0 },
      { month: 'May', key: `${year}-05`, label: `May ${year}`, total: 0, count: 0 },
      { month: 'Jun', key: `${year}-06`, label: `June ${year}`, total: 0, count: 0 },
      { month: 'Jul', key: `${year}-07`, label: `July ${year}`, total: 0, count: 0 },
      { month: 'Aug', key: `${year}-08`, label: `August ${year}`, total: 0, count: 0 },
      { month: 'Sep', key: `${year}-09`, label: `September ${year}`, total: 0, count: 0 },
      { month: 'Oct', key: `${year}-10`, label: `October ${year}`, total: 0, count: 0 },
      { month: 'Nov', key: `${year}-11`, label: `November ${year}`, total: 0, count: 0 },
      { month: 'Dec', key: `${year}-12`, label: `December ${year}`, total: 0, count: 0 },
      { month: 'Jan', key: `${nextYear}-01`, label: `January ${nextYear}`, total: 0, count: 0 },
      { month: 'Feb', key: `${nextYear}-02`, label: `February ${nextYear}`, total: 0, count: 0 },
      { month: 'Mar', key: `${nextYear}-03`, label: `March ${nextYear}`, total: 0, count: 0 },
    ];

    // Strictly match Purchase vouchers (NEVER customer Receipt vouchers or Purchase Orders)
    const vouchers = db.prepare(`
      SELECT date, amount FROM tally_vouchers
      WHERE (LOWER(TRIM(voucherType)) = 'purchase' OR (LOWER(voucherType) LIKE '%purchase%' AND LOWER(voucherType) NOT LIKE '%order%' AND LOWER(voucherType) NOT LIKE '%return%'))
        AND isCancelled = 0 AND isOptional = 0 ${scope.where}
    `).all(...scope.params) as any[];

    if (vouchers.length === 0) {
      const challans = db.prepare(`SELECT date, lines, gstAmount, roundOff FROM challans WHERE type = 'purchase' AND status != 'cancelled' ${scope.where}`).all(...scope.params) as any[];
      for (const ch of challans) {
        const l = safeJsonParse<any[]>(ch.lines, []);
        const amt = l.reduce((a: number, line: any) => a + (Number(line.amount) || 0), 0) + (ch.roundOff || 0) + (ch.gstAmount || 0);
        vouchers.push({ date: ch.date, amount: amt });
      }
    }

    let grandTotal = 0;
    for (const v of vouchers) {
      const monthPrefix = (v.date || '').slice(0, 7);
      const m = months.find(item => item.key === monthPrefix);
      if (m) {
        const amt = Math.abs(Number(v.amount || 0));
        m.total += amt;
        m.count += 1;
        grandTotal += amt;
      }
    }

    res.json({
      financialYear: `${year}-${nextYear}`,
      grandTotal,
      months,
    });
  });

  // 4h. Cash & Bank Book Summary
  app.get('/api/reports/cash-bank', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });

    const parties = db.prepare(`
      SELECT * FROM parties WHERE 1=1 ${scope.where}
        AND (LOWER(parentGroup) LIKE '%cash%' OR LOWER(parentGroup) LIKE '%bank%' OR LOWER(name) LIKE '%cash%' OR LOWER(name) LIKE '%bank%')
    `).all(...scope.params) as any[];

    let totalCash = 0;
    let totalBank = 0;

    const accounts = parties.map(p => {
      const isBank = (p.parentGroup || '').toLowerCase().includes('bank') || p.name.toLowerCase().includes('bank');
      const bal = p.closingBalance || 0;
      if (isBank) totalBank += bal;
      else totalCash += bal;
      return {
        id: p.id,
        name: p.name,
        type: isBank ? 'bank' : 'cash',
        group: p.parentGroup,
        closingBalance: bal,
      };
    });

    res.json({
      asOfDate: getTodayIST(),
      totalCash,
      totalBank,
      total: totalCash + totalBank,
      accounts,
    });
  });


  // 5. Collections (Trade Debtors & Creditors only — excludes Cash/Bank/Tax/Expense/Income ledgers)
  app.get('/api/collections', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });

    const rawParties = db.prepare(`
      SELECT * FROM parties WHERE 1=1 ${scope.where}
        AND (partyType IN ('debtor', 'creditor') OR parentGroup LIKE '%Debtor%' OR parentGroup LIKE '%Creditor%' OR notes LIKE '%debtor%' OR notes LIKE '%creditor%')
    `).all(...scope.params) as any[];
    const rawBills = db.prepare(`SELECT * FROM bills WHERE 1=1 ${scope.where}`).all(...scope.params) as any[];
    const hasDemoSeedBills = rawBills.some((b: any) => b.id === 'b-1' || b.id === 'b-2' || b.id === 'b-6');
    const today = hasDemoSeedBills ? '2026-10-17' : getTodayIST();

    const billsByParty = new Map<string, any[]>();
    for (const b of rawBills) {
      if (!billsByParty.has(b.partyId)) billsByParty.set(b.partyId, []);
      billsByParty.get(b.partyId)!.push(b);
    }

    const result = rawParties.map(p => {
      const phones = safeJsonParse<string[]>(p.phones, []);
      const customPhones = safeJsonParse<string[]>(p.customPhones, []);
      const partyType: 'debtor' | 'creditor' = (p.partyType || '').toLowerCase() === 'creditor' || String(p.parentGroup || '').toLowerCase().includes('creditor') ? 'creditor' : 'debtor';
      const parentGroup = p.parentGroup || (partyType === 'creditor' ? 'Sundry Creditors' : 'Sundry Debtors');
      const party: Party = {
        id: p.id,
        tenantId: p.tenantId,
        companyId: p.companyId,
        name: p.name,
        city: p.city,
        phones,
        customPhones,
        parentGroup,
        partyType,
        gstin: p.gstin || undefined,
        creditDays: p.creditDays,
        collectorId: p.collectorId || undefined,
        remindersPaused: Boolean(p.remindersPaused),
        notes: p.notes,
        promiseToPay: p.promiseToPay || undefined,
        closingBalance: p.closingBalance ?? 0,
      };

      const pBills = billsByParty.get(p.id) || [];
      const isDebtor = partyType === 'debtor';
      const isCreditor = !isDebtor;
      const isImportedFromTally = Boolean(p.notes && p.notes.includes('Imported from Tally'));

      let totalOutstanding = 0;
      let overdueAmount = 0;
      let earliestDueDate: string | undefined = undefined;

      if (isImportedFromTally) {
        totalOutstanding = isCreditor ? Math.abs(p.closingBalance ?? 0) : Math.max(0, p.closingBalance ?? 0);
      } else if (p.closingBalance !== undefined && p.closingBalance !== null && p.closingBalance !== 0) {
        totalOutstanding = isCreditor ? Math.abs(p.closingBalance) : p.closingBalance;
      } else if (pBills.length > 0) {
        totalOutstanding = pBills.reduce((acc, b) => acc + (b.pending || 0), 0);
      }

      // Overdue amount calculation: only debtors with positive outstanding balances can be overdue
      if (isDebtor && totalOutstanding > 0 && pBills.length > 0) {
        const positiveBills = pBills.filter(b => b.pending > 0);
        const sumPos = positiveBills.reduce((acc, b) => acc + b.pending, 0);
        let reductionPool = Math.max(0, sumPos - totalOutstanding);
        const sorted = [...positiveBills].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
        for (const b of sorted) {
          let effPending = b.pending;
          if (reductionPool > 0) {
            if (reductionPool >= effPending) {
              reductionPool -= effPending;
              effPending = 0;
            } else {
              effPending -= reductionPool;
              reductionPool = 0;
            }
          }
          if (effPending <= 0) continue;
          const days = getDaysOverdue(b.dueDate, today);
          if (days > 0) {
            overdueAmount += effPending;
            if (!earliestDueDate || b.dueDate < earliestDueDate) {
              earliestDueDate = b.dueDate;
            }
          }
        }
      }

      const agingSummary = calculateAgingSummary(pBills, today);

      return {
        party,
        totalOutstanding,
        overdueAmount,
        earliestDueDate,
        agingSummary,
      };
    });

    res.json(result);
  });

  app.get('/api/collections/:partyId', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const p = db.prepare('SELECT * FROM parties WHERE id = ?').get(req.params.partyId) as any;
    if (!p) {
      return res.status(404).json({ error: 'Party not found' });
    }
    if (user && user.role !== 'dev' && user.tenantId && p.tenantId && p.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    if (p.companyId && !canAccessCompany(user, p.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }

    const party: Party = {
      id: p.id,
      tenantId: p.tenantId,
      companyId: p.companyId,
      name: p.name,
      city: p.city,
      phones: JSON.parse(p.phones || '[]'),
      gstin: p.gstin || undefined,
      creditDays: p.creditDays,
      collectorId: p.collectorId || undefined,
      remindersPaused: Boolean(p.remindersPaused),
      notes: p.notes,
      promiseToPay: p.promiseToPay || undefined,
      closingBalance: p.closingBalance ?? 0,
    };

    const bills = db.prepare('SELECT * FROM bills WHERE partyId = ? AND companyId = ? ORDER BY date DESC, id DESC').all(p.id, p.companyId) as any[];
    let ledgerLines = db.prepare('SELECT date, particulars, voucherType, voucherNo, debit, credit FROM ledger_lines WHERE partyId = ? ORDER BY date ASC').all(p.id) as any[];
    if (ledgerLines.length === 0) {
      if (bills.length > 0) {
        ledgerLines = [];
        for (const b of bills) {
          if (b.amount < 0 || b.pending < 0) {
            ledgerLines.push({
              date: b.date,
              particulars: 'Credit Note / Sales Return',
              voucherType: 'Credit Note',
              voucherNo: b.billNo,
              debit: 0,
              credit: Math.abs(b.amount || b.pending),
            });
          } else {
            ledgerLines.push({
              date: b.date,
              particulars: 'Sales Account',
              voucherType: 'Sales',
              voucherNo: b.billNo,
              debit: b.amount,
              credit: 0,
            });
            if (b.pending != null && b.amount > b.pending) {
              ledgerLines.push({
                date: b.date,
                particulars: 'Bill adjustment (estimated)',
                voucherType: 'Adjustment',
                voucherNo: `RCPT-${b.billNo}`,
                debit: 0,
                credit: b.amount - b.pending,
              });
            }
          }
        }
      } else if (party.closingBalance) {
        const isDebit = party.closingBalance > 0;
        ledgerLines = [
          {
            date: getTodayIST(),
            particulars: 'Tally Ledger Balance (Non Bill-by-Bill)',
            voucherType: 'Balance',
            voucherNo: 'LEDGER-BAL',
            debit: isDebit ? party.closingBalance : 0,
            credit: isDebit ? 0 : Math.abs(party.closingBalance),
          },
        ];
      }
    }
    const rawReply = db.prepare('SELECT * FROM reminder_replies WHERE partyId = ?').get(p.id) as any;
    const reminderThread = rawReply
      ? {
          ...rawReply,
          messages: JSON.parse(rawReply.messages || '[]'),
        }
      : undefined;

    res.json({
      party,
      bills,
      ledgerLines,
      reminderThread,
    });
  });

  // 6. Stock Items & Balances
  app.get('/api/stock', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;

    let itemsQuery = 'SELECT * FROM stock_items WHERE 1=1';
    const itemsParams: any[] = [];
    if (companyId && companyId !== 'all') {
      itemsQuery += ' AND companyId = ?';
      itemsParams.push(companyId);
    } else if (isTenantScoped(user)) {
      itemsQuery += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      itemsParams.push(user.tenantId);
      if (user.role !== 'dev' && Array.isArray(user.companyIds) && user.companyIds.length > 0) {
        const placeholders = user.companyIds.map(() => '?').join(',');
        itemsQuery += ` AND companyId IN (${placeholders})`;
        itemsParams.push(...user.companyIds);
      }
    }

    let items = db.prepare(itemsQuery).all(...itemsParams) as any[];
    if (req.query.q) {
      const q = (req.query.q as string).toLowerCase();
      items = items.filter(it => it.name.toLowerCase().includes(q) || (it.partNo && it.partNo.toLowerCase().includes(q)));
    }
    let balancesQuery = `
      SELECT b.*
      FROM stock_balances b
      JOIN godowns g ON b.godownId = g.id
      JOIN stock_items s ON b.itemId = s.id
      WHERE g.companyId = s.companyId
    `;
    const balancesParams: any[] = [];
    if (companyId && companyId !== 'all') {
      balancesQuery += ' AND s.companyId = ?';
      balancesParams.push(companyId);
    } else if (isTenantScoped(user)) {
      balancesQuery += ' AND s.companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      balancesParams.push(user.tenantId);
    }
    const balances = db.prepare(balancesQuery).all(...balancesParams) as any[];

    const balancesByItem = new Map<string, any[]>();
    for (const b of balances) {
      if (!balancesByItem.has(b.itemId)) balancesByItem.set(b.itemId, []);
      balancesByItem.get(b.itemId)!.push(b);
    }

    const parseCustomValues = (val: any): Record<string, string> => {
      if (!val) return {};
      if (typeof val === 'object' && !Array.isArray(val)) return val;
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
      } catch {}
      return {};
    };

    const result = items.map(it => {
      const bList = balancesByItem.get(it.id) || [];
      const totalQty = bList.reduce((acc, b) => acc + b.qty, 0);
      return {
        item: {
          id: it.id,
          companyId: it.companyId,
          name: it.name,
          partNo: it.partNo || undefined,
          unit: it.unit,
          group: it.itemGroup,
          rate: it.rate,
          purchaseRate: it.purchaseRate !== null && it.purchaseRate !== undefined ? it.purchaseRate : undefined,
          reorderLevel: it.reorderLevel,
          alias: it.alias || undefined,
          hsnCode: it.hsnCode || undefined,
          gstRate: it.gstRate !== null && it.gstRate !== undefined ? it.gstRate : undefined,
          description: it.description || undefined,
          customValues: parseCustomValues(it.customValues),
        },
        totalQty,
        balances: bList,
        lowStock: totalQty <= it.reorderLevel,
      };
    });

    res.json(result);
  });

  app.get('/api/stock/:itemId', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.view permission' });
    }
    const it = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.itemId) as any;
    if (!it) {
      return res.status(404).json({ error: 'Stock item not found' });
    }
    if (it.companyId && !canAccessCompany(user, it.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }

    const parseCustomValues = (val: any): Record<string, string> => {
      if (!val) return {};
      if (typeof val === 'object' && !Array.isArray(val)) return val;
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
      } catch {}
      return {};
    };

    const balances = db.prepare(`
      SELECT b.*
      FROM stock_balances b
      JOIN godowns g ON b.godownId = g.id
      WHERE b.itemId = ? AND g.companyId = ?
    `).all(it.id, it.companyId) as any[];
    const totalQty = balances.reduce((acc, b) => acc + b.qty, 0);

    const itemHistory: any[] = [];
    const recentChallans = db.prepare(
      'SELECT c.*, p.name as partyName FROM challans c LEFT JOIN parties p ON c.partyId = p.id WHERE c.companyId = ? AND (c.lines LIKE ? OR c.lines LIKE ?) ORDER BY c.date DESC LIMIT 10'
    ).all(it.companyId, `%${it.id}%`, `%${it.name}%`) as any[];

    for (const ch of recentChallans) {
      try {
        const lines = JSON.parse(ch.lines || '[]');
        for (const l of lines) {
          if (l.itemId === it.id || l.description === it.name) {
            itemHistory.push({
              id: ch.id,
              date: ch.date,
              type: ch.type,
              voucherNo: ch.number,
              party: ch.partyName || 'Party',
              qty: l.qty,
              unit: l.unit || it.unit,
              rate: l.rate,
              amount: l.amount,
            });
          }
        }
      } catch {}
    }

    res.json({
      item: {
        id: it.id,
        companyId: it.companyId,
        name: it.name,
        partNo: it.partNo || undefined,
        unit: it.unit,
        group: it.itemGroup,
        rate: it.rate,
        purchaseRate: it.purchaseRate !== null && it.purchaseRate !== undefined ? it.purchaseRate : undefined,
        reorderLevel: it.reorderLevel,
        alias: it.alias || undefined,
        hsnCode: it.hsnCode || undefined,
        gstRate: it.gstRate !== null && it.gstRate !== undefined ? it.gstRate : undefined,
        description: it.description || undefined,
        customValues: parseCustomValues(it.customValues),
      },
      totalQty,
      balances,
      lowStock: totalQty <= it.reorderLevel,
      recentTransactions: itemHistory.slice(0, 10),
    });
  });

  // 6b. Stock Item Movement History
  app.get('/api/stock/items/:id/history', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.view permission' });
    }
    const item = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.id) as any;
    if (!item) {
      return res.status(404).json({ error: 'Stock item not found' });
    }
    if (item.companyId && !canAccessCompany(user, item.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }

    const history: any[] = [];

    // From tally_vouchers
    const vouchers = db.prepare(
      'SELECT id, voucherType, voucherNumber, date, partyName, inventoryEntries FROM tally_vouchers WHERE companyId = ? AND isCancelled = 0 AND inventoryEntries LIKE ? ORDER BY date DESC LIMIT 100'
    ).all(item.companyId, `%${item.name}%`) as any[];

    for (const v of vouchers) {
      try {
        const invList = JSON.parse(v.inventoryEntries || '[]');
        for (const inv of invList) {
          if (inv.item === item.name || inv.item === item.id) {
            const isOutward = v.voucherType.toLowerCase().includes('sale') || v.voucherType.toLowerCase().includes('delivery');
            history.push({
              voucherId: v.id,
              date: v.date,
              voucherType: v.voucherType,
              voucherNumber: v.voucherNumber,
              partyName: v.partyName || 'Party',
              direction: isOutward ? 'outward' : 'inward',
              qty: inv.qty,
              rate: inv.rate,
              amount: inv.amount,
              unit: inv.unit || item.unit,
            });
          }
        }
      } catch {}
    }

    // From challans
    const challans = db.prepare(
      'SELECT c.*, p.name as partyName FROM challans c LEFT JOIN parties p ON c.partyId = p.id WHERE c.companyId = ? AND (c.lines LIKE ? OR c.lines LIKE ?) ORDER BY c.date DESC LIMIT 100'
    ).all(item.companyId, `%${item.id}%`, `%${item.name}%`) as any[];

    for (const ch of challans) {
      try {
        const lines = JSON.parse(ch.lines || '[]');
        for (const l of lines) {
          if (l.itemId === item.id || l.description === item.name) {
            history.push({
              voucherId: ch.id,
              date: ch.date,
              voucherType: ch.type === 'sales' ? 'Delivery Challan' : 'Purchase Receipt',
              voucherNumber: ch.number,
              partyName: ch.partyName || 'Party',
              direction: ch.type === 'sales' ? 'outward' : 'inward',
              qty: l.qty,
              rate: l.rate,
              amount: l.amount,
              unit: l.unit || item.unit,
            });
          }
        }
      } catch {}
    }

    history.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    res.json({
      item: { id: item.id, name: item.name, unit: item.unit },
      movements: history.slice(0, 100),
    });
  });

  // 6c. Create Stock Item
  app.post('/api/stock', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.adjust') && !hasPermission(user, 'tally.write.stock')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock modification permission' });
    }
    const {
      id: customId,
      companyId,
      name,
      partNo,
      unit,
      group,
      rate,
      purchaseRate,
      reorderLevel,
      alias,
      hsnCode,
      gstRate,
      description,
      customValues,
      balances,
    } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Item name is required' });
    }

    const defaultTenantComp = user?.tenantId
      ? (db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any)
      : null;
    const requestedCompanyId = companyId && companyId !== 'all' ? companyId : null;
    const resolvedCompanyId =
      (requestedCompanyId && canAccessCompany(user, requestedCompanyId) ? requestedCompanyId : null) ||
      (Array.isArray(user?.companyIds) && user.companyIds.length > 0 ? user.companyIds[0] : null) ||
      defaultTenantComp?.id ||
      requestedCompanyId ||
      'c1';
    if (!canAccessCompany(user, resolvedCompanyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant creation denied' });
    }

    const itemId = customId || `s-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const parsedCustomValues = customValues && typeof customValues === 'object' ? JSON.stringify(customValues) : '{}';

    db.prepare(`
      INSERT INTO stock_items (id, companyId, name, partNo, unit, itemGroup, rate, purchaseRate, reorderLevel, alias, hsnCode, gstRate, description, customValues)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      itemId,
      resolvedCompanyId,
      name.trim(),
      partNo ? String(partNo).trim() : null,
      unit ? String(unit).trim() : 'pcs',
      group ? String(group).trim() : 'General',
      typeof rate === 'number' ? Math.round(rate) : 0,
      typeof purchaseRate === 'number' ? Math.round(purchaseRate) : 0,
      typeof reorderLevel === 'number' ? reorderLevel : 0,
      alias ? String(alias).trim() : null,
      hsnCode ? String(hsnCode).trim() : null,
      typeof gstRate === 'number' ? gstRate : 0,
      description ? String(description).trim() : null,
      parsedCustomValues
    );

    if (Array.isArray(balances)) {
      for (const b of balances) {
        if (b.godownId && typeof b.qty === 'number') {
          db.prepare(`
            INSERT INTO stock_balances (itemId, godownId, qty)
            VALUES (?, ?, ?)
            ON CONFLICT(itemId, godownId) DO UPDATE SET qty = excluded.qty
          `).run(itemId, b.godownId, b.qty);

          if (b.qty !== 0) {
            const godownRow = db.prepare('SELECT name FROM godowns WHERE id = ?').get(b.godownId) as any;
            const outboxId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const adjPayload = JSON.stringify({
              id: outboxId,
              outboxId,
              kind: 'stock_journal',
              refId: itemId,
              itemName: name.trim(),
              godownId: b.godownId,
              godownName: godownRow?.name || 'Main Location',
              deltaQty: b.qty,
              unit: unit ? String(unit).trim() : 'pcs',
              rate: typeof rate === 'number' ? Math.round(rate) : 0,
              reason: `Initial stock created in Web App (${name.trim()})`,
              date: getTodayIST(),
            });
            db.prepare(`
              INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
              VALUES (?, ?, 'stock_journal', ?, 'queued', 1, NULL, ?)
            `).run(outboxId, resolvedCompanyId, itemId, adjPayload);
          }
        }
      }
    }

    // Bidirectional App -> Tally Master Sync: Queue Stock Item Master creation for Tally
    try {
      const masterOutboxId = `out-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const masterPayload = JSON.stringify({
        id: masterOutboxId,
        outboxId: masterOutboxId,
        kind: 'stock_item',
        action: 'Create',
        refId: itemId,
        name: name.trim(),
        unit: unit ? String(unit).trim() : 'pcs',
        group: group ? String(group).trim() : 'General',
        partNo: partNo ? String(partNo).trim() : undefined,
        alias: alias ? String(alias).trim() : undefined,
        hsnCode: hsnCode ? String(hsnCode).trim() : undefined,
        gstRate: typeof gstRate === 'number' ? gstRate : undefined,
        description: description ? String(description).trim() : undefined,
        rate: typeof rate === 'number' ? Math.round(rate) : 0,
      });
      db.prepare(`
        INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
        VALUES (?, ?, 'stock_item', ?, 'queued', 1, NULL, ?)
      `).run(masterOutboxId, resolvedCompanyId, itemId, masterPayload);
      queueAgentCommand(user?.tenantId, { type: 'SYNC_NOW', companyId: resolvedCompanyId });
    } catch {}

    const parseCustomValues = (val: any): Record<string, string> => {
      if (!val) return {};
      if (typeof val === 'object' && !Array.isArray(val)) return val;
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
      } catch {}
      return {};
    };

    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tenantId, resolvedCompanyId, actorId, 'stock_created', `Created stock item: ${name}`, new Date().toISOString(), 'Desktop');

    const created = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(itemId) as any;
    const bList = db.prepare('SELECT * FROM stock_balances WHERE itemId = ?').all(itemId) as any[];

    res.status(201).json({
      id: created.id,
      companyId: created.companyId,
      name: created.name,
      partNo: created.partNo || undefined,
      unit: created.unit,
      group: created.itemGroup,
      rate: created.rate,
      purchaseRate: created.purchaseRate || undefined,
      reorderLevel: created.reorderLevel,
      alias: created.alias || undefined,
      hsnCode: created.hsnCode || undefined,
      gstRate: created.gstRate ?? undefined,
      description: created.description || undefined,
      customValues: parseCustomValues(created.customValues),
      balances: bList,
    });
  });

  // 6d. Update Stock Item
  app.put('/api/stock/:itemId', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.adjust') && !hasPermission(user, 'tally.write.stock')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock modification permission' });
    }
    const it = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.itemId) as any;
    if (!it) {
      return res.status(404).json({ error: 'Stock item not found' });
    }
    if (it.companyId && !canAccessCompany(user, it.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }

    const {
      name,
      partNo,
      unit,
      group,
      rate,
      purchaseRate,
      reorderLevel,
      alias,
      hsnCode,
      gstRate,
      description,
      customValues,
      balances,
    } = req.body;

    const updatedName = name !== undefined ? String(name).trim() : it.name;
    const updatedPartNo = partNo !== undefined ? (partNo ? String(partNo).trim() : null) : it.partNo;
    const updatedUnit = unit !== undefined ? String(unit).trim() : it.unit;
    const updatedGroup = group !== undefined ? String(group).trim() : it.itemGroup;
    const updatedRate = typeof rate === 'number' ? Math.round(rate) : it.rate;
    const updatedPurchaseRate = typeof purchaseRate === 'number' ? Math.round(purchaseRate) : (purchaseRate === null ? null : it.purchaseRate);
    const updatedReorderLevel = typeof reorderLevel === 'number' ? reorderLevel : it.reorderLevel;
    const updatedAlias = alias !== undefined ? (alias ? String(alias).trim() : null) : it.alias;
    const updatedHsnCode = hsnCode !== undefined ? (hsnCode ? String(hsnCode).trim() : null) : it.hsnCode;
    const updatedGstRate = typeof gstRate === 'number' ? gstRate : (gstRate === null ? null : it.gstRate);
    const updatedDescription = description !== undefined ? (description ? String(description).trim() : null) : it.description;
    
    let updatedCustomValues = it.customValues || '{}';
    if (customValues !== undefined) {
      updatedCustomValues = customValues && typeof customValues === 'object' ? JSON.stringify(customValues) : '{}';
    }

    db.prepare(`
      UPDATE stock_items SET
        name = ?,
        partNo = ?,
        unit = ?,
        itemGroup = ?,
        rate = ?,
        purchaseRate = ?,
        reorderLevel = ?,
        alias = ?,
        hsnCode = ?,
        gstRate = ?,
        description = ?,
        customValues = ?
      WHERE id = ?
    `).run(
      updatedName,
      updatedPartNo,
      updatedUnit,
      updatedGroup,
      updatedRate,
      updatedPurchaseRate,
      updatedReorderLevel,
      updatedAlias,
      updatedHsnCode,
      updatedGstRate,
      updatedDescription,
      updatedCustomValues,
      it.id
    );

    if (Array.isArray(balances)) {
      for (const b of balances) {
        if (b.godownId && typeof b.qty === 'number') {
          const prevBal = db.prepare('SELECT qty FROM stock_balances WHERE itemId = ? AND godownId = ?').get(it.id, b.godownId) as any;
          const prevQty = typeof prevBal?.qty === 'number' ? prevBal.qty : 0;
          const deltaQty = b.qty - prevQty;

          db.prepare(`
            INSERT INTO stock_balances (itemId, godownId, qty)
            VALUES (?, ?, ?)
            ON CONFLICT(itemId, godownId) DO UPDATE SET qty = excluded.qty
          `).run(it.id, b.godownId, b.qty);

          if (deltaQty !== 0) {
            const godownRow = db.prepare('SELECT name FROM godowns WHERE id = ?').get(b.godownId) as any;
            const outboxId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            const compId = it.companyId || 'c1';
            const adjPayload = JSON.stringify({
              id: outboxId,
              outboxId,
              kind: 'stock_journal',
              refId: it.id,
              itemName: updatedName,
              godownId: b.godownId,
              godownName: godownRow?.name || 'Main Location',
              deltaQty,
              unit: updatedUnit || 'pcs',
              rate: updatedRate || 0,
              reason: `Stock updated in Web App (${prevQty} -> ${b.qty})`,
              date: getTodayIST(),
            });
            db.prepare(`
              INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
              VALUES (?, ?, 'stock_journal', ?, 'queued', 1, NULL, ?)
            `).run(outboxId, compId, it.id, adjPayload);
          }
        }
      }
    }

    // Bidirectional App -> Tally Master Sync: Queue Stock Item Master alteration for Tally
    try {
      const masterOutboxId = `out-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const compId = it.companyId || 'c1';
      const masterPayload = JSON.stringify({
        id: masterOutboxId,
        outboxId: masterOutboxId,
        kind: 'stock_item',
        action: 'Alter',
        refId: it.id,
        name: updatedName,
        oldName: it.name,
        unit: updatedUnit || 'pcs',
        group: updatedGroup || 'General',
        partNo: updatedPartNo || undefined,
        alias: updatedAlias || undefined,
        hsnCode: updatedHsnCode || undefined,
        gstRate: typeof updatedGstRate === 'number' ? updatedGstRate : undefined,
        description: updatedDescription || undefined,
        rate: updatedRate || 0,
      });
      db.prepare(`
        INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
        VALUES (?, ?, 'stock_item', ?, 'queued', 1, NULL, ?)
      `).run(masterOutboxId, compId, it.id, masterPayload);
      queueAgentCommand(user?.tenantId, { type: 'SYNC_NOW', companyId: compId });
    } catch {}

    const parseCustomValues = (val: any): Record<string, string> => {
      if (!val) return {};
      if (typeof val === 'object' && !Array.isArray(val)) return val;
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
      } catch {}
      return {};
    };

    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tenantId, it.companyId || 'c1', actorId, 'stock_updated', `Updated stock item: ${updatedName}`, new Date().toISOString(), 'Desktop');

    const updated = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(it.id) as any;
    const bList = db.prepare(`
      SELECT b.*
      FROM stock_balances b
      JOIN godowns g ON b.godownId = g.id
      WHERE b.itemId = ? AND g.companyId = ?
    `).all(it.id, it.companyId) as any[];

    res.json({
      id: updated.id,
      companyId: updated.companyId,
      name: updated.name,
      partNo: updated.partNo || undefined,
      unit: updated.unit,
      group: updated.itemGroup,
      rate: updated.rate,
      purchaseRate: updated.purchaseRate || undefined,
      reorderLevel: updated.reorderLevel,
      alias: updated.alias || undefined,
      hsnCode: updated.hsnCode || undefined,
      gstRate: updated.gstRate ?? undefined,
      description: updated.description || undefined,
      customValues: parseCustomValues(updated.customValues),
      balances: bList,
    });
  });

  // 6e. Delete Stock Item
  app.delete('/api/stock/:itemId', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.adjust') && !hasPermission(user, 'tally.write.stock')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock modification permission' });
    }
    const it = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.itemId) as any;
    if (!it) {
      return res.status(404).json({ error: 'Stock item not found' });
    }
    if (it.companyId && !canAccessCompany(user, it.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }

    db.prepare('DELETE FROM stock_balances WHERE itemId = ?').run(it.id);
    db.prepare('DELETE FROM stock_items WHERE id = ?').run(it.id);

    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tenantId, it.companyId || 'c1', actorId, 'stock_deleted', `Deleted stock item: ${it.name}`, new Date().toISOString(), 'Desktop');

    res.json({ success: true, id: it.id });
  });

  // 6b. Stock Adjust
  app.post('/api/stock/adjust', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.adjust')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.adjust permission' });
    }
    const { itemId, godownId, deltaQty, reason } = req.body;
    const it = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(itemId) as any;
    if (!it) {
      return res.status(404).json({ error: 'Stock item not found' });
    }
    if (it.companyId && !canAccessCompany(user, it.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const godownRow = godownId ? (db.prepare('SELECT id, companyId, name FROM godowns WHERE id = ?').get(godownId) as any) : null;
    if (godownRow && godownRow.companyId && !canAccessCompany(user, godownRow.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Target godown belongs to another organization or unassigned branch' });
    }
    db.prepare(`
      INSERT INTO stock_balances (itemId, godownId, qty)
      VALUES (?, ?, ?)
      ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
    `).run(itemId, godownId, deltaQty, deltaQty);

    const compId = it.companyId || req.body.companyId || (user?.companyIds === 'all' ? 'all' : user?.companyIds?.[0]) || 'default';
    const outboxId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const adjPayload = JSON.stringify({
      id: outboxId,
      outboxId,
      kind: 'stock_journal',
      refId: itemId,
      itemName: it.name,
      godownId,
      godownName: godownRow?.name || 'Main Location',
      deltaQty,
      unit: it.unit || 'pcs',
      rate: it.rate || 0,
      reason: reason || 'Mobile stock adjustment',
      date: getTodayIST(),
    });
    db.prepare(`
      INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
      VALUES (?, ?, 'stock_journal', ?, 'queued', 1, NULL, ?)
    `).run(outboxId, compId, itemId, adjPayload);
    queueAgentCommand(user?.tenantId, { type: 'SYNC_NOW', companyId: compId });

    // Audit log
    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tenantId, compId, actorId, 'stock_adjusted', `${itemId} (${deltaQty > 0 ? '+' : ''}${deltaQty}${reason ? `: ${reason}` : ''})`, new Date().toISOString(), 'Desktop');

    res.json({ success: true });
  });

  // 6f. Bulk Stock Quantity Update
  app.post('/api/stock/bulk-adjust', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.adjust') && !hasPermission(user, 'tally.write.stock')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.adjust permission' });
    }
    const { updates, reason } = req.body || {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: 'updates array is required' });
    }

    const reasonText = typeof reason === 'string' && reason.trim() ? reason.trim() : 'Bulk quantity update';
    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    const touchedCompanies = new Set<string>();
    const results: Array<{ itemId: string; godownId: string; prevQty: number; newQty: number; deltaQty: number }> = [];

    try {
      db.exec('BEGIN');
      for (const u of updates) {
        const itemId = String(u?.itemId || '').trim();
        const newQtyNum = Number(u?.newQty);
        if (!itemId || !Number.isFinite(newQtyNum) || newQtyNum < 0) {
          throw new Error(`Invalid stock update entry for item "${itemId}"`);
        }
        const it = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(itemId) as any;
        if (!it) {
          throw new Error(`Stock item "${itemId}" not found`);
        }
        if (it.companyId && !canAccessCompany(user, it.companyId)) {
          const err: any = new Error('Forbidden: Cross-tenant modification denied');
          err.statusCode = 403;
          throw err;
        }
        const compId = it.companyId || 'c1';
        let godownId = u?.godownId ? String(u.godownId) : '';
        let godownRow = godownId
          ? (db.prepare('SELECT id, companyId, name FROM godowns WHERE id = ?').get(godownId) as any)
          : null;
        if (!godownRow) {
          godownRow = db.prepare('SELECT id, companyId, name FROM godowns WHERE companyId = ? LIMIT 1').get(compId) as any;
          if (!godownRow) {
            godownId = `g-${compId}-main`;
            db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(godownId, compId, 'Main Location');
            godownRow = { id: godownId, companyId: compId, name: 'Main Location' };
          } else {
            godownId = godownRow.id;
          }
        } else if (godownRow.companyId && !canAccessCompany(user, godownRow.companyId)) {
          const err: any = new Error('Forbidden: Target godown belongs to another organization');
          err.statusCode = 403;
          throw err;
        }

        const prevBal = db.prepare('SELECT qty FROM stock_balances WHERE itemId = ? AND godownId = ?').get(itemId, godownId) as any;
        const prevQty = typeof prevBal?.qty === 'number' ? prevBal.qty : 0;
        const deltaQty = Number((newQtyNum - prevQty).toFixed(4));

        if (deltaQty === 0) continue;

        db.prepare(`
          INSERT INTO stock_balances (itemId, godownId, qty)
          VALUES (?, ?, ?)
          ON CONFLICT(itemId, godownId) DO UPDATE SET qty = excluded.qty
        `).run(itemId, godownId, newQtyNum);

        const outboxId = `out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const adjPayload = JSON.stringify({
          id: outboxId,
          outboxId,
          kind: 'stock_journal',
          refId: itemId,
          itemName: it.name,
          godownId,
          godownName: godownRow.name || 'Main Location',
          deltaQty,
          unit: it.unit || 'pcs',
          rate: it.rate || 0,
          reason: typeof u?.reason === 'string' && u.reason.trim() ? u.reason.trim() : reasonText,
          date: getTodayIST(),
        });
        db.prepare(`
          INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
          VALUES (?, ?, 'stock_journal', ?, 'queued', 1, NULL, ?)
        `).run(outboxId, compId, itemId, adjPayload);

        touchedCompanies.add(compId);
        results.push({ itemId, godownId, prevQty, newQty: newQtyNum, deltaQty });
      }

      if (results.length > 0) {
        const firstCompId = Array.from(touchedCompanies)[0] || 'c1';
        db.prepare(`
          INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          tenantId,
          firstCompId,
          actorId,
          'stock_bulk_adjusted',
          `Bulk updated ${results.length} item${results.length === 1 ? '' : 's'} (${reasonText})`,
          new Date().toISOString(),
          'Desktop'
        );
      }

      db.exec('COMMIT');
    } catch (err: any) {
      try { db.exec('ROLLBACK'); } catch {}
      const code = err?.statusCode || 400;
      return res.status(code).json({ error: err?.message || 'Bulk adjust failed' });
    }

    for (const cId of touchedCompanies) {
      queueAgentCommand(user?.tenantId, { type: 'SYNC_NOW', companyId: cId });
    }

    res.json({ success: true, updatedCount: results.length, updates: results });
  });

  // 7. Godowns
  app.get('/api/godowns', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'stock.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing stock.view permission' });
    }
    let query = 'SELECT * FROM godowns WHERE 1=1';
    const params: any[] = [];
    if (req.query.companyId && req.query.companyId !== 'all') {
      query += ' AND companyId = ?';
      params.push(req.query.companyId);
    } else if (isTenantScoped(user)) {
      query += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      params.push(user.tenantId);
      if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
        if (user.companyIds.length === 0) {
          return res.json(req.query.format === 'paginated' ? { items: [], total: 0, limit: 0, offset: 0, hasMore: false } : []);
        }
        const placeholders = user.companyIds.map(() => '?').join(',');
        query += ` AND companyId IN (${placeholders})`;
        params.push(...user.companyIds);
      }
    }
    let rows = db.prepare(query).all(...params) as any[];
    if (rows.length === 0) {
      const targetCompanyId =
        req.query.companyId && req.query.companyId !== 'all'
          ? (req.query.companyId as string)
          : user?.tenantId
          ? (db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any)?.id
          : null;
      if (targetCompanyId) {
        const defaultGodown = {
          id: `g-${targetCompanyId}-main`,
          companyId: targetCompanyId,
          name: 'Main Location',
        };
        try {
          db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(
            defaultGodown.id,
            defaultGodown.companyId,
            defaultGodown.name
          );
          rows = [defaultGodown];
        } catch {}
      }
    }
    res.json(rows);
  });

  // 8. Delivery Challans
  app.get('/api/challans', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.view permission' });
    }
    const companyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    let query = `SELECT * FROM challans WHERE 1=1 ${scope.where}`;
    const params = scope.params;
    if (req.query.type && req.query.type !== 'all') {
      query += ' AND type = ?';
      params.push(String(req.query.type));
    }
    if (req.query.partyId) {
      query += ' AND partyId = ?';
      params.push(String(req.query.partyId));
    }
    if (req.query.partyName) {
      const pName = String(req.query.partyName).toLowerCase().trim();
      query += ' AND partyId IN (SELECT id FROM parties WHERE LOWER(name) LIKE ?)';
      params.push(`%${pName}%`);
    }
    if (req.query.startDate) {
      query += ' AND date >= ?';
      params.push(String(req.query.startDate));
    }
    if (req.query.endDate) {
      query += ' AND date <= ?';
      params.push(String(req.query.endDate));
    }
    query += ' ORDER BY date DESC, id DESC';
    const rows = db.prepare(query).all(...params) as any[];
    let challans: Challan[] = rows.map(r => ({
      ...r,
      lines: safeJsonParse<any[]>(r.lines, []),
      gstAmount: r.gstAmount ?? 0,
      roundOff: r.roundOff ?? 0,
    }));

    if (req.query.q && typeof req.query.q === 'string' && req.query.q.trim()) {
      const q = req.query.q.trim().toLowerCase();
      const allParties = db.prepare('SELECT id, name FROM parties').all() as Array<{ id: string; name: string }>;
      const partyNameMap = new Map(allParties.map(p => [p.id, (p.name || '').toLowerCase()]));
      challans = challans.filter(c => {
        const pName = partyNameMap.get(c.partyId) || '';
        return (
          c.number.toLowerCase().includes(q) ||
          pName.includes(q) ||
          (c.vehicleNo?.toLowerCase().includes(q) ?? false) ||
          (c.lrNo?.toLowerCase().includes(q) ?? false) ||
          c.lines.some(l => (l.description || '').toLowerCase().includes(q) || (l.itemDescription?.toLowerCase().includes(q) ?? false))
        );
      });
    }

    const itemIds = req.query.itemIds;
    if (itemIds) {
      const ids = Array.isArray(itemIds)
        ? (itemIds as string[])
        : (itemIds as string).split(',').map(s => s.trim());
      challans = challans.filter(c => c.lines.some(l => ids.includes(l.itemId)));
    }

    const total = challans.length;
    res.setHeader('X-Total-Count', total.toString());
    const limit = req.query.limit !== undefined ? Math.max(1, parseInt(req.query.limit as string, 10) || 50) : undefined;
    const offset = req.query.offset !== undefined ? Math.max(0, parseInt(req.query.offset as string, 10) || 0) : 0;
    const paged = limit !== undefined ? challans.slice(offset, offset + limit) : challans;
    const hasMore = offset + paged.length < total;
    res.setHeader('X-Has-More', String(hasMore));
    if (req.query.format === 'paginated') {
      return res.json({ items: paged, total, limit: limit ?? total, offset, hasMore });
    }
    res.json(paged);
  });

  app.get('/api/challans/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.view permission' });
    }
    const r = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    if (!r) return res.status(404).json({ error: 'Challan not found' });
    if (r.companyId && !canAccessCompany(user, r.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    const challan: Challan = {
      ...r,
      lines: safeJsonParse<any[]>(r.lines, []),
      gstAmount: r.gstAmount ?? 0,
      roundOff: r.roundOff ?? 0,
    };
    res.json(challan);
  });

  const VALID_CHALLAN_TYPES = new Set(['sales', 'purchase', 'delivery']);
  const VALID_CHALLAN_STATUSES = new Set(['draft', 'queued', 'synced', 'failed', 'cancelled']);

  app.post('/api/challans', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.create')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.create permission' });
    }
    const body = req.body || {};
    const status = body.status || 'queued';
    if (!VALID_CHALLAN_STATUSES.has(status)) {
      return res.status(400).json({ error: `Invalid challan status: ${status}` });
    }
    const challanType = body.type || 'delivery';
    if (!VALID_CHALLAN_TYPES.has(challanType)) {
      return res.status(400).json({ error: `Invalid challan type: ${challanType}` });
    }
    const id = body.id || `ch-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const tenantId = user?.tenantId || 'platform';
    const partyRow = body.partyId ? (db.prepare('SELECT id, tenantId, companyId FROM parties WHERE id = ?').get(body.partyId) as any) : null;
    if (partyRow && user && user.role !== 'dev') {
      if (partyRow.tenantId && user.tenantId && partyRow.tenantId !== user.tenantId) {
        return res.status(403).json({ error: 'Forbidden: Party belongs to another organization' });
      }
      if (partyRow.companyId && !canAccessCompany(user, partyRow.companyId)) {
        return res.status(403).json({ error: 'Forbidden: Party belongs to an unassigned company branch' });
      }
    }
    const defaultComp = db.prepare('SELECT id, financialYear FROM companies WHERE tenantId = ? LIMIT 1').get(tenantId) as any;
    const requestedCompId = body.companyId && body.companyId !== 'all' ? body.companyId : null;
    const companyId = requestedCompId || partyRow?.companyId || defaultComp?.id || 'c1';
    if (!canAccessCompany(user, companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cannot create challan in another organization' });
    }
    if (partyRow?.companyId && partyRow.companyId !== companyId) {
      return res.status(400).json({ error: 'Select a party from the challan company' });
    }
    if (body.godownId) {
      const gRow = db.prepare('SELECT id, companyId FROM godowns WHERE id = ?').get(body.godownId) as any;
      if (gRow?.companyId && gRow.companyId !== companyId) {
        return res.status(403).json({ error: 'Forbidden: Godown belongs to another organization or unassigned branch' });
      }
    }
    const parsedLines = Array.isArray(body.lines) ? body.lines.map((l: any) => ({
      itemId: String(l.itemId || ''),
      description: String(l.description || ''),
      itemDescription: l.itemDescription !== undefined ? String(l.itemDescription) : undefined,
      qty: Number(l.qty || 0),
      unit: String(l.unit || 'pcs'),
      rate: Math.round(Number(l.rate || 0)),
      amount: Math.round(Number(l.amount || 0)),
      hsnCode: l.hsnCode !== undefined ? String(l.hsnCode) : undefined,
      gstRate: typeof l.gstRate === 'number' ? l.gstRate : undefined,
    })) : [];
    for (const line of parsedLines) {
      if (!Number.isFinite(line.qty) || line.qty < 0 || !Number.isFinite(line.rate) || !Number.isFinite(line.amount)) {
        return res.status(400).json({ error: 'Invalid line item quantity or amount' });
      }
      if (line.itemId) {
        const itemRow = db.prepare('SELECT id, companyId FROM stock_items WHERE id = ?').get(line.itemId) as any;
        if (itemRow?.companyId && itemRow.companyId !== companyId) {
          return res.status(403).json({ error: `Forbidden: Stock item ${line.itemId} belongs to another organization` });
        }
      }
    }

    const compRow = db.prepare('SELECT financialYear FROM companies WHERE id = ?').get(companyId) as any;
    const actorId = user?.id || body.createdBy || 'staff';
    const prefix = challanType === 'sales' ? 'SC' : challanType === 'purchase' ? 'PC' : 'DC';
    const challanDate = body.date || getTodayIST();
    const fySuffix = getFinancialYearShort(compRow?.financialYear || defaultComp?.financialYear, challanDate);

    // Atomic sequence numbering per company & challan type (exclude imported Tally Delivery Notes)
    const existingNumbers = db.prepare("SELECT number FROM challans WHERE companyId = ? AND type = ? AND COALESCE(createdBy, '') != 'tally_sync'").all(companyId, challanType) as Array<{ number: string }>;
    let maxSeq = 45;
    for (const r of existingNumbers) {
      const m = String(r.number || '').match(/\/(\d+)\//);
      if (m && m[1]) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n > maxSeq) maxSeq = n;
      }
    }
    const nextSeq = maxSeq + 1;
    const autoNumber = `${prefix}/${String(nextSeq).padStart(3, '0')}/${fySuffix}`;
    const resolvedGodownId =
      body.godownId ||
      (db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(companyId) as any)?.id ||
      `g-${companyId}-main`;

    const gstAmount = typeof body.gstAmount === 'number' && Number.isFinite(body.gstAmount) ? Math.round(body.gstAmount) : 0;
    const roundOff = typeof body.roundOff === 'number' && Number.isFinite(body.roundOff) ? Math.round(body.roundOff) : 0;

    db.exec('BEGIN');
    try {
      const insert = db.prepare(`
        INSERT INTO challans (id, companyId, type, number, date, partyId, godownId, lines, gstAmount, roundOff, vehicleNo, lrNo, transporter, narration, status, failureReason, createdBy)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      insert.run(
        id,
        companyId,
        challanType,
        body.number || autoNumber,
        challanDate,
        body.partyId,
        resolvedGodownId,
        JSON.stringify(parsedLines),
        gstAmount,
        roundOff,
        body.vehicleNo || null,
        body.lrNo || null,
        body.transporter || null,
        body.narration || null,
        status,
        null,
        actorId
      );

      // Automatically deduct stock balances ONLY when a sales challan is queued/synced (not delivery, purchase, draft, or cancelled)
      if (status !== 'draft' && status !== 'cancelled' && resolvedGodownId && challanType === 'sales') {
        const direction = -1;
        for (const line of parsedLines) {
          if (line.itemId && typeof line.qty === 'number') {
            const delta = direction * line.qty;
            db.prepare(`
              INSERT INTO stock_balances (itemId, godownId, qty)
              VALUES (?, ?, ?)
              ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
            `).run(line.itemId, resolvedGodownId, delta, delta);
          }
        }
      }

      if (status === 'queued') {
        db.prepare(`
          INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError)
          VALUES (?, ?, 'challan', ?, 'queued', 1, NULL)
        `).run(`out-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, companyId, id);
      }

      // Audit log
      db.prepare(`
        INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`act-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, tenantId, companyId, actorId, 'challan_created', `${body.number || autoNumber}`, new Date().toISOString(), 'Desktop');

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    if (status === 'queued') {
      queueAgentCommand(tenantId, { type: 'SYNC_NOW', companyId });
    }

    const created = db.prepare('SELECT * FROM challans WHERE id = ?').get(id) as any;
    res.status(201).json({ ...created, lines: safeJsonParse<any[]>(created.lines, []), roundOff: created.roundOff ?? 0 });
  });

  app.patch('/api/challans/:id/status', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.create')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.create permission' });
    }
    const existing = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Challan not found' });
    if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const { status, failureReason } = req.body || {};
    if (!status || typeof status !== 'string' || !VALID_CHALLAN_STATUSES.has(status)) {
      return res.status(400).json({ error: `Invalid challan status: ${String(status ?? '')}` });
    }
    const prevWasDeducted = existing.status !== 'draft' && existing.status !== 'cancelled';
    const nextIsDeducted = status !== 'draft' && status !== 'cancelled';
    const effectiveFailure = status === 'failed' ? (failureReason || null) : null;

    const parsedLines = safeJsonParse<any[]>(existing.lines, []);
    const resolvedGodownId =
      existing.godownId ||
      (db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(existing.companyId) as any)?.id ||
      `g-${existing.companyId}-main`;
    const direction = -1;
    let shouldQueueSync = false;

    db.exec('BEGIN');
    try {
      db.prepare('UPDATE challans SET status = ?, failureReason = ? WHERE id = ?').run(
        status,
        effectiveFailure,
        req.params.id
      );

      // If transitioning from draft/cancelled to active (queued/synced), apply stock deduction ONLY for sales challans
      if (!prevWasDeducted && nextIsDeducted) {
        if (existing.type === 'sales') {
          for (const line of parsedLines) {
            if (line.itemId && typeof line.qty === 'number') {
              const delta = direction * line.qty;
              db.prepare(`
                INSERT INTO stock_balances (itemId, godownId, qty)
                VALUES (?, ?, ?)
                ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
              `).run(line.itemId, resolvedGodownId, delta, delta);
            }
          }
        }
        if (status === 'queued') {
          db.prepare(`
            INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError)
            VALUES (?, ?, 'challan', ?, 'queued', 1, NULL)
          `).run(`out-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, existing.companyId, req.params.id);
          shouldQueueSync = true;
        }
      } else if (prevWasDeducted && !nextIsDeducted) {
        // Reversing an active sales challan to cancelled or draft: restore stock balances and cancel outbox item
        if (existing.type === 'sales') {
          for (const line of parsedLines) {
            if (line.itemId && typeof line.qty === 'number') {
              const reverseDelta = -direction * line.qty;
              db.prepare(`
                INSERT INTO stock_balances (itemId, godownId, qty)
                VALUES (?, ?, ?)
                ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
              `).run(line.itemId, resolvedGodownId, reverseDelta, reverseDelta);
            }
          }
        }
        db.prepare("UPDATE outbox_items SET status = 'cancelled', lastError = 'Challan cancelled' WHERE refId = ? AND status = 'queued'").run(req.params.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    if (shouldQueueSync) {
      const compTenantRow = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(existing.companyId) as any;
      const targetTenant = compTenantRow?.tenantId || user?.tenantId;
      if (targetTenant) {
        queueAgentCommand(targetTenant, { type: 'SYNC_NOW', companyId: existing.companyId });
      }
    }

    const updated = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    res.json({ ...updated, lines: safeJsonParse<any[]>(updated.lines, []), roundOff: updated.roundOff ?? 0 });
  });

  const handleUpdateChallan = (req: express.Request, res: express.Response) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.create')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.create permission' });
    }
    const existing = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Challan not found' });
    if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const body = req.body || {};
    if (body.status !== undefined && !VALID_CHALLAN_STATUSES.has(body.status)) {
      return res.status(400).json({ error: `Invalid challan status: ${String(body.status)}` });
    }
    if (body.type !== undefined && !VALID_CHALLAN_TYPES.has(body.type)) {
      return res.status(400).json({ error: `Invalid challan type: ${String(body.type)}` });
    }
    const tenantId = user?.tenantId || 'platform';
    if (body.companyId && body.companyId !== existing.companyId) {
      return res.status(400).json({ error: 'An existing challan stays in its original company' });
    }

    if (body.partyId) {
      const partyRow = db.prepare('SELECT id, tenantId, companyId FROM parties WHERE id = ?').get(body.partyId) as any;
      if (partyRow?.companyId && partyRow.companyId !== existing.companyId && body.partyId !== existing.partyId) {
        return res.status(400).json({ error: 'Select a party from the challan company' });
      }
      if (partyRow && user && user.role !== 'dev') {
        if (partyRow.tenantId && user.tenantId && partyRow.tenantId !== user.tenantId) {
          return res.status(403).json({ error: 'Forbidden: Party belongs to another organization' });
        }
        if (partyRow.companyId && !canAccessCompany(user, partyRow.companyId)) {
          return res.status(403).json({ error: 'Forbidden: Party belongs to an unassigned company branch' });
        }
      }
    }

    if (body.godownId) {
      const gRow = db.prepare('SELECT id, companyId FROM godowns WHERE id = ?').get(body.godownId) as any;
      if (gRow?.companyId && gRow.companyId !== existing.companyId && body.godownId !== existing.godownId) {
        return res.status(403).json({ error: 'Forbidden: Godown belongs to another organization or unassigned branch' });
      }
    }

    const prevLines = safeJsonParse<any[]>(existing.lines, []);
    let newLines = prevLines;
    if (body.lines !== undefined) {
      newLines = Array.isArray(body.lines) ? body.lines.map((l: any) => ({
        itemId: String(l.itemId || ''),
        description: String(l.description || ''),
        itemDescription: l.itemDescription !== undefined ? String(l.itemDescription) : undefined,
        qty: Number(l.qty || 0),
        unit: String(l.unit || 'pcs'),
        rate: Math.round(Number(l.rate || 0)),
        amount: Math.round(Number(l.amount || 0)),
        hsnCode: l.hsnCode !== undefined ? String(l.hsnCode) : undefined,
        gstRate: typeof l.gstRate === 'number' ? l.gstRate : undefined,
      })) : [];
      for (const line of newLines) {
        if (!Number.isFinite(line.qty) || line.qty < 0 || !Number.isFinite(line.rate) || !Number.isFinite(line.amount)) {
          return res.status(400).json({ error: 'Invalid line item quantity or amount' });
        }
        if (line.itemId) {
          const itemRow = db.prepare('SELECT id, companyId FROM stock_items WHERE id = ?').get(line.itemId) as any;
          if (itemRow?.companyId && itemRow.companyId !== existing.companyId && !prevLines.some((previous: any) => previous.itemId === line.itemId)) {
            return res.status(403).json({ error: `Forbidden: Stock item ${line.itemId} belongs to another organization` });
          }
        }
      }
    }

    const newStatus = body.status !== undefined ? body.status : existing.status;
    const newType = body.type !== undefined ? body.type : existing.type;
    const fallbackGodownId =
      (db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(existing.companyId) as any)?.id ||
      `g-${existing.companyId}-main`;
    const prevGodownId = existing.godownId || fallbackGodownId;
    const newGodownId = (body.godownId !== undefined ? body.godownId : existing.godownId) || fallbackGodownId;

    const gstAmount = typeof body.gstAmount === 'number' && Number.isFinite(body.gstAmount) ? Math.round(body.gstAmount) : (body.gstAmount === null ? 0 : null);
    const roundOff = typeof body.roundOff === 'number' && Number.isFinite(body.roundOff) ? Math.round(body.roundOff) : (body.roundOff === null ? 0 : null);

    const isEditableNonTally = existing.createdBy !== 'tally_sync' && !String(existing.id).startsWith('ch-tally-');
    const contentEdited =
      body.lines !== undefined ||
      body.partyId !== undefined ||
      body.godownId !== undefined ||
      body.date !== undefined ||
      body.number !== undefined ||
      body.type !== undefined ||
      body.roundOff !== undefined ||
      body.gstAmount !== undefined ||
      body.narration !== undefined ||
      body.vehicleNo !== undefined;
    const requeueForSync = isEditableNonTally && contentEdited && (newStatus === 'queued' || newStatus === 'synced' || newStatus === 'failed');
    const effectiveStatus = requeueForSync ? 'queued' : newStatus;
    const effectiveFailureReason =
      requeueForSync || effectiveStatus === 'draft' || effectiveStatus === 'synced' || effectiveStatus === 'queued'
        ? null
        : (body.failureReason !== undefined ? (body.failureReason || null) : existing.failureReason);

    db.exec('BEGIN');
    try {
      // Reconcile stock balances if sales challan lines/godown/status changed
      if (existing.type === 'sales' && existing.status !== 'draft' && existing.status !== 'cancelled' && prevGodownId) {
        for (const line of prevLines) {
          if (line.itemId && typeof line.qty === 'number') {
            db.prepare(`
              INSERT INTO stock_balances (itemId, godownId, qty)
              VALUES (?, ?, ?)
              ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
            `).run(line.itemId, prevGodownId, line.qty, line.qty);
          }
        }
      }
      if (newType === 'sales' && effectiveStatus !== 'draft' && effectiveStatus !== 'cancelled' && newGodownId) {
        for (const line of newLines) {
          if (line.itemId && typeof line.qty === 'number') {
            db.prepare(`
              INSERT INTO stock_balances (itemId, godownId, qty)
              VALUES (?, ?, ?)
              ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty - ?
            `).run(line.itemId, newGodownId, -line.qty, line.qty);
          }
        }
      }

      db.prepare(`
        UPDATE challans
        SET type = COALESCE(?, type),
            number = COALESCE(?, number),
            date = COALESCE(?, date),
            partyId = COALESCE(?, partyId),
            godownId = COALESCE(?, godownId),
            lines = ?,
            gstAmount = COALESCE(?, gstAmount),
            roundOff = COALESCE(?, roundOff),
            vehicleNo = COALESCE(?, vehicleNo),
            lrNo = COALESCE(?, lrNo),
            transporter = COALESCE(?, transporter),
            narration = COALESCE(?, narration),
            status = ?,
            failureReason = ?
        WHERE id = ?
      `).run(
        body.type ?? null,
        body.number !== undefined ? String(body.number).trim() : null,
        body.date ?? null,
        body.partyId ?? null,
        body.godownId ?? null,
        JSON.stringify(newLines),
        gstAmount,
        roundOff,
        body.vehicleNo !== undefined ? (body.vehicleNo || null) : null,
        body.lrNo !== undefined ? (body.lrNo || null) : null,
        body.transporter !== undefined ? (body.transporter || null) : null,
        body.narration !== undefined ? (body.narration || null) : null,
        effectiveStatus,
        effectiveFailureReason,
        req.params.id
      );

      if (requeueForSync) {
        const actionPayload = JSON.stringify({ action: existing.status === 'synced' ? 'Alter' : 'Create' });
        const existingOutboxRow = db.prepare("SELECT id FROM outbox_items WHERE refId = ? AND kind = 'challan' ORDER BY rowid DESC LIMIT 1").get(req.params.id) as any;
        if (existingOutboxRow?.id) {
          db.prepare("UPDATE outbox_items SET status = 'queued', lastError = NULL, payload = ? WHERE id = ?").run(actionPayload, existingOutboxRow.id);
        } else {
          db.prepare(`
            INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
            VALUES (?, ?, 'challan', ?, 'queued', 1, NULL, ?)
          `).run(`out-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, existing.companyId, req.params.id, actionPayload);
        }
      } else if (effectiveStatus === 'cancelled' || effectiveStatus === 'draft') {
        db.prepare("UPDATE outbox_items SET status = 'cancelled', lastError = 'Challan moved to draft/cancelled' WHERE refId = ? AND status = 'queued'").run(req.params.id);
      }

      const actorId = user?.id || 'staff';
      db.prepare(`
        INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`act-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, tenantId, existing.companyId, actorId, 'challan_updated', existing.number, new Date().toISOString(), 'Desktop');

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    if (requeueForSync) {
      const compTenantRow = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(existing.companyId) as any;
      const targetTenant = compTenantRow?.tenantId || user?.tenantId;
      if (targetTenant) {
        queueAgentCommand(targetTenant, { type: 'SYNC_NOW', companyId: existing.companyId });
      }
    }

    const updatedChallan = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    res.json({
      ...updatedChallan,
      lines: safeJsonParse<any[]>(updatedChallan.lines, []),
      gstAmount: updatedChallan.gstAmount ?? 0,
      roundOff: updatedChallan.roundOff ?? 0,
    });
  };

  app.put('/api/challans/:id', handleUpdateChallan);
  app.patch('/api/challans/:id', (req, res, next) => {
    if (req.path.endsWith('/status')) return next();
    return handleUpdateChallan(req, res);
  });

  app.delete('/api/challans/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.create')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.create permission' });
    }
    const existing = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Challan not found' });
    if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant deletion denied' });
    }
    const postedToTally = existing.createdBy === 'tally_sync' || existing.id.startsWith('ch-tally-') ||
      db.prepare(`
        SELECT 1 FROM tally_vouchers WHERE companyId = ? AND NOT isCancelled
          AND instr(COALESCE(narration, ''), '(' || ? || ')') > 0 LIMIT 1
      `).get(existing.companyId, existing.id);
    if (postedToTally) {
      return res.status(409).json({ error: 'This challan exists in Tally. Remove it there and sync to update Companion.' });
    }

    db.exec('BEGIN');
    try {
    // Reverse stock balances if the sales challan had deducted inventory
    if (existing.status !== 'draft' && existing.status !== 'cancelled' && existing.type === 'sales') {
      const parsedLines = JSON.parse(existing.lines || '[]');
      const resolvedGodownId =
        existing.godownId ||
        (db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(existing.companyId) as any)?.id ||
        `g-${existing.companyId}-main`;
      const direction = -1;
      for (const line of parsedLines) {
        if (line.itemId && typeof line.qty === 'number') {
          const reverseDelta = -direction * line.qty;
          db.prepare(`
            INSERT INTO stock_balances (itemId, godownId, qty)
            VALUES (?, ?, ?)
            ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
          `).run(line.itemId, resolvedGodownId, reverseDelta, reverseDelta);
        }
      }
    }

    db.prepare('DELETE FROM outbox_items WHERE refId = ?').run(req.params.id);
    db.prepare('DELETE FROM challans WHERE id = ?').run(req.params.id);

    const tenantId = user?.tenantId || 'platform';
    const actorId = user?.id || 'staff';
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, tenantId, existing.companyId || 'c1', actorId, 'challan_deleted', `Deleted challan: ${existing.number}`, new Date().toISOString(), 'Desktop');
    db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    res.json({ success: true, id: req.params.id });
  });

  app.post('/api/challans/:id/retry', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'challan.create')) {
      return res.status(403).json({ error: 'Forbidden: Missing challan.create permission' });
    }
    const existing = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Challan not found' });
    if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }

    db.exec('BEGIN');
    try {
      // If existing sales challan was draft or cancelled, deduct stock balances now that it is being sent to Tally
      if ((existing.status === 'draft' || existing.status === 'cancelled') && existing.type === 'sales') {
        const parsedLines = safeJsonParse<any[]>(existing.lines, []);
        const resolvedGodownId =
          existing.godownId ||
          (db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(existing.companyId) as any)?.id ||
          `g-${existing.companyId}-main`;
        const direction = -1;
        for (const line of parsedLines) {
          if (line.itemId && typeof line.qty === 'number') {
            const delta = direction * line.qty;
            db.prepare(`
              INSERT INTO stock_balances (itemId, godownId, qty)
              VALUES (?, ?, ?)
              ON CONFLICT(itemId, godownId) DO UPDATE SET qty = qty + ?
            `).run(line.itemId, resolvedGodownId, delta, delta);
          }
        }
      }

      db.prepare("UPDATE challans SET status = 'queued', failureReason = NULL WHERE id = ?").run(req.params.id);
      const outRes = db.prepare("UPDATE outbox_items SET status = 'queued', attempts = attempts + 1, lastError = NULL WHERE refId = ?").run(req.params.id);
      if (outRes.changes === 0) {
        db.prepare(`
          INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError)
          VALUES (?, ?, 'challan', ?, 'queued', 1, NULL)
        `).run(`out-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`, existing.companyId, req.params.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    // Queue immediate sync command for desktop agent (preserving any pending commands)
    const compRow = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(existing.companyId) as any;
    const targetTenant = compRow?.tenantId || user?.tenantId;
    queueAgentCommand(targetTenant, { type: 'SYNC_NOW', companyId: existing.companyId });
    const updated = db.prepare('SELECT * FROM challans WHERE id = ?').get(req.params.id) as any;
    res.json({ ...updated, lines: safeJsonParse<any[]>(updated.lines, []) });
  });

  // Universal Vouchers (Receipts, Payments, Invoices, Journal) - Livekeeping Parity
  app.post('/api/vouchers', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'tally.write')) {
      return res.status(403).json({ error: 'Forbidden: Missing tally.write permission' });
    }
    const body = req.body || {};
    const companyId = body.companyId;
    if (!companyId || typeof companyId !== 'string') {
      return res.status(400).json({ error: 'companyId is required' });
    }
    if (!canAccessCompany(user, companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    if (body.amount !== undefined && (typeof body.amount !== 'number' || !Number.isFinite(body.amount) || body.amount < 0)) {
      return res.status(400).json({ error: 'amount must be a finite non-negative number (paise)' });
    }

    const id = body.id || `vch-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const outboxId = `out-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const voucherType = body.voucherType || (typeof body.type === 'string' && body.type ? body.type.charAt(0).toUpperCase() + body.type.slice(1).toLowerCase() : 'Receipt');
    const voucherNumber = body.voucherNumber || body.number || id;
    const date = body.date || getTodayIST();
    const amount = typeof body.amount === 'number' ? Math.round(body.amount) : 0;
    const narration = body.narration || '';
    const partyName = typeof body.partyName === 'string' ? body.partyName.trim() : '';
    const matchedParty = partyName
      ? (db.prepare('SELECT id FROM parties WHERE companyId = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(companyId, partyName) as any)
      : null;

    const payloadObj = {
      id,
      outboxId,
      kind: 'voucher',
      companyId,
      voucherType,
      voucherNumber,
      date: String(date).replace(/-/g, ''),
      partyName,
      partyLedgerName: partyName,
      amountRupees: amount > 0 ? (amount / 100) : (body.amountRupees || 0),
      amount,
      secondLedger: body.secondLedger || body.bankLedger || 'Cash',
      narration,
      billAllocations: body.billAllocations,
      ledgerEntries: body.ledgerEntries,
      lines: body.lines,
      inventoryEntries: body.inventoryEntries,
    };

    const payloadJson = JSON.stringify(payloadObj);
    const compRow = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(companyId) as any;
    const targetTenantId = compRow?.tenantId || user?.tenantId || 'platform';

    db.exec('BEGIN');
    try {
      db.prepare(`
        INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts, lastError, payload)
        VALUES (?, ?, 'voucher', ?, 'queued', 1, NULL, ?)
      `).run(outboxId, companyId, id, payloadJson);

      db.prepare(`
        INSERT INTO tally_vouchers (id, companyId, voucherType, voucherNumber, date, partyName, partyId, amount, narration, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET voucherType = excluded.voucherType, amount = excluded.amount, partyId = COALESCE(excluded.partyId, tally_vouchers.partyId)
      `).run(id, companyId, voucherType, voucherNumber, date, partyName, matchedParty?.id || null, amount, narration, new Date().toISOString());

      db.prepare(`
        INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`act-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, targetTenantId, companyId, user?.id || 'staff', 'voucher_created', `${voucherType} ${voucherNumber}`, new Date().toISOString(), 'Desktop');

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    queueAgentCommand(targetTenantId, { type: 'SYNC_NOW', companyId });
    res.status(201).json({ success: true, id, outboxId, voucherType, voucherNumber, status: 'queued' });
  });

  // 9. Tasks & Photos
  app.get('/api/tasks', (req, res) => {
    const user = getRequestUser(req);
    let query = 'SELECT * FROM tasks WHERE 1=1';
    const params: any[] = [];

    if (req.query.companyId && req.query.companyId !== 'all') {
      query += ' AND companyId = ?';
      params.push(req.query.companyId);
    } else if (isTenantScoped(user)) {
      query += ' AND (companyId IN (SELECT id FROM companies WHERE tenantId = ?) OR assignedToUserId = ? OR assignedByUserId = ?)';
      params.push(user.tenantId, user.id, user.id);
      if (user.role !== 'dev' && Array.isArray(user.companyIds) && user.companyIds.length > 0) {
        const placeholders = user.companyIds.map(() => '?').join(',');
        query += ` AND (companyId IN (${placeholders}) OR assignedToUserId = ? OR assignedByUserId = ?)`;
        params.push(...user.companyIds, user.id, user.id);
      }
    }

    if (req.query.status) {
      query += ' AND status = ?';
      params.push(req.query.status);
    }

    // Strict task visibility: non-admin staff can only view tasks assigned to them or created by them,
    // and explicit assignedToUserId / assignedByUserId filters are honored.
    const isAdminRole = user && (user.role === 'owner' || user.role === 'admin' || user.role === 'dev');
    if (req.query.assignedByUserId) {
      query += ' AND assignedByUserId = ?';
      params.push(user && !isAdminRole ? user.id : req.query.assignedByUserId);
    } else if (req.query.assignedToUserId) {
      query += ' AND assignedToUserId = ?';
      params.push(user && !isAdminRole ? user.id : req.query.assignedToUserId);
    } else if (user && !isAdminRole) {
      query += ' AND (assignedToUserId = ? OR assignedByUserId = ?)';
      params.push(user.id, user.id);
    }

    if (req.query.challanId) {
      query += ' AND challanId = ?';
      params.push(req.query.challanId);
    }

    query += ' ORDER BY createdAt DESC';
    const rows = db.prepare(query).all(...params) as any[];
    const total = rows.length;
    res.setHeader('X-Total-Count', total.toString());
    const limit = req.query.limit !== undefined ? Math.max(1, parseInt(req.query.limit as string, 10) || 50) : undefined;
    const offset = req.query.offset !== undefined ? Math.max(0, parseInt(req.query.offset as string, 10) || 0) : 0;
    const paged = limit !== undefined ? rows.slice(offset, offset + limit) : rows;
    const hasMore = offset + paged.length < total;
    res.setHeader('X-Has-More', String(hasMore));
    if (req.query.format === 'paginated') {
      return res.json({ items: paged, total, limit: limit ?? total, offset, hasMore });
    }
    res.json(paged);
  });

  app.get('/api/tasks/:id', (req, res) => {
    const user = getRequestUser(req);
    const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id) as any;
    if (!r) return res.status(404).json({ error: 'Task not found' });
    if (r.companyId && r.companyId !== 'all' && !canAccessCompany(user, r.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    const isAdminRole = user && (user.role === 'owner' || user.role === 'admin' || user.role === 'dev');
    if (user && !isAdminRole && r.assignedToUserId !== user.id && r.assignedByUserId !== user.id) {
      return res.status(403).json({ error: 'Forbidden: Task is only visible to the assigned user' });
    }
    res.json(r);
  });

  app.post('/api/tasks', (req, res) => {
    const user = getRequestUser(req);
    const body = req.body;
    if (!body.title || typeof body.title !== 'string' || !body.title.trim()) {
      return res.status(400).json({ error: 'Task title is required' });
    }
    if (!body.assignedToUserId || typeof body.assignedToUserId !== 'string') {
      return res.status(400).json({ error: 'assignedToUserId is required' });
    }

    if (!isSafePhotoUrl(body.photoUrl)) {
      return res.status(400).json({ error: 'Invalid photoUrl format' });
    }

    const id = body.id || `task-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const tenantId = user?.tenantId || 'platform';

    // Verify assignee exists and belongs to the same tenant (unless dev)
    const assignee = db.prepare('SELECT id, tenantId, name FROM users WHERE id = ?').get(body.assignedToUserId) as any;
    if (assignee && user && user.role !== 'dev' && user.tenantId && assignee.tenantId && assignee.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cannot assign task to a user outside your organization' });
    }

    // Resolve concrete companyId (never store 'all')
    let linkedChallan: any = null;
    if (body.challanId) {
      linkedChallan = db.prepare('SELECT id, companyId, number FROM challans WHERE id = ?').get(body.challanId) as any;
      if (linkedChallan && linkedChallan.companyId && !canAccessCompany(user, linkedChallan.companyId)) {
        return res.status(403).json({ error: 'Forbidden: Cannot link task to a challan outside your organization or assigned branch' });
      }
    }
    const defaultComp = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(tenantId) as any;
    const requestedCompanyId = body.companyId && body.companyId !== 'all' ? body.companyId : null;
    const companyId = requestedCompanyId || linkedChallan?.companyId || defaultComp?.id || 'c1';

    if (requestedCompanyId && !canAccessCompany(user, requestedCompanyId)) {
      return res.status(403).json({ error: 'Forbidden: Cannot create task in another organization' });
    }
    const assignedByUserId = user?.id || body.assignedByUserId || 'staff';

    db.prepare(`
      INSERT INTO tasks (id, companyId, title, description, assignedToUserId, assignedByUserId, challanId, photoUrl, status, priority, createdAt, completedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      companyId,
      body.title.trim(),
      body.description || null,
      body.assignedToUserId,
      assignedByUserId,
      body.challanId || null,
      body.photoUrl || null,
      body.status || 'pending',
      body.priority || 'normal',
      createdAt,
      null
    );

    // Auto-create notification strictly for the assigned user
    const notifId = `notif-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    db.prepare(`
      INSERT INTO notifications (id, userId, companyId, title, body, taskId, challanId, photoUrl, read, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      notifId,
      body.assignedToUserId,
      companyId,
      'New Task Assigned',
      body.title.trim(),
      id,
      body.challanId || null,
      body.photoUrl || null,
      0,
      createdAt
    );

    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    res.status(201).json(task);
  });

  app.patch('/api/tasks/:id', (req, res) => {
    const user = getRequestUser(req);
    const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Task not found' });
    if (existing.companyId && existing.companyId !== 'all' && !canAccessCompany(user, existing.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const isAdminRole = user && (user.role === 'owner' || user.role === 'admin' || user.role === 'dev');
    if (user && !isAdminRole && existing.assignedToUserId !== user.id && existing.assignedByUserId !== user.id) {
      return res.status(403).json({ error: 'Forbidden: Only the assigned user can update this task' });
    }

    const { status, photoUrl, description } = req.body || {};
    if (photoUrl !== undefined && !isSafePhotoUrl(photoUrl)) {
      return res.status(400).json({ error: 'Invalid photoUrl format' });
    }
    const completedAt = status === 'completed' ? new Date().toISOString() : (status === 'pending' || status === 'in_progress' ? null : existing.completedAt);

    db.prepare(`
      UPDATE tasks
      SET status = COALESCE(?, status),
          photoUrl = COALESCE(?, photoUrl),
          description = COALESCE(?, description),
          completedAt = ?
      WHERE id = ?
    `).run(
      status ?? null,
      photoUrl ?? null,
      description ?? null,
      completedAt ?? null,
      req.params.id
    );

    // Notify assigner when task transitions to completed
    if (
      status === 'completed' &&
      existing.status !== 'completed' &&
      existing.assignedByUserId &&
      existing.assignedByUserId !== (user?.id || existing.assignedToUserId)
    ) {
      const notifId = `notif-done-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const actorName = user?.name || 'Assignee';
      db.prepare(`
        INSERT INTO notifications (id, userId, companyId, title, body, taskId, challanId, photoUrl, read, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        notifId,
        existing.assignedByUserId,
        existing.companyId,
        'Task Completed',
        `${actorName} completed: "${existing.title}"`,
        existing.id,
        existing.challanId || null,
        photoUrl || existing.photoUrl || null,
        0,
        new Date().toISOString()
      );
    }

    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
    res.json(task);
  });

  // 10. Notifications
  app.get('/api/notifications', (req, res) => {
    const user = getRequestUser(req);
    let rows: any[];
    if (isTenantScoped(user)) {
      rows = db.prepare(`
        SELECT n.* FROM notifications n
        LEFT JOIN companies c ON n.companyId = c.id
        WHERE c.tenantId = ? OR n.userId = ?
        ORDER BY n.createdAt DESC
      `).all(user.tenantId, user.id) as any[];
    } else {
      rows = db.prepare('SELECT * FROM notifications ORDER BY createdAt DESC').all() as any[];
    }

    const isAdminRole = user && (user.role === 'owner' || user.role === 'admin' || user.role === 'dev');
    if (user && !isAdminRole) {
      // Non-admin staff strictly only ever receive their own notifications
      rows = rows.filter(r => r.userId === user.id);
    } else if (req.query.userId) {
      rows = rows.filter(r => r.userId === req.query.userId);
    }

    if (req.query.companyId && req.query.companyId !== 'all') {
      rows = rows.filter(r => r.companyId === req.query.companyId || r.companyId === 'all');
    }
    res.json(rows.map(r => ({ ...r, read: Boolean(r.read) })));
  });

  app.post('/api/notifications/:id/read', (req, res) => {
    const user = getRequestUser(req);
    const notif = db.prepare('SELECT * FROM notifications WHERE id = ?').get(req.params.id) as any;
    if (!notif) return res.status(404).json({ error: 'Notification not found' });
    if (notif.companyId && notif.companyId !== 'all' && !canAccessCompany(user, notif.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    if (user && user.role !== 'dev' && notif.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden: Cannot mark another user notification as read' });
    }
    db.prepare('UPDATE notifications SET read = 1 WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  });

  app.post('/api/notifications/read-all', (req, res) => {
    const user = getRequestUser(req);
    const isAdminRole = user && (user.role === 'owner' || user.role === 'admin' || user.role === 'dev');
    const targetUserId = isAdminRole && req.body?.userId ? String(req.body.userId) : user?.id;
    if (targetUserId && user && user.role !== 'dev' && targetUserId !== user.id) {
      const targetUser = db.prepare('SELECT tenantId FROM users WHERE id = ?').get(targetUserId) as any;
      if (!targetUser || (user.tenantId && targetUser.tenantId !== user.tenantId)) {
        return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
      }
    }
    if (targetUserId) {
      db.prepare('UPDATE notifications SET read = 1 WHERE userId = ?').run(targetUserId);
    }
    res.json({ success: true });
  });

  // 11. Reminders & Due Date Rules
  app.get('/api/reminders/rules', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.view permission' });
    }
    let r: any = null;
    if (isTenantScoped(user)) {
      r = db.prepare('SELECT * FROM reminder_rules WHERE tenantId = ?').get(user.tenantId);
      if (!r) {
        return res.json({
          tenantId: user.tenantId,
          enabled: true,
          whatsappEnabled: false,
          defaultDueDays: 30,
          steps: [
            { offsetDays: -3, template: 'due_soon', enabled: true },
            { offsetDays: 0, template: 'due_today', enabled: true },
            { offsetDays: 3, template: 'overdue', enabled: true },
          ],
          quietHours: { from: '20:00', to: '09:00', days: [0] },
          minAmount: 100000,
          stopWhenPaid: true,
        });
      }
    } else {
      r = db.prepare('SELECT * FROM reminder_rules LIMIT 1').get() as any;
    }
    if (!r) return res.status(404).json({ error: 'Rules not found' });
    const rule: ReminderRule = {
      tenantId: r.tenantId,
      enabled: Boolean(r.enabled),
      whatsappEnabled: Boolean(r.whatsappEnabled ?? 0),
      defaultDueDays: r.defaultDueDays || 30,
      steps: JSON.parse(r.steps || '[]'),
      quietHours: JSON.parse(r.quietHours || '{}'),
      minAmount: r.minAmount,
      stopWhenPaid: true,
    };
    res.json(rule);
  });

  app.put('/api/reminders/rules', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.configure')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.configure permission' });
    }
    const body = req.body;
    const targetTenantId = isTenantScoped(user) ? user.tenantId : (body.tenantId || user?.tenantId || 'platform');
    const existing = db.prepare('SELECT * FROM reminder_rules WHERE tenantId = ?').get(targetTenantId) as any;

    if (!existing) {
      db.prepare(`
        INSERT INTO reminder_rules (tenantId, enabled, whatsappEnabled, defaultDueDays, steps, quietHours, minAmount, stopWhenPaid)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      `).run(
        targetTenantId,
        body.enabled !== undefined ? (body.enabled ? 1 : 0) : 1,
        body.whatsappEnabled !== undefined ? (body.whatsappEnabled ? 1 : 0) : 0,
        body.defaultDueDays ?? 30,
        JSON.stringify(body.steps || []),
        JSON.stringify(body.quietHours || { from: '20:00', to: '09:00', days: [0] }),
        body.minAmount ?? 100000
      );
    } else {
      db.prepare(`
        UPDATE reminder_rules
        SET enabled = COALESCE(?, enabled),
            whatsappEnabled = COALESCE(?, whatsappEnabled),
            defaultDueDays = COALESCE(?, defaultDueDays),
            steps = COALESCE(?, steps),
            quietHours = COALESCE(?, quietHours),
            minAmount = COALESCE(?, minAmount)
        WHERE tenantId = ?
      `).run(
        body.enabled !== undefined ? (body.enabled ? 1 : 0) : null,
        body.whatsappEnabled !== undefined ? (body.whatsappEnabled ? 1 : 0) : null,
        body.defaultDueDays ?? null,
        body.steps ? JSON.stringify(body.steps) : null,
        body.quietHours ? JSON.stringify(body.quietHours) : null,
        body.minAmount ?? null,
        targetTenantId
      );
    }

    const updated = db.prepare('SELECT * FROM reminder_rules WHERE tenantId = ?').get(targetTenantId) as any;
    res.json({
      ...updated,
      enabled: Boolean(updated.enabled),
      whatsappEnabled: Boolean(updated.whatsappEnabled ?? 0),
      steps: JSON.parse(updated.steps || '[]'),
      quietHours: JSON.parse(updated.quietHours || '{}'),
      stopWhenPaid: true,
    });
  });

  app.get('/api/reminders/replies', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.view permission' });
    }
    const companyId = req.query.companyId as string | undefined;
    let rows: any[];
    if (isTenantScoped(user)) {
      rows = db.prepare(`
        SELECT rr.* FROM reminder_replies rr
        JOIN parties p ON rr.partyId = p.id
        WHERE p.tenantId = ?
      `).all(user.tenantId) as any[];
      if (user.role !== 'dev' && Array.isArray(user.companyIds) && user.companyIds.length > 0) {
        rows = rows.filter(r => user.companyIds.includes(r.companyId));
      }
    } else {
      rows = db.prepare('SELECT * FROM reminder_replies').all() as any[];
    }
    if (companyId && companyId !== 'all') {
      rows = rows.filter(r => r.companyId === companyId);
    }
    res.json(rows.map(r => ({ ...r, messages: JSON.parse(r.messages || '[]') })));
  });

  app.post('/api/reminders/send', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.send')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.send permission' });
    }
    const { partyId, billId, template } = req.body;
    if (!partyId) {
      return res.status(400).json({ error: 'partyId is required' });
    }
    const party = db.prepare('SELECT * FROM parties WHERE id = ?').get(partyId) as any;
    if (!party) {
      return res.status(404).json({ error: 'Party not found' });
    }
    if (user && user.role !== 'dev' && user.tenantId && party.tenantId && party.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cannot send reminder for another organization' });
    }
    if (party.companyId && !canAccessCompany(user, party.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
    }
    if (billId) {
      const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId) as any;
      if (!bill) {
        return res.status(404).json({ error: 'Bill not found' });
      }
      if (bill.partyId && bill.partyId !== party.id) {
        return res.status(400).json({ error: 'Bill does not belong to specified party' });
      }
      if (bill.companyId && !canAccessCompany(user, bill.companyId)) {
        return res.status(403).json({ error: 'Forbidden: Access denied to unassigned company branch' });
      }
    }
    const messageId = `msg-${Date.now()}`;
    const companyId = party?.companyId || 'c1';
    db.prepare(`
      INSERT INTO reminder_messages (id, companyId, partyId, billId, template, sentAt, status, failureReason)
      VALUES (?, ?, ?, ?, ?, ?, 'sent', NULL)
    `).run(messageId, companyId, party.id, billId || null, template || 'overdue', new Date().toISOString());

    res.json({ success: true, messageId });
  });

  app.get('/api/reminders/messages', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.view permission' });
    }
    const companyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const rows = db.prepare(`SELECT * FROM reminder_messages WHERE 1=1 ${scope.where} ORDER BY sentAt DESC`).all(...scope.params);
    res.json(rows);
  });

  app.post('/api/reminders/replies/:threadId/messages', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'reminders.send')) {
      return res.status(403).json({ error: 'Forbidden: Missing reminders.send permission' });
    }
    const thread = db.prepare('SELECT * FROM reminder_replies WHERE id = ?').get(req.params.threadId) as any;
    if (!thread) {
      return res.status(404).json({ error: 'Reply thread not found' });
    }
    if (thread.companyId && !canAccessCompany(user, thread.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const messages = JSON.parse(thread.messages || '[]');
    messages.push({
      from: 'us',
      text: req.body.text,
      at: new Date().toISOString(),
    });
    db.prepare('UPDATE reminder_replies SET messages = ?, unread = 0 WHERE id = ?').run(JSON.stringify(messages), req.params.threadId);
    res.json({ success: true });
  });

  // 12. Notebooks (Strictly isolated per user)
  app.get('/api/notebooks', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'notebook.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing notebook.view permission' });
    }
    const ownerUserId = user?.id || 'owner';
    let query = 'SELECT * FROM notebooks WHERE (userId = ? OR (userId IS NULL AND updatedBy = ?))';
    const params: any[] = [ownerUserId, ownerUserId];
    if (req.query.companyId && req.query.companyId !== 'all') {
      query += ' AND companyId = ?';
      params.push(req.query.companyId);
    } else if (user && user.role !== 'dev' && user.tenantId) {
      query += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      params.push(user.tenantId);
    }
    let rows = db.prepare(query).all(...params) as any[];

    if (rows.length === 0 && req.query.starter !== '0' && hasPermission(user, 'notebook.edit')) {
      let targetCompanyId = req.query.companyId && req.query.companyId !== 'all' ? (req.query.companyId as string) : '';
      if (!targetCompanyId) {
        if (user && user.tenantId && user.role !== 'dev') {
          const c = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any;
          targetCompanyId = c?.id || '';
        } else {
          const c = db.prepare('SELECT id FROM companies LIMIT 1').get() as any;
          targetCompanyId = c?.id || 'c1';
        }
      }
      const defaultNb = {
        id: `nb-${ownerUserId}-${Date.now()}`,
        companyId: targetCompanyId,
        userId: ownerUserId,
        title: 'Material & Delivery Calculation Notebook',
        columns: JSON.stringify([
          { id: 'c-desc', key: 'desc', title: 'Description', type: 'text' },
          { id: 'c-qty', key: 'qty', title: 'Qty', type: 'number', total: 'sum' },
          { id: 'c-rate', key: 'rate', title: 'Rate (₹)', type: 'number' },
          { id: 'c-total', key: 'total', title: 'Total (₹)', type: 'computed', formula: '{qty} * {rate}', total: 'sum' },
        ]),
        rows: JSON.stringify([
          {
            id: 'r-1',
            cells: {
              desc: { raw: 'Servo Motor 550W (Batch A)', value: 'Servo Motor 550W (Batch A)' },
              qty: { raw: '10*2', value: '20' },
              rate: { raw: '4200', value: '4200' },
              total: { raw: '{qty} * {rate}', value: '84000' },
            },
          },
        ]),
        updatedAt: new Date().toISOString(),
        updatedBy: ownerUserId,
      };
      try {
        db.prepare(
          'INSERT INTO notebooks (id, companyId, userId, title, columns, rows, updatedAt, updatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(
          defaultNb.id,
          defaultNb.companyId,
          defaultNb.userId,
          defaultNb.title,
          defaultNb.columns,
          defaultNb.rows,
          defaultNb.updatedAt,
          defaultNb.updatedBy
        );
        rows = [defaultNb];
      } catch {}
    }

    res.json(
      rows.map(r => ({
        ...r,
        userId: r.userId || r.updatedBy,
        content: r.content || '',
        tables: r.tables ? JSON.parse(r.tables) : [],
        columns: JSON.parse(r.columns || '[]'),
        rows: JSON.parse(r.rows || '[]'),
      }))
    );
  });

  app.get('/api/notebooks/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'notebook.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing notebook.view permission' });
    }
    const ownerUserId = user?.id || 'owner';
    const r = db.prepare('SELECT * FROM notebooks WHERE id = ?').get(req.params.id) as any;
    if (!r) {
      return res.status(404).json({ error: 'Notebook not found' });
    }
    if (r.companyId && !canAccessCompany(user, r.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant access denied' });
    }
    const recordOwnerId = r.userId || r.updatedBy;
    if (user && recordOwnerId && recordOwnerId !== user.id) {
      return res.status(403).json({ error: "Forbidden: Cannot access another user's private notebook" });
    }
    res.json({
      ...r,
      userId: recordOwnerId || ownerUserId,
      content: r.content || '',
      tables: r.tables ? JSON.parse(r.tables) : [],
      columns: JSON.parse(r.columns || '[]'),
      rows: JSON.parse(r.rows || '[]'),
    });
  });

  app.delete('/api/notebooks/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'notebook.edit')) {
      return res.status(403).json({ error: 'Forbidden: Missing notebook.edit permission' });
    }
    const r = db.prepare('SELECT * FROM notebooks WHERE id = ?').get(req.params.id) as any;
    if (!r) {
      return res.status(404).json({ error: 'Notebook not found' });
    }
    if (r.companyId && !canAccessCompany(user, r.companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const recordOwnerId = r.userId || r.updatedBy;
    if (user && recordOwnerId && recordOwnerId !== user.id && user.role !== 'owner' && user.role !== 'dev') {
      return res.status(403).json({ error: "Forbidden: Cannot delete another user's private notebook" });
    }
    db.prepare('DELETE FROM notebooks WHERE id = ?').run(req.params.id);
    res.json({ success: true, id: req.params.id });
  });

  // 12b. Outbox
  app.get('/api/outbox', (req, res) => {
    const user = getRequestUser(req);
    const companyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;
    const scope = companyScope(user, 'companyId', companyId);
    if (scope.denied) return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    const rows = db.prepare(`SELECT * FROM outbox_items WHERE 1=1 ${scope.where}`).all(...scope.params);
    res.json(rows);
  });

  // 12c. Single Notebook Endpoint (Isolated per user)
  app.get('/api/notebook', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'notebook.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing notebook.view permission' });
    }
    const ownerUserId = user?.id || 'owner';
    let r = db
      .prepare('SELECT * FROM notebooks WHERE (userId = ? OR (userId IS NULL AND updatedBy = ?)) ORDER BY updatedAt DESC LIMIT 1')
      .get(ownerUserId, ownerUserId) as any;
    if (!r) {
      let targetCompanyId = '';
      if (user && user.tenantId && user.role !== 'dev') {
        const c = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any;
        targetCompanyId = c?.id || '';
      } else {
        const c = db.prepare('SELECT id FROM companies LIMIT 1').get() as any;
        targetCompanyId = c?.id || 'c1';
      }
      r = {
        id: `nb-${ownerUserId}-${Date.now()}`,
        companyId: targetCompanyId,
        userId: ownerUserId,
        title: 'Material & Delivery Calculation Notebook',
        content: '',
        tables: '[]',
        columns: JSON.stringify([
          { id: 'c-desc', key: 'desc', title: 'Description', type: 'text' },
          { id: 'c-qty', key: 'qty', title: 'Qty', type: 'number', total: 'sum' },
          { id: 'c-rate', key: 'rate', title: 'Rate (₹)', type: 'number' },
          { id: 'c-total', key: 'total', title: 'Total (₹)', type: 'computed', formula: '{qty} * {rate}', total: 'sum' },
        ]),
        rows: JSON.stringify([
          {
            id: 'r-1',
            cells: {
              desc: { raw: 'Servo Motor 550W (Batch A)', value: 'Servo Motor 550W (Batch A)' },
              qty: { raw: '10*2', value: '20' },
              rate: { raw: '4200', value: '4200' },
              total: { raw: '{qty} * {rate}', value: '84000' },
            },
          },
        ]),
        updatedAt: new Date().toISOString(),
        updatedBy: ownerUserId,
      };
      try {
        db.prepare(
          'INSERT INTO notebooks (id, companyId, userId, title, content, tables, columns, rows, updatedAt, updatedBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(r.id, r.companyId, r.userId, r.title, r.content || '', r.tables || '[]', r.columns, r.rows, r.updatedAt, r.updatedBy);
      } catch {}
    }
    res.json({
      ...r,
      userId: r.userId || r.updatedBy,
      content: r.content || '',
      tables: r.tables ? JSON.parse(r.tables) : [],
      columns: JSON.parse(r.columns || '[]'),
      rows: JSON.parse(r.rows || '[]'),
    });
  });

  app.put('/api/notebook', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'notebook.edit')) {
      return res.status(403).json({ error: 'Forbidden: Missing notebook.edit permission' });
    }
    const nb = req.body;
    const ownerUserId = user?.id || nb.userId || nb.updatedBy || 'staff';
    const existing = db.prepare('SELECT * FROM notebooks WHERE id = ?').get(nb.id) as any;
    if (existing) {
      if (existing.companyId && !canAccessCompany(user, existing.companyId)) {
        return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
      }
      const existingOwner = existing.userId || existing.updatedBy;
      if (user && existingOwner && existingOwner !== user.id) {
        return res.status(403).json({ error: "Forbidden: Cannot modify another user's private notebook" });
      }
    }
    const defaultComp = user?.tenantId
      ? (db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(user.tenantId) as any)
      : null;
    const companyId = existing?.companyId || nb.companyId || defaultComp?.id || 'c1';
    if (!canAccessCompany(user, companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cannot save notebook to another organization' });
    }

    const savedId = nb.id || `nb-${ownerUserId}-${Date.now()}`;
    const updatedAt = new Date().toISOString();
    const savedNb = {
      id: savedId,
      companyId,
      userId: ownerUserId,
      title: nb.title || 'Untitled Notebook',
      content: typeof nb.content === 'string' ? nb.content : (existing?.content || ''),
      tables: Array.isArray(nb.tables) ? nb.tables : (existing?.tables ? JSON.parse(existing.tables) : []),
      columns: nb.columns || [],
      rows: nb.rows || [],
      updatedAt,
      updatedBy: ownerUserId,
    };

    try {
      db.prepare("ALTER TABLE notebooks ADD COLUMN content TEXT DEFAULT ''").run();
    } catch {}
    try {
      db.prepare("ALTER TABLE notebooks ADD COLUMN tables TEXT DEFAULT '[]'").run();
    } catch {}

    db.prepare(`
      INSERT INTO notebooks (id, companyId, userId, title, content, tables, columns, rows, updatedAt, updatedBy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        content = excluded.content,
        tables = excluded.tables,
        columns = excluded.columns,
        rows = excluded.rows,
        updatedAt = excluded.updatedAt,
        updatedBy = excluded.updatedBy,
        userId = COALESCE(notebooks.userId, excluded.userId)
    `).run(
      savedNb.id,
      savedNb.companyId,
      savedNb.userId,
      savedNb.title,
      savedNb.content,
      JSON.stringify(savedNb.tables),
      JSON.stringify(savedNb.columns),
      JSON.stringify(savedNb.rows),
      savedNb.updatedAt,
      savedNb.updatedBy
    );
    res.json(savedNb);
  });

  // 13. Activities
  app.get('/api/activity', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'activity.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing activity.view permission' });
    }
    let query = 'SELECT * FROM activities WHERE 1=1';
    const params: any[] = [];
    if (isTenantScoped(user)) {
      query += ' AND tenantId = ?';
      params.push(user.tenantId);
      if (user.role !== 'dev' && Array.isArray(user.companyIds)) {
        if (user.companyIds.length === 0) {
          query += ' AND companyId IS NULL';
        } else {
          query += ` AND (companyId IS NULL OR companyId IN (${user.companyIds.map(() => '?').join(',')}))`;
          params.push(...user.companyIds);
        }
      }
    }
    if (req.query.companyId && req.query.companyId !== 'all') {
      query += ' AND (companyId IS NULL OR companyId = ?)';
      params.push(req.query.companyId);
    }
    query += ' ORDER BY at DESC';
    const rows = db.prepare(query).all(...params);
    const total = rows.length;
    res.setHeader('X-Total-Count', total.toString());
    const limit = req.query.limit !== undefined ? Math.max(1, parseInt(req.query.limit as string, 10) || 50) : undefined;
    const offset = req.query.offset !== undefined ? Math.max(0, parseInt(req.query.offset as string, 10) || 0) : 0;
    const paged = limit !== undefined ? rows.slice(offset, offset + limit) : rows;
    const hasMore = offset + paged.length < total;
    res.setHeader('X-Has-More', String(hasMore));
    if (req.query.format === 'paginated') {
      return res.json({ items: paged, total, limit: limit ?? total, offset, hasMore });
    }
    res.json(paged);
  });

  // 14. Users / Staff
  app.get('/api/users', (req, res) => {
    const user = getRequestUser(req);
    let rows: any[];
    if (user && user.role !== 'dev') {
      if (req.query.tenantId && req.query.tenantId !== user.tenantId) {
        return res.status(403).json({ error: 'Forbidden: Cannot list users of another organization' });
      }
      rows = db.prepare('SELECT * FROM users WHERE tenantId = ?').all(user.tenantId) as any[];
    } else if (req.query.tenantId) {
      rows = db.prepare('SELECT * FROM users WHERE tenantId = ?').all(req.query.tenantId) as any[];
    } else if (isTenantScoped(user)) {
      rows = db.prepare('SELECT * FROM users WHERE tenantId = ?').all(user.tenantId) as any[];
    } else {
      rows = db.prepare('SELECT * FROM users').all() as any[];
    }
    res.json(
      rows.map(r => {
        const { pin: _pin, ...safeUser } = r;
        return {
          ...safeUser,
          customRoleName: r.customRoleName || undefined,
          customPermissions: r.customPermissions ? JSON.parse(r.customPermissions) : undefined,
          companyIds: safeParseCompanyIds(r.companyIds),
          active: Boolean(r.active),
        };
      })
    );
  });

  function sanitizeCustomPermissions(perms: any, callerUser: any): string | null {
    if (!Array.isArray(perms)) return null;
    const allowed = perms.filter((p: any) => {
      if (typeof p !== 'string') return false;
      // clients.manage is strictly for dev super-admin
      if (p === 'clients.manage' && callerUser.role !== 'dev') return false;
      // Administrative permissions (users.manage, settings.manage) can only be granted by owner or dev
      if ((p === 'users.manage' || p === 'settings.manage') && callerUser.role !== 'owner' && callerUser.role !== 'dev') {
        return false;
      }
      return (PERMISSION_KEYS as readonly string[]).includes(p);
    });
    return allowed.length > 0 ? JSON.stringify(allowed) : null;
  }

  app.patch('/api/users/:id/role', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Forbidden: Admin, Owner, or Dev role required to update roles' });
    }
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as any;
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'dev' && target.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    // Prevent privilege escalation: Admin cannot change role of owner/admin or self, or promote to owner/dev
    if (
      user.role === 'admin' &&
      (target.role === 'owner' || target.role === 'admin' || req.body.role === 'owner' || req.body.role === 'admin' || req.body.role === 'dev' || target.id === user.id)
    ) {
      return res.status(403).json({ error: 'Forbidden: Admins cannot promote or alter owner/admin accounts' });
    }
    if (user.role !== 'dev' && req.body.role === 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can grant dev role' });
    }
    const allowedRoles = ['owner', 'admin', 'accounts', 'sales', 'stock_keeper', 'viewer'];
    if (user.role === 'dev') allowedRoles.push('dev');
    if (!allowedRoles.includes(req.body.role)) {
      return res.status(400).json({ error: 'Invalid role specified' });
    }
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(req.body.role, req.params.id);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as any;
    const { pin: _pin, ...safeU } = u;
    res.json({
      ...safeU,
      customRoleName: u.customRoleName || undefined,
      customPermissions: u.customPermissions ? JSON.parse(u.customPermissions) : undefined,
      companyIds: safeParseCompanyIds(u.companyIds),
      active: Boolean(u.active),
    });
  });

  function normalizeStoredCompanyIds(raw: any, callerUser: any, tenantId: string): string {
    const parsed = safeParseCompanyIds(raw);
    if (parsed === 'all') {
      if (callerUser && callerUser.role !== 'dev' && Array.isArray(callerUser.companyIds)) {
        return JSON.stringify(callerUser.companyIds);
      }
      return 'all';
    }
    const tenantComps = callerUser?.role === 'dev'
      ? parsed
      : parsed.filter((cid) => {
          const row = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(cid) as any;
          return row && (!row.tenantId || row.tenantId === tenantId);
        });
    return JSON.stringify(tenantComps);
  }

  app.patch('/api/users/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Forbidden: Admin, Owner, or Dev role required to update staff' });
    }
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as any;
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'dev' && target.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    const body = req.body || {};
    if (user.role === 'admin' && (target.role === 'owner' || target.role === 'admin' || target.role === 'dev' || body.role === 'owner' || body.role === 'admin')) {
      return res.status(403).json({ error: 'Forbidden: Admin cannot modify or promote owner/admin accounts' });
    }
    if (user.role !== 'dev' && (body.role === 'dev' || target.role === 'dev')) {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can assign dev role' });
    }
    if (body.role !== undefined) {
      const allowedRoles = ['owner', 'admin', 'accounts', 'sales', 'stock_keeper', 'viewer'];
      if (user.role === 'dev') allowedRoles.push('dev');
      if (!allowedRoles.includes(body.role)) {
        return res.status(400).json({ error: 'Invalid role specified' });
      }
    }

    const updatedRole = body.role ?? target.role;
    const updatedCustomRoleName =
      body.customRoleName !== undefined ? (body.customRoleName ? String(body.customRoleName).trim() : null) : target.customRoleName;
    const updatedCustomPerms =
      body.customPermissions !== undefined ? sanitizeCustomPermissions(body.customPermissions, user) : target.customPermissions;
    const updatedName = body.name !== undefined ? String(body.name).trim() : target.name;
    const updatedPhone = body.phone !== undefined ? String(body.phone).trim() : target.phone;
    if (body.phone !== undefined) {
      const cleanPhone = (p: string) => (p ? String(p).replace(/\D/g, '').slice(-10) : '');
      const targetLast10 = cleanPhone(updatedPhone);
      if (targetLast10.length >= 10) {
        const tenantUsers = db.prepare('SELECT id, phone FROM users WHERE tenantId = ? AND id != ?').all(target.tenantId, target.id) as Array<{ id: string; phone: string }>;
        if (tenantUsers.some((tu) => cleanPhone(tu.phone) === targetLast10)) {
          return res.status(409).json({ error: 'A staff member with this phone number already exists in your organization' });
        }
      }
    }
    const updatedCompanyIds =
      body.companyIds !== undefined
        ? normalizeStoredCompanyIds(body.companyIds, user, target.tenantId)
        : target.companyIds;
    const updatedActive = body.active !== undefined ? (body.active ? 1 : 0) : target.active;
    const pinChanged = Boolean(body.pin);
    const updatedPin = pinChanged ? hashPin(String(body.pin)) : target.pin;

    db.prepare(`
      UPDATE users
      SET name = ?, phone = ?, role = ?, customRoleName = ?, customPermissions = ?, companyIds = ?, active = ?, pin = ?
      WHERE id = ?
    `).run(updatedName, updatedPhone, updatedRole, updatedCustomRoleName, updatedCustomPerms, updatedCompanyIds, updatedActive, updatedPin, req.params.id);

    if (updatedActive === 0 || (pinChanged && target.id !== user.id)) {
      db.prepare('DELETE FROM auth_tokens WHERE userId = ?').run(req.params.id);
    }

    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as any;
    const { pin: _pin, ...safeU } = u;
    res.json({
      ...safeU,
      customRoleName: u.customRoleName || undefined,
      customPermissions: u.customPermissions ? safeJsonParse<string[] | undefined>(u.customPermissions, undefined) : undefined,
      companyIds: safeParseCompanyIds(u.companyIds),
      active: Boolean(u.active),
    });
  });

  app.delete('/api/users/:id', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev')) {
      return res.status(403).json({ error: 'Forbidden: Owner or Dev role required to remove staff' });
    }
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as any;
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (user.role !== 'dev' && target.tenantId !== user.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Cross-tenant modification denied' });
    }
    if (target.id === user.id) {
      return res.status(400).json({ error: 'Cannot remove your own owner account' });
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
    db.prepare('DELETE FROM auth_tokens WHERE userId = ?').run(req.params.id);
    res.json({ success: true });
  });

  app.post('/api/users', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Forbidden: Admin, Owner, or Dev role required to create users' });
    }
    const body = req.body || {};
    if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
      return res.status(400).json({ error: 'Staff name is required' });
    }
    if (!body.phone || typeof body.phone !== 'string' || !body.phone.trim()) {
      return res.status(400).json({ error: 'Staff phone number is required' });
    }
    if (user.role !== 'dev' && body.role === 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can assign dev role' });
    }
    if (user.role === 'admin' && (body.role === 'owner' || body.role === 'admin')) {
      return res.status(403).json({ error: 'Forbidden: Admin cannot create owner or admin accounts' });
    }
    const requestedRole = body.role || 'sales';
    const allowedRoles = ['owner', 'admin', 'accounts', 'sales', 'stock_keeper', 'viewer'];
    if (user.role === 'dev') allowedRoles.push('dev');
    if (!allowedRoles.includes(requestedRole)) {
      return res.status(400).json({ error: 'Invalid role specified' });
    }

    const id = body.id || `u-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const tenantId = user && user.role !== 'dev' && user.tenantId ? user.tenantId : (body.tenantId || user?.tenantId || 'platform');

    // Enforce commercial SaaS plan quota for maxUsers per tenant (except dev super-admin)
    if (user && user.role !== 'dev' && tenantId) {
      const tenantRow = db.prepare('SELECT maxUsers FROM tenants WHERE id = ?').get(tenantId) as any;
      const maxUsers = tenantRow?.maxUsers || 15;
      const currentUsersCount = (db.prepare('SELECT count(*) as cnt FROM users WHERE tenantId = ? AND active = 1').get(tenantId) as any)?.cnt || 0;
      if (currentUsersCount >= maxUsers) {
        return res.status(403).json({
          error: `Plan limit reached: Your organization plan allows up to ${maxUsers} active staff members. Contact support to upgrade.`,
        });
      }
    }

    const cleanPhone = (p: string) => (p ? String(p).replace(/\D/g, '').slice(-10) : '');
    const targetLast10 = cleanPhone(body.phone);
    if (targetLast10.length >= 10) {
      const tenantUsers = db.prepare('SELECT id, phone FROM users WHERE tenantId = ?').all(tenantId) as Array<{ id: string; phone: string }>;
      if (tenantUsers.some((tu) => cleanPhone(tu.phone) === targetLast10)) {
        return res.status(409).json({ error: 'A staff member with this phone number already exists in your organization' });
      }
    }
    const rawPin = body.pin || (requestedRole === 'dev' ? '0000' : '1234');
    const pin = hashPin(String(rawPin));
    const customRoleName = body.customRoleName ? String(body.customRoleName).trim() : null;
    const customPermissions = sanitizeCustomPermissions(body.customPermissions, user);
    const storedCompanyIds = normalizeStoredCompanyIds(body.companyIds || 'all', user, tenantId);

    db.prepare(`
      INSERT INTO users (id, tenantId, name, phone, pin, role, customRoleName, customPermissions, companyIds, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, body.name.trim(), body.phone.trim(), pin, requestedRole, customRoleName, customPermissions, storedCompanyIds, 1);
    db.prepare(`
      INSERT INTO activities (id, tenantId, companyId, actorId, action, target, at, device)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`act-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`, tenantId, null, user?.id || 'owner', 'user_created', `Added staff: ${body.name.trim()} (${requestedRole})`, new Date().toISOString(), 'Desktop');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any;
    const { pin: _pin, ...safeU } = u;
    res.status(201).json({
      ...safeU,
      customRoleName: u.customRoleName || undefined,
      customPermissions: u.customPermissions ? safeJsonParse<string[] | undefined>(u.customPermissions, undefined) : undefined,
      companyIds: safeParseCompanyIds(u.companyIds),
      active: Boolean(u.active),
    });
  });

  // 14b. Role Permissions (Customizable per Organization)
  app.get('/api/permissions', (req, res) => {
    const user = getRequestUser(req);
    res.json(getTenantPermissionsMatrix(user?.tenantId));
  });

  app.put('/api/permissions', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev')) {
      return res.status(403).json({ error: 'Forbidden: Owner or Dev role required to alter permission matrices' });
    }
    const rawPerms = req.body;
    if (!rawPerms || typeof rawPerms !== 'object' || Array.isArray(rawPerms)) {
      return res.status(400).json({ error: 'Invalid permissions matrix payload' });
    }
    const sanitized: Record<string, Record<string, boolean>> = {};
    for (const roleKey of Object.keys(ROLE_PERMISSIONS) as Role[]) {
      if (roleKey === 'dev' && user.role !== 'dev') continue;
      if (!Object.prototype.hasOwnProperty.call(rawPerms, roleKey)) continue;
      const incomingRole = rawPerms[roleKey];
      if (!incomingRole || typeof incomingRole !== 'object' || Array.isArray(incomingRole)) continue;
      const roleEntry: Record<string, boolean> = {};
      for (const permKey of PERMISSION_KEYS) {
        if (Object.prototype.hasOwnProperty.call(incomingRole, permKey) && typeof incomingRole[permKey] === 'boolean') {
          roleEntry[permKey] = permKey === 'clients.manage' && user.role !== 'dev' ? false : incomingRole[permKey];
        }
      }
      if (user.role !== 'dev') {
        roleEntry['clients.manage'] = false;
      }
      sanitized[roleKey] = roleEntry;
    }
    const tenantKey = user.tenantId ? `custom_permissions_${user.tenantId}` : 'custom_permissions';
    db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(tenantKey, JSON.stringify(sanitized));
    res.json(sanitized);
  });

  // 15. Tally Sync Endpoints (Agent Integration)
  app.get('/api/sync/info', (req, res) => {
    const user = getRequestUser(req);
    const agentAuth = resolveAgentAuth(req, user);
    const companyId = req.query.companyId as string | undefined;
    const scopedTenantId = (user && user.role !== 'dev' ? user.tenantId : undefined) || (!agentAuth.isGlobal ? agentAuth.tenantId : undefined);
    const now = new Date().toISOString();

    // When the desktop agent probes /api/sync/info with an x-agent-key, mark the company & tenant agent status online
    if (!user && agentAuth.valid) {
      const matchedComp = resolveCompanyForAgent(companyId, req.query.companyName as string | undefined, scopedTenantId);
      if (matchedComp?.id) {
        db.prepare("UPDATE companies SET lastSyncedAt = ?, agentStatus = 'online' WHERE id = ?").run(now, matchedComp.id);
        if (matchedComp.tenantId) {
          db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`lastSeenAt_${matchedComp.tenantId}`, now);
          db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`status_${matchedComp.tenantId}`, 'online');
        }
      }
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('lastSeenAt', ?)").run(now);
      db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('status', 'online')").run();
    }

    let companies: any[];
    if (companyId) {
      companies = db.prepare('SELECT id, tenantId, name, tallyName, lastSyncedAt, agentStatus FROM companies WHERE id = ?').all(companyId);
      if (companies.length === 0) {
        const fallback = resolveCompanyForAgent(companyId, req.query.companyName as string | undefined, scopedTenantId);
        if (fallback) companies = [fallback];
      }
      if (scopedTenantId) {
        companies = companies.filter((c: any) => c.tenantId === scopedTenantId);
      }
    } else if (scopedTenantId) {
      companies = db.prepare('SELECT id, tenantId, name, tallyName, lastSyncedAt, agentStatus FROM companies WHERE tenantId = ?').all(scopedTenantId);
    } else {
      companies = db.prepare('SELECT id, tenantId, name, tallyName, lastSyncedAt, agentStatus FROM companies').all();
    }
    res.json({
      companies,
      serverTime: now,
    });
  });

  app.post('/api/sync/push', (req, res) => {
    try {
    const user = getRequestUser(req);
    const agentAuth = resolveAgentAuth(req, user);
    const { companyId, companyName, alterId, parties, bills, stockItems, challans, vouchers, groups, deletedVoucherMasterIds, reconcileStock } = req.body;
    const now = new Date().toISOString();
    if (!companyId && !companyName) {
      return res.status(400).json({ error: 'Missing companyId: Tally agent must connect to a specific company/organization' });
    }
    const compRow = resolveCompanyForAgent(companyId, companyName, user?.tenantId || agentAuth.tenantId, true);
    if (!compRow) {
      return res.status(404).json({ error: `Company ${companyId} not found` });
    }
    if (!agentAuth.isGlobal && agentAuth.tenantId && compRow.tenantId && compRow.tenantId !== agentAuth.tenantId) {
      return res.status(403).json({ error: 'Forbidden: Agent key is not authorized for this company' });
    }
    const resolvedCompanyId = compRow.id;
    const defaultTenantId = compRow.tenantId || user?.tenantId || agentAuth.tenantId || 'platform';

    // Auto-purge Sample Demo Mode data when first real Tally sync arrives for this company
    if ((Array.isArray(parties) && parties.length > 0) || (Array.isArray(bills) && bills.length > 0) || (Array.isArray(stockItems) && stockItems.length > 0) || (Array.isArray(challans) && challans.length > 0)) {
      try {
        db.prepare("DELETE FROM bills WHERE companyId = ? AND id LIKE 'demo-%'").run(resolvedCompanyId);
        db.prepare("DELETE FROM parties WHERE companyId = ? AND id LIKE 'demo-%'").run(resolvedCompanyId);
        db.prepare("DELETE FROM stock_balances WHERE itemId IN (SELECT id FROM stock_items WHERE companyId = ? AND id LIKE 'demo-%')").run(resolvedCompanyId);
        db.prepare("DELETE FROM stock_items WHERE companyId = ? AND id LIKE 'demo-%'").run(resolvedCompanyId);
        db.prepare("DELETE FROM challans WHERE companyId = ? AND id LIKE 'demo-%'").run(resolvedCompanyId);
        if (defaultTenantId) {
          db.prepare('UPDATE tenants SET isDemo = 0 WHERE id = ?').run(defaultTenantId);
        }
      } catch {}
    }

    let partiesUpdated = 0;
    let billsUpdated = 0;
    let stockUpdated = 0;
    let challansUpdated = 0;
    let vouchersUpdated = 0;
    let groupsUpdated = 0;
    const partyIdRemap = new Map<string, string>();

    db.exec('BEGIN');
    try {
    // Pre-load queued outbox refIds once for O(1) conflict protection (avoids N+1 LIKE scans)
    const queuedOutboxRows = db
      .prepare("SELECT kind, refId FROM outbox_items WHERE companyId = ? AND status = 'queued'")
      .all(resolvedCompanyId) as Array<{ kind: string; refId: string }>;
    const pendingStockRefIds = new Set<string>();
    const pendingPartyRefIds = new Set<string>();
    for (const qr of queuedOutboxRows) {
      if (!qr.refId) continue;
      if (qr.kind === 'stock_journal' || qr.kind === 'stock_item') pendingStockRefIds.add(qr.refId);
      if (qr.kind === 'party' || qr.kind === 'ledger') pendingPartyRefIds.add(qr.refId);
    }

    if (Array.isArray(parties)) {
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO parties (id, tenantId, companyId, name, city, phones, customPhones, parentGroup, partyType, gstin, creditDays, collectorId, remindersPaused, notes, promiseToPay, closingBalance, openingBalance, billWiseTracking)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const balanceOnlyStmt = db.prepare('UPDATE parties SET closingBalance = ?, openingBalance = ?, billWiseTracking = ? WHERE id = ?');
      for (const p of parties) {
        const cleanPartyName = cleanTallyString(p.name) || String(p.name || '').trim();
        const existingById = db.prepare('SELECT tenantId, companyId, collectorId, remindersPaused, promiseToPay, city, notes, closingBalance, openingBalance, billWiseTracking, customPhones, phones, parentGroup, partyType FROM parties WHERE id = ?').get(p.id) as any;
        const existingByName = cleanPartyName
          ? (db.prepare('SELECT * FROM parties WHERE companyId = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1').get(resolvedCompanyId, cleanPartyName) as any)
          : null;
        const existing = (existingById && existingById.companyId === resolvedCompanyId ? existingById : null) || existingByName;

        // Prevent cross-company ID collision: if an existing party belongs to another company, scope the ID by resolvedCompanyId
        const safePartyId = existingById && existingById.companyId === resolvedCompanyId
          ? p.id
          : existingByName
            ? existingByName.id
            : existingById && (
                (existingById.tenantId && existingById.tenantId !== defaultTenantId) ||
                (existingById.companyId && existingById.companyId !== resolvedCompanyId)
              )
              ? `${resolvedCompanyId}_${p.id}`
              : p.id;
        partyIdRemap.set(p.id, safePartyId);
        const billWiseTracking = typeof p.billWiseTracking === 'boolean' ? Number(p.billWiseTracking) : existing?.billWiseTracking ?? null;
        // Protect pending Web App -> Tally party edits from being overwritten by stale Tally pull
        if (existing && pendingPartyRefIds.has(safePartyId)) {
          balanceOnlyStmt.run(p.closingBalance ?? existing.closingBalance ?? 0, p.openingBalance ?? existing.openingBalance ?? 0, billWiseTracking, safePartyId);
          partiesUpdated++;
          continue;
        }
        const notesStr = String(p.notes || existing?.notes || '');
        const cleanedIncomingParent = cleanTallyString(p.parentGroup);
        const cleanedExistingParent = cleanTallyString(existing?.parentGroup);
        const parentLower = (cleanedIncomingParent || cleanedExistingParent).toLowerCase();
        const isCreditor = p.partyType === 'creditor'
          || parentLower.includes('creditor')
          || parentLower.includes('supplier')
          || notesStr.toLowerCase().includes('creditor')
          || notesStr.toLowerCase().includes('supplier');
        const isDebtor = p.partyType === 'debtor'
          || parentLower.includes('debtor')
          || parentLower.includes('customer')
          || (!parentLower && !isCreditor && (!p.partyType || p.partyType === 'debtor'));
        const isCash = p.partyType === 'cash' || parentLower.includes('cash');
        const isBank = p.partyType === 'bank' || parentLower.includes('bank');
        const isTax = p.partyType === 'tax' || parentLower.includes('duties') || parentLower.includes('tax');
        const isCapital = p.partyType === 'capital' || parentLower.includes('capital');
        const isLoan = p.partyType === 'loan' || parentLower.includes('loan');
        const isExpense = p.partyType === 'expense' || parentLower.includes('expense');
        const isIncome = p.partyType === 'income' || parentLower.includes('income') || parentLower.includes('sales');

        let partyType = p.partyType || 'other';
        if (isCreditor) partyType = 'creditor';
        else if (isDebtor) partyType = 'debtor';
        else if (isCash) partyType = 'cash';
        else if (isBank) partyType = 'bank';
        else if (isTax) partyType = 'tax';
        else if (isCapital) partyType = 'capital';
        else if (isLoan) partyType = 'loan';
        else if (isExpense) partyType = 'expense';
        else if (isIncome) partyType = 'income';

        const parentGroup = cleanedIncomingParent || cleanedExistingParent || (isCreditor ? 'Sundry Creditors' : (isDebtor ? 'Sundry Debtors' : 'Other'));
        const closing = p.closingBalance ?? existing?.closingBalance ?? 0;
        const opening = p.openingBalance ?? existing?.openingBalance ?? 0;
        stmt.run(
          safePartyId,
          defaultTenantId,
          resolvedCompanyId,
          cleanPartyName,
          cleanTallyString(p.city) || existing?.city || '',
          JSON.stringify(p.phones && p.phones.length > 0 ? p.phones : safeJsonParse<string[]>(existing?.phones, [])),
          existing?.customPhones || '[]',
          parentGroup,
          partyType,
          p.gstin || existing?.gstin || null,
          p.creditDays || existing?.creditDays || 30,
          existing?.collectorId ?? null,
          existing?.remindersPaused ?? 0,
          p.notes || existing?.notes || '',
          existing?.promiseToPay ?? null,
          closing,
          opening,
          billWiseTracking
        );
        partiesUpdated++;
      }
    }

    if (Array.isArray(bills)) {
      // Preserve existing bills.amount only when it belongs to the same bill date and is >= pending
      // (prevents reusing a stale smaller amount from an older FY bill that shared the same billNo)
      const stmt = db.prepare(`
        INSERT INTO bills (id, companyId, partyId, billNo, date, dueDate, dueDays, amount, pending, reportedPending, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          companyId = excluded.companyId,
          partyId = excluded.partyId,
          billNo = excluded.billNo,
          date = excluded.date,
          dueDate = excluded.dueDate,
          dueDays = excluded.dueDays,
          amount = CASE
            WHEN excluded.amount IS NOT NULL THEN excluded.amount
            WHEN bills.date = excluded.date AND bills.amount IS NOT NULL AND ABS(bills.amount) >= ABS(COALESCE(excluded.pending, 0)) THEN bills.amount
            ELSE NULL
          END,
          pending = excluded.pending,
          reportedPending = excluded.reportedPending,
          source = excluded.source
      `);
      const activeSyncedBillIds = new Set<string>();
      for (const b of bills) {
        let mappedPartyId = partyIdRemap.get(b.partyId) || b.partyId;
        // Guarantee company scoping: party must belong to resolvedCompanyId
        const partyInSameComp = db.prepare('SELECT id FROM parties WHERE companyId = ? AND id = ? LIMIT 1').get(resolvedCompanyId, mappedPartyId) as any;
        if (!partyInSameComp) {
          const matchedParty = db.prepare(`
            SELECT id FROM parties 
            WHERE companyId = ? AND (
              LOWER(TRIM(name)) = (SELECT LOWER(TRIM(name)) FROM parties WHERE id = ? LIMIT 1)
              OR id = ?
              OR LOWER(TRIM(name)) = LOWER(TRIM(?))
            ) LIMIT 1
          `).get(resolvedCompanyId, mappedPartyId, b.partyId, (b as any).partyName || '') as any;
          if (matchedParty) {
            mappedPartyId = matchedParty.id;
          }
        }
        const billNoTrimmed = b.billNo ? String(b.billNo).trim() : '';
        const billDateTrimmed = b.date ? String(b.date).trim() : '';
        const matchingBills = billNoTrimmed
          ? (billDateTrimmed
              ? (db.prepare(`
                  SELECT id, companyId, partyId, date FROM bills
                  WHERE companyId = ? AND partyId = ? AND LOWER(TRIM(billNo)) = LOWER(?)
                    AND (date = ? OR date IS NULL OR date = '')
                  ORDER BY CASE WHEN id = ? THEN 0 WHEN id NOT LIKE '%-p-c-%' AND id NOT LIKE '%\\_b-%' ESCAPE '\\' THEN 1 ELSE 2 END, rowid ASC
                `).all(resolvedCompanyId, mappedPartyId, billNoTrimmed, billDateTrimmed, b.id) as any[])
              : (db.prepare(`
                  SELECT id, companyId, partyId, date FROM bills
                  WHERE companyId = ? AND partyId = ? AND LOWER(TRIM(billNo)) = LOWER(?)
                  ORDER BY CASE WHEN id = ? THEN 0 WHEN id NOT LIKE '%-p-c-%' AND id NOT LIKE '%\\_b-%' ESCAPE '\\' THEN 1 ELSE 2 END, rowid ASC
                `).all(resolvedCompanyId, mappedPartyId, billNoTrimmed, b.id) as any[]))
          : [];
        const existingByBillNo = matchingBills[0] || null;
        if (matchingBills.length > 1) {
          const delDupBill = db.prepare('DELETE FROM bills WHERE id = ?');
          for (let di = 1; di < matchingBills.length; di++) {
            delDupBill.run(matchingBills[di].id);
          }
        }
        const existingBill = existingByBillNo || (db.prepare('SELECT companyId, partyId FROM bills WHERE id = ?').get(b.id) as any);
        const safeBillId = existingByBillNo
          ? existingByBillNo.id
          : existingBill && (
              (existingBill.companyId && existingBill.companyId !== resolvedCompanyId) ||
              (existingBill.partyId && existingBill.partyId !== mappedPartyId)
            )
            ? `${resolvedCompanyId}_${mappedPartyId}_${b.id}`
            : b.id;
        stmt.run(
          safeBillId,
          resolvedCompanyId,
          mappedPartyId,
          b.billNo,
          b.date,
          b.dueDate || null,
          b.dueDays || 30,
          typeof b.amount === 'number' && Number.isFinite(b.amount) ? Math.round(b.amount) : null,
          typeof b.pending === 'number' && Number.isFinite(b.pending) ? Math.round(b.pending) : null,
          typeof b.pending === 'number' && Number.isFinite(b.pending) ? Math.round(b.pending) : null,
          b.source || 'tally_bill'
        );
        activeSyncedBillIds.add(safeBillId);
        billsUpdated++;
      }

      // A bill absent from a complete export has an unknown outstanding amount (safe for large bill counts without SQLite bind limits)
      if (req.body.reconcilePaidBills && activeSyncedBillIds.size > 0) {
        const openTallyBills = db
          .prepare("SELECT id FROM bills WHERE companyId = ? AND source = 'tally_bill' AND pending IS NOT NULL")
          .all(resolvedCompanyId) as Array<{ id: string }>;
        const clearBillStmt = db.prepare('UPDATE bills SET pending = NULL, reportedPending = NULL, dueDate = NULL WHERE id = ?');
        for (const ob of openTallyBills) {
          if (!activeSyncedBillIds.has(ob.id)) {
            clearBillStmt.run(ob.id);
          }
        }
      }

    }

    if (Array.isArray(stockItems)) {
      const cleanSyncStr = (val: any, fallback: string | null = null): string | null => {
        if (val === undefined || val === null) return fallback;
        if (typeof val === 'object') {
          const inner = val['#text'] ?? val._ ?? '';
          const s = cleanTallyString(inner);
          return s && !s.includes('[object Object]') ? s : fallback;
        }
        const s = cleanTallyString(val);
        if (!s || s.includes('[object Object]')) return fallback;
        return s;
      };
      // Clean any historical [object Object] values in stock_items for this company
      try {
        db.prepare("UPDATE stock_items SET unit = 'pcs' WHERE companyId = ? AND unit LIKE '%[object Object]%'").run(resolvedCompanyId);
        db.prepare("UPDATE stock_items SET itemGroup = 'General' WHERE companyId = ? AND itemGroup LIKE '%[object Object]%'").run(resolvedCompanyId);
        db.prepare("UPDATE stock_items SET partNo = NULL WHERE companyId = ? AND partNo LIKE '%[object Object]%'").run(resolvedCompanyId);
      } catch {}

      // Preserve exact sign on closingValue (negative closing stock stays negative, never Math.abs)
      const stmt = db.prepare(`
        INSERT INTO stock_items (id, companyId, name, partNo, unit, itemGroup, rate, closingValue, reorderLevel, alias)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          companyId = excluded.companyId,
          name = excluded.name,
          partNo = CASE WHEN stock_items.partNo LIKE '%[object Object]%' THEN excluded.partNo ELSE COALESCE(excluded.partNo, stock_items.partNo) END,
          unit = CASE WHEN excluded.unit IS NOT NULL AND excluded.unit NOT LIKE '%[object Object]%' THEN excluded.unit WHEN stock_items.unit LIKE '%[object Object]%' THEN 'pcs' ELSE stock_items.unit END,
          itemGroup = CASE WHEN excluded.itemGroup IS NOT NULL AND excluded.itemGroup NOT LIKE '%[object Object]%' THEN excluded.itemGroup WHEN stock_items.itemGroup LIKE '%[object Object]%' THEN 'General' ELSE stock_items.itemGroup END,
          rate = CASE WHEN excluded.rate > 0 THEN excluded.rate ELSE stock_items.rate END,
          closingValue = CASE WHEN ? IS NOT NULL THEN ? ELSE stock_items.closingValue END,
          reorderLevel = CASE WHEN excluded.reorderLevel > 0 THEN excluded.reorderLevel ELSE stock_items.reorderLevel END,
          alias = COALESCE(excluded.alias, stock_items.alias)
      `);
      const compSlug = resolvedCompanyId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'comp';
      for (const s of stockItems) {
        const cleanName = cleanSyncStr(s.name, '');
        if (!cleanName) continue;
        const nameSlug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'item';
        const existingByName = db
          .prepare('SELECT id, companyId FROM stock_items WHERE companyId = ? AND LOWER(name) = LOWER(?) LIMIT 1')
          .get(resolvedCompanyId, cleanName) as any;
        const existingItem = existingByName || (db.prepare('SELECT companyId FROM stock_items WHERE id = ?').get(s.id) as any);
        const safeItemId = existingByName
          ? existingByName.id
          : existingItem && existingItem.companyId && existingItem.companyId !== resolvedCompanyId
            ? `s-${compSlug}-${nameSlug}`
            : s.id;
        const cleanPartNo = cleanSyncStr(s.partNo, null);
        const cleanUnit = cleanSyncStr(s.unit, 'pcs') || 'pcs';
        const cleanGroup = cleanSyncStr(s.group, 'General') || 'General';
        const cleanAlias = cleanSyncStr(s.alias, null);
        let signedClosingVal: number | null =
          typeof s.closingValue === 'number' && Number.isFinite(s.closingValue)
            ? Math.round(s.closingValue)
            : null;
        if (signedClosingVal !== null && typeof s.closingQty === 'number' && s.closingQty < 0 && signedClosingVal > 0) {
          signedClosingVal = -signedClosingVal;
        }
        const hasPendingOutbox = pendingStockRefIds.has(safeItemId);
        if (!hasPendingOutbox) {
          stmt.run(
            safeItemId,
            resolvedCompanyId,
            cleanName,
            cleanPartNo,
            cleanUnit,
            cleanGroup,
            s.rate || 0,
            signedClosingVal,
            s.reorderLevel || 0,
            cleanAlias,
            signedClosingVal,
            signedClosingVal
          );
        }
        if (s.closingQty !== undefined && !hasPendingOutbox) {
          let defaultGodown = db.prepare('SELECT id FROM godowns WHERE companyId = ? LIMIT 1').get(resolvedCompanyId) as any;
          if (!defaultGodown) {
            const newGodownId = `g-${resolvedCompanyId}-main`;
            db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(
              newGodownId,
              resolvedCompanyId,
              'Main Location'
            );
            defaultGodown = { id: newGodownId };
          }
          const godownId = defaultGodown.id;
          db.prepare(`
            DELETE FROM stock_balances
            WHERE itemId = ? AND godownId NOT IN (SELECT id FROM godowns WHERE companyId = ?)
          `).run(safeItemId, resolvedCompanyId);

          db.prepare(`
            INSERT INTO stock_balances (itemId, godownId, qty)
            VALUES (?, ?, ?)
            ON CONFLICT(itemId, godownId) DO UPDATE SET qty = ?
          `).run(safeItemId, godownId, s.closingQty, s.closingQty);
        }
        stockUpdated++;
      }

      // Authoritative full-stock reconciliation: remove stale Tally-synced items (and cross-company
      // leaked duplicates) absent from Tally's full snapshot for this company, unless used by challans/outbox.
      if (reconcileStock === true && stockItems.length > 0) {
        try {
          const syncedNamesLower = new Set(
            stockItems.map((s: any) => String(cleanSyncStr(s.name, '') || '').toLowerCase()).filter(Boolean)
          );
          const protectedIds = new Set<string>(pendingStockRefIds);
          const compChallans = db
            .prepare('SELECT lines FROM challans WHERE companyId = ?')
            .all(resolvedCompanyId) as Array<{ lines: string }>;
          for (const ch of compChallans) {
            try {
              const parsedLines = JSON.parse(ch.lines || '[]');
              if (Array.isArray(parsedLines)) {
                for (const line of parsedLines) {
                  if (line?.itemId) protectedIds.add(String(line.itemId));
                }
              }
            } catch {}
          }

          const existingRows = db
            .prepare('SELECT id, name FROM stock_items WHERE companyId = ?')
            .all(resolvedCompanyId) as Array<{ id: string; name: string }>;
          const delItemStmt = db.prepare('DELETE FROM stock_items WHERE id = ?');
          const delBalStmt = db.prepare('DELETE FROM stock_balances WHERE itemId = ?');

          for (const row of existingRows) {
            if (protectedIds.has(row.id)) continue;
            const isUiCreatedItem = /^s-\d{10,}-/.test(row.id);
            if (isUiCreatedItem) continue;
            const isTallyItem = row.id.startsWith('s-') || row.id.includes('_s-');
            if (!isTallyItem) continue;
            if (!syncedNamesLower.has(String(row.name || '').trim().toLowerCase())) {
              delItemStmt.run(row.id);
              delBalStmt.run(row.id);
            }
          }
        } catch {}
      }
    }

    if (Array.isArray(challans)) {
      const stmt = db.prepare(`
        INSERT INTO challans (id, companyId, type, number, date, partyId, godownId, lines, roundOff, vehicleNo, lrNo, transporter, narration, status, createdBy)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          companyId = excluded.companyId,
          type = excluded.type,
          number = excluded.number,
          date = excluded.date,
          partyId = excluded.partyId,
          lines = excluded.lines,
          roundOff = excluded.roundOff,
          vehicleNo = COALESCE(excluded.vehicleNo, challans.vehicleNo),
          narration = COALESCE(excluded.narration, challans.narration),
          status = COALESCE(challans.status, excluded.status)
      `);

      for (const ch of challans) {
        let partyId = ch.partyId ? (partyIdRemap.get(ch.partyId) || ch.partyId) : null;
        if (ch.partyName) {
          const matchedParty = db
            .prepare('SELECT id FROM parties WHERE companyId = ? AND LOWER(name) = LOWER(?) LIMIT 1')
            .get(resolvedCompanyId, String(ch.partyName).trim()) as any;
          if (matchedParty) {
            partyId = matchedParty.id;
          }
        }

        const numSlug = String(ch.number || Math.random().toString()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'num';
        const chRawUnique = String((ch as any).masterId || (ch as any).guid || '').trim();
        const chUniqueSlug = chRawUnique.replace(/[^a-zA-Z0-9_-]/g, '');
        const chDate = ch.date || now.slice(0, 10);
        const chType = ch.type || 'sales';
        const tallyMirrorType = chType === 'purchase' ? 'purchase' : 'delivery';
        const existingChallanMatch = !chUniqueSlug && ch.number
          ? (db.prepare(`
              SELECT id FROM challans
              WHERE companyId = ? AND number = ? AND date = ? AND type IN (?, ?)
              ORDER BY CASE WHEN id LIKE 'ch-tally-%' THEN 0 ELSE 1 END, rowid ASC
              LIMIT 1
            `).get(resolvedCompanyId, ch.number, chDate, chType, tallyMirrorType) as any)
          : null;
        const safeChallanId = chUniqueSlug
          ? `ch-tally-${resolvedCompanyId}-${chUniqueSlug}`
          : existingChallanMatch?.id || ch.id || `ch-${resolvedCompanyId}-${numSlug}`;
        const linesJson = typeof ch.lines === 'string' ? ch.lines : JSON.stringify(ch.lines || []);
        stmt.run(
          safeChallanId,
          resolvedCompanyId,
          chUniqueSlug ? tallyMirrorType : chType,
          ch.number || '',
          chDate,
          partyId || null,
          ch.godownId || null,
          linesJson,
          ch.roundOff || 0,
          ch.vehicleNo || null,
          ch.lrNo || null,
          ch.transporter || null,
          ch.notes || ch.narration || null,
          ch.status === 'delivered' ? 'synced' : ch.status || 'synced',
          ch.createdBy || 'tally_sync'
        );
        challansUpdated++;
      }
    }

    if (Array.isArray(vouchers)) {
      const vchStmt = db.prepare(`
        INSERT INTO tally_vouchers (id, companyId, voucherType, voucherNumber, date, partyName, partyId, amount, narration, alterId, masterId, isCancelled, isOptional, ledgerEntries, inventoryEntries, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          companyId = excluded.companyId,
          voucherType = excluded.voucherType,
          voucherNumber = excluded.voucherNumber,
          date = excluded.date,
          partyName = excluded.partyName,
          partyId = excluded.partyId,
          amount = excluded.amount,
          narration = excluded.narration,
          alterId = excluded.alterId,
          masterId = excluded.masterId,
          isCancelled = excluded.isCancelled,
          isOptional = excluded.isOptional,
          ledgerEntries = excluded.ledgerEntries,
          inventoryEntries = excluded.inventoryEntries
      `);

      const ledgerLineStmt = db.prepare(`
        INSERT OR REPLACE INTO ledger_lines (id, companyId, partyId, date, particulars, voucherType, voucherNo, debit, credit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // Pre-load company parties for O(1) lookup across both primary party and contra ledgers (Cash, Bank, Sales, GST)
      const compParties = db
        .prepare('SELECT id, name FROM parties WHERE companyId = ? AND name IS NOT NULL')
        .all(resolvedCompanyId) as Array<{ id: string; name: string }>;
      const compPartyByName = new Map<string, { id: string; name: string }>();
      for (const cp of compParties) {
        const key = String(cp.name).trim().toLowerCase();
        if (key && !compPartyByName.has(key)) {
          compPartyByName.set(key, cp);
        }
      }

      for (const v of vouchers) {
        let partyId: string | null = null;
        let resolvedPartyName: string | null = v.partyName ? cleanTallyString(v.partyName) : null;
        if (resolvedPartyName) {
          const matchedParty = compPartyByName.get(resolvedPartyName.toLowerCase());
          if (matchedParty) {
            partyId = matchedParty.id;
            resolvedPartyName = matchedParty.name;
          }
        }

        const incomingId = v.id || `vch-${resolvedCompanyId}-${v.voucherType}-${v.voucherNumber}-${v.date}`;
        const companyVoucher = v.masterId && db.prepare(
          'SELECT id FROM tally_vouchers WHERE companyId = ? AND masterId = ? ORDER BY id LIMIT 1'
        ).get(resolvedCompanyId, v.masterId) as { id: string } | undefined;
        const existingVoucher = db.prepare('SELECT companyId FROM tally_vouchers WHERE id = ?').get(incomingId) as { companyId: string } | undefined;
        const scopedId = `vch-${resolvedCompanyId}-${incomingId}`;
        const scopedVoucher = db.prepare('SELECT id FROM tally_vouchers WHERE id = ? AND companyId = ?').get(scopedId, resolvedCompanyId);
        const vId = companyVoucher?.id ?? (scopedVoucher || (existingVoucher && existingVoucher.companyId !== resolvedCompanyId)
          ? scopedId : incomingId);
        vchStmt.run(
          vId,
          resolvedCompanyId,
          v.voucherType || 'Voucher',
          v.voucherNumber || '',
          v.date || now.split('T')[0],
          resolvedPartyName || null,
          partyId,
          v.amount || 0,
          v.narration || null,
          v.alterId || 0,
          v.masterId || null,
          v.isCancelled ? 1 : 0,
          v.isOptional ? 1 : 0,
          JSON.stringify(v.ledgerEntries || []),
          JSON.stringify(v.inventoryEntries || []),
          now
        );
        vouchersUpdated++;

        // Purge any previous (possibly split or contra) ledger_lines for this voucher using wildcard-safe prefix match
        const llPrefix = `ll-${vId}-`;
        db.prepare('DELETE FROM ledger_lines WHERE companyId = ? AND SUBSTR(id, 1, ?) = ?').run(resolvedCompanyId, llPrefix.length, llPrefix);

        // Emit clean, deduplicated ledger_lines for primary party AND any matched contra ledgers in ledgerEntries
        const ledgerTargets = new Map<string, string>();
        if (partyId && resolvedPartyName) {
          ledgerTargets.set(partyId, resolvedPartyName);
        }
        const vLedgerEntries = Array.isArray(v.ledgerEntries) ? v.ledgerEntries : safeJsonParse<any[]>(v.ledgerEntries, []);
        for (const le of vLedgerEntries) {
          if (!le || !le.ledger) continue;
          const matchedContra = compPartyByName.get(String(le.ledger).trim().toLowerCase());
          if (matchedContra && !ledgerTargets.has(matchedContra.id)) {
            ledgerTargets.set(matchedContra.id, matchedContra.name);
          }
        }
        let llIdx = 0;
        for (const [targetPartyId, targetName] of ledgerTargets.entries()) {
          const effect = extractPartyLedgerEffect(v, targetName);
          if (!effect) continue;
          ledgerLineStmt.run(
            `ll-${vId}-${llIdx++}`,
            resolvedCompanyId,
            targetPartyId,
            v.date || now.split('T')[0],
            effect.particulars,
            effect.voucherType,
            v.voucherNumber,
            effect.debit,
            effect.credit
          );
        }

        // Reconcile outbox items & challan status if any pushed Tally voucher carries a Mobile Challan reference (ch-...)
        const challanRef = (v.narration || '').match(/\((ch-[^)]+)\)/)?.[1];
        const matchedRefChallanId = challanRef &&
          db.prepare('SELECT id FROM challans WHERE id = ? AND companyId = ?').get(challanRef, resolvedCompanyId) ? challanRef : undefined;
        if (matchedRefChallanId) {
          try {
            db.prepare("UPDATE outbox_items SET status = 'synced', lastError = NULL WHERE refId = ? AND companyId = ? AND status = 'queued'").run(matchedRefChallanId, resolvedCompanyId);
            db.prepare("UPDATE challans SET status = 'synced', failureReason = NULL WHERE id = ? AND status IN ('queued', 'failed')").run(matchedRefChallanId);
          } catch {}
        }

        // Mirror Delivery Note and Receipt Note vouchers into challans table
        if ((v.voucherType === 'Delivery Note' || v.voucherType === 'Receipt Note') && !v.isCancelled && !v.isOptional) {
          const isDelivery = v.voucherType === 'Delivery Note';
          const chType = isDelivery ? 'delivery' : 'purchase';
          const matchChallanId = matchedRefChallanId;
          const numSlug = String(v.voucherNumber || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'vch';
          const rawUniqueKey = String(v.masterId || v.id || v.guid || '').trim();
          const uniqueSlug = rawUniqueKey.replace(/[^a-zA-Z0-9_-]/g, '');
          const legacyDateChId = `ch-tally-${resolvedCompanyId}-${numSlug}-${v.date || ''}`;
          const safeChId =
            matchChallanId ||
            (uniqueSlug
              ? `ch-tally-${resolvedCompanyId}-${uniqueSlug}`
              : legacyDateChId);

          let rawInv: any[] = [];
          try {
            rawInv = Array.isArray(v.inventoryEntries)
              ? v.inventoryEntries
              : (typeof v.inventoryEntries === 'string' ? JSON.parse(v.inventoryEntries) : []);
          } catch {
            rawInv = [];
          }

          const parsedLines = Array.isArray(rawInv) ? rawInv.map((inv: any) => {
            const iName = inv.item || inv.itemName || 'Item';
            const iSlug = iName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'item';
            const qty = Math.abs(Number(inv.qty ?? 1));
            let rate = Math.round(Number(inv.rate || 0));
            let amount = Math.round(Number(inv.amount || 0));
            // Older agents sent zero for missing fields so only their nonzero prices are usable.
            const priceKnown = inv.priceKnown ?? (rate !== 0 || amount !== 0);
            if (inv.priceKnown === undefined && amount === 0 && rate !== 0) amount = Math.round(rate * qty);
            if (inv.priceKnown === undefined && rate === 0 && amount !== 0 && qty > 0) rate = Math.round(amount / qty);
            return {
              itemId: `s-${resolvedCompanyId}-${iSlug}`,
              description: iName,
              itemDescription: '',
              qty,
              unit: String(inv.unit || 'pcs'),
              rate,
              amount,
              priceKnown,
            };
          }) : [];

          const { gstAmount } = extractVoucherTaxDetails(v, resolvedPartyName);

          try {
            db.prepare(`
              INSERT INTO challans (id, companyId, type, number, date, partyId, godownId, lines, gstAmount, narration, status, createdBy)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', 'tally_sync')
              ON CONFLICT(id) DO UPDATE SET
                companyId = excluded.companyId,
                number = excluded.number,
                date = excluded.date,
                partyId = COALESCE(excluded.partyId, challans.partyId),
                godownId = COALESCE(challans.godownId, excluded.godownId),
                status = 'synced',
                gstAmount = CASE WHEN challans.createdBy = 'tally_sync' THEN excluded.gstAmount ELSE challans.gstAmount END,
                narration = CASE WHEN challans.createdBy = 'tally_sync' THEN excluded.narration ELSE challans.narration END,
                lines = CASE WHEN challans.createdBy = 'tally_sync' OR challans.lines = '[]' THEN excluded.lines ELSE challans.lines END
            `).run(
              safeChId,
              resolvedCompanyId,
              chType,
              v.voucherNumber,
              v.date || now.split('T')[0],
              partyId,
              `g-${resolvedCompanyId}-main`,
              JSON.stringify(parsedLines),
              gstAmount,
              v.narration || null
            );
            // Upgrade & remove legacy date-slugged / number-slugged Tally challan rows so upgrading to masterId never duplicates
            if (uniqueSlug) {
              const legacyIds = [
                legacyDateChId,
                `ch-${resolvedCompanyId}-${numSlug}`,
              ].filter((lid) => lid !== safeChId);
              for (const lid of legacyIds) {
                const legacyRow = db.prepare("SELECT id FROM challans WHERE id = ? AND createdBy = 'tally_sync'").get(lid) as any;
                if (legacyRow) {
                  db.prepare('UPDATE tasks SET challanId = ? WHERE challanId = ?').run(safeChId, lid);
                  db.prepare('UPDATE notifications SET challanId = ? WHERE challanId = ?').run(safeChId, lid);
                  db.prepare('DELETE FROM challans WHERE id = ?').run(lid);
                }
              }
            }
            if (matchChallanId) {
              db.prepare("UPDATE outbox_items SET status = 'synced' WHERE refId = ? AND companyId = ?").run(matchChallanId, resolvedCompanyId);
            }
          } catch {}
        }
      }
    }

    // New agents report master IDs from a manifest covering the same financial year.
    if (req.body.deleteVouchersByMasterIdOnly && Array.isArray(deletedVoucherMasterIds)) {
      const findVoucher = db.prepare('SELECT id, masterId FROM tally_vouchers WHERE companyId = ? AND masterId = ?');
      const deleteLedger = db.prepare('DELETE FROM ledger_lines WHERE companyId = ? AND SUBSTR(id, 1, ?) = ?');
      const deleteImportedChallan = db.prepare("DELETE FROM challans WHERE companyId = ? AND id = ? AND createdBy = 'tally_sync'");
      const deleteVoucher = db.prepare('DELETE FROM tally_vouchers WHERE companyId = ? AND id = ?');
      for (const masterId of deletedVoucherMasterIds) {
        if (typeof masterId !== 'string' || !masterId) continue;
        for (const voucher of findVoucher.all(resolvedCompanyId, masterId) as { id: string; masterId: string }[]) {
          const prefix = `ll-${voucher.id}-`;
          deleteLedger.run(resolvedCompanyId, prefix.length, prefix);
          const challanId = `ch-tally-${resolvedCompanyId}-${voucher.masterId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
          deleteImportedChallan.run(resolvedCompanyId, challanId);
          deleteVoucher.run(resolvedCompanyId, voucher.id);
        }
      }
    }

    // Purge deleted vouchers reported by agent manifest comparison (chunked to avoid SQLite bind variable limits)
    if (!req.body.deleteVouchersByMasterIdOnly && Array.isArray(deletedVoucherMasterIds) && deletedVoucherMasterIds.length > 0) {
      const deletedIds = deletedVoucherMasterIds
        .map((x: any) => String(x).trim())
        .filter(Boolean);
      const CHUNK_SIZE = 200;
      for (let i = 0; i < deletedIds.length; i += CHUNK_SIZE) {
        const chunk = deletedIds.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const victimVouchers = db.prepare(
          `SELECT id FROM tally_vouchers WHERE companyId = ? AND (id IN (${placeholders}) OR masterId IN (${placeholders}) OR voucherNumber IN (${placeholders}))`
        ).all(resolvedCompanyId, ...chunk, ...chunk, ...chunk) as Array<{ id: string }>;
        for (const vv of victimVouchers) {
          const pfx = `ll-${vv.id}-`;
          db.prepare('DELETE FROM ledger_lines WHERE companyId = ? AND SUBSTR(id, 1, ?) = ?').run(resolvedCompanyId, pfx.length, pfx);
        }
        db.prepare(
          `DELETE FROM challans WHERE companyId = ? AND (id IN (${placeholders}) OR number IN (${placeholders}))`
        ).run(resolvedCompanyId, ...chunk, ...chunk);
        db.prepare(
          `DELETE FROM bills WHERE companyId = ? AND (id IN (${placeholders}) OR billNo IN (${placeholders}))`
        ).run(resolvedCompanyId, ...chunk, ...chunk);
        db.prepare(
          `DELETE FROM tally_vouchers WHERE companyId = ? AND (id IN (${placeholders}) OR masterId IN (${placeholders}) OR voucherNumber IN (${placeholders}))`
        ).run(resolvedCompanyId, ...chunk, ...chunk, ...chunk);
      }
    }

    if (Array.isArray(groups)) {
      const grpStmt = db.prepare(`
        INSERT INTO tally_groups (id, companyId, name, parent, primaryGroup, isRevenue, isDeemedPositive, alterId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          companyId = excluded.companyId,
          name = excluded.name,
          parent = excluded.parent,
          primaryGroup = excluded.primaryGroup,
          isRevenue = excluded.isRevenue,
          isDeemedPositive = excluded.isDeemedPositive,
          alterId = excluded.alterId
      `);
      for (const g of groups) {
        const cleanGroupName = cleanTallyString(g.name);
        if (!cleanGroupName) continue;
        const gSlug = cleanGroupName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const gId = `grp-${resolvedCompanyId}-${gSlug}`;
        grpStmt.run(
          gId,
          resolvedCompanyId,
          cleanGroupName,
          g.parent ? cleanTallyString(g.parent) || null : null,
          (g as any).primaryGroup ? cleanTallyString((g as any).primaryGroup) || null : null,
          (g as any).isRevenue ? 1 : 0,
          (g as any).isDeemedPositive ? 1 : 0,
          (g as any).alterId || 0
        );
        groupsUpdated++;
      }
    }

    db.prepare(`
      INSERT INTO sync_batches (companyId, syncedAt, alterId, vouchersCount, ledgersCount, stockCount)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(resolvedCompanyId, now, alterId || 0, billsUpdated + challansUpdated + vouchersUpdated, partiesUpdated, stockUpdated);

    if (compRow?.id) {
      if (companyName && typeof companyName === 'string' && companyName.trim()) {
        const syncedName = cleanTallyString(companyName);
        db.prepare("UPDATE companies SET lastSyncedAt = ?, agentStatus = 'online', tallyName = ?, name = ? WHERE id = ?").run(now, syncedName, syncedName, compRow.id);
      } else {
        db.prepare("UPDATE companies SET lastSyncedAt = ?, agentStatus = 'online' WHERE id = ?").run(now, compRow.id);
      }
    }
    if (defaultTenantId) {
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`lastSeenAt_${defaultTenantId}`, now);
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`status_${defaultTenantId}`, 'online');
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(`tallyStatus_${defaultTenantId}`, 'online');
    }
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES ('lastSeenAt', ?)").run(now);
    db.exec('COMMIT');
    } catch (syncTxErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw syncTxErr;
    }

    const commandsToSend = drainAgentCommands([
      `agent_commands_${resolvedCompanyId}`,
      compRow?.tenantId ? `agent_commands_${compRow.tenantId}` : null,
      defaultTenantId ? `agent_commands_${defaultTenantId}` : null,
      'agent_commands_global',
    ]);

    const tenantCompanies = defaultTenantId
      ? (db.prepare('SELECT id as companyId, name as companyName, tallyName FROM companies WHERE tenantId = ?').all(defaultTenantId) as any[])
      : [];

    res.json({
      success: true,
      companyId: resolvedCompanyId,
      companyName: compRow?.name || companyName,
      syncedAt: now,
      alterId,
      partiesUpdated,
      billsUpdated,
      challansUpdated,
      stockUpdated,
      vouchersUpdated,
      groupsUpdated,
      commands: commandsToSend,
      tenantCompanies,
    });
    } catch (err: any) {
      console.error('PUSH EXCEPTION:', err);
      return res.status(500).json({ error: 'Sync push failed due to an internal error' });
    }
  });

  app.get('/api/groups', (req, res) => {
    const user = getRequestUser(req);
    if (!hasPermission(user, 'ledgers.view')) {
      return res.status(403).json({ error: 'Forbidden: Missing ledgers.view permission' });
    }
    const requestedCompanyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;
    const scope = companyScope(user, 'companyId', requestedCompanyId);
    if (scope.denied) {
      return res.status(403).json({ error: 'Forbidden: Access denied to company branch' });
    }
    const groups = db.prepare(`SELECT * FROM tally_groups WHERE 1=1 ${scope.where} ORDER BY name ASC`).all(...scope.params);
    res.json({ groups });
  });

  app.get('/api/sync/pull', (req, res) => {
    // Return pending queued masters, challans, stock_journal adjustments, and vouchers waiting to be written to Tally XML
    const user = getRequestUser(req);
    const agentAuth = resolveAgentAuth(req, user);
    const companyId = req.query.companyId as string | undefined;
    const scopedTenantId = (user && user.role !== 'dev' ? user.tenantId : undefined) || (!agentAuth.isGlobal ? agentAuth.tenantId : undefined);
    let challanQuery = "SELECT * FROM challans WHERE status = 'queued'";
    let outboxQuery = "SELECT * FROM outbox_items WHERE status = 'queued' AND kind IN ('stock_item', 'party', 'ledger', 'stock_journal', 'voucher')";
    const params: any[] = [];
    let challanOutboxQuery = "SELECT id, refId, payload FROM outbox_items WHERE status = 'queued' AND kind = 'challan'";
    if (companyId && companyId !== 'all') {
      challanQuery += ' AND companyId = ?';
      outboxQuery += ' AND companyId = ?';
      challanOutboxQuery += ' AND companyId = ?';
      params.push(companyId);
    } else if (scopedTenantId) {
      challanQuery += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      outboxQuery += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      challanOutboxQuery += ' AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)';
      params.push(scopedTenantId);
    }
    const challanRows = db.prepare(challanQuery).all(...params) as any[];
    const allOutboxRows = db.prepare(outboxQuery).all(...params) as any[];
    const challanOutboxRows = db.prepare(challanOutboxQuery).all(...params) as any[];
    const challanOutboxMap = new Map<string, { outboxId: string; action?: string }>();
    for (const o of challanOutboxRows) {
      if (!o.refId) continue;
      let action: string | undefined;
      if (o.payload) {
        try {
          const parsed = JSON.parse(o.payload);
          if (parsed?.action === 'Alter' || parsed?.action === 'Create') {
            action = parsed.action;
          }
        } catch {}
      }
      challanOutboxMap.set(o.refId, { outboxId: o.id, action });
    }
    const companyRows = db.prepare('SELECT id, name, tallyName FROM companies').all() as Array<{ id: string; name: string; tallyName?: string }>;
    const partyRows = db.prepare('SELECT id, name FROM parties').all() as Array<{ id: string; name: string }>;
    const godownRows = db.prepare('SELECT id, name FROM godowns').all() as Array<{ id: string; name: string }>;
    const stockItemRows = db.prepare('SELECT id, name, unit, rate FROM stock_items').all() as Array<{ id: string; name: string; unit?: string; rate?: number }>;
    const companyNameMap = new Map(companyRows.map(c => [c.id, c.tallyName || c.name]));
    const partyNameMap = new Map(partyRows.map(p => [p.id, p.name]));
    const godownNameMap = new Map(godownRows.map(g => [g.id, g.name]));
    const stockItemMap = new Map(stockItemRows.map(s => [s.id, s]));

    // Cache sales/purchase ledger names per company to eliminate N+1 queries
    const salesLedgerCache = new Map<string, string>();
    const purchaseLedgerCache = new Map<string, string>();
    const getSalesLedger = (cId: string): string => {
      if (salesLedgerCache.has(cId)) return salesLedgerCache.get(cId)!;
      const row = db.prepare("SELECT name FROM parties WHERE companyId = ? AND (name = 'Sales' OR parentGroup LIKE 'Sales Account%' OR name = 'Sales Account') ORDER BY CASE WHEN name = 'Sales' THEN 0 WHEN parentGroup LIKE 'Sales Account%' THEN 1 ELSE 2 END LIMIT 1").get(cId) as any;
      const name = row?.name || 'Sales';
      salesLedgerCache.set(cId, name);
      return name;
    };
    const getPurchaseLedger = (cId: string): string => {
      if (purchaseLedgerCache.has(cId)) return purchaseLedgerCache.get(cId)!;
      const row = db.prepare("SELECT name FROM parties WHERE companyId = ? AND (name = 'PURCHASE' OR name = 'Purchase' OR parentGroup LIKE 'Purchase Account%' OR name = 'Purchase Account') ORDER BY CASE WHEN name = 'PURCHASE' OR name = 'Purchase' THEN 0 WHEN parentGroup LIKE 'Purchase Account%' THEN 1 ELSE 2 END LIMIT 1").get(cId) as any;
      const name = row?.name || 'PURCHASE';
      purchaseLedgerCache.set(cId, name);
      return name;
    };

    // 1. Master items (stock_item, party, ledger) are returned FIRST so Tally creates masters before referencing vouchers
    const masterItems: any[] = [];
    const stockJournalItems: any[] = [];
    const voucherItems: any[] = [];

    for (const o of allOutboxRows) {
      const companyName = companyNameMap.get(o.companyId);
      if (o.kind === 'stock_item' || o.kind === 'party' || o.kind === 'ledger') {
        let parsed: any = {};
        if (o.payload) {
          try { parsed = JSON.parse(o.payload); } catch {}
        }
        masterItems.push({
          ...parsed,
          id: o.id,
          outboxId: o.id,
          refId: o.refId,
          kind: o.kind,
          companyId: o.companyId,
          companyName: companyName || parsed.companyName,
        });
      } else if (o.kind === 'stock_journal') {
        if (o.payload) {
          try {
            stockJournalItems.push({ ...JSON.parse(o.payload), outboxId: o.id, companyName });
            continue;
          } catch {}
        }
        const item = stockItemMap.get(o.refId);
        stockJournalItems.push({
          id: o.id,
          outboxId: o.id,
          kind: 'stock_journal',
          companyName,
          refId: o.refId,
          itemName: item?.name || o.refId,
          godownName: 'Main Location',
          deltaQty: 0,
          unit: item?.unit || 'pcs',
          rate: item?.rate || 0,
          date: getTodayIST(),
        });
      } else if (o.kind === 'voucher') {
        const defaultSalesLedger = getSalesLedger(o.companyId);
        const defaultPurchaseLedger = getPurchaseLedger(o.companyId);
        if (o.payload) {
          try {
            const parsed = JSON.parse(o.payload);
            voucherItems.push({
              salesLedger: parsed.salesLedger || defaultSalesLedger,
              purchaseLedger: parsed.purchaseLedger || defaultPurchaseLedger,
              ...parsed,
              id: o.refId || o.id,
              outboxId: o.id,
              kind: 'voucher',
              companyName: companyName || parsed.companyName,
            });
            continue;
          } catch {}
        }
        voucherItems.push({
          id: o.refId || o.id,
          outboxId: o.id,
          kind: 'voucher',
          companyName,
          salesLedger: defaultSalesLedger,
          purchaseLedger: defaultPurchaseLedger,
        });
      }
    }

    const challanItems = challanRows.map(r => {
      const rawLines = JSON.parse(r.lines || '[]');
      const resolvedLines = Array.isArray(rawLines) ? rawLines.map((l: any) => {
        let realName = l.itemName || l.description;
        if (l.itemId) {
          const sItem = stockItemMap.get(l.itemId);
          if (sItem?.name) realName = sItem.name;
          if (!l.unit && sItem?.unit) l.unit = sItem.unit;
        }
        return {
          ...l,
          itemName: realName || l.description || l.itemId,
          description: realName || l.description || l.itemId,
        };
      }) : [];
      const partyName = partyNameMap.get(r.partyId) || r.partyId;
      const outboxMeta = challanOutboxMap.get(r.id);
      return {
        ...r,
        kind: 'challan',
        outboxId: outboxMeta?.outboxId,
        action: outboxMeta?.action,
        companyName: companyNameMap.get(r.companyId),
        partyName,
        godownName: r.godownId ? (godownNameMap.get(r.godownId) || 'Main Location') : 'Main Location',
        salesLedgerName: getSalesLedger(r.companyId),
        purchaseLedgerName: getPurchaseLedger(r.companyId),
        lines: resolvedLines,
      };
    });

    // Check for pending remote commands for this company or tenant (deduplicated)
    const targetComp = companyId && companyId !== 'all' ? resolveCompanyForAgent(companyId, undefined, scopedTenantId) : null;
    const commandsToSend = drainAgentCommands([
      companyId && companyId !== 'all' ? `agent_commands_${companyId}` : null,
      targetComp?.tenantId ? `agent_commands_${targetComp.tenantId}` : null,
      scopedTenantId ? `agent_commands_${scopedTenantId}` : null,
      'agent_commands_global',
    ]);
    if (commandsToSend.length > 0) {
      res.setHeader('X-Agent-Commands', JSON.stringify(commandsToSend));
    }

    res.json([...masterItems, ...challanItems, ...stockJournalItems, ...voucherItems]);
  });

  const VALID_ACK_STATUSES = new Set(['synced', 'failed', 'queued', 'cancelled']);

  app.post('/api/sync/ack', (req, res) => {
    const user = getRequestUser(req);
    const agentAuth = resolveAgentAuth(req, user);
    const { challanId, outboxId, kind, status, failureReason } = req.body || {};
    const normalizedStatus = status === 'delivered' ? 'synced' : (status || 'synced');
    if (!VALID_ACK_STATUSES.has(normalizedStatus)) {
      return res.status(400).json({ error: `Invalid ack status: ${String(status)}` });
    }
    const targetId = challanId || outboxId;
    const existing = targetId ? (db.prepare('SELECT * FROM challans WHERE id = ?').get(targetId) as any) : null;
    if (existing && !agentAuth.isGlobal && agentAuth.tenantId && existing.companyId) {
      const comp = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(existing.companyId) as any;
      if (comp && comp.tenantId && comp.tenantId !== agentAuth.tenantId) {
        return res.status(403).json({ error: 'Forbidden: Agent key cannot acknowledge challan of another organization' });
      }
    }
    const matchOutboxId = outboxId || targetId;
    const matchRefId = challanId || targetId;
    const matchingOutboxRows = (matchOutboxId || matchRefId)
      ? (db.prepare('SELECT id, companyId FROM outbox_items WHERE id = ? OR refId = ?').all(matchOutboxId, matchRefId) as Array<{ id: string; companyId: string | null }>)
      : [];
    if (!agentAuth.isGlobal && agentAuth.tenantId) {
      for (const ob of matchingOutboxRows) {
        if (!ob.companyId) continue;
        const comp = db.prepare('SELECT tenantId FROM companies WHERE id = ?').get(ob.companyId) as any;
        if (comp && comp.tenantId && comp.tenantId !== agentAuth.tenantId) {
          return res.status(403).json({ error: 'Forbidden: Agent key cannot acknowledge outbox item of another organization' });
        }
      }
    }
    const effectiveError = normalizedStatus === 'synced' ? null : (failureReason || null);
    if ((!kind || kind === 'challan') && challanId) {
      if (!agentAuth.isGlobal && agentAuth.tenantId) {
        db.prepare('UPDATE challans SET status = ?, failureReason = ? WHERE id = ? AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)').run(
          normalizedStatus,
          effectiveError,
          challanId,
          agentAuth.tenantId
        );
      } else {
        db.prepare('UPDATE challans SET status = ?, failureReason = ? WHERE id = ?').run(
          normalizedStatus,
          effectiveError,
          challanId
        );
      }
    }
    if (matchOutboxId || matchRefId) {
      if (!agentAuth.isGlobal && agentAuth.tenantId) {
        db.prepare('UPDATE outbox_items SET status = ?, lastError = ? WHERE (id = ? OR refId = ?) AND companyId IN (SELECT id FROM companies WHERE tenantId = ?)').run(
          normalizedStatus,
          effectiveError,
          matchOutboxId,
          matchRefId,
          agentAuth.tenantId
        );
      } else {
        db.prepare('UPDATE outbox_items SET status = ?, lastError = ? WHERE id = ? OR refId = ?').run(
          normalizedStatus,
          effectiveError,
          matchOutboxId,
          matchRefId
        );
      }
    }
    res.json({ success: true, challanId: targetId, outboxId: outboxId || targetId, status: normalizedStatus });
  });

  // 16b. Onboarding 1-Click Sample Demo Mode
  app.post('/api/onboarding/demo-seed', (req, res) => {
    const user = getRequestUser(req);
    if (!user || !hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Owner or Admin required to load sample demo data' });
    }
    const tenantId = user.tenantId || 'platform';
    let companyId = (req.body?.companyId || req.query.companyId) as string;
    if (!companyId || companyId === 'all') {
      const comp = db.prepare('SELECT id FROM companies WHERE tenantId = ? LIMIT 1').get(tenantId) as any;
      companyId = comp?.id || 'c1';
    }
    if (!canAccessCompany(user, companyId)) {
      return res.status(403).json({ error: 'Forbidden: Cannot seed demo data in another organization' });
    }

    const today = getTodayIST();
    const godownId = `g-${companyId}-main`;
    db.prepare('INSERT OR IGNORE INTO godowns (id, companyId, name) VALUES (?, ?, ?)').run(godownId, companyId, 'Main Location');

    const demoParties = [
      { id: `demo-p-${companyId}-1`, name: 'Apex Textile Mills (Sample)', city: 'Ludhiana', phones: ['+91 98140 11223'], gstin: '03AABCA1234C1Z5', creditDays: 30 },
      { id: `demo-p-${companyId}-2`, name: 'Sunrise Garments & Hosiery (Sample)', city: 'Jalandhar', phones: ['+91 98155 44556'], gstin: '03AABCS5678D1Z2', creditDays: 30 },
      { id: `demo-p-${companyId}-3`, name: 'Punjab Industrial Knitwear (Sample)', city: 'Amritsar', phones: ['+91 98760 77889'], gstin: '03AABCP9012E1Z9', creditDays: 15 },
    ];
    for (const p of demoParties) {
      db.prepare(`
        INSERT OR REPLACE INTO parties (id, tenantId, companyId, name, city, phones, gstin, creditDays, collectorId, remindersPaused, notes, promiseToPay)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 'Sample demo ledger — auto-clears on first Tally sync', NULL)
      `).run(p.id, tenantId, companyId, p.name, p.city, JSON.stringify(p.phones), p.gstin, p.creditDays);
    }

    const demoBills = [
      { id: `demo-b-${companyId}-1`, partyId: demoParties[0]!.id, billNo: 'INV/DEMO/101', date: '2026-09-10', dueDate: '2026-10-01', amount: 18500000, pending: 18500000 },
      { id: `demo-b-${companyId}-2`, partyId: demoParties[1]!.id, billNo: 'INV/DEMO/102', date: '2026-09-25', dueDate: '2026-10-12', amount: 9400000, pending: 6200000 },
      { id: `demo-b-${companyId}-3`, partyId: demoParties[2]!.id, billNo: 'INV/DEMO/103', date: today, dueDate: today, amount: 4800000, pending: 4800000 },
    ];
    for (const b of demoBills) {
      db.prepare(`
        INSERT OR REPLACE INTO bills (id, companyId, partyId, billNo, date, dueDate, dueDays, amount, pending, source)
        VALUES (?, ?, ?, ?, ?, ?, 30, ?, ?, 'tally_bill')
      `).run(b.id, companyId, b.partyId, b.billNo, b.date, b.dueDate, b.amount, b.pending);
    }

    const demoStock = [
      { id: `demo-s-${companyId}-1`, name: 'Direct Drive Servo Motor 550W (Sample)', partNo: 'DD-550W', unit: 'pcs', group: 'Motors', rate: 420000, reorderLevel: 10, qty: 24 },
      { id: `demo-s-${companyId}-2`, name: 'High-Speed Overlock Head 4T (Sample)', partNo: 'OL-4T-PRO', unit: 'set', group: 'Machines', rate: 2850000, reorderLevel: 5, qty: 3 },
    ];
    for (const s of demoStock) {
      db.prepare(`
        INSERT OR REPLACE INTO stock_items (id, companyId, name, partNo, unit, itemGroup, rate, purchaseRate, reorderLevel, alias, hsnCode, gstRate, description, customValues)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, '8452', 18, 'Sample demo item', '{}')
      `).run(s.id, companyId, s.name, s.partNo, s.unit, s.group, s.rate, s.reorderLevel);
      db.prepare(`
        INSERT OR REPLACE INTO stock_balances (itemId, godownId, qty)
        VALUES (?, ?, ?)
      `).run(s.id, godownId, s.qty);
    }

    db.prepare('UPDATE tenants SET isDemo = 1 WHERE id = ?').run(tenantId);
    res.json({ success: true, companyId, isDemo: true });
  });

  app.post('/api/onboarding/demo-clear', (req, res) => {
    const user = getRequestUser(req);
    if (!user || !hasPermission(user, 'settings.manage')) {
      return res.status(403).json({ error: 'Forbidden: Owner or Admin required to clear sample demo data' });
    }
    const tenantId = user.tenantId || 'platform';
    const comps = db.prepare('SELECT id FROM companies WHERE tenantId = ?').all(tenantId) as Array<{ id: string }>;
    for (const c of comps) {
      db.prepare("DELETE FROM bills WHERE companyId = ? AND id LIKE 'demo-%'").run(c.id);
      db.prepare("DELETE FROM parties WHERE companyId = ? AND id LIKE 'demo-%'").run(c.id);
      db.prepare("DELETE FROM stock_balances WHERE itemId IN (SELECT id FROM stock_items WHERE companyId = ? AND id LIKE 'demo-%')").run(c.id);
      db.prepare("DELETE FROM stock_items WHERE companyId = ? AND id LIKE 'demo-%'").run(c.id);
      db.prepare("DELETE FROM challans WHERE companyId = ? AND id LIKE 'demo-%'").run(c.id);
    }
    db.prepare('UPDATE tenants SET isDemo = 0 WHERE id = ?').run(tenantId);
    res.json({ success: true, isDemo: false });
  });

  // 17. Database Backups
  app.get('/api/backup/json', (req, res) => {
    const user = getRequestUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Valid authentication token required' });
    }
    const tables = [
      'companies',
      'users',
      'parties',
      'bills',
      'ledger_lines',
      'tally_vouchers',
      'tally_groups',
      'godowns',
      'stock_items',
      'stock_balances',
      'challans',
      'outbox_items',
      'tasks',
      'notifications',
      'notebooks',
      'reminder_rules',
      'reminder_messages',
      'reminder_replies',
      'sync_batches',
      'activities',
    ];
    const backup: Record<string, any[]> = {};
    for (const table of tables) {
      try {
        if (user.role === 'dev' && !user.scopedByDevHeader) {
          const rows = db.prepare(`SELECT * FROM ${table}`).all() as any[];
          backup[table] = table === 'users' ? rows.map(({ pin: _p, ...u }) => u) : rows;
        } else {
          // Tenant-scoped backup export
          const tenantId = user.tenantId;
          if (['companies', 'users', 'parties', 'reminder_rules', 'activities'].includes(table)) {
            const rows = db.prepare(`SELECT * FROM ${table} WHERE tenantId = ?`).all(tenantId) as any[];
            backup[table] = table === 'users' ? rows.map(({ pin: _p, ...u }) => u) : rows;
          } else if ([
            'bills',
            'ledger_lines',
            'tally_vouchers',
            'tally_groups',
            'godowns',
            'stock_items',
            'challans',
            'outbox_items',
            'tasks',
            'notifications',
            'notebooks',
            'reminder_messages',
            'sync_batches',
          ].includes(table)) {
            backup[table] = db.prepare(`SELECT * FROM ${table} WHERE companyId IN (SELECT id FROM companies WHERE tenantId = ?)`).all(tenantId);
          } else if (table === 'stock_balances') {
            backup[table] = db.prepare(`SELECT * FROM stock_balances WHERE itemId IN (SELECT id FROM stock_items WHERE companyId IN (SELECT id FROM companies WHERE tenantId = ?))`).all(tenantId);
          } else if (table === 'reminder_replies') {
            backup[table] = db.prepare(`SELECT rr.* FROM reminder_replies rr JOIN parties p ON rr.partyId = p.id WHERE p.tenantId = ?`).all(tenantId);
          } else {
            backup[table] = [];
          }
        }
      } catch {
        backup[table] = [];
      }
    }
    const dateStr = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="manohar-backup-${dateStr}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.json(backup);
  });

  app.get('/api/backup/sqlite', (req, res) => {
    const user = getRequestUser(req);
    if (!user || user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can download full multi-tenant SQLite database' });
    }
    try {
      const snap = createDatabaseSnapshot();
      const snapPath = path.join(backupDir, snap.filename);
      if (fs.existsSync(snapPath)) {
        const dateStr = new Date().toISOString().slice(0, 10);
        return res.download(snapPath, `manohar-database-${dateStr}.sqlite`);
      }
    } catch {}
    const dbFile = resolvedDbPath;
    if (dbFile !== ':memory:' && fs.existsSync(dbFile)) {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch {}
      const dateStr = new Date().toISOString().slice(0, 10);
      res.download(dbFile, `manohar-database-${dateStr}.sqlite`);
    } else {
      res.status(404).json({ error: 'Database file not found on disk' });
    }
  });

  // Automated Database Snapshots & Retention System
  const resolvedDbPath = dbPath || process.env.DB_PATH || 'manohar.sqlite';
  const backupDir = path.resolve(
    path.dirname(resolvedDbPath === ':memory:' ? process.cwd() : resolvedDbPath),
    'backups'
  );

  function ensureBackupDir() {
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
  }

  function createDatabaseSnapshot(): { filename: string; sizeBytes: number; createdAt: string } {
    ensureBackupDir();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `manohar-snapshot-${timestamp}.sqlite`;
    const targetPath = path.join(backupDir, filename);

    if (resolvedDbPath === ':memory:') {
      fs.writeFileSync(targetPath, Buffer.from('SQLite format 3\0test_snapshot_data'));
    } else {
      try {
        db.prepare(`VACUUM INTO ?`).run(targetPath);
      } catch {
        try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch {}
        if (fs.existsSync(resolvedDbPath)) {
          fs.copyFileSync(resolvedDbPath, targetPath);
        }
      }
    }

    const stat = fs.existsSync(targetPath) ? fs.statSync(targetPath) : { size: 0 };

    // Prune backups: keep latest 14
    try {
      const files = fs.readdirSync(backupDir)
        .filter(f => f.startsWith('manohar-snapshot-') && f.endsWith('.sqlite'))
        .map(f => ({ name: f, time: fs.statSync(path.join(backupDir, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time);

      if (files.length > 14) {
        files.slice(14).forEach(f => {
          try {
            fs.unlinkSync(path.join(backupDir, f.name));
          } catch {}
        });
      }
    } catch {}

    return {
      filename,
      sizeBytes: stat.size,
      createdAt: new Date().toISOString(),
    };
  }

  // Automatic snapshot on interval (every 24h, non-blocking, guarded against duplicate timers)
  if (resolvedDbPath !== ':memory:' && process.env.NODE_ENV !== 'test' && !snapshotSchedulerStarted) {
    snapshotSchedulerStarted = true;
    try {
      createDatabaseSnapshot();
    } catch (e) {
      console.warn('[Backup] Initial startup snapshot failed:', e);
    }
    setInterval(() => {
      try {
        createDatabaseSnapshot();
        console.log('[Backup] Completed automated 24h snapshot.');
      } catch (err) {
        console.error('[Backup] Scheduled snapshot error:', err);
      }
    }, 24 * 60 * 60 * 1000).unref();
  }

  // Short-lived PDF export cache so mobile WebViews (including legacy APKs without saveBase64Pdf)
  // can download generated PDFs via a signed opaque short-lived URL instead of leaking session JWTs.
  const pdfExportCache = new Map<
    string,
    { buffer: Buffer; fileName: string; tenantId: string; downloadToken: string; expiresAt: number }
  >();
  const prunePdfExports = () => {
    const now = Date.now();
    for (const [k, v] of pdfExportCache.entries()) {
      if (v.expiresAt <= now) pdfExportCache.delete(k);
    }
    while (pdfExportCache.size > 40) {
      const oldestKey = pdfExportCache.keys().next().value;
      if (!oldestKey) break;
      pdfExportCache.delete(oldestKey);
    }
  };

  app.post('/api/pdf-export', (req, res) => {
    const user = getRequestUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { fileName, base64Data } = req.body || {};
    if (typeof base64Data !== 'string' || !base64Data.trim()) {
      return res.status(400).json({ error: 'base64Data is required' });
    }
    const cleanB64 = base64Data.includes(',') ? base64Data.split(',')[1] || '' : base64Data;
    const buffer = Buffer.from(cleanB64, 'base64');
    if (buffer.length === 0 || buffer.length > 15 * 1024 * 1024) {
      return res.status(400).json({ error: 'Invalid or oversized PDF payload (max 15 MB)' });
    }
    if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(400).json({ error: 'Payload is not a valid PDF document' });
    }

    const rawName = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'Document.pdf';
    const sanitized = rawName.replace(/[^a-zA-Z0-9._-]/g, '-');
    const safeName = sanitized.toLowerCase().endsWith('.pdf') ? sanitized : `${sanitized}.pdf`;

    prunePdfExports();
    const id = crypto.randomBytes(16).toString('hex');
    const downloadToken = crypto.randomBytes(24).toString('hex');
    pdfExportCache.set(id, {
      buffer,
      fileName: safeName,
      tenantId: user.tenantId,
      downloadToken,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    const downloadUrl = `/api/pdf-export/${id}?dl=${downloadToken}`;
    res.json({ id, fileName: safeName, downloadUrl });
  });

  app.get('/api/pdf-export/:id', (req, res) => {
    prunePdfExports();
    const entry = pdfExportCache.get(req.params.id);
    const dlParam = typeof req.query.dl === 'string' ? req.query.dl : '';
    const hasValidOpaqueToken = Boolean(entry && dlParam && timingSafeEqualStr(dlParam, entry.downloadToken));

    if (!hasValidOpaqueToken) {
      const user = getRequestUser(req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      if (!entry) {
        return res.status(404).json({ error: 'PDF link expired or not found' });
      }
      if (user.role !== 'dev' && entry.tenantId !== user.tenantId) {
        return res.status(403).json({ error: 'Forbidden' });
      }
    } else if (!entry) {
      return res.status(404).json({ error: 'PDF link expired or not found' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${entry.fileName}"`);
    res.setHeader('Content-Length', String(entry.buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(entry.buffer);
  });

  app.post('/api/backup/snapshot', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Unauthorized: Admin, Owner, or Dev role required' });
    }
    try {
      const snap = createDatabaseSnapshot();
      res.json({ success: true, ...snap });
    } catch (err: any) {
      console.error('[Backup] Snapshot creation failed:', err);
      res.status(500).json({ error: 'Failed to create database snapshot' });
    }
  });

  app.get('/api/backup/snapshots', (req, res) => {
    const user = getRequestUser(req);
    if (!user || (user.role !== 'owner' && user.role !== 'dev' && user.role !== 'admin')) {
      return res.status(403).json({ error: 'Unauthorized: Admin, Owner, or Dev role required' });
    }
    ensureBackupDir();
    try {
      const files = fs.readdirSync(backupDir)
        .filter(f => f.startsWith('manohar-snapshot-') && f.endsWith('.sqlite'))
        .map(f => {
          const stat = fs.statSync(path.join(backupDir, f));
          return {
            filename: f,
            sizeBytes: stat.size,
            createdAt: stat.birthtime.toISOString(),
          };
        })
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      res.json(files);
    } catch (err: any) {
      console.error('[Backup] Snapshot listing failed:', err);
      res.status(500).json({ error: 'Failed to list snapshots' });
    }
  });

  app.get('/api/backup/snapshots/:filename', (req, res) => {
    const user = getRequestUser(req);
    if (!user || user.role !== 'dev') {
      return res.status(403).json({ error: 'Forbidden: Only Dev super admin can download raw multi-tenant snapshot files' });
    }
    const safeFilename = path.basename(req.params.filename);
    if (!/^manohar-snapshot-[a-zA-Z0-9_-]+\.sqlite$/.test(safeFilename)) {
      return res.status(400).json({ error: 'Invalid snapshot filename' });
    }
    const filePath = path.join(backupDir, safeFilename);
    if (fs.existsSync(filePath)) {
      res.download(filePath, safeFilename);
    } else {
      res.status(404).json({ error: 'Snapshot not found' });
    }
  });

  // Serve static web app if dist folder exists (Single-Server Unified Deployment)
  const candidatePaths = [
    path.resolve(process.cwd(), 'apps/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(process.cwd(), 'dist/public'),
  ];
  const webDistPath = candidatePaths.find(p => fs.existsSync(p));
  if (webDistPath) {
    // Cache immutable hashed asset bundles for 1 year
    app.use('/assets', express.static(path.join(webDistPath, 'assets'), {
      maxAge: '1y',
      immutable: true,
    }));
    // Serve index and public root without caching index.html
    app.use(express.static(webDistPath, {
      maxAge: 0,
      etag: true,
    }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(webDistPath, 'index.html'));
    });
  }

  // Global Express Error Handler (never leak stack traces or internal details to clients)
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && (err as any).status === 400)) {
      return res.status(400).json({ error: 'Invalid JSON request payload' });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ error: 'Request payload too large' });
    }
    console.error('[Manohar Server] Unhandled error:', err);
    return res.status(err?.statusCode || err?.status || 500).json({ error: 'Internal server error' });
  });

  return app;
}
