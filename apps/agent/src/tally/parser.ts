import { XMLParser } from 'fast-xml-parser';
import { rupeesToPaise, getDaysOverdue } from '@saas/shared';
import {
  TallyCompanyInfo,
  TallyLedger,
  TallyBill,
  TallyStockItem,
  TallyChallanSync,
  TallyChallanLine,
  VoucherImportResult,
  VoucherManifestItem,
  TallySyncVoucher,
  TallyGroup,
} from '../types.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false, // Keep values as strings to avoid floating point truncation
});

// Helper to safely extract string text from any fast-xml-parser node (string, object with #text or attributes)
export function extractXmlText(node: any): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string') return node.trim();
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (typeof node === 'object') {
    if (node['#text'] !== undefined) return extractXmlText(node['#text']);
    if (node._ !== undefined) return extractXmlText(node._);
    for (const k of Object.keys(node)) {
      if (!k.startsWith('@_')) {
        const val = extractXmlText(node[k]);
        if (val) return val;
      }
    }
  }
  return '';
}

// Helper to convert unknown/array to array
function toArray<T>(val: T | T[] | undefined): T[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

// Convert Tally amount string to paise integer
export function parseTallyAmount(amountStr?: any): number {
  if (amountStr === undefined || amountStr === null || amountStr === '') return 0;
  const text = extractXmlText(amountStr);
  if (!text) return 0;
  // Strip any unit suffix after '/' (e.g. "4200.00 / 10 pcs" or "850 / set") before extracting numeric value
  const beforeSlash = text.split('/')[0] || '';
  const raw = beforeSlash.replace(/,/g, '').trim();
  // Handle Dr / Cr suffixes and negative signs
  const isCr = /(?:cr|credit)\.?$/i.test(raw);
  const isDr = /(?:dr|debit)\.?$/i.test(raw);
  const isTrailingMinus = /-\s*$/.test(raw) || raw.endsWith('-');
  const isLeadingMinus = raw.startsWith('-');
  const numOnly = raw.replace(/[^\d.-]/g, '');
  const parsed = parseFloat(numOnly);
  if (isNaN(parsed)) return 0;

  const paise = rupeesToPaise(Math.abs(parsed));
  // In Tally, debit is positive (receivable), credit is negative
  if (isCr || isTrailingMinus || isLeadingMinus) return -paise;
  if (isDr) return paise;
  return parsed < 0 ? -paise : paise;
}

// Convert Tally Ledger balance to paise integer with correct debtor/creditor sign convention.
// In Tally XML, Debit balances (money customers owe) are exported with a minus sign or "Dr" (e.g. "-329430.00" or "329430.00 Dr").
// In business terms and SaaS collections, Debit is POSITIVE (money receivable from customers).
// Credit balances (money owed to suppliers or customer advance) are exported without minus or with "Cr".
export function parseTallyLedgerBalance(amountStr?: any, isDebtor: boolean = true): number {
  if (amountStr === undefined || amountStr === null || amountStr === '') return 0;
  const text = extractXmlText(amountStr);
  if (!text) return 0;
  const raw = text.replace(/,/g, '').trim();

  const isCr = /(?:cr|credit)\.?$/i.test(raw);
  const isDr = /(?:dr|debit)\.?$/i.test(raw);
  const isNegativeInXml = raw.startsWith('-') || /-\s*$/.test(raw) || raw.endsWith('-');
  const numOnly = raw.replace(/[^\d.]/g, '');
  const parsed = parseFloat(numOnly);
  if (isNaN(parsed) || parsed === 0) return 0;

  const paise = rupeesToPaise(parsed);

  if (isDebtor) {
    // For Sundry Debtors (Customers):
    // Standard Debit balance (money customer owes us) is exported in Tally XML as negative (e.g. "-329430.00"), "Dr", or unsigned.
    // In SaaS / Collections, money receivable from customers must be POSITIVE (+32943000).
    // Only if customer has an explicit credit balance (advance payment / credit note marked "Cr") is it negative.
    if (isCr) {
      return -paise;
    }
    return paise;
  } else {
    // For Sundry Creditors (Suppliers):
    // In double-entry convention: Debit is +, Credit is -
    // A normal creditor has a Credit balance (we owe supplier) -> -paise.
    // If explicitly Dr or negative in Tally XML (advance paid to supplier) -> +paise.
    if (isDr || (isNegativeInXml && !isCr)) {
      return paise;
    }
    return -paise;
  }
}

// Convert Tally date string (e.g. "20261015" or "15-Oct-2026") to YYYY-MM-DD without UTC timezone drift
export function parseTallyDate(dateStr?: any): string {
  const text = extractXmlText(dateStr);
  if (!text) return new Date().toISOString().slice(0, 10);
  const clean = text.trim();
  if (/^\d{8}$/.test(clean)) {
    // YYYYMMDD
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return clean;
  }
  // Try JS Date using local calendar components so IST (+05:30) midnight does not shift back 1 day in UTC
  const d = new Date(clean);
  if (!isNaN(d.getTime())) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return clean;
}

export function parseCompanyInfoResponse(xmlString: string): TallyCompanyInfo {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  // Prefer exact current company name from Tally (structured parse)
  let companyName =
    extractXmlText(data?.COMPNAMEFIELD) ||
    extractXmlText(data?.COMPANYINFOLINE?.COMPNAMEFIELD) ||
    extractXmlText(data?.LINE?.COMPNAMEFIELD) ||
    extractXmlText(data?.COLLECTION?.COMPANYINFOLINE?.COMPNAMEFIELD) ||
    extractXmlText(data?.COMPANYNAME) ||
    extractXmlText(data?.['COMPANYNAME.LIST']?.COMPANYNAME) ||
    extractXmlText(envelope?.['COMPANYNAME.LIST']?.COMPANYNAME) ||
    extractXmlText(body?.DESC?.STATICVARIABLES?.SVCURRENTCOMPANY) ||
    extractXmlText(data?.TALLYMESSAGE?.COMPANY?.NAME) ||
    extractXmlText(data?.COMPANY?.NAME) ||
    '';

  // Fallback to regex on raw XML string if structured node was nested or wrapped differently
  if (!companyName && typeof xmlString === 'string') {
    const fieldMatch = xmlString.match(/<COMPNAMEFIELD[^>]*>([^<]+)<\/COMPNAMEFIELD>/i);
    if (fieldMatch && fieldMatch[1] && fieldMatch[1].trim()) {
      companyName = fieldMatch[1].trim();
    } else {
      const compNameMatch = xmlString.match(/<COMPANYNAME[^>]*>([^<]+)<\/COMPANYNAME>/i);
      if (compNameMatch && compNameMatch[1] && compNameMatch[1].trim()) {
        companyName = compNameMatch[1].trim();
      } else {
        const compAttrMatch = xmlString.match(/<COMPANY\s+[^>]*NAME="([^"]+)"/i);
        if (compAttrMatch && compAttrMatch[1] && compAttrMatch[1].trim()) {
          companyName = compAttrMatch[1].trim();
        } else {
          const svCompMatch = xmlString.match(/<SVCURRENTCOMPANY[^>]*>([^<]+)<\/SVCURRENTCOMPANY>/i);
          if (svCompMatch && svCompMatch[1] && svCompMatch[1].trim()) {
            companyName = svCompMatch[1].trim();
          }
        }
      }
    }
  }

  const fromDate = parseTallyDate(extractXmlText(data?.COMPYEARFIELD || data?.COMPANYINFOLINE?.COMPYEARFIELD) || '20260401');
  const booksFrom = parseTallyDate(extractXmlText(data?.COMPBOOKSFIELD || data?.COMPANYINFOLINE?.COMPBOOKSFIELD) || fromDate);

  return {
    name: companyName.trim(),
    financialYearFrom: fromDate,
    booksFrom: booksFrom,
  };
}

