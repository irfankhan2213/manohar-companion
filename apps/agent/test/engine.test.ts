import { describe, expect, it, beforeEach } from 'vitest';
import { TallyClient } from '../src/tally/client.js';
import { StateStore } from '../src/sync/state.js';
import { SyncEngine } from '../src/sync/engine.js';
import path from 'path';
import fs from 'fs';

describe('Sync Engine', () => {
  const testStatePath = path.resolve(process.cwd(), 'test-agent-state.json');

  beforeEach(() => {
    if (fs.existsSync(testStatePath)) {
      fs.unlinkSync(testStatePath);
    }
    const bak = `${testStatePath}.bak`;
    if (fs.existsSync(bak)) {
      fs.unlinkSync(bak);
    }
    const tmp = `${testStatePath}.tmp`;
    if (fs.existsSync(tmp)) {
      fs.unlinkSync(tmp);
    }
  });

  it('runs initial sync and progresses AlterID', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    const engine = new SyncEngine({ client, store });

    const payload = await engine.runSyncOnce();

    expect(payload.company.name).toBe('Manohar Traders');
    expect(payload.ledgers.length).toBe(5);
    expect(payload.bills.length).toBe(4);
    expect(payload.challans?.length).toBe(2);
    expect(payload.stockItems.length).toBe(4);
    expect(payload.maxAlterId).toBe(1480);

    // State should now hold AlterID 1480
    const state = store.get();
    expect(state.lastAlterId).toBe(1480);
    expect(state.status).toBe('online');

    // Second sync also fetches all live ledgers & stock items (so voucher entries in Tally that change
    // closingBalance or closingQty without altering Master $AlterId are always synced!)
    const payload2 = await engine.runSyncOnce();
    expect(payload2.ledgers.length).toBe(5);
    expect(payload2.stockItems.length).toBe(4);
    expect(payload2.maxAlterId).toBe(1480);

    // Clean up test file
    if (fs.existsSync(testStatePath)) {
      fs.unlinkSync(testStatePath);
    }
  });

  it('pushes stock adjustment to Tally simulator', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    const engine = new SyncEngine({ client, store });

    const result = await engine.pushStockAdjustment({
      date: '20261017',
      voucherNumber: 'ADJ/001',
      narration: 'Damaged piece',
      itemName: 'Servo Motor 550W (Direct Drive)',
      godownName: 'Shop Godown',
      qty: -1,
      unit: 'pcs',
      rateRupees: 4200,
    });

    expect(result.success).toBe(true);
    expect(result.created).toBe(1);

    // Clean up
    if (fs.existsSync(testStatePath)) {
      fs.unlinkSync(testStatePath);
    }
  });

  it('pushes company-prefixed IDs to cloud and pulls both challans and stock_journal adjustments', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });

    let pushedBody: any = null;
    const ackBodies: any[] = [];

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        pushedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({ success: true, partiesUpdated: 5, billsUpdated: 4, stockUpdated: 4 }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/agent/sync')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ch-test-1',
              kind: 'challan',
              type: 'sales',
              number: 'CH/001',
              partyName: 'Sample Garments',
              date: '2026-10-27',
              narration: 'Test Challan',
              lines: [{ description: 'Servo Motor', qty: 2, unit: 'pcs', rate: 420000 }],
            },
            {
              id: 'out-stock-1',
              outboxId: 'out-stock-1',
              kind: 'stock_journal',
              refId: 'item-1',
              itemName: 'Servo Motor 550W (Direct Drive)',
              godownName: 'Main Godown',
              deltaQty: -2,
              unit: 'pcs',
              rate: 420000,
              reason: 'Damaged in transit',
              date: '2026-10-27',
            },
          ]),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/ack')) {
        ackBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return originalFetch(url, init);
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'comp-1',
        agentSecretKey: 'secret-key-1',
      });

      await engine.runSyncOnce();

      expect(pushedBody).toBeDefined();
      expect(pushedBody.companyId).toBe('comp-1');
      expect(pushedBody.parties.length).toBeGreaterThan(0);
      expect(pushedBody.parties[0].id.startsWith('p-comp-1-')).toBe(true);
      expect(pushedBody.bills.length).toBeGreaterThan(0);
      expect(pushedBody.bills[0].id.startsWith('b-comp-1-')).toBe(true);
      expect(pushedBody.bills[0].amount).toBeGreaterThan(0);
      expect(pushedBody.stockItems.length).toBeGreaterThan(0);
      expect(pushedBody.stockItems[0].id.startsWith('s-comp-1-')).toBe(true);

      expect(ackBodies.length).toBe(2);
      expect(ackBodies[0].challanId).toBe('ch-test-1');
      expect(ackBodies[0].status).toBe('synced');
      expect(ackBodies[1].outboxId).toBe('out-stock-1');
      expect(ackBodies[1].kind).toBe('stock_journal');
      expect(ackBodies[1].status).toBe('synced');
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) {
        fs.unlinkSync(testStatePath);
      }
    }
  });

  it('handles remote RESET_ALTER_ID command and resets lastAlterId to 0', async () => {
    const store = new StateStore(testStatePath);
    store.update({ lastAlterId: 10500, status: 'online' });
    expect(store.get().lastAlterId).toBe(10500);

    const client = new TallyClient({ mock: true });
    const engine = new SyncEngine({ client, store, companyId: 'comp-1' });

    engine.handleCloudCommands([{ type: 'RESET_ALTER_ID', companyId: 'comp-1' }]);

    expect(store.get().lastAlterId).toBe(0);

    // Clean up
    if (fs.existsSync(testStatePath)) {
      fs.unlinkSync(testStatePath);
    }
    const bakPath = `${testStatePath}.bak`;
    if (fs.existsSync(bakPath)) {
      fs.unlinkSync(bakPath);
    }
  });

  it('atomically saves state file and maintains .bak backup copy for recovery', () => {
    const store = new StateStore(testStatePath);
    store.update({ lastAlterId: 4200, status: 'online', companyName: 'Manohar Test' });

    expect(fs.existsSync(testStatePath)).toBe(true);
    const bakPath = `${testStatePath}.bak`;

    // Perform another update to trigger backup creation
    store.update({ lastAlterId: 4300 });
    expect(fs.existsSync(bakPath)).toBe(true);

    // Corrupt primary state file by truncating to 0 bytes (simulating power failure)
    fs.writeFileSync(testStatePath, '');

    // Instantiating a new store should recover from .bak backup and heal primary file on disk!
    const recoveredStore = new StateStore(testStatePath);
    expect(recoveredStore.get().lastAlterId).toBe(4300);
    expect(fs.readFileSync(testStatePath, 'utf-8').length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(testStatePath, 'utf-8')).lastAlterId).toBe(4300);

    // Clean up
    if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
    if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
  });

  it('StateStore.reset() safely clears AlterID without destroying credentials or pairing', () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'comp-manohar-1',
      cloudUrl: 'https://manohar.evolveexpert.com',
      agentSecretKey: 'sec-agt-9999',
      pairingKey: '948201',
      companyName: 'Manohar Traders',
      lastAlterId: 19820,
      lastSyncedAt: '2026-11-01T10:00:00Z',
      companies: [
        {
          companyId: 'comp-sub-2',
          companyName: 'Sub Branch',
          lastAlterId: 450,
          lastSyncedAt: '2026-11-01T10:00:00Z',
        },
      ],
      status: 'online',
    });

    store.reset();

    const state = store.get();
    expect(state.lastAlterId).toBe(0);
    expect(state.lastSyncedAt).toBeUndefined();
    expect(state.companyId).toBe('comp-manohar-1');
    expect(state.cloudUrl).toBe('https://manohar.evolveexpert.com');
    expect(state.agentSecretKey).toBe('sec-agt-9999');
    expect(state.pairingKey).toBe('948201');
    expect(state.companyName).toBe('Manohar Traders');
    expect(state.status).toBe('offline');
    expect(state.companies?.[0]?.lastAlterId).toBe(0);
    expect(state.companies?.[0]?.lastSyncedAt).toBeUndefined();

    // Clean up
    if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
    const bakPath = `${testStatePath}.bak`;
    if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
  });

  it('SyncEngine.pushToCloud sends ledger balances and keeps signed supplier bills', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    let pushedBody: any = null;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        pushedBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, commands: [] }), { status: 200 });
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'comp-1',
      });

      // Synthetic payload with a customer debtor and a supplier creditor
      const testPayload = {
        company: { name: 'Manohar Traders', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
        ledgers: [
          {
            name: 'Customer Debtor Ltd',
            parent: 'Sundry Debtors',
            openingBalance: 100000,
            closingBalance: 8500000, // ₹85,000 in paise
            alterId: 101,
            isSundryDebtor: true,
            isSundryCreditor: false,
          },
          {
            name: 'Supplier Creditor Corp',
            parent: 'Sundry Creditors',
            openingBalance: 0,
            closingBalance: -4500000,
            alterId: 102,
            isSundryDebtor: false,
            isSundryCreditor: true,
          },
        ],
        bills: [
          {
            partyName: 'Customer Debtor Ltd',
            billNo: 'INV/2026/01',
            billDate: '2026-10-01',
            dueDate: '2026-10-31',
            openingAmount: 8500000,
            pendingAmount: 8500000,
            isOverdue: false,
            daysOverdue: 0,
          },
          {
            partyName: 'Supplier Creditor Corp',
            billNo: 'SUP/BILL/99',
            billDate: '2026-10-05',
            dueDate: '2026-11-05',
            openingAmount: -4500000,
            pendingAmount: -4500000,
            isOverdue: false,
            daysOverdue: 0,
          },
        ],
        stockItems: [],
        maxAlterId: 102,
        syncedAt: new Date().toISOString(),
        durationMs: 50,
      };

      await engine.pushToCloud(testPayload as any);

      expect(pushedBody).toBeDefined();
      // Verify closingBalance is present on parties
      const debtorParty = pushedBody.parties.find((p: any) => p.name === 'Customer Debtor Ltd');
      expect(debtorParty).toBeDefined();
      expect(debtorParty.closingBalance).toBe(8500000);

      expect(debtorParty.openingBalance).toBe(100000);
      expect(pushedBody.bills).toHaveLength(2);
      expect(pushedBody.bills.find((b: any) => b.billNo === 'INV/2026/01')).toMatchObject({ pending: 8500000 });
      expect(pushedBody.bills.find((b: any) => b.billNo === 'SUP/BILL/99')).toMatchObject({ pending: -4500000 });
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('auto-discovers multiple open companies in TallyPrime and syncs each to its mapped companyId', async () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'c1',
      companyName: 'Manohar Traders',
      lastAlterId: 0,
      status: 'online',
    });

    const client = new TallyClient({ mock: true });
    // Override getOpenCompanies and getCompanyInfo to simulate 2 open Tally companies
    client.getOpenCompanies = async () => [
      { name: 'Manohar Traders', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
      { name: 'Manohar Hosiery Works', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
    ];
    const origGetCompanyInfo = client.getCompanyInfo.bind(client);
    client.getCompanyInfo = async (companyName?: string) => {
      if (companyName && companyName.includes('Hosiery')) {
        return { name: 'Manohar Hosiery Works', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' };
      }
      return origGetCompanyInfo(companyName);
    };

    const pushedPayloads: any[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        const body = JSON.parse(init.body);
        pushedPayloads.push(body);
        const resolvedId = body.companyName === 'Manohar Hosiery Works' ? 'c-manohar-hosiery' : 'c1';
        return new Response(
          JSON.stringify({
            success: true,
            companyId: resolvedId,
            companyName: body.companyName,
            partiesUpdated: body.parties.length,
            billsUpdated: body.bills.length,
            stockUpdated: body.stockItems.length,
            tenantCompanies: [
              { companyId: 'c1', companyName: 'Manohar Traders', tallyName: 'Manohar Traders' },
              { companyId: 'c-manohar-hosiery', companyName: 'Manohar Hosiery Works', tallyName: 'Manohar Hosiery Works' },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, commands: [] }), { status: 200 });
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c1',
      });

      await engine.runSyncOnce();

      // Both open companies should have been pushed separately
      expect(pushedPayloads.length).toBe(2);
      expect(pushedPayloads[0].companyName).toBe('Manohar Traders');
      expect(pushedPayloads[0].companyId).toBe('c1');
      expect(pushedPayloads[1].companyName).toBe('Manohar Hosiery Works');

      // State should record both open companies and their resolved companyIds
      const updatedState = store.get();
      expect(updatedState.openTallyCompanies).toEqual(['Manohar Traders', 'Manohar Hosiery Works']);
      expect(updatedState.companies?.some((c) => c.companyId === 'c-manohar-hosiery')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('uses the Tally company name to resolve a mismatched local company', async () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'c1',
      companyName: 'Different Name In Web App',
      lastAlterId: 9999,
      status: 'online',
    });

    const client = new TallyClient({ mock: true });
    let pushedBody: any = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        pushedBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            success: true,
            companyId: 'c1',
            companyName: pushedBody.companyName,
            partiesUpdated: pushedBody.parties.length,
            billsUpdated: pushedBody.bills.length,
            stockUpdated: pushedBody.stockItems.length,
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, commands: [] }), { status: 200 });
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c1',
      });

      const payload = await engine.runSyncOnce();

      expect(payload.company.name).toBe('Manohar Traders');
      expect(payload.ledgers.length).toBe(5);
      expect(payload.bills.length).toBe(4);
      expect(payload.challans?.length).toBe(2);
      expect(payload.stockItems.length).toBe(4);

      expect(pushedBody).toBeDefined();
      expect(pushedBody.companyId).toBeUndefined();
      expect(pushedBody.companyName).toBe('Manohar Traders');
      expect(pushedBody.parties.length).toBe(5);
      expect(pushedBody.bills.length).toBe(4);
      expect(pushedBody.challans.length).toBe(2);
      expect(pushedBody.stockItems.length).toBe(4);
      expect(store.get().companyName).toBe('Manohar Traders');
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('dynamically resolves sales and purchase ledgers from chart of accounts', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    const engine = new SyncEngine({ client, store });

    // Fallback when no cache yet
    expect(engine.resolveSalesLedger('Chinese Parts(M T M)')).toBe('Sales');
    expect(engine.resolvePurchaseLedger('Chinese Parts(M T M)')).toBe('PURCHASE');

    // Run sync to populate cache from mock
    await engine.runSyncOnce();

    expect(engine.resolveSalesLedger('Manohar Traders')).toBe('Sales');
    expect(engine.resolvePurchaseLedger('Manohar Traders')).toBe('PURCHASE');
  });

  it('preserves lastAlterId on SYNC_NOW while RESET_ALTER_ID resets it to 0', async () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'c1',
      companyName: 'Manohar Traders',
      lastAlterId: 4521,
      status: 'online',
    });

    const client = new TallyClient({ mock: true });
    let commandToReturn = 'SYNC_NOW';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/agent/sync')) {
        return new Response(
          JSON.stringify({
            success: true,
            pendingOutboxCount: 0,
            commands: commandToReturn ? [{ id: 'cmd-1', type: commandToReturn }] : [],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c1',
      });

      await (engine as any).handleCloudCommands([{ id: 'cmd-1', type: 'SYNC_NOW' }]);
      expect(store.get().lastAlterId).toBe(4521);

      await (engine as any).handleCloudCommands([{ id: 'cmd-2', type: 'RESET_ALTER_ID' }]);
      expect(store.get().lastAlterId).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('sends reconcileStock: true when pushing non-empty stockItems and verifies primary company target when multiple companies are open', async () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'c1',
      companyName: '1234 (M T M)',
      lastAlterId: 0,
      status: 'online',
    });

    const client = new TallyClient({ mock: true });
    let capturedPushBody: any = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init?: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        const raw = init?.body;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        capturedPushBody = JSON.parse(
          init?.headers?.['Content-Encoding'] === 'gzip'
            ? (await import('node:zlib')).gunzipSync(buf).toString('utf8')
            : buf.toString('utf8')
        );
        return new Response(JSON.stringify({ success: true, companyId: 'c1' }), { status: 200 });
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c1',
      });

      await engine.pushToCloud(
        {
          company: { name: '1234 (M T M)', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
          ledgers: [],
          bills: [],
          stockItems: [{ name: 'MTM Motor', baseUnits: 'PCS', parent: 'SEWING MACHINES', closingQty: 5, closingRate: 10000, closingValue: 50000, alterId: 10 }],
          challans: [],
          vouchers: [],
          groups: [],
          maxAlterId: 10,
          syncedAt: new Date().toISOString(),
          durationMs: 50,
        },
        'c1'
      );

      expect(capturedPushBody?.reconcileStock).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('prioritizes open company requested via SYNC_NOW and invokes onSyncComplete for secondary open companies', async () => {
    const store = new StateStore(testStatePath);
    store.update({
      companyId: 'c-1793000752410',
      companyName: '1234 (M T M)',
      companies: [
        { companyId: 'c-1793000752410', companyName: '1234 (M T M)', tallyName: '1234 (M T M)', lastAlterId: 10 },
        { companyId: 'c-chinese-parts-m-t-m-2226', companyName: 'Chinese  Parts(M T M)', tallyName: 'Chinese  Parts(M T M)', lastAlterId: 5 },
      ],
    });

    const client = new TallyClient({ mock: true });
    client.getOpenCompanies = async () => [
      { name: '1234 (M T M)', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
      { name: 'Chinese  Parts(M T M)', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
    ];
    client.getCompanyInfo = async (name?: string) => ({
      name: name || '1234 (M T M)',
      financialYearFrom: '2026-04-01',
      booksFrom: '2026-04-01',
    });

    const originalFetch = globalThis.fetch;
    const pushedOrder: string[] = [];
    globalThis.fetch = async (url: any, init?: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/push')) {
        const body = JSON.parse(init.body);
        pushedOrder.push(body.companyName);
        return new Response(JSON.stringify({ success: true, companyId: body.companyId }), { status: 200 });
      }
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true, commands: [] }), { status: 200 });
    };

    const completedCos: string[] = [];
    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c-1793000752410',
        onSyncComplete: (p) => completedCos.push(p.company.name),
      });
      engine.handleCloudCommands([
        { type: 'SYNC_NOW', companyId: 'c-chinese-parts-m-t-m-2226', companyName: 'Chinese  Parts(M T M)', fullPull: true },
      ]);
      await engine.runSyncOnce();

      expect(pushedOrder[0]).toBe('Chinese  Parts(M T M)');
      expect(pushedOrder).toContain('1234 (M T M)');
      expect(completedCos).toEqual(['Chinese  Parts(M T M)', '1234 (M T M)']);

      // Subsequent poll keeps preferred company prioritized until Tally active company changes
      pushedOrder.length = 0;
      await engine.runSyncOnce();
      expect(pushedOrder[0]).toBe('Chinese  Parts(M T M)');

      // When user switches active company directly inside Tally, engine follows Tally
      client.getCompanyInfo = async (name?: string) => ({
        name: name || 'Chinese  Parts(M T M)',
        financialYearFrom: '2026-04-01',
        booksFrom: '2026-04-01',
      });
      await engine.runSyncOnce();
      pushedOrder.length = 0;
      client.getCompanyInfo = async (name?: string) => ({
        name: name || '1234 (M T M)',
        financialYearFrom: '2026-04-01',
        booksFrom: '2026-04-01',
      });
      await engine.runSyncOnce();
      expect(pushedOrder[0]).toBe('1234 (M T M)');
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('continues syncing when getBills fails', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    client.getBills = async () => {
      throw new Error('Bills query dropped by Tally');
    };
    const engine = new SyncEngine({ client, store });
    const payload = await engine.runSyncOnce();
    expect(payload.bills).toEqual([]);
    expect(payload.ledgers.length).toBeGreaterThan(0);
    expect(payload.stockItems.length).toBeGreaterThan(0);
    if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
  });

  it('preserves challan id in custom narration, falls back from Alter to Create, and acks queued on transient errors', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    const pushedXmls: string[] = [];
    const ackBodies: any[] = [];
    let attempt = 0;

    client.postVoucher = async (xml: string) => {
      pushedXmls.push(xml);
      attempt++;
      if (attempt === 1) {
        return { success: false, created: 0, altered: 0, errors: 1, message: 'Voucher not found' };
      }
      if (attempt === 2) {
        return { success: true, created: 1, altered: 0, errors: 0, message: '' };
      }
      throw new Error('Cannot reach Tally at http://127.0.0.1:25853: terminated');
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ch-alter-1',
              outboxId: 'out-alter-1',
              kind: 'challan',
              action: 'Alter',
              type: 'delivery',
              number: 'DC/149/26-27',
              partyName: 'Sample Garments',
              date: '2026-12-12',
              narration: 'Urgent parcel',
              gstAmount: 18000,
              roundOff: 50,
              lines: [{ itemName: 'Servo Motor', qty: 1, unit: 'pcs', rate: 100000 }],
            },
            {
              id: 'ch-net-1',
              outboxId: 'out-net-1',
              kind: 'challan',
              type: 'delivery',
              number: 'DC/150/26-27',
              partyName: 'Sample Garments',
              date: '2026-12-12',
              narration: 'Hold for retry',
              lines: [{ itemName: 'Servo Motor', qty: 1, unit: 'pcs', rate: 100000 }],
            },
          ]),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/ack')) {
        ackBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return originalFetch(url, init);
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'comp-1',
        agentSecretKey: 'secret-key-1',
      });
      await engine.pullOutboxFromCloud();

      expect(pushedXmls.length).toBe(3);
      expect(pushedXmls[0]).toContain('ACTION="Alter"');
      expect(pushedXmls[0]).toContain('Urgent parcel (ch-alter-1)');
      expect(pushedXmls[0]).toContain('<LEDGERNAME>GST</LEDGERNAME>');
      expect(pushedXmls[1]).toContain('ACTION="Create"');
      expect(pushedXmls[1]).toContain('Urgent parcel (ch-alter-1)');

      expect(ackBodies).toHaveLength(2);
      expect(ackBodies[0]).toMatchObject({ challanId: 'ch-alter-1', outboxId: 'out-alter-1', status: 'synced' });
      expect(ackBodies[1]).toMatchObject({ challanId: 'ch-net-1', outboxId: 'out-net-1', status: 'queued' });
      expect(ackBodies[1].failureReason).toContain('Cannot reach Tally');
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('retries challan without SVCURRENTCOMPANY when single matching company is open, and keeps queued when SVCurrentCompany still fails', async () => {
    const store = new StateStore(testStatePath);
    const client = new TallyClient({ mock: true });
    const pushedXmls: string[] = [];
    const ackBodies: any[] = [];

    client.postVoucher = async (xml: string) => {
      pushedXmls.push(xml);
      if (xml.includes('<SVCURRENTCOMPANY>')) {
        return {
          success: false,
          created: 0,
          altered: 0,
          errors: 1,
          message: "Could not set 'SVCurrentCompany' to '1234 (M T M)'",
        };
      }
      return { success: true, created: 1, altered: 0, errors: 0, message: '' };
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/sync/pull')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ch-sv-single',
              outboxId: 'out-sv-single',
              kind: 'challan',
              type: 'delivery',
              number: 'DC/427/26-27',
              companyName: '1234 (M T M)',
              partyName: 'Guru Nanak Sewing Machine',
              date: '2026-12-12',
              lines: [{ itemName: 'BROTHER TA-1', qty: 1, unit: 'pcs', rate: 0 }],
            },
          ]),
          { status: 200 }
        );
      }
      if (urlStr.includes('/api/sync/ack')) {
        ackBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return originalFetch(url, init);
    };

    try {
      const engine = new SyncEngine({
        client,
        store,
        cloudUrl: 'https://test-cloud.example.com',
        companyId: 'c-1',
        agentSecretKey: 'secret-key-1',
      });

      // Single matching open company: retries without SVCURRENTCOMPANY and succeeds
      await engine.pullOutboxFromCloud('c-1', undefined, ['1234 (M T M)']);
      expect(pushedXmls.length).toBe(2);
      expect(pushedXmls[0]).toContain('<SVCURRENTCOMPANY>1234 (M T M)</SVCURRENTCOMPANY>');
      expect(pushedXmls[1]).not.toContain('<SVCURRENTCOMPANY>');
      expect(ackBodies[0]).toMatchObject({ challanId: 'ch-sv-single', status: 'synced' });

      // Multiple open companies: does not drop SVCURRENTCOMPANY, keeps queued instead of failed
      pushedXmls.length = 0;
      ackBodies.length = 0;
      await engine.pullOutboxFromCloud('c-1', undefined, ['1234 (M T M)', 'Chinese  Parts(M T M)']);
      expect(pushedXmls.length).toBe(1);
      expect(ackBodies[0]).toMatchObject({ challanId: 'ch-sv-single', status: 'queued' });
      expect(ackBodies[0].failureReason).toContain('Waiting: open company');
    } finally {
      globalThis.fetch = originalFetch;
      if (fs.existsSync(testStatePath)) fs.unlinkSync(testStatePath);
      const bakPath = `${testStatePath}.bak`;
      if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
    }
  });

  it('bisects a failing date range in getAllVouchersChunked and merges results', async () => {
    const client = new TallyClient({ mock: false });
    const calls: string[] = [];

    client.getAllVouchers = async (_min, _comp, fromDate, toDate) => {
      const key = `${fromDate}-${toDate}`;
      calls.push(key);
      if (fromDate === '20260401' && toDate === '20260430') {
        throw new Error('Tally HTTP response interrupted');
      }
      return {
        vouchers: [
          {
            id: `v-${key}`,
            masterId: key,
            voucherType: 'Receipt',
            voucherNumber: key,
            date: `${fromDate!.slice(0, 4)}-${fromDate!.slice(4, 6)}-${fromDate!.slice(6, 8)}`,
            amount: 10000,
          } as any,
        ],
        maxAlterId: fromDate === '20260401' ? 10 : 20,
      };
    };

    const res = await client.getAllVouchersChunked(0, '1234 (M T M)', ['Receipt'], [
      { fromDate: '20260401', toDate: '20260430', voucherTypes: ['Receipt'] },
    ]);

    expect(calls).toEqual(['20260401-20260430', '20260401-20260415', '20260416-20260430']);
    expect(res.vouchers.map((v) => v.id)).toEqual(['v-20260401-20260415', 'v-20260416-20260430']);
    expect(res.maxAlterId).toBe(20);
  });
});
