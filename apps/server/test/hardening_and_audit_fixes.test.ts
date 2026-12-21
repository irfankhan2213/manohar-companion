import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { initDatabase, getDB, cleanTallyString } from '../src/db/database.js';

describe('Backend Security, Tenant Isolation, Accounting & Sync Hardening Regression Suite', () => {
  let app: any;
  let db: any;
  let devToken: string;
  let ownerToken: string;
  let adminToken: string;
  let accountsToken: string; // u3: companyIds = ['c1']
  let salesToken: string;
  let stockKeeperToken: string;
  let tenant2Id: string;
  let tenant2CompanyId: string;
  let tenant2OwnerToken: string;
  let tenant2OwnerId: string;

  beforeAll(async () => {
    initDatabase(':memory:');
    db = getDB();
    app = createApp(':memory:');

    const login = async (phone: string, pin: string) => {
      const res = await request(app).post('/api/auth/login').send({ phone, pin });
      expect(res.status).toBe(200);
      return res.body;
    };

    devToken = (await login('+91 99999 00000', '0000')).token;
    ownerToken = (await login('+91 98140 11223', '1234')).token;
    adminToken = (await login('+91 98765 22334', '1234')).token;
    accountsToken = (await login('+91 98111 33445', '1234')).token;
    salesToken = (await login('+91 98222 44556', '1234')).token;
    stockKeeperToken = (await login('+91 98333 55667', '1234')).token;

    const newClient = await request(app)
      .post('/api/dev/clients')
      .set('Authorization', `Bearer ${devToken}`)
      .send({
        name: 'Audit Isolation Industries',
        ownerName: 'Rajesh Mehta',
        ownerPhone: '+91 98555 11223',
        ownerPin: '7788',
        tallyCompanyName: 'Audit Isolation Co',
      });
    expect(newClient.status).toBe(201);
    tenant2Id = newClient.body.tenant.id;
    tenant2CompanyId = newClient.body.company.id;
    tenant2OwnerId = newClient.body.owner.id;

    tenant2OwnerToken = (await login('+91 98555 11223', '7788')).token;
  });

  describe('1. Security Hardening, Secret Scrubbing, Headers, CORS & Error Handling', () => {
    it('rejects removed hardcoded BUNDLED_AGENT_KEY (agt_a060...) with 401', async () => {
      const res = await request(app)
        .post('/api/sync/push')
        .set('x-agent-key', 'agt_a060dc3b5a57140ec88d95e9e7de47e0294fde6025bbaf77')
        .send({ companyId: 'c1', parties: [] });
      expect(res.status).toBe(401);
    });

    it('sets hardened security headers, hides x-powered-by, and restricts CORS origins', async () => {
      const okOriginRes = await request(app)
        .get('/api/health')
        .set('Origin', 'https://manohar.evolveexpert.com');
      expect(okOriginRes.status).toBe(200);
      expect(okOriginRes.headers['x-powered-by']).toBeUndefined();
      expect(okOriginRes.headers['x-xss-protection']).toBe('0');
      expect(okOriginRes.headers['permissions-policy']).toContain('camera=(self)');
      expect(okOriginRes.headers['content-security-policy']).toContain("default-src 'none'");
      expect(okOriginRes.headers['cache-control']).toBe('no-store');
      expect(okOriginRes.headers['access-control-allow-origin']).toBe('https://manohar.evolveexpert.com');

      const evilOriginRes = await request(app)
        .get('/api/health')
        .set('Origin', 'https://evil-attacker.example.com');
      expect(evilOriginRes.status).toBe(200);
      expect(evilOriginRes.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('returns clean JSON 400 on malformed JSON and non-string login fields without stack traces', async () => {
      const badJsonRes = await request(app)
        .post('/api/auth/login')
        .set('Content-Type', 'application/json')
        .send('{bad-json');
      expect(badJsonRes.status).toBe(400);
      expect(badJsonRes.body.error).toContain('Invalid JSON');
      expect(badJsonRes.body.stack).toBeUndefined();

      const badTypeLogin = await request(app)
        .post('/api/auth/login')
        .send({ phone: ['9814011223'], pin: { $ne: '' } });
      expect(badTypeLogin.status).toBe(400);
      expect(badTypeLogin.body.stack).toBeUndefined();
    });

    it('returns opaque short-lived PDF download URLs without leaking Bearer tokens and validates PDF header', async () => {
      const nonPdfRes = await request(app)
        .post('/api/pdf-export')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ fileName: 'evil.pdf', base64Data: Buffer.from('<script>alert(1)</script>').toString('base64') });
      expect(nonPdfRes.status).toBe(400);

      const validPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF').toString('base64');
      const exportRes = await request(app)
        .post('/api/pdf-export')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ fileName: 'Statement.pdf', base64Data: validPdf });
      expect(exportRes.status).toBe(200);
      expect(exportRes.body.downloadUrl).toContain('?dl=');
      expect(exportRes.body.downloadUrl).not.toContain(ownerToken);

      // Valid opaque link downloads PDF without Authorization header
      const dlRes = await request(app).get(exportRes.body.downloadUrl);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers['content-type']).toBe('application/pdf');

      // Wrong opaque secret is rejected with 401
      const wrongDl = await request(app).get(`/api/pdf-export/${exportRes.body.id}?dl=wrongsecret`);
      expect(wrongDl.status).toBe(401);
    });

    it('blocks unsafe javascript:/script photoUrl values on tasks and invalid snapshot filenames', async () => {
      const xssTask = await request(app)
        .post('/api/tasks')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          title: 'XSS Photo Task',
          assignedToUserId: 'u5',
          photoUrl: 'javascript:alert(1)',
        });
      expect(xssTask.status).toBe(400);

      const svgScriptTask = await request(app)
        .post('/api/tasks')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          title: 'SVG Script Task',
          assignedToUserId: 'u5',
          photoUrl: 'data:image/svg+xml;utf8,<svg><script>alert(1)</script></svg>',
        });
      expect(svgScriptTask.status).toBe(400);

      const badSnap = await request(app)
        .get('/api/backup/snapshots/etc-passwd')
        .set('Authorization', `Bearer ${devToken}`);
      expect(badSnap.status).toBe(400);
    });

    it('rate-limits brute-force attempts on POST /api/agent/pair', async () => {
      for (let i = 0; i < 5; i++) {
        const res = await request(app)
          .post('/api/agent/pair')
          .set('X-Forwarded-For', '203.0.113.55')
          .send({ code: `99999${i}` });
        expect(res.status).toBe(404);
      }
      const lockedRes = await request(app)
        .post('/api/agent/pair')
        .set('X-Forwarded-For', '203.0.113.55')
        .send({ code: '123456' });
      expect(lockedRes.status).toBe(429);
    });

    it('includes tally_vouchers, tally_groups, notifications, sync_batches in tenant-scoped /api/backup/json', async () => {
      const res = await request(app)
        .get('/api/backup/json')
        .set('Authorization', `Bearer ${tenant2OwnerToken}`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.tally_vouchers)).toBe(true);
      expect(Array.isArray(res.body.tally_groups)).toBe(true);
      expect(Array.isArray(res.body.notifications)).toBe(true);
      expect(Array.isArray(res.body.sync_batches)).toBe(true);
      expect(res.body.companies.every((c: any) => c.tenantId === tenant2Id)).toBe(true);
    });
  });

  describe('2. RBAC, Multi-Tenant & Unassigned Branch Isolation Fixes', () => {
    it('blocks cross-tenant IDOR on GET /api/stock/items/:id/history', async () => {
      const res = await request(app)
        .get('/api/stock/items/item-1/history')
        .set('Authorization', `Bearer ${tenant2OwnerToken}`);
      expect(res.status).toBe(403);
    });

    it('enforces ledgers.view RBAC and tenant scoping on GET /api/groups', async () => {
      db.prepare(`
        INSERT OR REPLACE INTO tally_groups (id, companyId, name, parent, isRevenue, isDeemedPositive)
        VALUES ('grp-c1-secret', 'c1', 'Tenant1 Secret Group', 'Primary', 0, 1)
      `).run();

      const skRes = await request(app)
        .get('/api/groups?companyId=c1')
        .set('Authorization', `Bearer ${stockKeeperToken}`);
      expect(skRes.status).toBe(403);

      // Tenant 2 calling /api/groups without companyId must NOT see Tenant 1's groups
      const t2Res = await request(app)
        .get('/api/groups')
        .set('Authorization', `Bearer ${tenant2OwnerToken}`);
      expect(t2Res.status).toBe(200);
      expect(t2Res.body.groups.some((g: any) => g.name === 'Tenant1 Secret Group')).toBe(false);
    });

    it('enforces tally.write permission on POST /api/vouchers', async () => {
      const salesAttempt = await request(app)
        .post('/api/vouchers')
        .set('Authorization', `Bearer ${salesToken}`)
        .send({ companyId: 'c1', voucherType: 'Receipt', amount: 10000, partyName: 'Sample Garments Pvt Ltd' });
      expect(salesAttempt.status).toBe(403);

      const accountsAttempt = await request(app)
        .post('/api/vouchers')
        .set('Authorization', `Bearer ${accountsToken}`)
        .send({ companyId: 'c1', voucherType: 'Receipt', amount: 10000, partyName: 'Sample Garments Pvt Ltd' });
      expect(accountsAttempt.status).toBe(201);
    });

    it('blocks cross-tenant notification mutation on POST /api/notifications/read-all', async () => {
      const res = await request(app)
        .post('/api/notifications/read-all')
        .set('Authorization', `Bearer ${tenant2OwnerToken}`)
        .send({ userId: 'u1' });
      expect(res.status).toBe(403);
    });

    it('prevents Tenant 2 from seeing Tenant 1 pairingCode or telemetry in GET /api/agent/status', async () => {
      const pairRes = await request(app)
        .post('/api/agent/pairing-code')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1' });
      expect(pairRes.status).toBe(200);
      const t1Code = pairRes.body.code;
      expect(t1Code).toMatch(/^\d{6}$/);

      const t2Status = await request(app)
        .get('/api/agent/status')
        .set('Authorization', `Bearer ${tenant2OwnerToken}`);
      expect(t2Status.status).toBe(200);
      expect(t2Status.body.pairingCode).not.toBe(t1Code);
      expect(t2Status.body.version).toBe('1.5.0');
    });

    it('enforces branch companyIds isolation on financial reports and empty companyIds array', async () => {
      // Seed distinct c2 party & voucher that u3 (companyIds: ['c1']) must NEVER see
      db.prepare(`
        INSERT OR REPLACE INTO parties (id, tenantId, companyId, name, city, phones, parentGroup, partyType, closingBalance)
        VALUES ('p-c2-branch-secret', 'tenant-1', 'c2', 'C2 Secret Bank', 'Mumbai', '[]', 'Bank Accounts', 'bank', 99900000)
      `).run();

      const cashBankC1User = await request(app)
        .get('/api/reports/cash-bank')
        .set('Authorization', `Bearer ${accountsToken}`);
      expect(cashBankC1User.status).toBe(200);
      expect(cashBankC1User.body.accounts.some((a: any) => a.id === 'p-c2-branch-secret')).toBe(false);

      const tbC1User = await request(app)
        .get('/api/reports/trial-balance')
        .set('Authorization', `Bearer ${accountsToken}`);
      expect(tbC1User.status).toBe(200);
      const allLedgers = tbC1User.body.groups.flatMap((g: any) => g.ledgers);
      expect(allLedgers.some((l: any) => l.id === 'p-c2-branch-secret')).toBe(false);

      // Create user with empty companyIds: [] -> must see zero bills/parties, not all tenant data
      const emptyBranchUserRes = await request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          name: 'Unassigned Staff',
          phone: '+91 98001 77665',
          pin: '2468',
          role: 'accounts',
          companyIds: [],
        });
      expect(emptyBranchUserRes.status).toBe(201);
      const emptyLogin = await request(app).post('/api/auth/login').send({ phone: '+91 98001 77665', pin: '2468' });
      const emptyParties = await request(app)
        .get('/api/parties')
        .set('Authorization', `Bearer ${emptyLogin.body.token}`);
      expect(emptyParties.status).toBe(200);
      expect(emptyParties.body).toEqual([]);
    });

    it('blocks query.companyId shadowing hostile body.companyId and guards /api/agent/command', async () => {
      const dualRes = await request(app)
        .post(`/api/vouchers?companyId=c1`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: tenant2CompanyId, voucherType: 'Receipt', amount: 5000 });
      expect(dualRes.status).toBe(403);

      const globalCmdAttempt = await request(app)
        .post('/api/agent/command')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'global', command: { type: 'SYNC_NOW' } });
      expect(globalCmdAttempt.status).toBe(403);

      const adminXmlAttempt = await request(app)
        .post('/api/agent/command')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ companyId: 'c1', command: { type: 'EXEC_TALLY_XML', xml: '<ENVELOPE/>' } });
      expect(adminXmlAttempt.status).toBe(403);

      const unknownCmd = await request(app)
        .post('/api/agent/command')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1', command: { type: 'DROP_TABLES' } });
      expect(unknownCmd.status).toBe(400);
    });

    it('validates role on PATCH /api/users/:id, revokes tokens on PIN reset, and deep-merges PUT /api/permissions', async () => {
      const badRoleRes = await request(app)
        .patch('/api/users/u4')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ role: 'supergod' });
      expect(badRoleRes.status).toBe(400);

      // Reset u4 PIN as owner -> u4's old salesToken must be revoked
      const resetPinRes = await request(app)
        .patch('/api/users/u4')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ pin: '4321' });
      expect(resetPinRes.status).toBe(200);
      const oldTokCheck = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${salesToken}`);
      expect(oldTokCheck.status).toBe(401);

      // Partial PUT /api/permissions preserves other role permissions in matrix
      const putPerm = await request(app)
        .put('/api/permissions')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ sales: { 'stock.adjust': true } });
      expect(putPerm.status).toBe(200);
      const getPerm = await request(app)
        .get('/api/permissions')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(getPerm.status).toBe(200);
      expect(getPerm.body.sales['stock.adjust']).toBe(true);
      expect(getPerm.body.sales['challan.create']).toBe(true); // preserved!
      expect(getPerm.body.sales['clients.manage']).toBe(false);
    });
  });

  describe('3. Accounting, Financial Reports, Sync Data Integrity & Production Audit Fixes', () => {
    let finCompId: string;

    beforeAll(async () => {
      const pushRes = await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          companyName: 'Audit Accounting Parity Co',
          parties: [
            { id: 'p-fin-cust', name: 'Fin Customer', parentGroup: 'Sundry Debtors', partyType: 'debtor', closingBalance: 500000 },
            { id: 'p-fin-supp', name: 'Fin Supplier', parentGroup: 'Sundry Creditors', partyType: 'creditor', closingBalance: -300000 },
            { id: 'p-fin-cash', name: 'Cash', parentGroup: 'Cash-in-Hand', partyType: 'cash', closingBalance: 200000 },
            { id: 'p-fin-pnl', name: 'Profit & Loss A/c', parentGroup: '&#4; Primary', partyType: 'other', closingBalance: 0 },
          ],
          groups: [
            { name: 'Sundry Debtors', parent: 'Current Assets', primaryGroup: '&#4; Primary' },
          ],
          stockItems: [
            { id: 's-fin-pos', name: 'Positive Stock Item', unit: 'pcs', group: '&#4; Primary', rate: 10000, closingQty: 10, closingValue: 100000 },
            { id: 's-fin-neg', name: 'Negative Stock Item', unit: 'pcs', group: 'Motors', rate: 10000, closingQty: -4, closingValue: -40000 },
          ],
          bills: [
            { id: 'b-fin-fy1-2', partyId: 'p-fin-supp', billNo: '2', date: '2025-05-01', amount: 232000, pending: 232000 },
          ],
          vouchers: [
            {
              id: 'v-fin-sale-1',
              masterId: 'FIN-1',
              voucherType: 'Sales',
              voucherNumber: 'S-1',
              date: '2026-06-15',
              partyName: 'Fin Customer',
              amount: 500000,
              ledgerEntries: [
                { ledger: 'Fin Customer', amount: 500000, isDebit: true },
                { ledger: 'Sales Account', amount: 500000, isDebit: false },
              ],
            },
            {
              id: 'v-fin-rcpt-1',
              masterId: 'FIN-2',
              voucherType: 'Receipt',
              voucherNumber: 'R-1',
              date: '2026-06-20',
              partyName: 'Fin Customer',
              amount: 200000,
              ledgerEntries: [
                { ledger: 'Fin Customer', amount: 200000, isDebit: false },
                { ledger: 'Cash', amount: 200000, isDebit: true },
              ],
            },
            {
              id: 'v-fin-pur-1',
              masterId: 'FIN-3',
              voucherType: 'Purchase',
              voucherNumber: 'P-1',
              date: '2026-06-18',
              partyName: 'Fin Supplier',
              amount: 300000,
              ledgerEntries: [
                { ledger: 'Fin Supplier', amount: 300000, isDebit: false },
                { ledger: 'Purchase Account', amount: 300000, isDebit: true },
              ],
            },
            {
              id: 'v-fin-so-1',
              masterId: 'FIN-4',
              voucherType: 'Sales Order',
              voucherNumber: 'SO-1',
              date: '2026-06-21',
              partyName: 'Fin Customer',
              amount: 9999900,
            },
            {
              id: 'v-fin-po-1',
              masterId: 'FIN-5',
              voucherType: 'Purchase Order',
              voucherNumber: 'PO-1',
              date: '2026-06-21',
              partyName: 'Fin Supplier',
              amount: 8888800,
            },
          ],
        });
      expect(pushRes.status).toBe(200);
      finCompId = pushRes.body.companyId;
    });

    it('P0-2: preserves signed closingValue for negative-qty stock on Balance Sheet and P&L (no Math.abs inflation)', async () => {
      const bsRes = await request(app)
        .get(`/api/reports/balance-sheet?companyId=${finCompId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(bsRes.status).toBe(200);
      // 100,000 + (-40,000) = 60,000 (NOT 140,000!)
      expect(bsRes.body.assets.currentAssets.closingStock).toBe(60000);

      const pnlRes = await request(app)
        .get(`/api/reports/profit-and-loss?companyId=${finCompId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(pnlRes.status).toBe(200);
      expect(pnlRes.body.tradingAccount.credits.closingStock).toBe(60000);
    });

    it('P0-3: emits multi-ledger ledger_lines & returns complete Cash ledger statement via GET /api/ledger/:partyId', async () => {
      const cashLedgerRes = await request(app)
        .get('/api/ledger/p-fin-cash')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(cashLedgerRes.status).toBe(200);
      const rcptLine = cashLedgerRes.body.find((r: any) => r.voucherNo === 'R-1');
      expect(rcptLine).toBeDefined();
      expect(rcptLine.particulars).toBe('Fin Customer');
      expect(rcptLine.debit).toBe(200000);
      expect(rcptLine.credit).toBe(0);

      const dbCashLines = db.prepare('SELECT * FROM ledger_lines WHERE partyId = ?').all('p-fin-cash') as any[];
      expect(dbCashLines.some((l) => l.voucherNo === 'R-1' && l.debit === 200000)).toBe(true);
    });

    it('P0-5: prevents pending > amount corruption when a new-FY bill reuses billNo with undefined amount', async () => {
      // Sync a FY26-27 bill reusing billNo '2' with undefined amount and pending ₹6,85,600
      const pushRes = await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          companyId: finCompId,
          bills: [
            { id: 'b-fin-fy2-2', partyId: 'p-fin-supp', billNo: '2', date: '2026-06-01', pending: 68560000 },
          ],
        });
      expect(pushRes.status).toBe(200);

      const newBill = db.prepare('SELECT * FROM bills WHERE id = ?').get('b-fin-fy2-2') as any;
      expect(newBill).toBeDefined();
      expect(newBill.pending).toBe(68560000);
      expect(newBill.amount).toBeNull(); // Must NOT inherit 232000 from 2025-05-01 bill!

      // Even if updating same ID with larger pending and undefined amount, stale smaller amount is cleared
      await request(app)
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          companyId: finCompId,
          bills: [
            { id: 'b-fin-fy1-2', partyId: 'p-fin-supp', billNo: '2', date: '2025-05-01', pending: 500000 },
          ],
        });
      const updatedOldBill = db.prepare('SELECT * FROM bills WHERE id = ?').get('b-fin-fy1-2') as any;
      expect(updatedOldBill.amount).toBeNull();
    });

    it('excludes Sales Order, Purchase Order, and customer Receipt vouchers from P&L, Sales Register, and Purchase Register', async () => {
      const pnlAll = await request(app)
        .get(`/api/reports/profit-and-loss?companyId=${finCompId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(pnlAll.status).toBe(200);
      expect(pnlAll.body.tradingAccount.credits.sales).toBe(500000); // excludes Sales Order 9,999,900
      expect(pnlAll.body.tradingAccount.debits.purchases).toBe(300000); // excludes Purchase Order 8,888,800

      // Date range filtering on P&L
      const pnlNarrow = await request(app)
        .get(`/api/reports/profit-and-loss?companyId=${finCompId}&fromDate=2026-07-01&toDate=2026-07-31`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(pnlNarrow.status).toBe(200);
      expect(pnlNarrow.body.tradingAccount.credits.sales).toBe(0);
      expect(pnlNarrow.body.tradingAccount.debits.purchases).toBe(0);

      // Purchase Register must NOT count customer Receipt voucher (R-1 = 200,000) or Purchase Order
      const purReg = await request(app)
        .get(`/api/reports/purchase-register?companyId=${finCompId}&year=2026`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(purReg.status).toBe(200);
      expect(purReg.body.grandTotal).toBe(300000);

      // Sales Register must NOT count Sales Order and safely handles non-numeric year
      const salesReg = await request(app)
        .get(`/api/reports/sales-register?companyId=${finCompId}&year=invalid`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(salesReg.status).toBe(200);
      expect(salesReg.body.financialYear).not.toContain('NaN');
      expect(salesReg.body.grandTotal).toBe(500000);
    });

    it('P1-5: strips &#4; XML control entities from synced parties, stock items, and groups', async () => {
      expect(cleanTallyString('&#4; Primary')).toBe('Primary');
      const pnlParty = db.prepare('SELECT parentGroup FROM parties WHERE id = ?').get('p-fin-pnl') as any;
      expect(pnlParty.parentGroup).toBe('Primary');
      const stockRow = db.prepare('SELECT itemGroup FROM stock_items WHERE id = ?').get('s-fin-pos') as any;
      expect(stockRow.itemGroup).toBe('Primary');
      const grpRow = db.prepare('SELECT primaryGroup FROM tally_groups WHERE companyId = ? AND name = ?').get(finCompId, 'Sundry Debtors') as any;
      expect(grpRow.primaryGroup).toBe('Primary');
    });

    it('GET /api/collections excludes non-trade ledgers (Cash, Bank, Tax, Other)', async () => {
      const colRes = await request(app)
        .get(`/api/collections?companyId=${finCompId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(colRes.status).toBe(200);
      const ids = colRes.body.map((r: any) => r.party.id);
      expect(ids).toContain('p-fin-cust');
      expect(ids).toContain('p-fin-supp');
      expect(ids).not.toContain('p-fin-cash');
      expect(ids).not.toContain('p-fin-pnl');
    });

    it('validates challan status allowlist and clears stale failureReason when saving failed challan as draft', async () => {
      const badCreate = await request(app)
        .post('/api/challans')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: finCompId, type: 'delivery', partyId: 'p-fin-cust', status: 'delivered', lines: [] });
      expect(badCreate.status).toBe(400);

      const created = await request(app)
        .post('/api/challans')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: finCompId, type: 'delivery', partyId: 'p-fin-cust', status: 'queued', lines: [] });
      expect(created.status).toBe(201);
      const chId = created.body.id;

      // Mark failed via status endpoint
      const badStatus = await request(app)
        .patch(`/api/challans/${chId}/status`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ status: 'bogus_status' });
      expect(badStatus.status).toBe(400);

      await request(app)
        .patch(`/api/challans/${chId}/status`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ status: 'failed', failureReason: 'Tally XML rejected' })
        .expect(200);

      // Edit and move to draft without explicitly sending failureReason -> failureReason must be cleared
      const draftRes = await request(app)
        .put(`/api/challans/${chId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ status: 'draft', narration: 'Moved back to draft' });
      expect(draftRes.status).toBe(200);
      expect(draftRes.body.status).toBe('draft');
      expect(draftRes.body.failureReason).toBeNull();
    });
  });

  describe('4. Agent Heartbeat, Multi-Company Offline Propagation & Command Queue Deduplication', () => {
    it('P1-1: marks all sibling tenant companies offline when tallyStatus is offline and does not fake lastSyncedAt on online heartbeat', async () => {
      const originalLastSync = '2026-12-04T10:00:00.000Z';
      db.prepare("UPDATE companies SET lastSyncedAt = ?, agentStatus = 'online' WHERE tenantId = 'tenant-1'").run(originalLastSync);

      // Online heartbeat updates version & agentStatus without overwriting companies.lastSyncedAt
      const onlineHb = await request(app)
        .post('/api/agent/sync')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1', tallyStatus: 'online', version: '1.5.0' });
      expect(onlineHb.status).toBe(200);
      const c1AfterOnline = db.prepare("SELECT lastSyncedAt, agentStatus FROM companies WHERE id = 'c1'").get() as any;
      expect(c1AfterOnline.lastSyncedAt).toBe(originalLastSync);
      expect(c1AfterOnline.agentStatus).toBe('online');

      // Offline heartbeat reported against c2 must mark BOTH c1 AND c2 offline without renaming c2
      const c2Before = db.prepare("SELECT name, tallyName FROM companies WHERE id = 'c2'").get() as any;
      const offlineHb = await request(app)
        .post('/api/agent/sync')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c2', companyName: 'Stale Cached Name', tallyStatus: 'offline' });
      expect(offlineHb.status).toBe(200);

      const compsRes = await request(app)
        .get('/api/companies')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(compsRes.status).toBe(200);
      const c1Row = compsRes.body.find((c: any) => c.id === 'c1');
      const c2Row = compsRes.body.find((c: any) => c.id === 'c2');
      expect(c1Row.agentStatus).toBe('offline');
      expect(c2Row.agentStatus).toBe('offline');
      expect(c2Row.name).toBe(c2Before.name);
    });

    it('P1-2: trigger-sync queues a single deduplicated SYNC_NOW and upgrades fullPull instead of dropping it', async () => {
      // Clear any pending command keys for tenant-1
      db.prepare("DELETE FROM agent_state WHERE key LIKE 'agent_commands_%'").run();

      // Simulate a lightweight SYNC_NOW (no fullPull) queued first, followed by explicit trigger-sync (fullPull: true)
      db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(
        'agent_commands_c1',
        JSON.stringify([{ type: 'SYNC_NOW', companyId: 'c1', at: new Date().toISOString() }])
      );

      const trig1 = await request(app)
        .post('/api/agent/trigger-sync')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1' });
      expect(trig1.status).toBe(200);

      // Trigger a second time immediately — must still only produce 1 SYNC_NOW command!
      const trig2 = await request(app)
        .post('/api/agent/trigger-sync')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1' });
      expect(trig2.status).toBe(200);

      const hbRes = await request(app)
        .post('/api/agent/sync')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ companyId: 'c1', tallyStatus: 'online' });
      expect(hbRes.status).toBe(200);
      const syncCmds = hbRes.body.commands.filter((c: any) => c.type === 'SYNC_NOW' && c.companyId === 'c1');
      expect(syncCmds).toHaveLength(1);
      expect(syncCmds[0].fullPull).toBe(true);
    });
  });
});