export function parseOpenCompaniesResponse(xmlString: string): TallyCompanyInfo[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  const messages = toArray(
    data?.TALLYMESSAGE ||
    data?.COLLECTION?.COMPANY ||
    data?.COMPANY ||
    data?.['COMPANYNAME.LIST']?.COMPANYNAME ||
    envelope?.['COMPANYNAME.LIST']?.COMPANYNAME
  );
  const companies: TallyCompanyInfo[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    const rawComp = msg?.COMPANY || msg;
    if (!rawComp) continue;

    const name = typeof rawComp === 'string'
      ? rawComp
      : extractXmlText(rawComp['@_NAME'] || rawComp.NAME || rawComp.COMPANYNAME);
    if (!name) continue;
    const cleanName = name.trim();
    if (!cleanName || cleanName === '[object Object]' || seen.has(cleanName.toLowerCase())) continue;
    seen.add(cleanName.toLowerCase());

    const fromDate = parseTallyDate(extractXmlText(rawComp.STARTINGFROM || rawComp.COMPYEARFIELD) || '20260401');
    const booksFrom = parseTallyDate(extractXmlText(rawComp.BOOKSFROM || rawComp.COMPBOOKSFIELD) || fromDate);
    const guid = extractXmlText(rawComp.GUID) || undefined;

    companies.push({
      name: cleanName,
      financialYearFrom: fromDate,
      booksFrom,
      guid,
    });
  }

  // Regex fallback if structured collection parsing did not capture anything
  if (companies.length === 0 && typeof xmlString === 'string') {
    const regexList = [
      /<COMPANY\s+[^>]*NAME="([^"]+)"/gi,
      /<COMPANYNAME[^>]*>([^<]+)<\/COMPANYNAME>/gi,
    ];
    for (const re of regexList) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(xmlString)) !== null) {
        const cName = m[1]?.trim();
        if (cName && !seen.has(cName.toLowerCase())) {
          seen.add(cName.toLowerCase());
          companies.push({
            name: cName,
            financialYearFrom: '2026-04-01',
            booksFrom: '2026-04-01',
          });
        }
      }
    }
  }

  return companies;
}

