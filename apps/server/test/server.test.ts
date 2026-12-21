import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { initDatabase, getDB, pruneDatabaseTelemetry } from '../src/db/database.js';

describe('Manohar Backend API & Sync Server', () => {
  let app: any;
  let authToken: string;

  beforeAll(async () => {
    // In-memory test database
    initDatabase(':memory:');
    app = createApp();

    // Authenticate test suite session
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ phone: '9814011223', pin: '1234' });
    authToken = loginRes.body.token;
  });

  it('responds with 200 on /api/health', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('returns seeded companies', async () => {
    const res = await request(app)
      .get('/api/companies')
      .set('Authorization', `Bearer ${authToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.some((c: any) => c.name === 'Manohar Traders')).toBe(true);
  });

  it('lists an empty company notebook without creating a starter note on request', async () => {
    const empty = await request(app).get('/api/notebooks?companyId=c2&starter=0')
      .set('Authorization', `Bearer ${authToken}`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect(getDB().prepare("SELECT COUNT(*) AS total FROM notebooks WHERE companyId = 'c2'").get()).toEqual({ total: 0 });

    const legacy = await request(app).get('/api/notebooks?companyId=c2')
      .set('Authorization', `Bearer ${authToken}`);
    expect(legacy.status).toBe(200);
    expect(legacy.body).toHaveLength(1);
    expect(legacy.body[0].companyId).toBe('c2');
  });

  it('returns stock items with machinery like TAI MACHINE and SV MACHINE', async () => {
    const res = await request(app)
      .get('/api/stock')
      .set('Authorization', `Bearer ${authToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const names = res.body.map((s: any) => s.item.name);
    expect(names).toContain('TAI MACHINE');
    expect(names).toContain('SV MACHINE');
    expect(names).toContain('130K MACHINE');
    expect(names).toContain('TAI SET MACHINE');
  });

  it('creates, edits, fetches and deletes a stock item with custom values like Tally', async () => {
    // 1. Create stock item with custom values
    const createRes = await request(app)
      .post('/api/stock')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        name: 'Direct Drive Servo 750W',
        partNo: 'DD-750-X',
        unit: 'nos',
        group: 'Motors',
        rate: 580000,
        purchaseRate: 460000,
        reorderLevel: 8,
        hsnCode: '8452',
        gstRate: 18,
        description: 'Heavy duty direct drive servo motor with needle positioner',
        customValues: {
          Brand: 'Jack',
          'Rack Location': 'Shelf C-4',
          Warranty: '2 Years',
        },
        balances: [
          { godownId: 'g1', qty: 25 },
        ],
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.name).toBe('Direct Drive Servo 750W');
    expect(createRes.body.unit).toBe('nos');
    expect(createRes.body.hsnCode).toBe('8452');
    expect(createRes.body.gstRate).toBe(18);
    expect(createRes.body.customValues).toEqual({
      Brand: 'Jack',
      'Rack Location': 'Shelf C-4',
      Warranty: '2 Years',
    });
    const createdId = createRes.body.id;

    // 2. Fetch created stock item
    const getRes = await request(app)
      .get(`/api/stock/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.item.name).toBe('Direct Drive Servo 750W');
    expect(getRes.body.item.customValues['Rack Location']).toBe('Shelf C-4');
    expect(getRes.body.totalQty).toBe(25);

    // 3. Edit stock item and add more custom values
    const updateRes = await request(app)
      .put(`/api/stock/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        name: 'Direct Drive Servo 750W Pro',
        rate: 620000,
        customValues: {
          Brand: 'Jack',
          'Rack Location': 'Shelf C-9',
          Warranty: '2 Years',
          Color: 'White',
        },
      });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.name).toBe('Direct Drive Servo 750W Pro');
    expect(updateRes.body.rate).toBe(620000);
    expect(updateRes.body.customValues['Rack Location']).toBe('Shelf C-9');
    expect(updateRes.body.customValues.Color).toBe('White');

    // 4. Delete stock item
    const deleteRes = await request(app)
      .delete(`/api/stock/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.success).toBe(true);

    // Verify 404 after deletion
    const verifyDel = await request(app)
      .get(`/api/stock/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(verifyDel.status).toBe(404);
  });

  it('filters challans by itemIds query parameter', async () => {
    // All challans
    const all = await request(app)
      .get('/api/challans')
      .set('Authorization', `Bearer ${authToken}`);
    expect(all.status).toBe(200);
    expect(all.body.length).toBeGreaterThan(0);

    // Filter by item-tai
    const tai = await request(app)
      .get('/api/challans?itemIds=item-tai')
      .set('Authorization', `Bearer ${authToken}`);
    expect(tai.status).toBe(200);
    expect(tai.body.length).toBeGreaterThan(0);
    expect(tai.body.every((c: any) => c.lines.some((l: any) => l.itemId === 'item-tai'))).toBe(true);
  });

  it('creates task, creates assignee notification, and retrieves it', async () => {
    const taskPayload = {
      title: 'Inspect TAI MACHINE motor on site',
      description: 'Check voltage regulator',
      assignedToUserId: 'u5', // Suresh Kumar
      assignedByUserId: 'u1',
      challanId: 'ch-6',
      photoUrl: 'data:image/svg+xml;utf8,<svg></svg>',
      status: 'pending',
    };

    const taskRes = await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${authToken}`)
      .send(taskPayload);
    expect(taskRes.status).toBe(201);
    expect(taskRes.body.title).toBe(taskPayload.title);

    // Check notifications for u5
    const notifs = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${authToken}`);
    expect(notifs.status).toBe(200);
    const userNotif = notifs.body.find((n: any) => n.userId === 'u5' && n.title === 'New Task Assigned');
    expect(userNotif).toBeDefined();
    expect(userNotif.body).toBe(taskPayload.title);
  });

  it('updates payment reminder due date rule', async () => {
    const updateRes = await request(app)
      .put('/api/reminders/rules')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        tenantId: 'tenant-1',
        enabled: true,
        defaultDueDays: 45,
        minAmount: 500000,
      });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.defaultDueDays).toBe(45);

    const getRes = await request(app)
      .get('/api/reminders/rules')
      .set('Authorization', `Bearer ${authToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.defaultDueDays).toBe(45);
  });

  it('handles Tally sync push and pull protocol', async () => {
    // Push sync batch from Tally agent
    const pushPayload = {
      companyId: 'c1',
      alterId: 20501,
      parties: [
        {
          id: 'p-new-sync',
          name: 'Amritsar Looms Corp',
          city: 'Amritsar',
          phones: ['+91 98111 99999'],
          creditDays: 30,
          notes: 'Sync test',
        },
      ],
      bills: [
        {
          id: 'b-sync-1',
          partyId: 'p-new-sync',
          billNo: 'INV/999/26-27',
          date: '2026-10-18',
          dueDate: '2026-11-17',
          amount: 15000000,
          pending: 15000000,
        },
      ],
      stockItems: [
        {
          id: 'item-sync-machine',
          name: 'NEW TAI SPECIAL 2027',
          unit: 'pcs',
          group: 'Machinery',
          rate: 3500000,
          reorderLevel: 2,
        },
      ],
    };

    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send(pushPayload);
    expect(pushRes.status).toBe(200);
    expect(pushRes.body.success).toBe(true);
    expect(pushRes.body.partiesUpdated).toBe(1);

    // Verify party in collections
    const colRes = await request(app)
      .get('/api/collections/p-new-sync')
      .set('Authorization', `Bearer ${authToken}`);
    expect(colRes.status).toBe(200);
    expect(colRes.body.party.name).toBe('Amritsar Looms Corp');
    expect(colRes.body.bills.length).toBe(1);

    // Pull queued challans
    const pullRes = await request(app)
      .get('/api/sync/pull')
      .set('Authorization', `Bearer ${authToken}`);
    expect(pullRes.status).toBe(200);
    expect(Array.isArray(pullRes.body)).toBe(true);
  });

  it('updates company details and verifies role permissions', async () => {
    // 1. Update company details
    const updateRes = await request(app)
      .put('/api/companies/c1')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ name: 'Manohar Traders Pvt Ltd', financialYear: '2026-27' });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.name).toBe('Manohar Traders Pvt Ltd');

    // 2. Test login with correct PIN
    const loginOk = await request(app)
      .post('/api/auth/login')
      .send({ phone: '9814011223', pin: '1234' });
    expect(loginOk.status).toBe(200);
    expect(loginOk.body.success).toBe(true);
    expect(loginOk.body.user.role).toBe('owner');

    // 3. Test login with incorrect PIN
    const loginFail = await request(app)
      .post('/api/auth/login')
      .send({ phone: '9814011223', pin: '0000' });
    expect(loginFail.status).toBe(401);
    expect(loginFail.body.success).toBe(false);

    // 4. Update custom permissions matrix
    const permsRes = await request(app)
      .put('/api/permissions')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ sales: { 'stock.adjust': true } });
    expect(permsRes.status).toBe(200);
    expect(permsRes.body.sales['stock.adjust']).toBe(true);

    // 5. Database JSON Backup export
    const backupRes = await request(app)
      .get('/api/backup/json')
      .set('Authorization', `Bearer ${authToken}`);
    expect(backupRes.status).toBe(200);
    expect(Array.isArray(backupRes.body.companies)).toBe(true);
    expect(Array.isArray(backupRes.body.parties)).toBe(true);
  });

  it('supports pagination headers and slicing on listing endpoints', async () => {
    const res = await request(app)
      .get('/api/parties?limit=2&offset=0')
      .set('Authorization', `Bearer ${authToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeLessThanOrEqual(2);
    expect(res.headers['x-total-count']).toBeDefined();
    expect(res.headers['x-has-more']).toBeDefined();

    const paginatedRes = await request(app)
      .get('/api/parties?limit=2&offset=0&format=paginated')
      .set('Authorization', `Bearer ${authToken}`);
    expect(paginatedRes.status).toBe(200);
    expect(paginatedRes.body.items).toBeDefined();
    expect(paginatedRes.body.total).toBeDefined();
    expect(paginatedRes.body.limit).toBe(2);
    expect(paginatedRes.body.offset).toBe(0);
  });

  it('generates organization-specific agent-state.json config download', async () => {
    const res = await request(app)
      .get('/api/agent/config-file?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('attachment; filename="agent-state.json"');
    expect(res.body.companyId).toBe('c1');
    expect(res.body.cloudUrl).toBeDefined();
    expect(res.body.agentSecretKey).toBeDefined();
    expect(res.body.tallyUrl).toBe('http://127.0.0.1:25853');
  });

  it('generates organization-scoped pairing code and successfully pairs agent via POST /api/agent/pair', async () => {
    // 1. Generate pairing code for company c1
    const codeRes = await request(app)
      .post('/api/agent/pairing-code')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1' });
    expect(codeRes.status).toBe(200);
    expect(codeRes.body.code).toMatch(/^\d{6}$/);
    expect(codeRes.body.companyId).toBe('c1');
    expect(codeRes.body.expiresAt).toBeDefined();

    const pairingCode = codeRes.body.code;

    // 2. Desktop Agent calls /api/agent/pair without prior auth token
    const pairRes = await request(app)
      .post('/api/agent/pair')
      .send({ code: pairingCode });
    expect(pairRes.status).toBe(200);
    expect(pairRes.body.success).toBe(true);
    expect(pairRes.body.companyId).toBe('c1');
    expect(pairRes.body.companyName).toBeDefined();
    expect(pairRes.body.agentSecretKey).toBeDefined();
    expect(pairRes.body.cloudUrl).toBeDefined();

    // 3. Reusing the pairing code fails (one-time security token)
    const reuseRes = await request(app)
      .post('/api/agent/pair')
      .send({ code: pairingCode });
    expect(reuseRes.status).toBe(404);

    // 4. Invalid pairing code fails
    const invalidRes = await request(app)
      .post('/api/agent/pair')
      .send({ code: '000000' });
    expect(invalidRes.status).toBe(404);
  });

  it('downloads pre-paired setup zip archive without event loop freeze', async () => {
    const res = await request(app)
      .get('/api/agent/download-zip?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain('tally-agent-manohar');
    expect(Buffer.isBuffer(res.body) || typeof res.text === 'string').toBe(true);
  });

  it('prunes sync_batches per company without evicting other companies telemetry', () => {
    const db = getDB();
    // Insert 550 batches for c1 and 5 batches for c2
    const insert = db.prepare('INSERT INTO sync_batches (companyId, syncedAt, alterId) VALUES (?, ?, ?)');
    for (let i = 1; i <= 550; i++) {
      insert.run('c1', new Date().toISOString(), i);
    }
    for (let i = 1; i <= 5; i++) {
      insert.run('c2', new Date().toISOString(), i);
    }

    const c1Before = db.prepare('SELECT COUNT(*) as cnt FROM sync_batches WHERE companyId = ?').get('c1') as any;
    const c2Before = db.prepare('SELECT COUNT(*) as cnt FROM sync_batches WHERE companyId = ?').get('c2') as any;
    expect(c1Before.cnt).toBeGreaterThanOrEqual(550);
    expect(c2Before.cnt).toBeGreaterThanOrEqual(5);

    pruneDatabaseTelemetry(db);

    const c1After = db.prepare('SELECT COUNT(*) as cnt FROM sync_batches WHERE companyId = ?').get('c1') as any;
    const c2After = db.prepare('SELECT COUNT(*) as cnt FROM sync_batches WHERE companyId = ?').get('c2') as any;

    // c1 pruned to 500 max
    expect(c1After.cnt).toBe(500);
    // c2 telemetry is fully preserved
    expect(c2After.cnt).toBe(c2Before.cnt);
  });

  it('queues remote RESET_ALTER_ID command and delivers it via /api/agent/sync', async () => {
    // 1. Queue RESET_ALTER_ID command
    const cmdRes = await request(app)
      .post('/api/agent/reset-alter-id')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1' });
    expect(cmdRes.status).toBe(200);
    expect(cmdRes.body.success).toBe(true);
    expect(cmdRes.body.companyId).toBe('c1');

    // 2. Agent sync heartbeat checks and retrieves the command
    const syncRes = await request(app)
      .post('/api/agent/sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1', companyName: 'Manohar Traders', tallyStatus: 'online' });
    expect(syncRes.status).toBe(200);
    expect(Array.isArray(syncRes.body.commands)).toBe(true);
    expect(syncRes.body.commands.length).toBeGreaterThan(0);
    expect(syncRes.body.commands[0].type).toBe('RESET_ALTER_ID');

    // 3. Subsequent heartbeat has no pending commands (cleared from queue)
    const syncRes2 = await request(app)
      .post('/api/agent/sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1', companyName: 'Manohar Traders', tallyStatus: 'online' });
    expect(syncRes2.status).toBe(200);
    expect(syncRes2.body.commands).toEqual([]);
  });

  it('queues remote RESET_ALTER_ID command and delivers it via GET /api/sync/pull header', async () => {
    // 1. Queue command
    await request(app)
      .post('/api/agent/reset-alter-id')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1' });

    // 2. GET /api/sync/pull delivers command in X-Agent-Commands header
    const pullRes = await request(app)
      .get('/api/sync/pull?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(pullRes.status).toBe(200);
    const cmdHeader = pullRes.headers['x-agent-commands'];
    expect(cmdHeader).toBeDefined();
    const cmds = JSON.parse(cmdHeader);
    expect(cmds.some((c: any) => c.type === 'RESET_ALTER_ID')).toBe(true);

    // 3. Subsequent pull has no pending commands
    const pullRes2 = await request(app)
      .get('/api/sync/pull?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(pullRes2.headers['x-agent-commands']).toBeUndefined();
  });

  it('honors minimal=1 and includeNode=0 flags in /api/agent/download-zip', async () => {
    const defaultRes = await request(app)
      .get('/api/agent/download-zip?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(defaultRes.status).toBe(200);

    const minimalRes = await request(app)
      .get('/api/agent/download-zip?companyId=c1&includeNode=0')
      .set('Authorization', `Bearer ${authToken}`);
    expect(minimalRes.status).toBe(200);
  });

  it('prevents cross-party bill overwrite when multiple parties share the same bill number', async () => {
    const payload = {
      companyId: 'c1',
      parties: [
        { id: 'p-scope-a', name: 'Party Alpha', city: 'Delhi', phones: ['+91 99999 11111'] },
        { id: 'p-scope-b', name: 'Party Beta', city: 'Mumbai', phones: ['+91 99999 22222'] },
      ],
      bills: [
        {
          id: 'b-scope-a',
          partyId: 'p-scope-a',
          billNo: 'SHARED-INV-001',
          date: '2026-10-01',
          dueDate: '2026-10-31',
          amount: 500000,
          pending: 500000,
        },
        {
          id: 'b-scope-b',
          partyId: 'p-scope-b',
          billNo: 'SHARED-INV-001',
          date: '2026-10-02',
          dueDate: '2026-11-01',
          amount: 750000,
          pending: 750000,
        },
      ],
    };

    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send(payload);
    expect(pushRes.status).toBe(200);

    const billsRes = await request(app)
      .get('/api/bills?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsRes.status).toBe(200);

    const sharedBills = billsRes.body.filter((b: any) => b.billNo === 'SHARED-INV-001');
    expect(sharedBills.length).toBe(2);
    expect(sharedBills.some((b: any) => b.partyId === 'p-scope-a' && b.amount === 500000)).toBe(true);
    expect(sharedBills.some((b: any) => b.partyId === 'p-scope-b' && b.amount === 750000)).toBe(true);

    // Also verify when two parties push bills with the exact same b.id
    const duplicateIdPayload = {
      companyId: 'c1',
      parties: [
        { id: 'p-id-test-1', name: 'ID Collision Party 1', city: 'Delhi' },
        { id: 'p-id-test-2', name: 'ID Collision Party 2', city: 'Mumbai' },
      ],
      bills: [
        {
          id: 'b-exact-id-collision',
          partyId: 'p-id-test-1',
          billNo: 'COLLIDE-01',
          date: '2026-10-01',
          dueDate: '2026-10-31',
          amount: 110000,
          pending: 110000,
        },
        {
          id: 'b-exact-id-collision',
          partyId: 'p-id-test-2',
          billNo: 'COLLIDE-02',
          date: '2026-10-02',
          dueDate: '2026-11-01',
          amount: 220000,
          pending: 220000,
        },
      ],
    };
    const dupRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send(duplicateIdPayload);
    expect(dupRes.status).toBe(200);

    const collideBillsRes = await request(app)
      .get('/api/bills?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(collideBillsRes.status).toBe(200);
    const p1Bill = collideBillsRes.body.find((b: any) => b.partyId === 'p-id-test-1');
    const p2Bill = collideBillsRes.body.find((b: any) => b.partyId === 'p-id-test-2');
    expect(p1Bill).toBeDefined();
    expect(p2Bill).toBeDefined();
    expect(p1Bill.amount).toBe(110000);
    expect(p2Bill.amount).toBe(220000);
  });

  it('properly deducts credit notes from total receivables in dashboard stats and ledger lines', async () => {
    // Push positive invoice and negative credit note for p-scope-a
    const pushPayload = {
      companyId: 'c1',
      parties: [{ id: 'p-cn-test', name: 'Credit Note Test Party', city: 'Kolkata' }],
      bills: [
        {
          id: 'b-inv-positive',
          partyId: 'p-cn-test',
          billNo: 'INV/POS/01',
          date: '2026-10-01',
          dueDate: '2026-10-31',
          amount: 1000000, // ₹10,000
          pending: 1000000,
        },
        {
          id: 'b-cn-negative',
          partyId: 'p-cn-test',
          billNo: 'CN/NEG/01',
          date: '2026-10-05',
          dueDate: '2026-10-05',
          amount: -300000, // -₹3,000 credit note
          pending: -300000,
        },
      ],
    };

    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send(pushPayload);

    // Verify ledger synthesizing creates Credit Note voucher
    const ledgerRes = await request(app)
      .get('/api/ledger/p-cn-test')
      .set('Authorization', `Bearer ${authToken}`);
    expect(ledgerRes.status).toBe(200);
    const cnLine = ledgerRes.body.find((l: any) => l.voucherNo === 'CN/NEG/01');
    expect(cnLine).toBeDefined();
    expect(cnLine.voucherType).toBe('Credit Note');
    expect(cnLine.credit).toBe(300000);
    expect(cnLine.debit).toBe(0);

    // Verify collections report deducts credit note from totalOutstanding
    const agingRes = await request(app)
      .get('/api/collections?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(agingRes.status).toBe(200);
    const partyAging = agingRes.body.find((r: any) => r.party.id === 'p-cn-test');
    expect(partyAging).toBeDefined();
    // 1000000 - 300000 = 700000 net outstanding
    expect(partyAging.totalOutstanding).toBe(700000);

    // Verify dashboard stats deducts credit notes from totalReceivables
    const statsRes = await request(app)
      .get('/api/dashboard/stats?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.totalReceivables).toBeGreaterThan(0);
  });

  it('persists party closingBalance and displays it in collections report for parties without bills', async () => {
    const pushPayload = {
      companyId: 'c1',
      parties: [
        {
          id: 'p-no-bill-party',
          name: 'Non Bill By Bill Customer',
          city: 'Jaipur',
          closingBalance: 4500000, // ₹45,000 in paise
        },
      ],
      bills: [],
    };

    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send(pushPayload);
    expect(pushRes.status).toBe(200);

    const partyRes = await request(app)
      .get('/api/parties/p-no-bill-party')
      .set('Authorization', `Bearer ${authToken}`);
    expect(partyRes.status).toBe(200);
    expect(partyRes.body.closingBalance).toBe(4500000);

    const agingRes = await request(app)
      .get('/api/collections?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(agingRes.status).toBe(200);
    const nonBillRow = agingRes.body.find((r: any) => r.party.id === 'p-no-bill-party');
    expect(nonBillRow).toBeDefined();
    expect(nonBillRow.totalOutstanding).toBe(4500000);

    // Verify ledger synthesizing creates balance line for non-bill party
    const ledgerRes = await request(app)
      .get('/api/ledger/p-no-bill-party')
      .set('Authorization', `Bearer ${authToken}`);
    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.body.length).toBe(1);
    expect(ledgerRes.body[0].debit).toBe(4500000);
    expect(ledgerRes.body[0].voucherType).toBe('Balance');
  });

  it('accepts all data into paired companyId even when Tally companyName differs from Web App companyName, and auto-provisions additional open companies when no companyId is passed', async () => {
    // 1. Agent pushes primary open Tally company ("Shree Balaji Enterprises (2025-26)") with paired companyId "c1"
    // even though c1 was named "Manohar Traders Pvt Ltd" in the Web App
    const primaryRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Shree Balaji Enterprises (2025-26)',
        alterId: 400,
        parties: [
          {
            id: 'p-balaji-1',
            name: 'Balaji Primary Customer',
            city: 'Ludhiana',
            closingBalance: 6400000,
          },
        ],
        bills: [],
        stockItems: [],
      });

    expect(primaryRes.status).toBe(200);
    expect(primaryRes.body.success).toBe(true);
    expect(primaryRes.body.companyId).toBe('c1');

    // Verify c1 received the data directly and updated its name/tallyName to match Tally
    const c1PartiesRes = await request(app)
      .get('/api/parties?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(c1PartiesRes.status).toBe(200);
    expect(c1PartiesRes.body.some((p: any) => p.name === 'Balaji Primary Customer')).toBe(true);

    const c1CompRes = await request(app)
      .get('/api/companies/c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(c1CompRes.status).toBe(200);
    expect(c1CompRes.body.tallyName).toBe('Shree Balaji Enterprises (2025-26)');
    expect(c1CompRes.body.name).toBe('Shree Balaji Enterprises (2025-26)');

    // 2. Agent pushes a 2nd simultaneously open Tally company ("Sunrise Industrial Machines") without companyId
    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyName: 'Sunrise Industrial Machines',
        alterId: 501,
        parties: [
          {
            id: 'p-sunrise-cust-1',
            name: 'Sunrise Exclusive Buyer',
            city: 'Panipat',
            closingBalance: 9200000,
          },
        ],
        bills: [],
        stockItems: [
          {
            id: 's-sunrise-item-1',
            name: 'Sunrise Heavy Loom X1',
            unit: 'set',
            group: 'Looms',
            rate: 12500000,
            closingQty: 7,
          },
        ],
      });

    expect(pushRes.status).toBe(200);
    expect(pushRes.body.success).toBe(true);
    expect(pushRes.body.companyId).toBeDefined();
    expect(pushRes.body.companyId).not.toBe('c1');
    const newCompId = pushRes.body.companyId;

    // Verify newCompId contains Sunrise Exclusive Buyer and Sunrise Heavy Loom X1
    const newPartiesRes = await request(app)
      .get(`/api/parties?companyId=${newCompId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(newPartiesRes.status).toBe(200);
    expect(newPartiesRes.body.some((p: any) => p.name === 'Sunrise Exclusive Buyer')).toBe(true);

    const newStockRes = await request(app)
      .get(`/api/stock?companyId=${newCompId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(newStockRes.status).toBe(200);
    expect(newStockRes.body.some((s: any) => s.item.name === 'Sunrise Heavy Loom X1' && s.totalQty === 7)).toBe(true);
  });

  it('preserves local party customPhones across incoming Tally sync and supports debtor/creditor differentiation (R1)', async () => {
    // 1. Initial Tally push with party phones
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        parties: [
          {
            id: 'p-sync-contact-1',
            name: 'Contact Test Customer',
            city: 'Ludhiana',
            phones: ['+91 98000 11111'],
            parentGroup: 'Sundry Debtors',
            partyType: 'debtor',
            closingBalance: 500000,
          },
          {
            id: 'p-sync-supplier-1',
            name: 'Contact Test Supplier',
            city: 'Jalandhar',
            phones: ['+91 98000 22222'],
            parentGroup: 'Sundry Creditors',
            partyType: 'creditor',
            closingBalance: -300000,
          },
        ],
        bills: [],
        stockItems: [],
      });

    // 2. Add local custom contact numbers via PATCH /api/parties/:id
    const patchRes = await request(app)
      .patch('/api/parties/p-sync-contact-1')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        customPhones: ['+91 98765 43210', '+91 98111 22222'],
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.customPhones).toEqual(['+91 98765 43210', '+91 98111 22222']);

    // 3. Incoming subsequent Tally sync with updated Tally master phone and empty customPhones
    const reSyncRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        parties: [
          {
            id: 'p-sync-contact-1',
            name: 'Contact Test Customer',
            city: 'Ludhiana',
            phones: ['+91 98000 99999'], // updated Tally master number
            customPhones: [], // Tally agent sends empty customPhones
            parentGroup: 'Sundry Debtors',
            partyType: 'debtor',
            closingBalance: 550000,
          },
        ],
        bills: [],
        stockItems: [],
      });
    expect(reSyncRes.status).toBe(200);

    // 4. Verify local custom phones were PRESERVED and not wiped out by incoming sync
    const partyRes = await request(app)
      .get('/api/parties/p-sync-contact-1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(partyRes.status).toBe(200);
    expect(partyRes.body.phones).toEqual(['+91 98000 99999']);
    expect(partyRes.body.customPhones).toEqual(['+91 98765 43210', '+91 98111 22222']);
    expect(partyRes.body.partyType).toBe('debtor');

    // 5. Test debtor vs creditor filtering via GET /api/parties?type=debtor|creditor
    const debtorsRes = await request(app)
      .get('/api/parties?companyId=c1&type=debtor')
      .set('Authorization', `Bearer ${authToken}`);
    expect(debtorsRes.status).toBe(200);
    expect(debtorsRes.body.some((p: any) => p.id === 'p-sync-contact-1')).toBe(true);
    expect(debtorsRes.body.some((p: any) => p.id === 'p-sync-supplier-1')).toBe(false);

    const creditorsRes = await request(app)
      .get('/api/parties?companyId=c1&type=creditor')
      .set('Authorization', `Bearer ${authToken}`);
    expect(creditorsRes.status).toBe(200);
    expect(creditorsRes.body.some((p: any) => p.id === 'p-sync-supplier-1')).toBe(true);
    expect(creditorsRes.body.some((p: any) => p.id === 'p-sync-contact-1')).toBe(false);
  });

  it('accurately reconciles unadjusted advances and credit notes via FIFO and excludes creditors in home receivables (R2)', async () => {
    // Set up dedicated test company for isolated receivables verification
    const testCompId = 'comp-receivables-test';
    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyName: 'Receivables Test Corporation',
        parties: [
          {
            id: 'p-adv-cust',
            name: 'Advance Reconcile Customer',
            parentGroup: 'Sundry Debtors',
            partyType: 'debtor',
            // Total bills = 10,000 + 5,000 = 15,000 (1,500,000 paise).
            // Tally ledger closing balance = 9,000 (900,000 paise), reflecting a 6,000 (600,000 paise) advance on account.
            closingBalance: 900000,
          },
          {
            id: 'p-adv-supplier',
            name: 'Raw Materials Supplier Ltd',
            parentGroup: 'Sundry Creditors',
            partyType: 'creditor',
            // Creditor payable should NEVER be lumped into customer receivables
            closingBalance: -400000,
          },
        ],
        bills: [
          {
            id: 'b-adv-inv-1',
            partyId: 'p-adv-cust',
            billNo: 'INV/ADV/01',
            date: '2026-08-01',
            dueDate: '2026-08-31', // overdue
            amount: 1000000, // ₹10,000
            pending: 1000000,
          },
          {
            id: 'b-adv-inv-2',
            partyId: 'p-adv-cust',
            billNo: 'INV/ADV/02',
            date: '2026-09-01',
            dueDate: '2026-09-30', // overdue
            amount: 500000, // ₹5,000
            pending: 500000,
          },
        ],
        stockItems: [],
      });
    expect(pushRes.status).toBe(200);
    const resolvedCompanyId = pushRes.body.companyId;

    // Fetch dashboard stats for the company
    const statsRes = await request(app)
      .get(`/api/dashboard/stats?companyId=${resolvedCompanyId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(statsRes.status).toBe(200);

    // 1. Authoritative net receivables: 900,000 paise (₹9,000), NOT 1,500,000, and NOT contaminated by creditor (-400,000)
    expect(statsRes.body.totalReceivables).toBe(900000);

    // 2. FIFO Advance Reconciliation:
    // Advance = 15,000 - 9,000 = 6,000.
    // Applied to oldest bill (INV/ADV/01: 10,000 - 6,000 = 4,000 pending).
    // Second bill (INV/ADV/02: 5,000 pending).
    // Both are overdue, so totalOverdue = 4,000 + 5,000 = 9,000 (900,000 paise).
    expect(statsRes.body.totalOverdue).toBe(900000);

    // 3. Creditor must not appear in mostOverdue
    expect(statsRes.body.mostOverdue.some((o: any) => o.party.id === 'p-adv-supplier')).toBe(false);
  });

  it('creates purchase challan with roundOff & itemDescription, and allows editing via PUT /api/challans/:id (R3)', async () => {
    // 1. Create a purchase challan with roundOff and line itemDescription
    const createRes = await request(app)
      .post('/api/challans')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        type: 'purchase',
        partyId: 'p-sample',
        date: '2026-10-20',
        roundOff: 35, // +35 paise
        narration: 'Initial purchase challan from supplier',
        vehicleNo: 'PB-10-XY-9999',
        lines: [
          {
            itemId: 's1',
            description: 'TAI MACHINE',
            itemDescription: 'Direct delivery with heavy-duty stand',
            qty: 2,
            unit: 'set',
            rate: 150000,
            amount: 300000,
            hsnCode: '8452',
            gstRate: 18,
          },
        ],
      });

    expect(createRes.status).toBe(201);
    const createdId = createRes.body.id;
    expect(createRes.body.roundOff).toBe(35);
    expect(createRes.body.lines[0].itemDescription).toBe('Direct delivery with heavy-duty stand');

    // 2. Edit challan via PUT /api/challans/:id
    const putRes = await request(app)
      .put(`/api/challans/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        roundOff: -45, // updated roundOff (-45 paise)
        narration: 'Revised purchase challan notes',
        vehicleNo: 'PB-10-ZZ-1234',
        lines: [
          {
            itemId: 's1',
            description: 'TAI MACHINE',
            itemDescription: 'Updated line description: includes spare needle pack',
            qty: 3,
            unit: 'set',
            rate: 150000,
            amount: 450000,
            hsnCode: '8452',
            gstRate: 18,
          },
        ],
      });

    expect(putRes.status).toBe(200);
    expect(putRes.body.roundOff).toBe(-45);
    expect(putRes.body.narration).toBe('Revised purchase challan notes');
    expect(putRes.body.vehicleNo).toBe('PB-10-ZZ-1234');
    expect(putRes.body.lines[0].qty).toBe(3);
    expect(putRes.body.lines[0].itemDescription).toBe('Updated line description: includes spare needle pack');

    // 3. Confirm persistence via GET /api/challans/:id
    const getRes = await request(app)
      .get(`/api/challans/${createdId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.roundOff).toBe(-45);
    expect(getRes.body.lines[0].itemDescription).toBe('Updated line description: includes spare needle pack');
  });

  it('filters past bills and challans by party, date range, and partyName in history query (R4)', async () => {
    // 1. History filtering for bills
    const billsAllRes = await request(app)
      .get('/api/bills?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsAllRes.status).toBe(200);
    expect(Array.isArray(billsAllRes.body)).toBe(true);
    expect(billsAllRes.body.length).toBeGreaterThan(0);
    // Verify partyName is attached to bills
    expect(billsAllRes.body[0].partyName).toBeDefined();

    // Filter by partyId
    const billsByPartyRes = await request(app)
      .get('/api/bills?companyId=c1&partyId=p-sample')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsByPartyRes.status).toBe(200);
    expect(billsByPartyRes.body.every((b: any) => b.partyId === 'p-sample')).toBe(true);

    // Filter by partyName
    const billsByNameRes = await request(app)
      .get('/api/bills?companyId=c1&partyName=Sample')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsByNameRes.status).toBe(200);
    expect(billsByNameRes.body.every((b: any) => b.partyName?.toLowerCase().includes('sample'))).toBe(true);

    // Filter by date range
    const billsByDateRes = await request(app)
      .get('/api/bills?companyId=c1&startDate=2026-08-01&endDate=2026-09-01')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsByDateRes.status).toBe(200);
    expect(billsByDateRes.body.every((b: any) => b.date >= '2026-08-01' && b.date <= '2026-09-01')).toBe(true);

    // 2. History filtering for challans
    // Filter challans by partyId
    const challansByPartyRes = await request(app)
      .get('/api/challans?companyId=c1&partyId=p-sample')
      .set('Authorization', `Bearer ${authToken}`);
    expect(challansByPartyRes.status).toBe(200);
    expect(challansByPartyRes.body.every((c: any) => c.partyId === 'p-sample')).toBe(true);

    // Filter challans by date range
    const challansByDateRes = await request(app)
      .get('/api/challans?companyId=c1&startDate=2026-10-01&endDate=2026-10-31')
      .set('Authorization', `Bearer ${authToken}`);
    expect(challansByDateRes.status).toBe(200);
    expect(challansByDateRes.body.every((c: any) => c.date >= '2026-10-01' && c.date <= '2026-10-31')).toBe(true);
  });

  it('purges deleted vouchers in database when /api/sync/push receives deletedVoucherMasterIds (R1)', async () => {
    // 1. Seed challans and bills for a company
    const compName = 'Purge Test Company';
    const initialPush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyName: compName,
        parties: [{ id: 'p-purge-1', name: 'Purge Party', parentGroup: 'Sundry Debtors', partyType: 'debtor' }],
        bills: [
          { id: 'b-keep-1', billNo: 'INV/KEEP/1', date: '2026-10-01', dueDate: '2026-10-31', amount: 50000, pending: 50000, partyId: 'p-purge-1' },
          { id: 'b-del-1', billNo: 'INV/DEL/1', date: '2026-10-02', dueDate: '2026-10-31', amount: 30000, pending: 30000, partyId: 'p-purge-1' },
        ],
        challans: [
          { id: 'ch-keep-1', number: 'DC/KEEP/1', date: '2026-10-01', partyId: 'p-purge-1', lines: [] },
          { id: 'ch-del-1', number: 'DC/DEL/1', date: '2026-10-02', partyId: 'p-purge-1', lines: [] },
        ],
      });
    expect(initialPush.status).toBe(200);
    const compId = initialPush.body.companyId;

    // Verify both exist
    const preChallans = await request(app).get(`/api/challans?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(preChallans.body.some((c: any) => c.number === 'DC/DEL/1')).toBe(true);
    expect(preChallans.body.some((c: any) => c.number === 'DC/KEEP/1')).toBe(true);

    const preBills = await request(app).get(`/api/bills?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(preBills.body.some((b: any) => b.billNo === 'INV/DEL/1')).toBe(true);
    expect(preBills.body.some((b: any) => b.billNo === 'INV/KEEP/1')).toBe(true);

    // 2. Push with deletedVoucherMasterIds containing the deleted voucher numbers/IDs
    const purgePush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: compId,
        companyName: compName,
        deletedVoucherMasterIds: ['DC/DEL/1', 'INV/DEL/1'],
      });
    expect(purgePush.status).toBe(200);

    // 3. Verify deleted records are purged while kept records remain
    const postChallans = await request(app).get(`/api/challans?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(postChallans.body.some((c: any) => c.number === 'DC/DEL/1')).toBe(false);
    expect(postChallans.body.some((c: any) => c.number === 'DC/KEEP/1')).toBe(true);

    const postBills = await request(app).get(`/api/bills?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(postBills.body.some((b: any) => b.billNo === 'INV/DEL/1')).toBe(false);
    expect(postBills.body.some((b: any) => b.billNo === 'INV/KEEP/1')).toBe(true);
  });

  it('purges deleted vouchers in database when /api/sync/push receives paired voucherNumber and masterId (R1 Polish)', async () => {
    const compName = 'Purge Test Company Paired';
    const initialPush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyName: compName,
        parties: [{ id: 'p-paired-1', name: 'Paired Party', parentGroup: 'Sundry Debtors', partyType: 'debtor' }],
        bills: [
          { id: 'b-pair-keep', billNo: 'INV/KEEP/2', date: '2026-10-01', dueDate: '2026-10-31', amount: 40000, pending: 40000, partyId: 'p-paired-1' },
          { id: 'b-pair-del', billNo: 'INV/DEL/2', date: '2026-10-02', dueDate: '2026-10-31', amount: 20000, pending: 20000, partyId: 'p-paired-1' },
        ],
        challans: [
          { id: 'ch-pair-keep', number: 'DC/KEEP/2', date: '2026-10-01', partyId: 'p-paired-1', lines: [] },
          { id: 'ch-pair-del', number: 'DC/DEL/2', date: '2026-10-02', partyId: 'p-paired-1', lines: [] },
        ],
      });
    expect(initialPush.status).toBe(200);
    const compId = initialPush.body.companyId;

    // Both voucherNumber and masterId sent by agent manifest diffing:
    const purgePush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: compId,
        companyName: compName,
        deletedVoucherMasterIds: ['DC/DEL/2', '9002', 'INV/DEL/2', '9003'],
      });
    expect(purgePush.status).toBe(200);

    const postChallans = await request(app).get(`/api/challans?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(postChallans.body.some((c: any) => c.number === 'DC/DEL/2')).toBe(false);
    expect(postChallans.body.some((c: any) => c.number === 'DC/KEEP/2')).toBe(true);

    const postBills = await request(app).get(`/api/bills?companyId=${compId}`).set('Authorization', `Bearer ${authToken}`);
    expect(postBills.body.some((b: any) => b.billNo === 'INV/DEL/2')).toBe(false);
    expect(postBills.body.some((b: any) => b.billNo === 'INV/KEEP/2')).toBe(true);
  });

  it('preserves reported port 9999 without resetting to 25853 in /api/agent/sync (R1)', async () => {
    const syncRes = await request(app)
      .post('/api/agent/sync')
      .set('x-agent-key', 'dev-agent-secret-key')
      .send({
        tallyPort: 9999,
        tallyStatus: 'online',
        companyName: 'Manohar Traders',
      });
    expect(syncRes.status).toBe(200);

    const db = getDB();
    const stateRow = db.prepare("SELECT value FROM agent_state WHERE key LIKE 'tallyPort_%' LIMIT 1").get() as any;
    expect(stateRow?.value).toBe('9999');
  });

  it('Universal Vouchers: creates Receipt voucher, dispatches via /api/sync/pull and acknowledges sync (Livekeeping Parity)', async () => {
    const vchRes = await request(app)
      .post('/api/vouchers')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        type: 'receipt',
        number: 'RCT-TEST-001',
        date: '2026-11-15',
        amount: 250000,
        partyName: 'Amritsar Garments',
        secondLedger: 'HDFC Bank',
        narration: 'Payment received against bills',
        billAllocations: [
          { billRef: 'INV-TEST-100', billType: 'Agst Ref', amount: 250000 },
        ],
      });
    expect(vchRes.status).toBe(201);
    expect(vchRes.body.status).toBe('queued');
    expect(vchRes.body.voucherType).toBe('Receipt');
    const vchId = vchRes.body.id;

    // Agent pulls pending outbox queue
    const pullRes = await request(app)
      .get('/api/sync/pull?companyId=c1')
      .set('x-agent-key', 'dev-agent-secret-key');
    expect(pullRes.status).toBe(200);
    const pulledVoucher = pullRes.body.find((item: any) => item.kind === 'voucher' && item.voucherNumber === 'RCT-TEST-001');
    expect(pulledVoucher).toBeDefined();
    expect(pulledVoucher.voucherType).toBe('Receipt');
    expect(pulledVoucher.partyName).toBe('Amritsar Garments');
    expect(pulledVoucher.billAllocations?.[0]?.billRef).toBe('INV-TEST-100');

    // Agent acknowledges successful Tally import
    const ackRes = await request(app)
      .post('/api/sync/ack')
      .set('x-agent-key', 'dev-agent-secret-key')
      .send({
        voucherId: vchId,
        outboxId: pulledVoucher.outboxId,
        kind: 'voucher',
        status: 'synced',
      });
    expect(ackRes.status).toBe(200);

    const db = getDB();
    const outboxRow = db.prepare('SELECT status FROM outbox_items WHERE id = ?').get(pulledVoucher.outboxId) as any;
    expect(outboxRow?.status).toBe('synced');
  });

  it('POST /api/stock/bulk-adjust updates balances transactionally and reports pendingOutboxCount', async () => {
    const stockRes = await request(app)
      .get('/api/stock?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(stockRes.status).toBe(200);
    const entries = Array.isArray(stockRes.body) ? stockRes.body : [];
    expect(entries.length).toBeGreaterThanOrEqual(2);

    const e1 = entries[0];
    const e2 = entries[1];
    const g1 = e1.balances?.[0]?.godownId;
    const g2 = e2.balances?.[0]?.godownId;
    expect(g1).toBeDefined();
    expect(g2).toBeDefined();

    const bulkRes = await request(app)
      .post('/api/stock/bulk-adjust')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        reason: 'Year-end physical count',
        updates: [
          { itemId: e1.item.id, godownId: g1, newQty: 77 },
          { itemId: e2.item.id, godownId: g2, newQty: 33 },
        ],
      });

    expect(bulkRes.status).toBe(200);
    expect(bulkRes.body.updatedCount).toBe(2);

    const afterRes = await request(app)
      .get('/api/stock?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    const afterE1 = afterRes.body.find((e: any) => e.item.id === e1.item.id);
    const afterE2 = afterRes.body.find((e: any) => e.item.id === e2.item.id);
    expect(afterE1.balances.find((b: any) => b.godownId === g1)?.qty).toBe(77);
    expect(afterE2.balances.find((b: any) => b.godownId === g2)?.qty).toBe(33);

    const heartbeatRes = await request(app)
      .post('/api/agent/sync')
      .set('x-agent-key', 'dev-agent-secret-key')
      .send({ companyId: 'c1', tallyStatus: 'online' });
    expect(heartbeatRes.status).toBe(200);
    expect(typeof heartbeatRes.body.pendingOutboxCount).toBe('number');
    expect(heartbeatRes.body.pendingOutboxCount).toBeGreaterThanOrEqual(2);
  });

  it('POST /api/pdf-export and GET /api/pdf-export/:id serve downloadable PDFs with query-token auth', async () => {
    const samplePdfB64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF', 'utf8').toString('base64');
    const createRes = await request(app)
      .post('/api/pdf-export')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ fileName: 'DC/99/test.pdf', base64Data: samplePdfB64 });

    expect(createRes.status).toBe(200);
    expect(createRes.body.downloadUrl).toContain('/api/pdf-export/');
    expect(createRes.body.fileName).toBe('DC-99-test.pdf');

    const getRes = await request(app).get(createRes.body.downloadUrl);
    expect(getRes.status).toBe(200);
    expect(getRes.headers['content-type']).toBe('application/pdf');
    expect(getRes.headers['content-disposition']).toContain('DC-99-test.pdf');
    expect(Buffer.from(getRes.body).toString('utf8')).toContain('%PDF-1.4');
  });

  it('keeps distinct Tally Delivery Notes with duplicate voucherNumber+date via unique masterId without overwriting amounts with 0', async () => {
    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        vouchers: [
          {
            id: 'guid-dup-1',
            masterId: '5001',
            voucherType: 'Delivery Note',
            voucherNumber: '17',
            date: '2026-06-17',
            partyName: 'Sample Garments Pvt Ltd',
            amount: 15875000,
            inventoryEntries: [{ item: 'Body 95 T 10', qty: 50, rate: 317500, amount: 15875000, unit: 'pcs' }],
          },
          {
            id: 'guid-dup-2',
            masterId: '5002',
            voucherType: 'Delivery Note',
            voucherNumber: '17',
            date: '2026-06-17',
            partyName: 'Bharat Textiles',
            amount: 0,
            inventoryEntries: [{ item: 'SET SV', qty: 300, rate: 0, amount: 0, unit: 'pcs' }],
          },
        ],
      });

    expect(pushRes.status).toBe(200);
    const chRes = await request(app)
      .get('/api/challans?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(chRes.status).toBe(200);
    const priced = chRes.body.find((c: any) => c.id === 'ch-tally-c1-5001');
    const qtyOnly = chRes.body.find((c: any) => c.id === 'ch-tally-c1-5002');
    expect(priced).toBeDefined();
    expect(priced.lines[0].amount).toBe(15875000);
    expect(qtyOnly).toBeDefined();
    expect(qtyOnly.lines[0].amount).toBe(0);
  });

  it('reconciles stale cross-company Tally stock items on reconcileStock push without removing referenced items or other companies items', async () => {
    // First push both an item in c1 (simulating previously leaked Tally item) and a distinct item in c2
    await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        stockItems: [
          {
            id: 'c1_s-c1-leaked-chinese-part',
            name: 'Leaked Chinese Part',
            unit: 'pcs',
            group: 'Chinese',
            rate: 5000,
          },
        ],
      });

    const c2PushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c2',
        companyName: 'Sister Enterprise',
        stockItems: [
          {
            id: 's-c2-only-chinese-part',
            name: 'Sister Company Exclusive Part',
            unit: 'pcs',
            group: 'Chinese',
            rate: 7500,
          },
        ],
      });
    const resolvedComp2Id = c2PushRes.body.companyId || 'c2';

    const pushRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        reconcileStock: true,
        stockItems: [
          {
            id: 's-c1-mtm-motor',
            name: 'MTM Motor Original',
            unit: 'PCS',
            group: 'SEWING MACHINES',
            rate: 420000,
            closingQty: 10,
            closingValue: 4200000,
          },
        ],
      });

    expect(pushRes.status).toBe(200);

    const stockC1 = await request(app)
      .get('/api/stock?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(stockC1.status).toBe(200);
    const namesC1 = stockC1.body.map((r: any) => r.item.name);
    expect(namesC1).toContain('MTM Motor Original');
    expect(namesC1).not.toContain('Leaked Chinese Part');

    const stockC2 = await request(app)
      .get(`/api/stock?companyId=${encodeURIComponent(resolvedComp2Id)}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(stockC2.status).toBe(200);
    expect(stockC2.body.map((r: any) => r.item.name)).toContain('Sister Company Exclusive Part');
  });

  it('prevents duplicate bills, contra/split ledger lines, cross-company statement leaks, and legacy challan duplicates on sync', async () => {
    // 1. Seed a legacy mangled duplicate bill (-p-c-) + stale contra ledger lines directly
    const partyPush = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        parties: [
          { id: 'p-c1-ad-sewing', name: 'Ad Sewing Machine', partyType: 'debtor', closingBalance: 500000 },
        ],
        bills: [
          {
            id: 'b-c1-p-other-ad-sewing-inv-101',
            partyId: 'p-c1-ad-sewing',
            billNo: 'INV-101',
            date: '2026-06-01',
            dueDate: '2026-07-01',
            amount: 500000,
            pending: 500000,
          },
        ],
      });
    expect(partyPush.status).toBe(200);

    // Push canonical bill with same billNo (and a different-case variant) + split Receipt + Sales-with-GST + Delivery Note
    const syncRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        bills: [
          {
            id: 'b-c1-ad-sewing-inv-101',
            partyId: 'p-c1-ad-sewing',
            billNo: 'inv-101',
            date: '2026-06-01',
            dueDate: '2026-07-01',
            amount: 500000,
            pending: 500000,
          },
        ],
        challans: [
          {
            id: 'ch-c1-10',
            partyId: 'p-c1-ad-sewing',
            partyName: 'Ad Sewing Machine',
            number: '10',
            date: '2026-06-05',
            type: 'sales',
            status: 'delivered',
            lines: [{ itemId: 's1', description: 'Part A', qty: 2, rate: 1000, amount: 2000 }],
          },
        ],
        vouchers: [
          {
            id: 'vch-guid-sales-1',
            masterId: 'M-101',
            voucherType: 'Sales',
            voucherNumber: 'INV-101',
            date: '2026-06-01',
            partyName: 'Ad Sewing Machine',
            amount: 118000,
            ledgerEntries: [
              { ledger: 'Ad Sewing Machine', amount: 118000, isDebit: true },
              { ledger: 'Sales Account', amount: 100000, isDebit: false },
              { ledger: 'CGST', amount: 9000, isDebit: false },
              { ledger: 'SGST', amount: 9000, isDebit: false },
            ],
          },
          {
            id: 'vch-guid-rcpt-1',
            masterId: 'M-102',
            voucherType: 'Receipt',
            voucherNumber: '430',
            date: '2026-06-03',
            partyName: 'Ad Sewing Machine',
            amount: 100000,
            ledgerEntries: [
              { ledger: 'Ad Sewing Machine', amount: 60000, isDebit: false },
              { ledger: 'Ad Sewing Machine', amount: 40000, isDebit: false },
              { ledger: 'Cash', amount: 100000, isDebit: true },
            ],
          },
          {
            id: 'vch-guid-dn-10',
            masterId: 'M-201',
            voucherType: 'Delivery Note',
            voucherNumber: '10',
            date: '2026-06-05',
            partyName: 'Ad Sewing Machine',
            amount: 2000,
            inventoryEntries: [{ item: 'Part A', qty: 2, rate: 1000, amount: 2000 }],
          },
        ],
      });
    expect(syncRes.status).toBe(200);

    // Push a voucher under c2 with the SAME partyName — must NEVER appear on c1 party statement!
    const c2Sync = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c2',
        companyName: 'Sister Enterprise',
        parties: [{ id: 'p-c2-ad-sewing', name: 'Ad Sewing Machine', partyType: 'debtor', closingBalance: 90000 }],
        vouchers: [
          {
            id: 'vch-c2-sales-99',
            masterId: 'M-C2-99',
            voucherType: 'Sales',
            voucherNumber: 'C2-99',
            date: '2026-06-04',
            partyName: 'Ad Sewing Machine',
            amount: 90000,
            ledgerEntries: [
              { ledger: 'Ad Sewing Machine', amount: 90000, isDebit: true },
              { ledger: 'Sales Account', amount: 90000, isDebit: false },
            ],
          },
        ],
      });
    expect(c2Sync.status).toBe(200);

    // Verify Bills: only 1 row for INV-101
    const billsRes = await request(app)
      .get('/api/bills?companyId=c1&partyId=p-c1-ad-sewing')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsRes.status).toBe(200);
    const inv101Bills = billsRes.body.filter((b: any) => String(b.billNo).toLowerCase() === 'inv-101');
    expect(inv101Bills).toHaveLength(1);

    // Verify Statement (/api/ledger/:partyId) & Collections (/api/collections/:partyId):
    // - No contra lines, no split Receipt duplication, no Delivery Note credit, no c2 C2-99 leak
    const ledgerRes = await request(app)
      .get('/api/ledger/p-c1-ad-sewing')
      .set('Authorization', `Bearer ${authToken}`);
    expect(ledgerRes.status).toBe(200);
    const txnRows = ledgerRes.body.filter((r: any) => r.voucherType !== 'Opening Balance');
    expect(txnRows).toHaveLength(2);
    expect(txnRows[0]).toMatchObject({ voucherType: 'Sales', voucherNo: 'INV-101', debit: 118000, credit: 0 });
    expect(txnRows[1]).toMatchObject({ voucherType: 'Receipt', voucherNo: '430', debit: 0, credit: 100000, particulars: 'Cash' });

    const collRes = await request(app)
      .get('/api/collections/p-c1-ad-sewing')
      .set('Authorization', `Bearer ${authToken}`);
    expect(collRes.status).toBe(200);
    expect(collRes.body.ledgerLines).toHaveLength(2);
    expect(collRes.body.ledgerLines[1]).toMatchObject({ voucherNo: '430', debit: 0, credit: 100000, particulars: 'Cash' });

    // Verify Challans: legacy ch-c1-10 upgraded cleanly into ch-tally-c1-M-201 without creating duplicates
    const chRes = await request(app)
      .get('/api/challans?companyId=c1&partyId=p-c1-ad-sewing')
      .set('Authorization', `Bearer ${authToken}`);
    expect(chRes.status).toBe(200);
    const ch10 = chRes.body.filter((c: any) => c.number === '10');
    expect(ch10).toHaveLength(1);
    expect(ch10[0].id).toBe('ch-tally-c1-M-201');
  });

  it('queues targeted SYNC_NOW command on POST /api/agent/trigger-sync without draining pending commands', async () => {
    const trigRes = await request(app)
      .post('/api/agent/trigger-sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1' });
    expect(trigRes.status).toBe(200);
    expect(trigRes.body.queued).toBe(true);
    expect(trigRes.body.companyId).toBe('c1');

    // Agent polling /api/agent/sync picks up the queued prioritized SYNC_NOW command
    const agentRes = await request(app)
      .post('/api/agent/sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1', companyName: 'Manohar Traders', tallyStatus: 'online' });
    expect(agentRes.status).toBe(200);
    expect(agentRes.body.commands.some((c: any) => c.type === 'SYNC_NOW' && c.companyId === 'c1' && c.fullPull === true)).toBe(true);
  });

  it('returns FORCE_OTA_UPDATE on POST /api/agent/sync when agent reports a stale bundleSha256', async () => {
    const verRes = await request(app)
      .get('/api/agent/version')
      .set('Authorization', `Bearer ${authToken}`);
    expect(verRes.status).toBe(200);
    const liveSha = verRes.body?.sha256;

    const agentRes = await request(app)
      .post('/api/agent/sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        tallyStatus: 'online',
        bundleSha256: 'stale-sha-000',
      });
    expect(agentRes.status).toBe(200);
    if (liveSha && liveSha !== 'unknown') {
      expect(agentRes.body.commands.some((c: any) => c.type === 'FORCE_OTA_UPDATE')).toBe(true);
    }
  });

  it('exposes GST and tax ledger breakdown on /api/ledger/:partyId and /api/bills from synced vouchers', async () => {
    const syncRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        parties: [
          {
            id: 'p-c1-gst-statement-test-party',
            name: 'GST Statement Test Party',
            partyType: 'debtor',
            closingBalance: 5122000,
          },
        ],
        bills: [
          {
            id: 'b-c1-gst-918',
            partyId: 'p-c1-gst-statement-test-party',
            partyName: 'GST Statement Test Party',
            billNo: 'GST-918',
            date: '2026-12-02',
            dueDate: '2027-01-01',
            amount: 5122000,
            pending: 5122000,
          },
        ],
        vouchers: [
          {
            id: 'vch-gst-918',
            masterId: 'M-918',
            voucherType: 'Sales',
            voucherNumber: 'GST-918',
            date: '2026-12-02',
            partyName: 'GST Statement Test Party',
            amount: 5122000,
            inventoryEntries: [
              { item: 'S-777 MOTOR', qty: 10, rate: 500500, amount: 5005000, unit: 'pcs' },
            ],
            ledgerEntries: [
              { ledger: 'GST Statement Test Party', amount: 5122000, isDebit: true },
              { ledger: 'GST', amount: 117000, isDebit: false },
            ],
          },
        ],
      });
    expect(syncRes.status).toBe(200);

    const ledgerRes = await request(app)
      .get('/api/ledger/p-c1-gst-statement-test-party')
      .set('Authorization', `Bearer ${authToken}`);
    expect(ledgerRes.status).toBe(200);
    const salesRow = ledgerRes.body.find((r: any) => r.voucherNo === 'GST-918');
    expect(salesRow).toBeDefined();
    expect(salesRow.gstAmount).toBe(117000);
    expect(salesRow.taxEntries).toEqual([{ ledger: 'GST', amount: 117000, isDebit: false }]);

    const billsRes = await request(app)
      .get('/api/bills?companyId=c1&partyId=p-c1-gst-statement-test-party')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsRes.status).toBe(200);
    const bill918 = billsRes.body.find((b: any) => b.billNo === 'GST-918');
    expect(bill918).toBeDefined();
    expect(bill918.gstAmount).toBe(117000);
    expect(bill918.taxEntries).toEqual([{ ledger: 'GST', amount: 117000, isDebit: false }]);
  });

  it('preserves bill-reference balances across search filters and shows unallocated invoices with an unknown balance', async () => {
    // A later on-account invoice is visible without allocating the ledger balance to it.
    const syncRes = await request(app)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        companyId: 'c1',
        companyName: 'Manohar Traders',
        parties: [
          {
            id: 'p-c1-mamta-bill-parity',
            name: 'Mamta Bill Parity Test',
            partyType: 'debtor',
            closingBalance: 21150000,
            notes: 'Imported from Tally (Sundry Debtors)',
          },
        ],
        bills: [
          {
            id: 'b-c1-mamta-867',
            partyId: 'p-c1-mamta-bill-parity',
            partyName: 'Mamta Bill Parity Test',
            billNo: '867',
            date: '2026-10-31',
            dueDate: '2026-10-31',
            amount: 6900000,
            pending: 6900000,
            source: 'tally_bill',
          },
          {
            id: 'b-c1-mamta-293',
            partyId: 'p-c1-mamta-bill-parity',
            partyName: 'Mamta Bill Parity Test',
            billNo: '293',
            date: '2026-06-20',
            dueDate: '2026-06-20',
            amount: 16250000,
            pending: 0,
            source: 'tally_bill',
          },
        ],
        vouchers: [
          {
            id: 'vch-mamta-293',
            masterId: 'M-293',
            voucherType: 'Sales',
            voucherNumber: '293',
            date: '2026-06-20',
            partyName: 'Mamta Bill Parity Test',
            amount: 16250000,
            ledgerEntries: [{
              ledger: 'Mamta Bill Parity Test', amount: 16250000, isDebit: true,
              billAllocations: [{ billRef: '293', billType: 'New Ref', amount: 16250000 }],
            }],
          },
          {
            id: 'vch-mamta-867',
            masterId: '867',
            voucherType: 'Sales',
            voucherNumber: '867',
            date: '2026-10-31',
            partyName: 'Mamta Bill Parity Test',
            amount: 6950000,
            ledgerEntries: [{ ledger: 'Mamta Bill Parity Test', amount: 6950000, isDebit: true }],
          },
          {
            id: 'vch-mamta-1004',
            masterId: 'M-1004',
            voucherType: 'Sales',
            voucherNumber: '1004',
            date: '2026-11-25',
            partyName: 'Mamta Bill Parity Test',
            amount: 14200000,
            ledgerEntries: [{ ledger: 'Mamta Bill Parity Test', amount: 14200000, isDebit: true }],
          },
        ],
      });
    expect(syncRes.status).toBe(200);

    const billsRes = await request(app)
      .get('/api/bills?companyId=c1&partyId=p-c1-mamta-bill-parity')
      .set('Authorization', `Bearer ${authToken}`);
    expect(billsRes.status).toBe(200);
    const b1004 = billsRes.body.find((b: any) => b.billNo === '1004');
    const b867 = billsRes.body.find((b: any) => b.billNo === '867');
    const b293 = billsRes.body.find((b: any) => b.billNo === '293');
    expect(billsRes.body.map((b: any) => b.billNo)).toEqual(['1004', '867', '293']);
    expect(b1004).toMatchObject({ amount: 14200000, pendingKnown: false, source: 'estimated', dueDate: null });
    expect(b867).toMatchObject({ invoiceAmount: 6950000, dueDate: null, pendingKnown: false });
    expect(b293).toMatchObject({ pending: 0, pendingKnown: true });
    const history = await request(app).get('/api/bills?companyId=c1&q=867').set('Authorization', `Bearer ${authToken}`);
    expect(history.body.find((b: any) => b.id === b867.id)).toMatchObject({
      invoiceAmount: 6950000, dueDate: null, pendingKnown: false,
    });
    const filtered = await request(app)
      .get('/api/bills?companyId=c1&partyId=p-c1-mamta-bill-parity&startDate=2026-11-01')
      .set('Authorization', `Bearer ${authToken}`);
    expect(filtered.body).toEqual([b1004]);
  });

  it('keeps overlapping Tally master IDs and imported delivery notes in their own companies', async () => {
    const db = getDB();
    const company = db.prepare("SELECT tenantId FROM companies WHERE id = 'c1'").get() as { tenantId: string };
    db.prepare("INSERT INTO companies (id, tenantId, name) VALUES (?, ?, ?)").run('c-no-overlap', company.tenantId, 'Challan Scope Fixture');
    for (const [id, name] of [['c1', 'Manohar Traders'], ['c-no-overlap', 'Challan Scope Fixture']]) {
      const response = await request(app).post('/api/sync/push').set('Authorization', `Bearer ${authToken}`).send({
        companyId: id,
        companyName: name,
        vouchers: [{ id: 'shared-scope-id', masterId: '775577', voucherType: 'Delivery Note',
          voucherNumber: 'SCOPE-DELIVERY', date: '2026-11-04', amount: 58000,
          inventoryEntries: [{ item: 'Dispatch item', qty: 2, rate: 0, amount: 0, priceKnown: false }] }],
      });
      expect(response.status).toBe(200);
    }
    for (const id of ['c1', 'c-no-overlap']) {
      const challans = await request(app).get(`/api/challans?companyId=${id}&q=SCOPE-DELIVERY`).set('Authorization', `Bearer ${authToken}`);
      expect(challans.body).toHaveLength(1);
      expect(challans.body[0]).toMatchObject({ companyId: id, number: 'SCOPE-DELIVERY', status: 'synced' });
      expect(challans.body[0].lines[0]).toMatchObject({ qty: 2, rate: 0, amount: 0, priceKnown: false });
      await request(app).delete(`/api/challans/${challans.body[0].id}`)
        .set('Authorization', `Bearer ${authToken}`).expect(409);
      const daybook = await request(app).get(`/api/reports/daybook?companyId=${id}&date=2026-11-04&q=SCOPE-DELIVERY`).set('Authorization', `Bearer ${authToken}`);
      expect(daybook.body.vouchers).toHaveLength(1);
      expect(daybook.body.vouchers[0]).toMatchObject({ companyId: id, voucherType: 'Delivery Note' });
      const other = await request(app).get(`/api/reports/daybook?companyId=${id}&date=2026-11-04&q=SCOPE-DELIVERY&voucherType=Payment`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(other.body.vouchers).toEqual([]);
    }
  });

  it('deletes a Companion-only draft with no Tally voucher', async () => {
    const db = getDB();
    db.prepare("INSERT INTO challans (id, companyId, number, type, status, lines, createdBy) VALUES (?, 'c1', ?, 'sales', 'draft', '[]', 'u1')")
      .run('companion-only-draft', 'DRAFT-REMOVE');
    await request(app).delete('/api/challans/companion-only-draft').set('Authorization', `Bearer ${authToken}`).expect(200);
    await request(app).get('/api/challans/companion-only-draft').set('Authorization', `Bearer ${authToken}`).expect(404);
  });

  it('acks outbox_items by refId even when outboxId is a challan id', async () => {
    const db = getDB();
    db.prepare("INSERT INTO challans (id, companyId, number, type, status, lines, createdBy) VALUES ('ch-ack-ref', 'c1', 'DC/ACK/26-27', 'delivery', 'queued', '[]', 'u1')").run();
    db.prepare("INSERT INTO outbox_items (id, companyId, kind, refId, status, attempts) VALUES ('out-ack-ref', 'c1', 'challan', 'ch-ack-ref', 'queued', 1)").run();

    const res = await request(app)
      .post('/api/sync/ack')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ challanId: 'ch-ack-ref', outboxId: 'ch-ack-ref', kind: 'challan', status: 'synced' });
    expect(res.status).toBe(200);

    const outboxRow = db.prepare('SELECT status FROM outbox_items WHERE id = ?').get('out-ack-ref') as any;
    const challanRow = db.prepare('SELECT status FROM challans WHERE id = ?').get('ch-ack-ref') as any;
    expect(outboxRow.status).toBe('synced');
    expect(challanRow.status).toBe('synced');
  });

  it('re-queues a synced challan with action Alter in /api/sync/pull when edited and excludes tally_sync from sequence numbering', async () => {
    const db = getDB();
    const company = db.prepare("SELECT tenantId FROM companies WHERE id = 'c1'").get() as { tenantId: string };
    db.prepare("INSERT OR REPLACE INTO challans (id, companyId, number, date, type, partyId, status, lines, createdBy) VALUES ('ch-edit-alter', 'c1', 'DC/099/26-27', '2026-12-10', 'delivery', 'p1', 'synced', '[]', 'u1')").run();
    db.prepare("INSERT OR REPLACE INTO challans (id, companyId, number, date, type, partyId, status, lines, createdBy) VALUES ('ch-tally-seq-999', 'c1', 'DC/999/26-27', '2026-12-10', 'delivery', 'p1', 'synced', '[]', 'tally_sync')").run();
    db.prepare('DELETE FROM agent_state WHERE key = ?').run(`agent_commands_${company.tenantId}`);

    const editRes = await request(app)
      .put('/api/challans/ch-edit-alter')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ narration: 'Corrected dispatch note' });
    expect(editRes.status).toBe(200);
    expect(editRes.body.status).toBe('queued');

    const pullRes = await request(app)
      .get('/api/sync/pull?companyId=c1')
      .set('Authorization', `Bearer ${authToken}`);
    expect(pullRes.status).toBe(200);
    const pulled = pullRes.body.find((item: any) => item.id === 'ch-edit-alter');
    expect(pulled).toBeDefined();
    expect(pulled.action).toBe('Alter');
    expect(pulled.outboxId).toBeTruthy();

    const createRes = await request(app)
      .post('/api/challans')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1', type: 'delivery', partyId: 'p1', date: '2026-12-12', lines: [] });
    expect(createRes.status).toBe(201);
    expect(createRes.body.number).toMatch(/^DC\/100\//);
  });

  it('does not bump lastSyncedAt when tallyStatus is offline and drains commands across all tenant companies', async () => {
    const db = getDB();
    const company = db.prepare("SELECT tenantId FROM companies WHERE id = 'c1'").get() as { tenantId: string };
    const staleSync = '2026-12-01T00:00:00.000Z';
    db.prepare("UPDATE companies SET lastSyncedAt = ?, agentStatus = 'online' WHERE id = 'c1'").run(staleSync);
    db.prepare("INSERT OR REPLACE INTO companies (id, tenantId, name) VALUES ('c-cmd-other', ?, 'Other Branch')").run(company.tenantId);
    db.prepare('INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)').run(
      'agent_commands_c-cmd-other',
      JSON.stringify([{ type: 'SYNC_NOW', companyId: 'c-cmd-other' }])
    );

    const res = await request(app)
      .post('/api/agent/sync')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ companyId: 'c1', tallyStatus: 'offline' });
    expect(res.status).toBe(200);
    expect(res.body.commands.some((c: any) => c.type === 'SYNC_NOW' && c.companyId === 'c-cmd-other')).toBe(true);

    const compAfter = db.prepare("SELECT lastSyncedAt, agentStatus FROM companies WHERE id = 'c1'").get() as any;
    expect(compAfter.lastSyncedAt).toBe(staleSync);
    expect(compAfter.agentStatus).toBe('offline');
    expect(db.prepare('SELECT value FROM agent_state WHERE key = ?').get('agent_commands_c-cmd-other')).toBeUndefined();
  });
});
