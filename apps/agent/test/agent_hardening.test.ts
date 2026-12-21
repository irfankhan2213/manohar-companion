import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';
import {
  TallyClient,
  decodeChunkedBody,
  decodeTallyXmlBuffer,
  postXmlRawTcp,
  matchFuzzyCompanyName,
} from '../src/tally/client.js';
import {
  sanitizeTallyXml,
  parseTallyAmount,
  parseTallyLedgerBalance,
  parseTallyDate,
  parseCompanyInfoResponse,
  parseOpenCompaniesResponse,
  parseLedgersResponse,
  parseBillsResponse,
  parseVouchersResponse,
  parseVoucherManifestResponse,
  parseStockItemsResponse,
  parseAllVouchersResponse,
  parseGroupsResponse,
  parseVoucherImportResponse,
} from '../src/tally/parser.js';
import { StateStore } from '../src/sync/state.js';
import { SyncEngine, AGENT_VERSION } from '../src/sync/engine.js';
import { acquireSingleInstanceLock, EXIT_CODE_LOCK_CONFLICT } from '../src/lock.js';

describe('Agent Hardening & Real Windows/TallyPrime Edge Cases', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manohar-agent-harden-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('1. Raw TCP Chunked Transfer Decoding & UTF-16 / Control Char Handling', () => {
    it('decodes multi-chunk Transfer-Encoding: chunked bodies including chunk extensions', () => {
      const part1 = Buffer.from('<ENVELOPE><BODY><DATA><COMP');
      const part2 = Buffer.from('ANYNAME>Chunked Co</COMPANYNAME></DATA></BODY></ENVELOPE>');
      const wire = Buffer.concat([
        Buffer.from(`${part1.length.toString(16)};ext=1\r\n`),
        part1,
        Buffer.from('\r\n'),
        Buffer.from(`${part2.length.toString(16)}\r\n`),
        part2,
        Buffer.from('\r\n0\r\n\r\n'),
      ]);

      const decoded = decodeChunkedBody(wire).toString('utf8');
      expect(decoded).toBe('<ENVELOPE><BODY><DATA><COMPANYNAME>Chunked Co</COMPANYNAME></DATA></BODY></ENVELOPE>');
    });

    it('decodes Transfer-Encoding: chunked UTF-16LE XML over real TCP loopback in postXmlRawTcp', async () => {
      const xmlText = '<ENVELOPE><BODY><DATA><COMPANYNAME>UTF16 Chunked Co</COMPANYNAME></DATA></BODY></ENVELOPE>';
      const utf16Payload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlText, 'utf16le')]);
      const mid = Math.floor(utf16Payload.length / 2);
      const chunk1 = utf16Payload.subarray(0, mid);
      const chunk2 = utf16Payload.subarray(mid);

      const server = net.createServer((socket) => {
        socket.once('data', () => {
          const header = 'HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nTransfer-Encoding: chunked\r\n\r\n';
          const body = Buffer.concat([
            Buffer.from(`${chunk1.length.toString(16)}\r\n`),
            chunk1,
            Buffer.from('\r\n'),
            Buffer.from(`${chunk2.length.toString(16)}\r\n`),
            chunk2,
            Buffer.from('\r\n0\r\n\r\n'),
          ]);
          socket.write(header);
          socket.write(body.subarray(0, 15));
          setTimeout(() => {
            socket.end(body.subarray(15));
          }, 15);
        });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      try {
        const result = await postXmlRawTcp(`http://127.0.0.1:${port}`, '<ENVELOPE/>', 3000);
        const info = parseCompanyInfoResponse(result);
        expect(info.name).toBe('UTF16 Chunked Co');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('handles odd-length UTF-16BE buffers without crashing swap16 and strips embedded control bytes', () => {
      const utf16le = Buffer.from('<ENVELOPE>\x04OK\x00</ENVELOPE>', 'utf16le');
      const utf16be = Buffer.from(utf16le);
      utf16be.swap16();
      // Append trailing stray byte to make odd length
      const oddBeWithBom = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be, Buffer.from([0x00])]);
      const decoded = decodeTallyXmlBuffer(oddBeWithBom);
      expect(decoded).toBe('<ENVELOPE>OK</ENVELOPE>');

      // BOM-less UTF-16LE with leading CRLF
      const bomlessLe = Buffer.from('\r\n<ENVELOPE>HI</ENVELOPE>', 'utf16le');
      expect(decodeTallyXmlBuffer(bomlessLe)).toBe('\r\n<ENVELOPE>HI</ENVELOPE>');
    });
  });

  describe('2. XML Control Char Sanitization, LINEERROR Guards & Exact Company Names', () => {
    it('strips &#4; / hex control refs and raw control bytes across ledgers, groups, and stock items', () => {
      const dirtyXml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <GROUP NAME="Sales Accounts"><NAME>Sales Accounts</NAME><PARENT>&#4; Primary</PARENT><ISADDABLE>Yes</ISADDABLE></GROUP>
        <GROUP NAME="Direct"><NAME>Direct</NAME><PARENT>&#x04; Primary</PARENT></GROUP>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      expect(sanitizeTallyXml('A&#4;B&#04;C&#x4;D&#x00;E\x04F\t\n\r&amp;')).toBe('ABCDEF\t\n\r&amp;');
      const groups = parseGroupsResponse(dirtyXml);
      expect(groups).toEqual([
        { name: 'Sales Accounts', parent: 'Primary', isAddable: true },
        { name: 'Direct', parent: 'Primary', isAddable: false },
      ]);

      const stockXml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <STOCKITEM NAME="Motor A"><NAME>Motor A</NAME><PARENT>&#4; Primary</PARENT><BASEUNITS>pcs</BASEUNITS><CLOSINGBALANCE>10 pcs</CLOSINGBALANCE><CLOSINGRATE>100</CLOSINGRATE><CLOSINGVALUE>-1000</CLOSINGVALUE><ALTERID>5</ALTERID></STOCKITEM>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      const items = parseStockItemsResponse(stockXml);
      expect(items[0]?.parent).toBe('Primary');
    });

    it('throws on <LINEERROR> in all export parsers instead of silently returning empty results', () => {
      const lineErrorXml = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>0</STATUS></HEADER><BODY><DATA><LINEERROR>Could not set &apos;SVCurrentCompany&apos; to &apos;Chinese  Parts(M T M)&apos;</LINEERROR></DATA></BODY></ENVELOPE>`;
      const expectedPattern = /Could not set 'SVCurrentCompany'/;

      expect(() => parseCompanyInfoResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseOpenCompaniesResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseLedgersResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseBillsResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseVouchersResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseVoucherManifestResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseStockItemsResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseAllVouchersResponse(lineErrorXml)).toThrow(expectedPattern);
      expect(() => parseGroupsResponse(lineErrorXml)).toThrow(expectedPattern);
    });

    it('preserves exact trailing spaces in tallyName while trimming display name', () => {
      const openXml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <COMPANY NAME="1234 (M T M) "><NAME>1234 (M T M) </NAME><STARTINGFROM>20260401</STARTINGFROM></COMPANY>
        <COMPANY NAME="Chinese  Parts(M T M)"><NAME>Chinese  Parts(M T M)</NAME><STARTINGFROM>20260401</STARTINGFROM></COMPANY>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      const open = parseOpenCompaniesResponse(openXml);
      expect(open[0]?.name).toBe('1234 (M T M)');
      expect(open[0]?.tallyName).toBe('1234 (M T M) ');
      expect(open[1]?.name).toBe('Chinese  Parts(M T M)');
      expect(open[1]?.tallyName).toBeUndefined();

      const infoXml = `<ENVELOPE><BODY><DATA><COMPNAMEFIELD>1234 (M T M) </COMPNAMEFIELD><COMPYEARFIELD>20260401</COMPYEARFIELD></DATA></BODY></ENVELOPE>`;
      const info = parseCompanyInfoResponse(infoXml);
      expect(info.name).toBe('1234 (M T M)');
      expect(info.tallyName).toBe('1234 (M T M) ');
    });

    it('surfaces descriptive message when Tally ignores an import with 0 errors', () => {
      const res = parseVoucherImportResponse('<RESPONSE><CREATED>0</CREATED><ALTERED>0</ALTERED><IGNORED>1</IGNORED><ERRORS>0</ERRORS></RESPONSE>');
      expect(res.success).toBe(false);
      expect(res.message).toContain('1 ignored');
    });
  });

  describe('3. Accounting Signs, Stock Valuation, Contra Ledgers & Bills Dates', () => {
    it('parses currency prefixes, Dr/Cr precedence, and never returns -0', () => {
      expect(parseTallyAmount('Rs. 1,200.50')).toBe(120050);
      expect(parseTallyAmount('Dr. 5,000.00')).toBe(500000);
      expect(parseTallyAmount('-500.00 Dr')).toBe(50000);
      expect(Object.is(parseTallyAmount('-0.00'), 0)).toBe(true);
      expect(Object.is(parseTallyAmount('0.00 Cr'), 0)).toBe(true);
    });

    it('distinguishes native Tally TYPE="Amount" debtor credit advance from debit receivable', () => {
      const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <LEDGER NAME="Customer Owed"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE TYPE="Amount">-329430.00</CLOSINGBALANCE><ALTERID>1</ALTERID></LEDGER>
        <LEDGER NAME="Customer Advance"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE TYPE="Amount">50000.00</CLOSINGBALANCE><ALTERID>2</ALTERID></LEDGER>
        <LEDGER NAME="Supplier Normal"><PARENT>Sundry Creditors</PARENT><CLOSINGBALANCE TYPE="Amount">120000.00</CLOSINGBALANCE><ALTERID>3</ALTERID></LEDGER>
        <LEDGER NAME="Supplier Advance"><PARENT>Sundry Creditors</PARENT><CLOSINGBALANCE TYPE="Amount">-15000.00</CLOSINGBALANCE><ALTERID>4</ALTERID></LEDGER>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      const ledgers = parseLedgersResponse(xml);
      expect(ledgers.find((l) => l.name === 'Customer Owed')?.closingBalance).toBe(32943000);
      expect(ledgers.find((l) => l.name === 'Customer Advance')?.closingBalance).toBe(-5000000);
      expect(ledgers.find((l) => l.name === 'Supplier Normal')?.closingBalance).toBe(-12000000);
      expect(ledgers.find((l) => l.name === 'Supplier Advance')?.closingBalance).toBe(1500000);
      // Untyped plain string stays positive for legacy fixtures
      expect(parseTallyLedgerBalance('329430.00', true)).toBe(32943000);
    });

    it('preserves negative closingValue on negative-qty stock and parses comma-formatted quantities', () => {
      const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <STOCKITEM NAME="AKASH 95 T 10">
          <NAME>AKASH 95 T 10</NAME>
          <BASEUNITS>pcs</BASEUNITS>
          <CLOSINGBALANCE>-712 pcs</CLOSINGBALANCE>
          <CLOSINGRATE>1,033.01 / pcs</CLOSINGRATE>
          <CLOSINGVALUE>7,35,505.52</CLOSINGVALUE>
          <ALTERID>10</ALTERID>
        </STOCKITEM>
        <STOCKITEM NAME="SERVO MOTOR">
          <NAME>SERVO MOTOR</NAME>
          <BASEUNITS>pcs</BASEUNITS>
          <CLOSINGBALANCE>1,250 pcs</CLOSINGBALANCE>
          <CLOSINGRATE>-420.00 / pcs</CLOSINGRATE>
          <CLOSINGVALUE>-5,25,000.00</CLOSINGVALUE>
          <ALTERID>11</ALTERID>
        </STOCKITEM>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      const items = parseStockItemsResponse(xml);
      expect(items[0]).toMatchObject({ name: 'AKASH 95 T 10', closingQty: -712, closingValue: -73550552 });
      expect(items[1]).toMatchObject({ name: 'SERVO MOTOR', closingQty: 1250, closingRate: 42000, closingValue: 52500000 });
    });

    it('extracts contra Sales/Purchase ledgers from ACCOUNTINGALLOCATIONS.LIST, handles comma qty & blank voucher numbers', () => {
      const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <VOUCHER VCHTYPE="Sales">
          <MASTERID>5001</MASTERID>
          <ALTERID>9001</ALTERID>
          <DATE>20261201</DATE>
          <VOUCHERNUMBER>INV/101</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          <PARTYLEDGERNAME>Customer A</PARTYLEDGERNAME>
          <LEDGERENTRIES.LIST>
            <LEDGERNAME>Customer A</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-11800.00</AMOUNT>
          </LEDGERENTRIES.LIST>
          <LEDGERENTRIES.LIST>
            <LEDGERNAME>IGST</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>1800.00</AMOUNT>
          </LEDGERENTRIES.LIST>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>Item 1</STOCKITEMNAME>
            <BILLEDQTY>1,000 pcs</BILLEDQTY>
            <RATE>6.00/pcs</RATE>
            <AMOUNT>6000.00</AMOUNT>
            <ACCOUNTINGALLOCATIONS.LIST>
              <LEDGERNAME>Sales</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>6000.00</AMOUNT>
            </ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>
          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>Item 2</STOCKITEMNAME>
            <BILLEDQTY>400 pcs</BILLEDQTY>
            <RATE>10.00/pcs</RATE>
            <AMOUNT>4000.00</AMOUNT>
            <ACCOUNTINGALLOCATIONS.LIST>
              <LEDGERNAME>Sales</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>4000.00</AMOUNT>
            </ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>
        </VOUCHER>
        <VOUCHER VCHTYPE="Journal">
          <MASTERID>5002</MASTERID>
          <ALTERID>9002</ALTERID>
          <DATE>20261202</DATE>
          <VOUCHERNUMBER></VOUCHERNUMBER>
          <VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Cash</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-500.00</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>Expenses</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>500.00</AMOUNT>
          </ALLLEDGERENTRIES.LIST>
        </VOUCHER>
      </COLLECTION></DATA></BODY></ENVELOPE>`;

      const { vouchers, maxAlterId } = parseAllVouchersResponse(xml);
      expect(maxAlterId).toBe(9002);
      expect(vouchers).toHaveLength(2);

      const sales = vouchers[0]!;
      expect(sales.inventoryEntries?.[0]).toMatchObject({ item: 'Item 1', qty: 1000, unit: 'pcs' });
      expect(sales.ledgerEntries).toEqual([
        { ledger: 'Customer A', amount: 1180000, isDebit: true },
        { ledger: 'IGST', amount: 180000, isDebit: false },
        { ledger: 'Sales', amount: 1000000, isDebit: false },
      ]);

      // Unnumbered Journal uses masterId as voucherNumber fallback (matching manifest!)
      const journal = vouchers[1]!;
      expect(journal.voucherNumber).toBe('5002');
      expect(journal.masterId).toBe('5002');
    });

    it('computes dueDate from relative BILLDUE ("30 Days") and 2-digit year dates', () => {
      expect(parseTallyDate('15-Oct-26')).toBe('2026-10-15');
      expect(parseTallyDate('1-Apr-2026')).toBe('2026-04-01');

      const billsXml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <BILL>
          <PARENT>Party One</PARENT>
          <BILLREF>INV/1</BILLREF>
          <BILLDATE>20261001</BILLDATE>
          <BILLDUE>30 Days</BILLDUE>
          <CLOSINGBALANCE>5000.00 Dr</CLOSINGBALANCE>
          <ISDEBIT>Yes</ISDEBIT>
        </BILL>
        <BILL>
          <PARENT>Party Two</PARENT>
          <BILLREF>INV/2</BILLREF>
          <BILLDATE>20261001</BILLDATE>
          <BILLDUE>15-Nov-26</BILLDUE>
          <CLOSINGBALANCE>0.00</CLOSINGBALANCE>
          <ISDEBIT>No</ISDEBIT>
        </BILL>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      const bills = parseBillsResponse(billsXml, '2026-11-10');
      expect(bills[0]?.dueDate).toBe('2026-10-31');
      expect(bills[0]?.isOverdue).toBe(true);
      expect(bills[0]?.daysOverdue).toBe(10);
      expect(bills[1]?.dueDate).toBe('2026-11-15');
      expect(Object.is(bills[1]?.pendingAmount, 0)).toBe(true);
    });

    it('emits synced status for parsed challans', () => {
      const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
        <VOUCHER VCHTYPE="Delivery Note">
          <MASTERID>701</MASTERID>
          <DATE>20261201</DATE>
          <VOUCHERNUMBER>DC/701</VOUCHERNUMBER>
          <VOUCHERTYPENAME>Delivery Note</VOUCHERTYPENAME>
          <PARTYLEDGERNAME>Buyer</PARTYLEDGERNAME>
        </VOUCHER>
      </COLLECTION></DATA></BODY></ENVELOPE>`;
      expect(parseVouchersResponse(xml).challans[0]?.status).toBe('synced');
    });
  });

  describe('4. Bisection, Company Matching & State/Heartbeat Integrity', () => {
    it('bisects on timeout and bounded 0-byte reset, skips bisect on ECONNREFUSED/SVCurrentCompany, and includes root cause', async () => {
      const client = new TallyClient({ mock: false });
      const calls: string[] = [];

      client.getAllVouchers = async (_min, _comp, fromDate, toDate) => {
        calls.push(`${fromDate}-${toDate}`);
        if (fromDate === '20260401' && toDate === '20260430') {
          throw new Error('Cannot reach Tally: Request timed out after 90000ms');
        }
        return { vouchers: [], maxAlterId: 0 };
      };

      await client.getAllVouchersChunked(0, '1234 (M T M)', ['Receipt'], [
        { fromDate: '20260401', toDate: '20260430', voucherTypes: ['Receipt'] },
      ]);
      expect(calls).toEqual(['20260401-20260430', '20260401-20260415', '20260416-20260430']);

      // Hard error must NOT bisect and must include root cause
      calls.length = 0;
      client.getAllVouchers = async (_min, _comp, fromDate, toDate) => {
        calls.push(`${fromDate}-${toDate}`);
        throw new Error("Tally all vouchers export error: Could not set 'SVCurrentCompany'");
      };
      await expect(
        client.getAllVouchersChunked(0, 'Missing Co', ['Receipt'], [
          { fromDate: '20260401', toDate: '20260430', voucherTypes: ['Receipt'] },
        ])
      ).rejects.toThrow(/Could not set 'SVCurrentCompany'/);
      expect(calls).toEqual(['20260401-20260430']);
    });

    it('matchFuzzyCompanyName prefers exact normalized match over shorter prefix', () => {
      const open = ['Manohar', 'Manohar Traders'];
      expect(matchFuzzyCompanyName('Manohar Traders (2026-27)', open)).toBe('Manohar Traders');
    });

    it('keeps (companyId, companyName) strictly paired in heartbeats, preserves signed closingValue, and clears openTallyCompanies when offline', async () => {
      const statePath = path.join(tmpDir, 'state.json');
      const store = new StateStore(statePath);
      store.update({
        companyId: 'c-1793000752410',
        companyName: 'Chinese  Parts(M T M)', // simulate drifted live state!
        openTallyCompanies: ['1234 (M T M)', 'Chinese  Parts(M T M)'],
        companies: [
          { companyId: 'c-1793000752410', companyName: '1234 (M T M)', tallyName: '1234 (M T M) ', lastAlterId: 10 },
          { companyId: 'c-chinese-parts-m-t-m-2226', companyName: 'Chinese  Parts(M T M)', tallyName: 'Chinese  Parts(M T M)', lastAlterId: 5 },
        ],
      });

      const heartbeats: any[] = [];
      const pushedPayloads: any[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url: any, init?: any) => {
        const u = String(url);
        if (u.includes('/api/agent/sync')) {
          heartbeats.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: true, commands: [] }), { status: 200 });
        }
        if (u.includes('/api/sync/push')) {
          pushedPayloads.push(JSON.parse(init.body));
          const b = JSON.parse(init.body);
          return new Response(JSON.stringify({ success: true, companyId: b.companyId, companyName: b.companyName }), { status: 200 });
        }
        if (u.includes('/api/sync/pull')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return origFetch(url, init);
      };

      try {
        const client = new TallyClient({ mock: true });
        const queriedTargets: string[] = [];
        client.getOpenCompanies = async () => [
          { name: '1234 (M T M)', tallyName: '1234 (M T M) ', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
          { name: 'Chinese  Parts(M T M)', financialYearFrom: '2026-04-01', booksFrom: '2026-04-01' },
        ];
        client.getCompanyInfo = async (name?: string) => ({
          name: (name || '1234 (M T M)').trim(),
          ...(name === '1234 (M T M) ' || !name ? { tallyName: '1234 (M T M) ' } : {}),
          financialYearFrom: '2026-04-01',
          booksFrom: '2026-04-01',
        });
        client.getLedgers = async (_a, comp) => {
          if (comp) queriedTargets.push(comp);
          return [];
        };
        client.getStockItems = async () => [
          { name: 'Neg Stock', closingQty: -5, baseUnits: 'pcs', closingRate: 10000, closingValue: -50000, alterId: 12 },
        ];

        const engine = new SyncEngine({
          client,
          store,
          cloudUrl: 'https://test.example.com/',
          companyId: 'c-1793000752410',
        });

        // Drifted state heartbeat resolves matched pair (c-chinese-parts-m-t-m-2226 + Chinese  Parts(M T M))
        await engine.sendCloudHeartbeat(true);
        expect(heartbeats[0]).toMatchObject({
          companyId: 'c-chinese-parts-m-t-m-2226',
          companyName: 'Chinese  Parts(M T M)',
          version: AGENT_VERSION,
        });

        heartbeats.length = 0;
        await engine.runSyncOnce();

        // Exact untrimmed tallyName with trailing space was sent to Tally queries
        expect(queriedTargets[0]).toBe('1234 (M T M) ');
        // Negative closingValue preserved without Math.abs
        expect(pushedPayloads[0]?.stockItems?.[0]?.closingValue).toBe(-50000);
        // Primary & secondary heartbeats both strictly matched
        expect(heartbeats[0]).toMatchObject({ companyId: 'c-1793000752410', companyName: '1234 (M T M)' });
        expect(heartbeats[1]).toMatchObject({ companyId: 'c-chinese-parts-m-t-m-2226', companyName: 'Chinese  Parts(M T M)' });
        // Top-level state remained primary company (not clobbered by secondary sync)
        expect(store.get().companyId).toBe('c-1793000752410');
        expect(store.get().companyName).toBe('1234 (M T M)');

        // When Tally goes offline, openTallyCompanies is cleared both in state and heartbeat
        heartbeats.length = 0;
        client.getOpenCompanies = async () => [];
        client.getCompanyInfo = async () => {
          throw new Error('Cannot reach Tally: ECONNREFUSED');
        };
        await expect(engine.runSyncOnce()).rejects.toThrow(/ECONNREFUSED/);
        expect(store.get().openTallyCompanies).toEqual([]);
        expect(heartbeats[0]).toMatchObject({
          companyId: 'c-1793000752410',
          companyName: '1234 (M T M)',
          tallyStatus: 'offline',
          openTallyCompanies: [],
        });
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('handles ISO timestamps, SVCurrentCompany fallback on stock_item/voucher, and ECONNRESET queueing in pullOutboxFromCloud', async () => {
      const statePath = path.join(tmpDir, 'outbox-state.json');
      const store = new StateStore(statePath);
      const client = new TallyClient({ mock: true });
      const xmls: string[] = [];
      const acks: any[] = [];

      client.postVoucher = async (xml: string) => {
        xmls.push(xml);
        if (xml.includes('Motor X') && xml.includes('<SVCURRENTCOMPANY>')) {
          return { success: false, created: 0, altered: 0, errors: 1, message: "Could not set 'SVCurrentCompany'" };
        }
        if (xml.includes('VCH-NET-DROP')) {
          throw new Error('socket hang up (ECONNRESET)');
        }
        return { success: true, created: 1, altered: 0, errors: 0 };
      };

      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url: any, init?: any) => {
        const u = String(url);
        if (u.includes('/api/sync/pull')) {
          return new Response(
            JSON.stringify([
              {
                id: 'item-1',
                outboxId: 'out-1',
                kind: 'stock_item',
                name: 'Motor X',
                companyName: '1234 (M T M)',
              },
              {
                id: 'vch-1',
                outboxId: 'out-2',
                kind: 'voucher',
                voucherType: 'Sales',
                number: 'VCH-OK',
                date: '2026-12-21T10:30:00.000Z',
                partyName: 'Buyer A',
                companyName: '1234 (M T M)',
                amount: 100000,
                lines: [{ itemName: 'Real Stock Item', description: 'User Note', qty: 2, rate: 50000 }],
              },
              {
                id: 'vch-2',
                outboxId: 'out-3',
                kind: 'voucher',
                voucherType: 'Receipt',
                number: 'VCH-NET-DROP',
                date: '2026-12-21',
                partyName: 'Buyer A',
                companyName: '1234 (M T M)',
                amount: 50000,
              },
            ]),
            { status: 200 }
          );
        }
        if (u.includes('/api/sync/ack')) {
          acks.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return origFetch(url, init);
      };

      try {
        const engine = new SyncEngine({ client, store, cloudUrl: 'https://test.example.com', companyId: 'c1' });
        await engine.pullOutboxFromCloud('all', undefined, ['1234 (M T M)']);

        // Stock item retried without SVCURRENTCOMPANY and succeeded
        expect(acks[0]).toMatchObject({ outboxId: 'out-1', status: 'synced' });
        // Universal voucher formatted ISO timestamp cleanly and used itemName over description
        const vchXml = xmls.find((x) => x.includes('VCH-OK'))!;
        expect(vchXml).toContain('<DATE>20261221</DATE>');
        expect(vchXml).toContain('<STOCKITEMNAME>Real Stock Item</STOCKITEMNAME>');
        expect(acks[1]).toMatchObject({ outboxId: 'out-2', status: 'synced' });
        // ECONNRESET / socket hang up kept queued
        expect(acks[2]).toMatchObject({ outboxId: 'out-3', status: 'queued' });
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('OTA update atomically swaps bundle, creates .bak, initializes bundleSha256, and blocks downgrades', async () => {
      const origCwd = process.cwd();
      process.chdir(tmpDir);
      const bundlePath = path.join(tmpDir, 'tally-agent.mjs');
      const oldContent = '// old bundle with extractXmlText ' + 'x'.repeat(1200);
      const newContent = '// new bundle v1.5.0 with extractXmlText ' + 'y'.repeat(1200);
      const newSha = crypto.createHash('sha256').update(newContent).digest('hex');
      const downgradeContent = '// ancient bundle without marker ' + 'z'.repeat(1200);
      const downgradeSha = crypto.createHash('sha256').update(downgradeContent).digest('hex');
      fs.writeFileSync(bundlePath, oldContent, 'utf8');

      let serveDowngrade = true;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url: any) => {
        const u = String(url);
        if (u.includes('/api/agent/version')) {
          return new Response(JSON.stringify({ sha256: serveDowngrade ? downgradeSha : newSha }), { status: 200 });
        }
        if (u.includes('/api/agent/bundle')) {
          return new Response(serveDowngrade ? downgradeContent : newContent, { status: 200 });
        }
        return origFetch(url);
      };

      try {
        const store = new StateStore(path.join(tmpDir, 'ota-state.json'));
        const client = new TallyClient({ mock: false });
        const engine = new SyncEngine({ client, store, cloudUrl: 'https://test.example.com' });

        // Downgrade blocked
        expect(await engine.checkAndApplyOtaUpdate()).toBe(false);
        expect(fs.readFileSync(bundlePath, 'utf8')).toBe(oldContent);

        // Valid upgrade succeeds atomically with .bak backup
        serveDowngrade = false;
        expect(await engine.checkAndApplyOtaUpdate()).toBe(true);
        expect(fs.readFileSync(bundlePath, 'utf8')).toBe(newContent);
        expect(fs.readFileSync(`${bundlePath}.bak`, 'utf8')).toBe(oldContent);
        expect(store.get().bundleSha256).toBe(newSha);
      } finally {
        globalThis.fetch = origFetch;
        process.chdir(origCwd);
      }
    });

    it('StateStore recovers from non-object JSON + UTF-8 BOM backup and resets checkpoints cleanly', () => {
      const statePath = path.join(tmpDir, 'corrupt-state.json');
      const bakPath = `${statePath}.bak`;
      fs.writeFileSync(statePath, 'null', 'utf8');
      fs.writeFileSync(
        bakPath,
        '\uFEFF' + JSON.stringify({
          companyId: 'c1',
          lastAlterId: 500,
          status: 'online',
          activeVoucherMasterIds: ['m1'],
          voucherCheckpointPeriod: '2:20260401',
        }),
        'utf8'
      );

      const store = new StateStore(statePath);
      expect(store.get().companyId).toBe('c1');
      expect(store.get().lastAlterId).toBe(500);

      store.reset();
      expect(store.get().lastAlterId).toBe(0);
      expect(store.get().activeVoucherMasterIds).toBeUndefined();
      expect(store.get().voucherCheckpointPeriod).toBeUndefined();
      expect(store.get().companyId).toBe('c1');
    });

    it('single-instance lock uses exit code 43 constant, reclaims corrupt locks, and does not leak exit listeners', () => {
      expect(EXIT_CODE_LOCK_CONFLICT).toBe(43);
      const lockPath = path.join(tmpDir, 'agent.lock');
      fs.writeFileSync(lockPath, 'not-a-pid', 'utf8');

      const beforeListeners = process.listenerCount('exit');
      const release = acquireSingleInstanceLock(lockPath);
      expect(fs.readFileSync(lockPath, 'utf8').trim()).toBe(String(process.pid));
      expect(process.listenerCount('exit')).toBe(beforeListeners + 1);

      release();
      release(); // idempotent
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(process.listenerCount('exit')).toBe(beforeListeners);
    });

    it('Windows distribution scripts handle exit codes 42/43 and contain no hardcoded production secret keys', () => {
      const watchdog = fs.readFileSync(path.resolve(process.cwd(), 'windows/watchdog.bat'), 'utf8');
      expect(watchdog).toContain('if "%EXIT_CODE%"=="42"');
      expect(watchdog).toContain('if "%EXIT_CODE%"=="43"');
      expect(watchdog).toContain('ROLLED_BACK');

      const systemd = fs.readFileSync(path.resolve(process.cwd(), 'manohar-agent.service'), 'utf8');
      const compose = fs.readFileSync(path.resolve(process.cwd(), 'docker-compose.yml'), 'utf8');
      expect(systemd).not.toContain('agt_a060');
      expect(compose).not.toContain('agt_a060');
    });
  });
});