export function parseLedgersResponse(xmlString: string): TallyLedger[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  // Tally collections are usually nested inside TALLYMESSAGE -> LEDGER
  const messages = toArray(data?.TALLYMESSAGE || data?.COLLECTION?.LEDGER);
  const ledgers: TallyLedger[] = [];

  for (const msg of messages) {
    const rawLedger = msg?.LEDGER || msg;
    if (!rawLedger || typeof rawLedger !== 'object') continue;

    const name = extractXmlText(rawLedger['@_NAME'] || rawLedger.NAME);
    if (!name || name === '[object Object]') continue;

    const parent = extractXmlText(rawLedger.PARENT);
    const parentLower = parent.toLowerCase();
    const isDebtor = parentLower.includes('debtor') || parentLower.includes('customer');
    const isCreditor = parentLower.includes('creditor') || parentLower.includes('supplier');

    const alterId = parseInt(extractXmlText(rawLedger.ALTERID) || '0', 10) || 0;
    const phone = extractXmlText(rawLedger.LEDGERPHONE || rawLedger.PHONE) || undefined;
    const email = extractXmlText(rawLedger.EMAIL) || undefined;
    const gstin = extractXmlText(rawLedger.PARTYGSTIN || rawLedger.GSTIN) || undefined;
    const creditDays = parseInt(extractXmlText(rawLedger.BILLCREDITPERIOD) || '30', 10) || 30;
    const billWiseTracking = extractXmlText(rawLedger.ISBILLWISEON).trim().toLowerCase();

    ledgers.push({
      name: name.trim(),
      parent,
      openingBalance: parseTallyLedgerBalance(rawLedger.OPENINGBALANCE, isDebtor),
      closingBalance: parseTallyLedgerBalance(rawLedger.CLOSINGBALANCE, isDebtor),
      ...(/^(yes|no)$/.test(billWiseTracking) ? { billWiseTracking: billWiseTracking === 'yes' } : {}),
      phone,
      email,
      gstin,
      creditDays,
      alterId,
      isSundryDebtor: isDebtor,
      isSundryCreditor: isCreditor,
    });
  }

  return ledgers;
}

