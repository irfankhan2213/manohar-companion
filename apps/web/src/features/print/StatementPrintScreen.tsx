import React, { useState, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Printer, Check, FileText, Download, Loader2 } from 'lucide-react';
import { formatINR, formatRate, numberToIndianWords, getTodayIST } from '@saas/shared';
import { api } from '../../api/index.js';
import { Button } from '../../components/ui/Button.js';
import { useToast } from '../../components/ui/Toast.js';
import {
  triggerNativePrint,
  downloadElementAsPdf,
  isLegacyAndroidCompanionApp,
} from '../../utils/printUtils.js';
import { formatSafeFileName } from '../../utils/syncStatus.js';

export const StatementPrintScreen: React.FC = () => {
  const { partyId = '' } = useParams<{ partyId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const { showToast } = useToast();
  const [detailedMode, setDetailedMode] = useState(true);
  const printRef = React.useRef<HTMLDivElement>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  const {
    data: party,
    isLoading: partyLoading,
    isError: partyError,
    refetch: refetchParty,
  } = useQuery({
    queryKey: ['party', partyId],
    queryFn: () => api.parties.get(partyId),
  });

  const {
    data: ledger = [],
    isLoading: ledgerLoading,
    isError: ledgerError,
    refetch: refetchLedger,
  } = useQuery({
    queryKey: ['ledger', partyId],
    queryFn: () => api.ledger.get(partyId),
  });

  const {
    data: allBills = [],
    isLoading: billsLoading,
    isError: billsError,
    refetch: refetchBills,
  } = useQuery({
    queryKey: ['party-bills', party?.companyId, partyId],
    queryFn: () => api.bills.list(party?.companyId || 'all', partyId),
    enabled: !!party,
  });
  const bills = allBills.filter(bill => !bill.onAccount);

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const company = companies.find((c) => c.id === party?.companyId) || companies[0];

  // Selected bills from query param ?bills=458,459
  const rawBillsParam = searchParams.get('bills') || '';
  const selectedBillNos = useMemo(() => {
    return rawBillsParam
      ? rawBillsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  }, [rawBillsParam]);

  const toggleBillSelection = (billNo: string) => {
    const next = selectedBillNos.includes(billNo)
      ? selectedBillNos.filter((b) => b !== billNo)
      : [...selectedBillNos, billNo];
    const nextParams = new URLSearchParams(searchParams);
    if (next.length === 0) {
      nextParams.delete('bills');
    } else {
      nextParams.set('bills', next.join(','));
    }
    setSearchParams(nextParams);
  };

  const selectAllBills = () => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('bills', bills.map((b) => b.billNo).join(','));
    setSearchParams(nextParams);
  };

  const clearBillSelection = () => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('bills');
    setSearchParams(nextParams);
  };

  if (partyLoading || ledgerLoading || billsLoading) {
    return (
      <div className="p-10 text-center text-label-2 text-subhead">
        Loading customer statement & bill details...
      </div>
    );
  }

  if (partyError || ledgerError || billsError || !party) {
    return (
      <div className="p-10 text-center flex flex-col items-center gap-3 text-label-2 text-subhead">
        <span>
          {partyError || ledgerError || billsError
            ? 'Could not load customer statement.'
            : 'Customer record not found.'}
        </span>
        <div className="flex items-center gap-2">
          {(partyError || ledgerError || billsError) && (
            <Button
              variant="tinted"
              size="small"
              onClick={() => {
                refetchParty();
                refetchLedger();
                refetchBills();
              }}
            >
              Retry
            </Button>
          )}
          <Button variant="tinted" size="small" onClick={() => navigate('/collections')}>
            Back to Collections
          </Button>
        </div>
      </div>
    );
  }

  // Filter bills if specific bill numbers are selected
  const displayBills = selectedBillNos.length > 0
    ? bills.filter((b) => selectedBillNos.includes(b.billNo))
    : bills;

  let running = 0;
  const displayLedger = ledger.map(line => {
    running += line.debit - line.credit;
    return { ...line, balance: running };
  }).filter(line => selectedBillNos.length === 0 || selectedBillNos.includes(line.voucherNo));
  const ledgerWithBalance = [...displayLedger].reverse();
  const totalDebit = displayLedger.reduce((sum, line) => sum + line.debit, 0);
  const totalCredit = displayLedger.reduce((sum, line) => sum + line.credit, 0);
  const totalGst = displayLedger.reduce((sum, line) => sum + (line.gstAmount || 0), 0);
  const hasUnknownBalance = selectedBillNos.length > 0 && displayBills.some(b => b.pendingKnown === false);
  const closingBalance = selectedBillNos.length > 0
    ? displayBills.reduce((acc, b) => acc + (b.pendingKnown === false ? 0 : b.pending), 0)
    : running;

  const todayStr = getTodayIST();
  const fyLabel = company?.financialYear || '2026-27';
  const periodStart = displayLedger[0]?.date || `01-Apr-${fyLabel.slice(0, 4)}`;
  const periodEnd = displayLedger[displayLedger.length - 1]?.date || todayStr;

  const isSpecificBillsMode = selectedBillNos.length > 0;

  const safeFileName = formatSafeFileName(`Statement-${party.name}-${todayStr}`, 'Statement');

  const handlePrint = () => {
    try {
      triggerNativePrint(safeFileName);
    } catch (err: any) {
      showToast({
        message: err?.message || 'Unable to start printer. Try Save PDF instead.',
        variant: 'danger',
      });
    }
  };

  const handleDownloadPdf = async () => {
    if (!printRef.current || isGeneratingPdf) return;
    setIsGeneratingPdf(true);
    try {
      await downloadElementAsPdf(printRef.current, safeFileName);
      showToast({
        message: isLegacyAndroidCompanionApp()
          ? 'Downloading PDF... (Update Android App in More for one-tap offline save)'
          : 'PDF saved cleanly',
        variant: 'success',
      });
    } catch (err) {
      console.error('Statement PDF export failed:', err);
      showToast({ message: 'PDF export failed, opening system print...', variant: 'neutral' });
      try { handlePrint(); } catch {}
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg print:min-h-0 print:bg-white block print:block py-6 px-4 print:p-0">
      {/* Top Action Toolbar (Hidden in print) */}
      <div className="w-full max-w-4xl mx-auto flex flex-col gap-3 mb-4 no-print">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <Button
            variant="tinted"
            size="small"
            onClick={() => navigate(`/collections/${partyId}`)}
            className="flex items-center gap-1.5"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Customer</span>
          </Button>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setDetailedMode(!detailedMode)}
              className={`text-caption px-3 py-1.5 rounded-lg font-semibold border transition-all ${
                detailedMode
                  ? 'bg-accent text-accent-contrast border-accent shadow-xs'
                  : 'bg-surface text-label-2 border-separator/40 hover:bg-fill/60'
              }`}
            >
              {detailedMode ? '✓ Detailed Items (Alt+F1)' : 'Compact View'}
            </button>

            <Button
              variant="tinted"
              size="small"
              disabled={isGeneratingPdf}
              onClick={handleDownloadPdf}
              className="flex items-center gap-1.5"
            >
              {isGeneratingPdf ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>Save PDF</span>
            </Button>

            <Button
              size="small"
              onClick={handlePrint}
              className="flex items-center gap-1.5"
            >
              <Printer className="w-4 h-4" />
              <span>Print</span>
            </Button>
          </div>
        </div>

        {/* Bill Selection Pills Bar */}
        {bills.length > 0 && (
          <div className="p-3 bg-surface rounded-xl border border-separator/50 flex flex-col gap-2 shadow-xs">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="text-caption font-semibold uppercase tracking-wider text-label-2 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-accent" />
                <span>
                  {isSpecificBillsMode
                    ? `Printing ${selectedBillNos.length} Selected ${selectedBillNos.length === 1 ? 'Bill' : 'Bills'}`
                    : 'Showing All Statement Bills'}
                </span>
              </span>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={clearBillSelection}
                  className={`text-caption font-semibold px-2 py-0.5 rounded transition-all ${
                    !isSpecificBillsMode ? 'bg-accent text-accent-contrast' : 'text-accent hover:underline'
                  }`}
                >
                  All Statement
                </button>
                <span className="text-label-3">·</span>
                <button
                  type="button"
                  onClick={selectAllBills}
                  className="text-caption font-semibold text-accent hover:underline"
                >
                  Select All Bills
                </button>
              </div>
            </div>

            {/* Chips for each bill */}
            <div className="flex items-center gap-1.5 flex-wrap pt-1">
              {bills.map((b) => {
                const isSelected = selectedBillNos.includes(b.billNo);
                const itemsCount = ((b as any).items || []).length;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => toggleBillSelection(b.billNo)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-caption font-semibold border transition-all ${
                      isSelected
                        ? 'bg-accent/10 border-accent text-accent shadow-xs'
                        : 'bg-fill/30 border-separator/40 text-label-2 hover:bg-fill/60'
                    }`}
                  >
                    {isSelected ? (
                      <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                    ) : (
                      <span className="w-3.5 h-3.5 rounded-sm border border-label-3 inline-block" />
                    )}
                    <span>Bill #{b.billNo}</span>
                    <span className="text-label-3 tabular-nums font-mono text-[11px]">
                      {b.invoiceAmount != null || b.amountKnown !== false
                        ? formatINR(b.invoiceAmount ?? Math.abs(b.amount))
                        : 'Invoice total unavailable'}
                    </span>
                    {itemsCount > 0 && (
                      <span className="text-[10px] bg-fill px-1 rounded text-label-2 font-normal">
                        {itemsCount} {itemsCount === 1 ? 'item' : 'items'}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Legacy APK Notice */}
      {isLegacyAndroidCompanionApp() && (
        <div className="w-full max-w-4xl mx-auto mb-3 p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-caption flex items-center justify-between gap-2 no-print">
          <span>Using an older Android app version. Update for one-tap offline Print &amp; Save PDF.</span>
          <a
            href="/manohar-traders.apk"
            className="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-semibold whitespace-nowrap"
          >
            Update APK
          </a>
        </div>
      )}

      {/* A4 Printable Canvas */}
      <div className="w-full max-w-4xl mx-auto overflow-x-auto print:overflow-visible">
      <div
        ref={printRef}
        className="w-full min-w-[640px] sm:min-w-0 bg-white text-black p-6 sm:p-8 rounded-2xl shadow-sm border border-separator/60 print:min-w-0 print:shadow-none print:border-none print:rounded-none print:p-0 print:m-0 text-[13px] leading-tight font-sans"
      >
        {/* Document Border Box */}
        <div className="border border-black block print:block">
          {/* Header */}
          <div className="p-4 border-b border-black text-center flex flex-col items-center">
            <h1 className="text-2xl font-black uppercase tracking-tight">
              {company?.name || 'STATEMENT OF ACCOUNT'}
            </h1>
            <p className="text-xs text-gray-700 mt-0.5">
              {company?.tallyName && company.tallyName !== company.name
                ? company.tallyName
                : isSpecificBillsMode
                ? 'Itemized Tax Invoice & Bill Statement'
                : 'Customer Account Statement with Itemized Breakdown'}
            </p>
            <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 mt-1 text-xs font-semibold text-center">
              {company?.gstin && <span>GSTIN: {company.gstin}</span>}
              {company?.financialYear && <span>• FY {company.financialYear}</span>}
              {company?.address && <span>• {company.address}</span>}
            </div>
          </div>

          {/* Statement Title Banner */}
          <div className="bg-gray-100 py-1.5 px-3 border-b border-black text-center font-bold tracking-wider text-sm uppercase">
            {isSpecificBillsMode
              ? `ITEMIZED BILL DETAILS & STATEMENT (${selectedBillNos.length} ${selectedBillNos.length === 1 ? 'INVOICE' : 'INVOICES'})`
              : 'STATEMENT OF ACCOUNT & RUNNING LEDGER'}
          </div>

          {/* Account Meta Grid */}
          <div className="grid grid-cols-2 divide-x divide-black border-b border-black p-3">
            <div className="flex flex-col gap-1 pr-2">
              <span className="text-[11px] font-bold uppercase text-gray-500">
                Customer / Account of:
              </span>
              <span className="font-bold text-sm">{party.name}</span>
              <span className="text-xs">{party.city}</span>
              {party.phones?.[0] && <span className="text-xs">Phone: {party.phones[0]}</span>}
              <span className="text-xs font-mono font-semibold">
                GSTIN: {party.gstin ?? 'Unregistered'}
              </span>
            </div>

            <div className="flex flex-col gap-1 pl-3 divide-y divide-gray-200">
              <div className="grid grid-cols-2 pb-1">
                <span className="text-gray-600">Period:</span>
                <span className="font-bold text-right">{periodStart} to {periodEnd}</span>
              </div>
              <div className="grid grid-cols-2 py-1">
                <span className="text-gray-600">Financial Year:</span>
                <span className="font-bold text-right">{fyLabel}</span>
              </div>
              <div className="grid grid-cols-2 py-1">
                <span className="text-gray-600">Credit Terms:</span>
                <span className="font-semibold text-right">{party.creditDays} Days</span>
              </div>
              <div className="grid grid-cols-2 pt-1">
                <span className="text-gray-600">As on Date:</span>
                <span className="font-bold text-right">{todayStr}</span>
              </div>
            </div>
          </div>

          {/* SECTION A: DETAILED ITEM-BY-ITEM BILLS BREAKDOWN */}
          {displayBills.length > 0 && detailedMode && (
            <div className="flex flex-col divide-y divide-black border-b border-black">
              <div className="bg-gray-100 py-1 px-3 text-[11px] font-bold uppercase tracking-wider text-gray-700">
                Itemized Goods &amp; Dispatches Breakdown
              </div>

              {displayBills.map((b, bIdx) => {
                const items = (b as any).items || [];
                const taxEntries = (b as any).taxEntries || [];
                const gstAmount = (b as any).gstAmount || 0;
                const bTotal = b.invoiceAmount ?? (b.amountKnown === false ? undefined : Math.abs(b.amount));
                const itemsSubtotal = items.reduce((sum: number, it: any) => sum + (it.amount || 0), 0);
                const totalPcs = items.reduce((sum: number, it: any) => sum + (it.qty || 0), 0);
                return (
                  <div key={b.id || bIdx} className="p-3 flex flex-col gap-2">
                    {/* Bill Header Info */}
                    <div className="flex items-center justify-between border-b border-gray-300 pb-1.5 flex-wrap gap-1">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-sm bg-black text-white px-2 py-0.5 rounded">
                          Bill #{b.billNo}
                        </span>
                        <span className="text-xs text-gray-700 font-medium">
                          Date: <strong className="text-black">{b.date}</strong> · Due: <strong className="text-black">{b.dueDate || 'Unavailable'}</strong>
                        </span>
                      </div>
                      <div className="flex items-center gap-3 text-xs">
                        <span>
                          Status: <strong className={b.pending === 0 ? 'text-emerald-800' : 'text-red-700'}>
                            {b.pendingKnown === false ? 'Balance unavailable' : b.pending === 0 ? 'Settled' : `Balance ${formatINR(Math.abs(b.pending))} ${b.pending < 0 ? 'Cr' : 'Dr'}`}
                          </strong>
                        </span>
                        <span className="font-bold text-sm font-mono">
                          {bTotal === undefined ? 'Unavailable' : formatINR(bTotal)}
                        </span>
                      </div>
                    </div>

                    {/* Items table */}
                    {items.length > 0 ? (
                      <table className="w-full border border-gray-300 text-left text-xs">
                        <thead>
                          <tr className="bg-gray-50 border-b border-gray-300 font-bold text-gray-700">
                            <th className="py-1 px-2 border-r border-gray-300 w-10 text-center">#</th>
                            <th className="py-1 px-2 border-r border-gray-300">Description of Goods / Stock Item</th>
                            <th className="py-1 px-2 border-r border-gray-300 w-24 text-right">Quantity</th>
                            <th className="py-1 px-2 border-r border-gray-300 w-28 text-right">Rate (₹)</th>
                            <th className="py-1 px-2 w-32 text-right">Amount (₹)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-200 font-mono">
                          {items.map((it: any, iIdx: number) => (
                            <tr key={iIdx} className="hover:bg-gray-50">
                              <td className="py-1 px-2 border-r border-gray-300 text-center text-gray-500 font-sans">
                                {iIdx + 1}
                              </td>
                              <td className="py-1 px-2 border-r border-gray-300 font-sans font-medium text-black">
                                <div>{it.item}</div>
                                {it.godown && (
                                  <div className="text-[10px] text-gray-500">Location: {it.godown}</div>
                                )}
                              </td>
                              <td className="py-1 px-2 border-r border-gray-300 text-right">
                                {it.qty} {it.unit || 'pcs'}
                              </td>
                              <td className="py-1 px-2 border-r border-gray-300 text-right">
                                {formatRate(it.rate, { symbol: false })}
                              </td>
                              <td className="py-1 px-2 text-right font-bold text-black">
                                {formatINR(it.amount, { symbol: false })}
                              </td>
                            </tr>
                          ))}
                          {(taxEntries.length > 0 || gstAmount > 0) ? (
                            <>
                              <tr className="bg-gray-50 font-semibold border-t border-gray-300">
                                <td colSpan={2} className="py-1 px-2 border-r border-gray-300 font-sans text-right">
                                  Total ({items.length} items):
                                </td>
                                <td className="py-1 px-2 border-r border-gray-300 text-right">
                                  {totalPcs > 0 ? `${totalPcs} pcs` : '—'}
                                </td>
                                <td className="py-1 px-2 border-r border-gray-300 text-right font-sans">
                                  Items Subtotal:
                                </td>
                                <td className="py-1 px-2 text-right">
                                  {formatINR(itemsSubtotal, { symbol: false })}
                                </td>
                              </tr>
                              {(taxEntries.length > 0 ? taxEntries : [{ ledger: 'GST', amount: gstAmount }]).map((tx: any, txIdx: number) => (
                                <tr key={`tax-${txIdx}`} className="bg-gray-50 text-gray-800">
                                  <td colSpan={4} className="py-1 px-2 border-r border-gray-300 font-sans text-right font-semibold">
                                    + {tx.ledger}:
                                  </td>
                                  <td className="py-1 px-2 text-right font-semibold">
                                    {formatINR(tx.amount, { symbol: false })}
                                  </td>
                                </tr>
                              ))}
                              <tr className="bg-gray-100 font-bold border-t border-gray-300">
                                <td colSpan={4} className="py-1 px-2 border-r border-gray-300 font-sans text-right">
                                  Bill Total:
                                </td>
                                <td className="py-1 px-2 text-right">
                                  {bTotal === undefined ? '—' : formatINR(bTotal, { symbol: false })}
                                </td>
                              </tr>
                            </>
                          ) : (
                            <tr className="bg-gray-50 font-bold border-t border-gray-300">
                              <td colSpan={2} className="py-1 px-2 border-r border-gray-300 font-sans text-right">
                                Total ({items.length} items):
                              </td>
                              <td className="py-1 px-2 border-r border-gray-300 text-right">
                                {totalPcs > 0 ? `${totalPcs} pcs` : '—'}
                              </td>
                              <td className="py-1 px-2 border-r border-gray-300 text-right font-sans">
                                Subtotal:
                              </td>
                              <td className="py-1 px-2 text-right">
                                {bTotal === undefined ? '—' : formatINR(bTotal, { symbol: false })}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    ) : (
                      <div className="text-xs text-gray-500 italic p-1">
                        Accounting invoice entry (no individual inventory lines tracked).
                      </div>
                    )}

                    {(b as any).narration && (
                      <div className="text-[11px] text-gray-600 italic">
                        Note: {(b as any).narration}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* SECTION B: LEDGER TRANSACTIONS TABLE */}
          <div className="bg-gray-100 py-1 px-3 text-[11px] font-bold uppercase tracking-wider text-gray-700 border-b border-black">
            {isSpecificBillsMode ? 'Selected Ledger Transactions' : 'Statement of Account / Running Ledger'}
          </div>

          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-gray-100 border-b border-black text-xs font-bold uppercase">
                <th className="py-2 px-3 border-r border-black w-24">Date</th>
                <th className="py-2 px-3 border-r border-black">Particulars &amp; Item Details</th>
                <th className="py-2 px-2.5 border-r border-black w-32 text-center">Vch Type &amp; No</th>
                <th className="py-2 px-3 border-r border-black w-28 text-right">Debit (₹)</th>
                <th className="py-2 px-3 border-r border-black w-28 text-right">Credit (₹)</th>
                <th className="py-2 px-3 w-32 text-right">Balance (₹)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-300">
              {ledgerWithBalance.map((line: any, idx) => (
                <tr key={idx} className="text-xs">
                  <td className="py-2 px-3 border-r border-black whitespace-nowrap font-mono align-top">
                    {line.date}
                  </td>
                  <td className="py-2 px-3 border-r border-black font-medium align-top">
                    <div className="font-semibold">{line.particulars}</div>
                    {/* Inline line items if not already printed in Section A */}
                    {detailedMode && (!isSpecificBillsMode || displayBills.length === 0) && line.items && line.items.length > 0 && (
                      <div className="mt-1 flex flex-col gap-0.5 text-[11px] text-gray-700 bg-gray-50 p-1 rounded font-normal">
                        {line.items.map((it: any, i: number) => (
                          <div key={i} className="flex items-center justify-between">
                            <span>↳ {it.item}</span>
                            <span className="font-mono text-gray-600">
                              {it.qty} {it.unit || 'pcs'} × {formatRate(it.rate)} = <strong>{formatINR(it.amount)}</strong>
                            </span>
                          </div>
                        ))}
                        {Array.isArray(line.taxEntries) && line.taxEntries.length > 0 && (
                          <div className="border-t border-gray-200 mt-0.5 pt-0.5 flex flex-col gap-0.5 text-gray-900 font-semibold">
                            {line.taxEntries.map((tx: any, ti: number) => (
                              <div key={ti} className="flex items-center justify-between">
                                <span>+ {tx.ledger}</span>
                                <span className="font-mono">{formatINR(tx.amount)}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {((line.gstAmount || 0) > 0) && (!detailedMode || (isSpecificBillsMode && displayBills.length > 0) || !line.items || line.items.length === 0) && (
                      <div className="text-[10px] text-gray-800 font-mono font-semibold mt-0.5">
                        {Array.isArray(line.taxEntries) && line.taxEntries.length > 0
                          ? line.taxEntries.map((tx: any) => `${tx.ledger}: ${formatINR(tx.amount)}`).join(' · ')
                          : `GST: ${formatINR(line.gstAmount)}`}
                      </div>
                    )}
                    {line.narration && (
                      <div className="text-[10px] text-gray-500 italic mt-0.5">
                        {line.narration}
                      </div>
                    )}
                  </td>
                  <td className="py-2 px-2.5 border-r border-black text-center font-mono text-[11px] align-top">
                    {line.voucherType} #{line.voucherNo}
                  </td>
                  <td className="py-2 px-3 border-r border-black text-right font-mono font-medium align-top">
                    {line.debit > 0 ? formatINR(line.debit, { symbol: false }) : '—'}
                  </td>
                  <td className="py-2 px-3 border-r border-black text-right font-mono font-medium text-emerald-800 align-top">
                    {line.credit > 0 ? formatINR(line.credit, { symbol: false }) : '—'}
                  </td>
                  <td className="py-2 px-3 text-right font-mono font-bold align-top">
                    {formatINR(line.balance, { drCr: true })}
                  </td>
                </tr>
              ))}
              {/* Fill rows if empty */}
              {Array.from({ length: Math.max(0, 3 - ledgerWithBalance.length) }).map((_, i) => (
                <tr key={`empty-${i}`} className="text-xs h-7">
                  <td className="border-r border-black"></td>
                  <td className="border-r border-black"></td>
                  <td className="border-r border-black"></td>
                  <td className="border-r border-black"></td>
                  <td className="border-r border-black"></td>
                  <td></td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals & Closing Balance */}
          <div className="border-t border-black grid grid-cols-2 divide-x divide-black">
            {/* Left: Balance in Words */}
            <div className="p-3 flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold uppercase text-gray-500 block mb-1">
                  {isSpecificBillsMode ? 'Net Selected Invoices Amount in Words:' : 'Closing Balance in Words:'}
                </span>
                <span className="font-semibold text-xs italic">
                  {hasUnknownBalance
                    ? 'Unavailable'
                    : `${numberToIndianWords(closingBalance)}${closingBalance === 0 ? '' : closingBalance > 0 ? ' (Debit)' : ' (Credit)'}`}
                </span>
              </div>
              <div className="mt-3 text-[11px] text-gray-600">
                Please verify this statement with your books and notify us of any discrepancy within 7 days.
              </div>
            </div>

            {/* Right: Debit/Credit Totals */}
            <div className="p-3 flex flex-col divide-y divide-gray-200">
              <div className="flex justify-between py-1 text-xs">
                <span className="text-gray-600">Total Debits:</span>
                <span className="font-mono font-semibold">
                  {formatINR(totalDebit)}
                </span>
              </div>
              <div className="flex justify-between py-1 text-xs">
                <span className="text-gray-600">Total Credits:</span>
                <span className="font-mono font-semibold text-emerald-800">
                  {formatINR(totalCredit)}
                </span>
              </div>
              {totalGst > 0 && (
                <div className="flex justify-between py-1 text-xs">
                  <span className="text-gray-600">Total GST Included:</span>
                  <span className="font-mono font-semibold">
                    {formatINR(totalGst)}
                  </span>
                </div>
              )}
              <div className="flex justify-between pt-1.5 font-bold text-sm bg-gray-50 -mx-3 px-3">
                <span>{isSpecificBillsMode ? 'Pending Balance:' : 'Closing Balance:'}</span>
                <span className="font-mono text-base">
                  {hasUnknownBalance ? 'Unavailable' : formatINR(closingBalance, { drCr: true })}
                </span>
              </div>
            </div>
          </div>

          {/* Notes & Signature */}
          <div className="border-t border-black grid grid-cols-2 divide-x divide-black p-3 text-xs">
            <div className="flex flex-col gap-1 pr-2 justify-end">
              <span className="text-[11px] text-gray-500 italic">
                * This is a computer-generated statement of accounts.
              </span>
            </div>

            <div className="flex flex-col justify-between pl-3 min-h-[90px]">
              <div className="text-right font-bold text-xs uppercase">
                For {company?.name || 'MANOHAR TRADERS'}
              </div>
              <div className="flex justify-between items-end text-[11px] text-gray-500 pt-8">
                <span>Accounts Department</span>
                <span>Authorized Signatory</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
};