export function parseBillsResponse(xmlString: string, today: string = new Date().toISOString().slice(0, 10)): TallyBill[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  // Handle all Tally XML collection variants (COLLECTION.BILL, COLLECTION.BILLS, TALLYMESSAGE, etc.)
  let messages: any[] = [];
  if (data?.COLLECTION?.BILL) {
    messages = toArray(data.COLLECTION.BILL);
  } else if (data?.COLLECTION?.BILLS) {
    messages = toArray(data.COLLECTION.BILLS);
  } else if (data?.TALLYMESSAGE) {
    messages = toArray(data.TALLYMESSAGE).flatMap((m: any) => toArray(m?.BILL || m?.BILLS || m));
  } else if (data?.BILL) {
    messages = toArray(data.BILL);
  } else if (data?.BILLS) {
    messages = toArray(data.BILLS);
  }
  const bills: TallyBill[] = [];

  for (const msg of messages) {
    const rawBill = msg?.BILL || msg?.BILLS || msg;
    if (!rawBill || typeof rawBill !== 'object') continue;

    const partyName = extractXmlText(
      rawBill.PARENT || rawBill.PARTYLEDGERNAME || rawBill.PARTYNAME || rawBill['@_PARENT']
    );
    const billNo = extractXmlText(
      rawBill.BILLREF || rawBill.NAME || rawBill.BILLNO || rawBill['@_BILLREF'] || rawBill['@_NAME']
    );
    if (!partyName || !billNo || partyName === '[object Object]' || billNo === '[object Object]') continue;

    const rawBillDate = rawBill.BILLDATE || rawBill.DATE;
    const billDate = extractXmlText(rawBillDate) ? parseTallyDate(rawBillDate) : '';
    const dueDateText = extractXmlText(rawBill.BILLDUE);
    const dueDate = dueDateText ? parseTallyDate(dueDateText) : '';

    const isDebit = extractXmlText(rawBill.ISDEBIT ?? rawBill['@_ISDEBIT']).toLowerCase();
    const readBalance = (raw: unknown) => {
      const value = extractXmlText(raw);
      if (!/\d/.test(value)) return undefined;
      const paise = Math.abs(parseTallyAmount(value));
      if (/(?:cr|credit)\.?$/i.test(value)) return -paise;
      if (/(?:dr|debit)\.?$/i.test(value)) return paise;
      return /^(no|false|0)$/.test(isDebit) ? -paise : paise;
    };
    const closingAmount = readBalance(rawBill.CLOSINGBALANCE);
    const openingAmount = readBalance(rawBill.OPENINGBALANCE);
    const daysLate = closingAmount && closingAmount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(dueDate)
      ? getDaysOverdue(dueDate, today)
      : 0;

    bills.push({
      partyName: partyName.trim(),
      billNo: billNo.trim(),
      billDate,
      dueDate,
      openingAmount,
      pendingAmount: closingAmount,
      isOverdue: daysLate > 0,
      daysOverdue: Math.max(0, daysLate),
    });
  }

  return bills;
}

// Extract inventory lines cleanly across ALLINVENTORYENTRIES, INVENTORYENTRIES, and nested BATCH/ACCOUNTING/LEDGER allocations
function readInventoryPrice(value: unknown): number | undefined {
  const raw = extractXmlText(value);
  return /\d/.test(raw) ? Math.abs(parseTallyAmount(raw)) : undefined;
}

function extractVoucherInventoryItems(v: any): Array<{ itemName: string; qty: number; unit: string; ratePaise: number; amountPaise: number; priceKnown: boolean; godown?: string }> {
  const directInv = toArray(
    v['ALLINVENTORYENTRIES.LIST'] ||
    v['INVENTORYENTRIES.LIST'] ||
    v.ALLINVENTORYENTRIES ||
    v.INVENTORYENTRIES
  );
  const ledgerNodes = toArray(
    v['ALLLEDGERENTRIES.LIST'] ||
    v['LEDGERENTRIES.LIST'] ||
    v.ALLLEDGERENTRIES ||
    v.LEDGERENTRIES
  );
  const nestedInv: any[] = [];
  if (directInv.length === 0) {
    for (const le of ledgerNodes) {
      if (!le || typeof le !== 'object') continue;
      nestedInv.push(
        ...toArray(le['INVENTORYALLOCATIONS.LIST'] || le.INVENTORYALLOCATIONS)
      );
    }
  }
  const rawInvList = directInv.length > 0 ? directInv : nestedInv;
  const result: ReturnType<typeof extractVoucherInventoryItems> = [];

  for (const inv of rawInvList) {
    if (!inv || typeof inv !== 'object') continue;
    const itemName = extractXmlText(inv.STOCKITEMNAME || inv.ITEMNAME);
    if (!itemName || itemName === '[object Object]') continue;

    const batches = toArray(inv['BATCHALLOCATIONS.LIST'] || inv.BATCHALLOCATIONS);
    const accts = toArray(inv['ACCOUNTINGALLOCATIONS.LIST'] || inv.ACCOUNTINGALLOCATIONS);
    const firstBatch = batches[0];
    const firstAcct = accts[0];

    const rawQtyStr = extractXmlText(
      inv.BILLEDQTY || inv.ACTUALQTY || inv.QTY || firstBatch?.BILLEDQTY || firstBatch?.ACTUALQTY
    );
    const qtyMatch = rawQtyStr.match(/([-+]?\d+(\.\d+)?)/);
    const qty = qtyMatch && qtyMatch[1] ? Math.abs(parseFloat(qtyMatch[1])) : 1;
    const unit = rawQtyStr.replace(/[-+]?\d+(\.\d+)?/g, '').trim() || 'pcs';

    const exportedRate = readInventoryPrice(inv.RATE) ?? readInventoryPrice(firstBatch?.RATE) ?? readInventoryPrice(firstAcct?.RATE);
    const allocationTotal = (entries: any[]) => {
      const prices = entries.map(entry => readInventoryPrice(entry?.AMOUNT));
      return prices.length && prices.every((price): price is number => price !== undefined)
        ? prices.reduce((sum, price) => sum + price, 0) : undefined;
    };
    const exportedAmount = readInventoryPrice(inv.AMOUNT) ?? readInventoryPrice(inv.BASICVALUE)
      ?? allocationTotal(batches) ?? allocationTotal(accts);
    const amountPaise = exportedAmount ?? Math.round((exportedRate ?? 0) * qty);
    const ratePaise = exportedRate ?? (qty > 0 ? Math.round(amountPaise / qty) : 0);

    const godown = extractXmlText(
      firstBatch?.GODOWNNAME ||
      inv['BATCHALLOCATIONS.LIST']?.GODOWNNAME ||
      inv.GODOWNNAME
    );

    result.push({
      itemName,
      qty,
      unit,
      ratePaise,
      amountPaise,
      priceKnown: exportedAmount !== undefined || exportedRate !== undefined,
      godown: godown || undefined,
    });
  }
  return result;
}

export function parseVouchersResponse(
  xmlString: string,
  today: string = new Date().toISOString().slice(0, 10)
): { challans: TallyChallanSync[]; bills: TallyBill[]; maxAlterId?: number } {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  let messages: any[] = [];
  if (data?.COLLECTION?.VOUCHER) {
    messages = toArray(data.COLLECTION.VOUCHER);
  } else if (data?.TALLYMESSAGE) {
    messages = toArray(data.TALLYMESSAGE).flatMap((m: any) => toArray(m?.VOUCHER || m));
  } else if (data?.VOUCHER) {
    messages = toArray(data.VOUCHER);
  }

  const challans: TallyChallanSync[] = [];
  const bills: TallyBill[] = [];
  let maxAlterId = 0;

  for (const v of messages) {
    if (!v || typeof v !== 'object') continue;
    const rawAlterId = parseInt(extractXmlText(v.ALTERID || v['@_ALTERID']) || '0', 10) || 0;
    if (rawAlterId > maxAlterId) maxAlterId = rawAlterId;
    const vchType = extractXmlText(v.VOUCHERTYPENAME || v['@_VCHTYPE'] || v.VCHTYPE);
    const vchTypeLower = vchType.toLowerCase();
    const vchNumber = extractXmlText(v.VOUCHERNUMBER || v['@_VOUCHERNUMBER'] || v.NAME);
    if (!vchNumber || vchNumber === '[object Object]') continue;

    const dateStr = parseTallyDate(v.DATE || v['@_DATE']);
    const partyName = extractXmlText(
      v.PARTYLEDGERNAME || v.PARTYNAME || v.BASICBUYERNAME || v['@_PARTYLEDGERNAME']
    );
    if (!partyName || partyName === '[object Object]') continue;

    const narration = extractXmlText(v.NARRATION);

    // Extract inventory entries (ALLINVENTORYENTRIES.LIST, INVENTORYENTRIES.LIST, or nested allocations)
    const parsedItems = extractVoucherInventoryItems(v);
    const lines: TallyChallanLine[] = parsedItems.map((it) => ({
      itemName: it.itemName,
      qty: it.qty,
      unit: it.unit,
      rate: it.ratePaise,
      amount: it.amountPaise,
      priceKnown: it.priceKnown,
    }));

    // Delivery Challan / Delivery Note
    const isDeliveryChallan =
      vchTypeLower.includes('delivery') ||
      vchTypeLower.includes('dispatch') ||
      (vchTypeLower.includes('challan') && !vchTypeLower.includes('receipt') && !vchTypeLower.includes('purchase'));

    // Receipt Note / Purchase Challan
    const isReceiptChallan =
      vchTypeLower.includes('receipt note') ||
      vchTypeLower.includes('grn') ||
      vchTypeLower.includes('goods receipt') ||
      (vchTypeLower.includes('challan') && (vchTypeLower.includes('purchase') || vchTypeLower.includes('receipt')));

    // A voucher ledger total cannot be used as a delivery note's item price.
    const rawLedgersList = toArray(
      v['ALLLEDGERENTRIES.LIST'] ||
      v['LEDGERENTRIES.LIST'] ||
      v.ALLLEDGERENTRIES ||
      v.LEDGERENTRIES
    );
    let roundOffPaise = 0;
    for (const le of rawLedgersList) {
      if (!le || typeof le !== 'object') continue;
      const lName = extractXmlText(le.LEDGERNAME || le.NAME).toLowerCase();
      if (lName.includes('round off') || lName.includes('round-off') || lName.includes('rounding')) {
        roundOffPaise = parseTallyAmount(le.AMOUNT);
      }
    }

    const masterId = extractXmlText(v.MASTERID || v['@_MASTERID'] || v.GUID) || undefined;
    const alterId = parseInt(extractXmlText(v.ALTERID || v['@_ALTERID']) || '0', 10) || undefined;
    const guid = extractXmlText(v.GUID || v['@_GUID']) || undefined;

    if (isDeliveryChallan || isReceiptChallan) {
      challans.push({
        number: vchNumber.trim(),
        date: dateStr,
        partyName: partyName.trim(),
        type: isDeliveryChallan ? 'sales' : 'purchase',
        status: 'delivered',
        lines,
        notes: narration || undefined,
        roundOff: roundOffPaise,
        masterId,
        alterId,
        guid,
      });
    }
  }

  return { challans, bills: [], maxAlterId };
}

export function parseVoucherManifestResponse(xmlString: string): VoucherManifestItem[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  let messages: any[] = [];
  if (data?.COLLECTION?.VOUCHER) {
    messages = toArray(data.COLLECTION.VOUCHER);
  } else if (data?.TALLYMESSAGE) {
    messages = toArray(data.TALLYMESSAGE).flatMap((m: any) => toArray(m?.VOUCHER || m));
  } else if (data?.VOUCHER) {
    messages = toArray(data.VOUCHER);
  }

  const items: VoucherManifestItem[] = [];
  for (const v of messages) {
    if (!v || typeof v !== 'object') continue;
    const masterId = extractXmlText(v.MASTERID || v['@_MASTERID'] || v.GUID);
    const voucherNumber = extractXmlText(v.VOUCHERNUMBER || v['@_VOUCHERNUMBER'] || v.NAME);
    if (!masterId && !voucherNumber) continue;

    const alterId = parseInt(extractXmlText(v.ALTERID || v['@_ALTERID']) || '0', 10) || 0;
    const voucherTypeName = extractXmlText(v.VOUCHERTYPENAME || v['@_VCHTYPE'] || v.VCHTYPE) || undefined;
    const rawDate = v.DATE || v['@_DATE'];
    const date = extractXmlText(rawDate) ? parseTallyDate(rawDate) : undefined;
    const guid = extractXmlText(v.GUID || v['@_GUID']) || undefined;

    items.push({
      masterId,
      alterId,
      voucherNumber: voucherNumber || masterId,
      voucherTypeName,
      date,
      guid,
    });
  }

  return items;
}

export function parseStockItemsResponse(xmlString: string): TallyStockItem[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  const messages = toArray(data?.TALLYMESSAGE || data?.COLLECTION?.STOCKITEM);
  const stockItems: TallyStockItem[] = [];

  for (const msg of messages) {
    const rawItem = msg?.STOCKITEM || msg;
    if (!rawItem || typeof rawItem !== 'object') continue;

    const name = extractXmlText(rawItem['@_NAME'] || rawItem.NAME);
    if (!name || name === '[object Object]') continue;

    // e.g. "100 pcs" -> 100
    const rawQtyStr = extractXmlText(rawItem.CLOSINGBALANCE);
    const qtyMatch = rawQtyStr.match(/([-+]?\d+(\.\d+)?)/);
    const closingQty = qtyMatch && qtyMatch[1] ? parseFloat(qtyMatch[1]) : 0;

    const rawUnits = extractXmlText(rawItem.BASEUNITS);
    const baseUnits = rawUnits && rawUnits !== '[object Object]' ? rawUnits : 'pcs';

    const rawParent = extractXmlText(rawItem.PARENT);
    const parent = rawParent && rawParent !== '[object Object]' ? rawParent : undefined;

    const rawPartNo = extractXmlText(rawItem.PARTNO);
    const partNo = rawPartNo && rawPartNo !== '[object Object]' ? rawPartNo : undefined;

    const closingRate = parseTallyAmount(rawItem.CLOSINGRATE);
    const closingValue = Math.abs(parseTallyAmount(rawItem.CLOSINGVALUE));
    const alterId = parseInt(extractXmlText(rawItem.ALTERID) || '0', 10) || 0;

    stockItems.push({
      name: name.trim(),
      parent,
      partNo,
      closingQty,
      baseUnits,
      closingRate,
      closingValue,
      alterId,
    });
  }

  return stockItems;
}

export function parseVoucherImportResponse(xmlString: string): VoucherImportResult {
  const parsed = xmlParser.parse(xmlString);
  const resp = parsed?.RESPONSE || parsed?.ENVELOPE?.BODY?.DATA?.IMPORTRESULT || parsed?.ENVELOPE?.BODY?.IMPORTRESULT || parsed?.IMPORTRESULT;

  let created = parseInt(extractXmlText(resp?.CREATED) || '0', 10) || 0;
  let altered = parseInt(extractXmlText(resp?.ALTERED) || '0', 10) || 0;
  let errors = parseInt(extractXmlText(resp?.ERRORS) || '0', 10) || 0;

  // Regex fallback if fast-xml-parser structure differs
  if (created === 0 && altered === 0 && errors === 0 && typeof xmlString === 'string') {
    const cMatch = xmlString.match(/<CREATED[^>]*>(\d+)<\/CREATED>/i);
    const aMatch = xmlString.match(/<ALTERED[^>]*>(\d+)<\/ALTERED>/i);
    const eMatch = xmlString.match(/<ERRORS[^>]*>(\d+)<\/ERRORS>/i);
    if (cMatch && cMatch[1]) created = parseInt(cMatch[1], 10);
    if (aMatch && aMatch[1]) altered = parseInt(aMatch[1], 10);
    if (eMatch && eMatch[1]) errors = parseInt(eMatch[1], 10);
  }

  // Check for error lines
  let lineErrors = resp?.LINEERROR ? toArray(resp.LINEERROR).map(extractXmlText).join('; ') : undefined;
  if (!lineErrors && typeof xmlString === 'string') {
    const errMatches = Array.from(xmlString.matchAll(/<LINEERROR[^>]*>([^<]+)<\/LINEERROR>/gi))
      .map((m) => m[1]?.trim())
      .filter(Boolean);
    if (errMatches.length > 0) lineErrors = errMatches.join('; ');
  }
  if (lineErrors) {
    lineErrors = lineErrors
      .replace(/&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&');
  }

  return {
    success: errors === 0 && (created > 0 || altered > 0),
    created,
    altered,
    errors,
    message: lineErrors,
  };
}

export function parseAllVouchersResponse(xmlString: string): { vouchers: TallySyncVoucher[]; maxAlterId: number } {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  let messages: any[] = [];
  if (data?.COLLECTION?.VOUCHER) {
    messages = toArray(data.COLLECTION.VOUCHER);
  } else if (data?.TALLYMESSAGE) {
    messages = toArray(data.TALLYMESSAGE).flatMap((m: any) => toArray(m?.VOUCHER || m));
  } else if (data?.VOUCHER) {
    messages = toArray(data.VOUCHER);
  }

  const vouchers: TallySyncVoucher[] = [];
  let maxAlterId = 0;

  for (const v of messages) {
    if (!v || typeof v !== 'object') continue;
    const vAlterId = parseInt(extractXmlText(v.ALTERID || v['@_ALTERID']) || '0', 10);
    if (vAlterId > maxAlterId) maxAlterId = vAlterId;

    const vchType = extractXmlText(v.VOUCHERTYPENAME || v['@_VCHTYPE'] || v.VCHTYPE);
    const vchNumber = extractXmlText(v.VOUCHERNUMBER || v['@_VOUCHERNUMBER'] || v.NAME);
    if (!vchNumber || vchNumber === '[object Object]') continue;

    const dateStr = parseTallyDate(v.DATE || v['@_DATE']);
    const partyName = extractXmlText(
      v.PARTYLEDGERNAME || v.PARTYNAME || v.BASICBUYERNAME || v['@_PARTYLEDGERNAME']
    );
    const narration = extractXmlText(v.NARRATION);
    const masterId = extractXmlText(v.MASTERID || v['@_MASTERID'] || v.GUID) || undefined;
    const guid = extractXmlText(v.GUID || v['@_GUID']) || undefined;
    const id = guid || (masterId ? `vch-${masterId}` : `vch-${vchType}-${vchNumber}-${dateStr}`);

    const isCancelledStr = extractXmlText(v.ISCANCELLED);
    const isCancelled = isCancelledStr.toLowerCase() === 'yes';
    const isOptionalStr = extractXmlText(v.ISOPTIONAL);
    const isOptional = isOptionalStr.toLowerCase() === 'yes';

    // Parse ledger entries
    const rawLedgerList = toArray(
      v['LEDGERENTRIES.LIST'] || v.LEDGERENTRIES || v['ALLLEDGERENTRIES.LIST'] || v.ALLLEDGERENTRIES
    );
    const ledgerEntries: NonNullable<TallySyncVoucher['ledgerEntries']> = [];
    let voucherAmount = 0;

    for (const led of rawLedgerList) {
      if (!led || typeof led !== 'object') continue;
      const ledgerName = extractXmlText(led.LEDGERNAME);
      if (!ledgerName || ledgerName === '[object Object]') continue;
      const amountPaise = parseTallyAmount(led.AMOUNT);
      const direction = extractXmlText(led.ISDEEMEDPOSITIVE).toLowerCase();
      const billAllocations = toArray(led['BILLALLOCATIONS.LIST'] || led.BILLALLOCATIONS)
        .map(allocation => ({
          billRef: extractXmlText(allocation?.NAME),
          billType: extractXmlText(allocation?.BILLTYPE),
          amount: Math.abs(parseTallyAmount(allocation?.AMOUNT)),
        })).filter(allocation => allocation.billRef && allocation.billType && allocation.amount);
      ledgerEntries.push({
        ledger: ledgerName,
        amount: Math.abs(amountPaise),
        isDebit: direction ? direction === 'yes' : amountPaise < 0,
        ...(billAllocations.length ? { billAllocations } : {}),
      });
      if (Math.abs(amountPaise) > voucherAmount) {
        voucherAmount = Math.abs(amountPaise);
      }
    }

    // Parse inventory entries cleanly using shared helper
    const parsedItems = extractVoucherInventoryItems(v);
    const inventoryEntries: NonNullable<TallySyncVoucher['inventoryEntries']> =
      parsedItems.map((it) => ({
        item: it.itemName,
        qty: it.qty,
        rate: it.ratePaise,
        amount: it.amountPaise,
        priceKnown: it.priceKnown,
        godown: it.godown,
        unit: it.unit,
      }));
    if (voucherAmount === 0) {
      voucherAmount = inventoryEntries.reduce((sum, it) => sum + it.amount, 0);
    }
    const firstLine = inventoryEntries[0];
    if (/^(sales|purchase)$/i.test(vchType) && voucherAmount > 0 && inventoryEntries.length === 1 && firstLine && !firstLine.priceKnown) {
      firstLine.amount = voucherAmount;
      firstLine.rate = Math.round(voucherAmount / (firstLine.qty || 1));
      firstLine.priceKnown = true;
    }

    vouchers.push({
      id,
      voucherType: vchType,
      voucherNumber: vchNumber,
      date: dateStr,
      partyName: partyName || undefined,
      amount: voucherAmount,
      narration: narration || undefined,
      alterId: vAlterId || undefined,
      masterId: masterId || undefined,
      isCancelled,
      isOptional,
      ledgerEntries,
      inventoryEntries,
    });
  }

  return { vouchers, maxAlterId };
}

export function parseGroupsResponse(xmlString: string): TallyGroup[] {
  const parsed = xmlParser.parse(xmlString);
  const envelope = parsed?.ENVELOPE || parsed?.envelope;
  const body = envelope?.BODY || envelope?.body;
  const data = body?.DATA || body?.data;

  let messages: any[] = [];
  if (data?.COLLECTION?.GROUP) {
    messages = toArray(data.COLLECTION.GROUP);
  } else if (data?.TALLYMESSAGE) {
    messages = toArray(data.TALLYMESSAGE).flatMap((m: any) => toArray(m?.GROUP || m));
  } else if (data?.GROUP) {
    messages = toArray(data.GROUP);
  }

  const groups: TallyGroup[] = [];
  for (const g of messages) {
    if (!g || typeof g !== 'object') continue;
    const name = extractXmlText(g.NAME || g['@_NAME']);
    if (!name || name === '[object Object]') continue;
    const parent = extractXmlText(g.PARENT);
    const isAddableStr = extractXmlText(g.ISADDABLE);
    groups.push({
      name,
      parent: parent || undefined,
      isAddable: isAddableStr.toLowerCase() === 'yes',
    });
  }
  return groups;
}

