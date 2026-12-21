import React from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Printer, Download, Share2, Loader2 } from 'lucide-react';
import { formatINR, formatRate, numberToIndianWords } from '@saas/shared';
import { api } from '../../api/index.js';
import { Button } from '../../components/ui/Button.js';
import { useToast } from '../../components/ui/Toast.js';
import { getChallanLineAmount, getChallanTotals } from '../challans/pricing.js';
import {
  triggerNativePrint,
  downloadElementAsPdf,
  shareElementAsPdf,
  isLegacyAndroidCompanionApp,
} from '../../utils/printUtils.js';
import { formatSafeFileName } from '../../utils/syncStatus.js';

export const ChallanPrintScreen: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const printRef = React.useRef<HTMLDivElement>(null);
  const { showToast } = useToast();
  const [isGeneratingPdf, setIsGeneratingPdf] = React.useState(false);

  const { data: challan, isLoading, isError, refetch } = useQuery({
    queryKey: ['challan', id],
    queryFn: () => api.challans.get(id),
  });

  const { data: party } = useQuery({
    queryKey: ['party', challan?.partyId],
    queryFn: () => (challan ? api.parties.get(challan.partyId) : null),
    enabled: !!challan,
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const company = companies.find((c) => c.id === challan?.companyId) || companies[0];

  const { data: stockItems = [] } = useQuery({
    queryKey: ['stock-items', challan?.companyId || 'all'],
    queryFn: () => api.stock.items.list(challan?.companyId || 'all'),
    enabled: !!challan,
  });
  const stockMap = new Map(stockItems.map((s) => [s.id, s]));

  if (isLoading) {
    return (
      <div className="p-10 text-center text-label-2 text-subhead">
        Loading printable challan...
      </div>
    );
  }

  if (isError || !challan) {
    return (
      <div className="p-10 text-center flex flex-col items-center gap-3 text-label-2 text-subhead">
        <span>{isError ? 'Could not load printable challan.' : 'Challan not found.'}</span>
        <div className="flex items-center gap-2">
          {isError && (
            <Button variant="tinted" size="small" onClick={() => refetch()}>
              Retry
            </Button>
          )}
          <Button variant="tinted" size="small" onClick={() => navigate('/challans')}>
            Back to Challans
          </Button>
        </div>
      </div>
    );
  }

  const lines = Array.isArray(challan.lines) ? challan.lines : [];
  const getLineHsn = (line: typeof lines[0]) =>
    line.hsnCode || stockMap.get(line.itemId)?.hsnCode || '—';
  const { subtotal: subtotalPaise, gst: totalGstPaise, roundOff: roundOffPaise, total: grandTotalPaise } = getChallanTotals(challan);

  const titleType =
    challan.type === 'sales'
      ? 'SALES CHALLAN'
      : challan.type === 'purchase'
      ? 'PURCHASE VOUCHER'
      : 'DELIVERY CHALLAN';

  const safeFileName = formatSafeFileName(`${challan.number}-${challan.date}`, 'Challan');

  // Print via Android Native PrintManager or browser window.print()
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

  // Generate & download clean A4 PDF file directly to device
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
      console.error('PDF export failed:', err);
      showToast({ message: 'PDF export failed, opening system print...', variant: 'neutral' });
      try { triggerNativePrint(safeFileName); } catch {}
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  // Share PDF via Native Share Sheet (WhatsApp, Drive, Email, etc.)
  const handleSharePdf = async () => {
    if (!printRef.current || isGeneratingPdf) return;
    setIsGeneratingPdf(true);
    try {
      await shareElementAsPdf(
        printRef.current,
        safeFileName,
        `Delivery Challan - ${challan.number}`,
        `Delivery Challan ${challan.number} from ${company?.name || 'Manohar Traders'}`
      );
    } catch (err: any) {
      console.error('PDF share failed:', err);
      showToast({ message: err?.message || 'Unable to share PDF', variant: 'danger' });
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg print:min-h-0 print:bg-white block print:block py-6 px-4 print:p-0">
      {/* Top Action Toolbar (Hidden in print) */}
      <div className="w-full max-w-4xl mx-auto flex items-center justify-between mb-4 no-print flex-wrap gap-2">
        <Button
          variant="tinted"
          size="small"
          onClick={() => navigate(`/challans/${challan.id}`)}
          className="flex items-center gap-1.5"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Challan</span>
        </Button>

        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-footnote text-label-2 hidden sm:inline">
            A4 Portrait · {challan.number}
          </span>

          <Button
            variant="tinted"
            size="small"
            disabled={isGeneratingPdf}
            onClick={handleSharePdf}
            className="flex items-center gap-1.5 text-[#1B5E20] border-[#C5E1A5] bg-[#E8F5E9] hover:bg-[#C8E6C9]"
          >
            {isGeneratingPdf ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Share2 className="w-4 h-4" />
            )}
            <span>Share PDF</span>
          </Button>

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
        id="challan-print-sheet"
        className="w-full min-w-[640px] sm:min-w-0 bg-white text-black p-6 sm:p-8 rounded-2xl shadow-sm border border-separator/60 print:min-w-0 print:shadow-none print:border-none print:rounded-none print:p-0 print:m-0 text-[13px] leading-tight font-sans"
      >
        {/* Document Header */}
        <div className="border border-black block print:block">
          {/* Company Banner */}
          <div className="p-4 border-b border-black text-center flex flex-col items-center">
            <span className="text-[11px] font-bold tracking-wider uppercase text-gray-600 mb-0.5">
              Issued under Rule 55 of CGST Rules, 2017
            </span>
            <h1 className="text-2xl font-black uppercase tracking-tight">
              {company?.name || 'DELIVERY CHALLAN'}
            </h1>
            <p className="text-xs text-gray-700 mt-0.5">
              {company?.address ||
                (company?.tallyName && company.tallyName !== company.name
                  ? company.tallyName
                  : 'Material & Goods Dispatch')}
            </p>
            <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 mt-1 text-xs font-semibold text-center">
              {company?.gstin && <span>GSTIN: {company.gstin}</span>}
              {company?.phone && <span>• Ph: {company.phone}</span>}
              {company?.financialYear && <span>• FY {company.financialYear}</span>}
            </div>
          </div>

          {/* Title Bar */}
          <div className="bg-gray-100 py-1.5 px-3 border-b border-black text-center font-bold tracking-wider text-sm uppercase">
            {titleType}
          </div>

          {/* Meta Grid */}
          <div className="grid grid-cols-2 divide-x divide-black border-b border-black">
            {/* Left: Consignee / Buyer */}
            <div className="p-3 flex flex-col gap-1">
              <span className="text-[11px] font-bold uppercase text-gray-500">
                Consignee / Dispatched To:
              </span>
              <span className="font-bold text-sm">{party?.name ?? '—'}</span>
              <span className="text-xs">{party?.city ?? '—'}</span>
              <span className="text-xs">Phone: {party?.phones?.[0] ?? '—'}</span>
              <span className="text-xs font-mono font-semibold">
                GSTIN: {party?.gstin ?? 'Unregistered'}
              </span>
            </div>

            {/* Right: Challan & Transport Details */}
            <div className="p-3 flex flex-col gap-1 divide-y divide-gray-200">
              <div className="grid grid-cols-2 pb-1">
                <span className="text-gray-600">Challan No:</span>
                <span className="font-bold text-right font-mono">{challan.number}</span>
              </div>
              <div className="grid grid-cols-2 py-1">
                <span className="text-gray-600">Date:</span>
                <span className="font-bold text-right">{challan.date}</span>
              </div>
              <div className="grid grid-cols-2 py-1">
                <span className="text-gray-600">Vehicle No:</span>
                <span className="font-bold text-right font-mono uppercase">
                  {challan.vehicleNo || 'Self Pick-up'}
                </span>
              </div>
              <div className="grid grid-cols-2 py-1">
                <span className="text-gray-600">Transporter:</span>
                <span className="font-semibold text-right">
                  {challan.transporter || '—'}
                </span>
              </div>
              <div className="grid grid-cols-2 pt-1">
                <span className="text-gray-600">LR / Bilty No:</span>
                <span className="font-semibold text-right font-mono">
                  {challan.lrNo || '—'}
                </span>
              </div>
            </div>
          </div>

          {/* Items Table */}
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-gray-100 border-b border-black text-xs font-bold uppercase">
                <th className="py-2 px-2.5 border-r border-black w-10 text-center">S.N.</th>
                <th className="py-2 px-3 border-r border-black">Description of Goods</th>
                <th className="py-2 px-2.5 border-r border-black w-24 text-center">HSN/SAC</th>
                <th className="py-2 px-2.5 border-r border-black w-20 text-right">Qty</th>
                <th className="py-2 px-2.5 border-r border-black w-16 text-center">Unit</th>
                <th className="py-2 px-3 border-r border-black w-24 text-right">Rate (₹)</th>
                <th className="py-2 px-3 w-28 text-right">Amount (₹)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-300">
              {lines.map((line, idx) => {
                const lineAmt = getChallanLineAmount(challan, line);
                return (
                  <tr key={idx} className="text-xs">
                    <td className="py-2.5 px-2.5 border-r border-black text-center">{idx + 1}</td>
                    <td className="py-2.5 px-3 border-r border-black font-medium">
                      <div>{line.description}</div>
                      {line.itemDescription && (
                        <div className="text-[11px] text-gray-700 mt-0.5 whitespace-pre-wrap font-normal">
                          {line.itemDescription}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-2.5 border-r border-black text-center font-mono">
                      {getLineHsn(line)}
                    </td>
                    <td className="py-2.5 px-2.5 border-r border-black text-right font-semibold">
                      {line.qty}
                    </td>
                    <td className="py-2.5 px-2.5 border-r border-black text-center uppercase">
                      {line.unit || 'pcs'}
                    </td>
                    <td className="py-2.5 px-3 border-r border-black text-right font-mono">
                      {lineAmt === undefined ? '—' : formatRate(line.rate, { symbol: false })}
                    </td>
                    <td className="py-2.5 px-3 text-right font-semibold font-mono">
                      {lineAmt === undefined ? '—' : formatINR(lineAmt, { symbol: false, showDecimals: 'auto' })}
                    </td>
                  </tr>
                );
              })}
              {/* Fill remaining empty rows to keep uniform height */}
              {Array.from({ length: Math.max(0, 4 - lines.length) }).map((_, i) => (
                <tr key={`empty-${i}`} className="text-xs h-8">
                  <td className="border-r border-black"></td>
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

          {/* Totals Section */}
          <div className="border-t border-black grid grid-cols-2 divide-x divide-black">
            {/* Left: Amount in Words & Remarks */}
            <div className="p-3 flex flex-col justify-between">
              <div>
                <span className="text-[11px] font-bold uppercase text-gray-500 block mb-1">
                  Amount in Words:
                </span>
                <span className="font-semibold text-xs italic">
                  {grandTotalPaise === undefined ? 'Unavailable' : numberToIndianWords(grandTotalPaise)}
                </span>
              </div>
              {challan.narration && (
                <div className="mt-3 text-xs text-gray-600">
                  <span className="font-semibold">Note:</span> {challan.narration}
                </div>
              )}
            </div>

            {/* Right: Financial Breakdown */}
            <div className="p-3 flex flex-col divide-y divide-gray-200">
              <div className="flex justify-between py-1">
                <span className="text-gray-600">Subtotal:</span>
                <span className="font-mono font-semibold">
                  {subtotalPaise === undefined ? 'Unavailable' : formatINR(subtotalPaise, { showDecimals: 'auto' })}
                </span>
              </div>
              {totalGstPaise > 0 && (
                <div className="flex justify-between py-1">
                  <span className="text-gray-600">GST:</span>
                  <span className="font-mono font-semibold">
                    {formatINR(totalGstPaise, { showDecimals: 'auto' })}
                  </span>
                </div>
              )}
              {roundOffPaise !== 0 && (
                <div className="flex justify-between py-1">
                  <span className="text-gray-600">Round Off:</span>
                  <span className="font-mono font-semibold">
                    {roundOffPaise > 0
                      ? `(+) ${formatINR(roundOffPaise, { showDecimals: true })}`
                      : `(-) ${formatINR(Math.abs(roundOffPaise), { showDecimals: true })}`}
                  </span>
                </div>
              )}
              <div className="flex justify-between pt-1.5 font-bold text-sm">
                <span>Grand Total:</span>
                <span className="font-mono">{grandTotalPaise === undefined ? 'Unavailable' : formatINR(grandTotalPaise, { showDecimals: 'auto' })}</span>
              </div>
            </div>
          </div>

          {/* Terms & Signatures */}
          <div className="border-t border-black grid grid-cols-2 divide-x divide-black p-3 text-xs">
            <div className="flex flex-col gap-1 pr-2">
              <span className="font-bold uppercase text-[11px] text-gray-600">
                Terms & Conditions:
              </span>
              <p>1. Goods received in sound condition and complete count.</p>
              <p>2. Subject to local jurisdiction only.</p>
              <p>3. This is a computer generated challan.</p>
            </div>

            <div className="flex flex-col justify-between pl-2 min-h-[90px]">
              <div className="text-right font-bold uppercase">
                For {company?.name || 'MANOHAR TRADERS'}
              </div>
              <div className="flex justify-between items-end text-[11px] text-gray-500 pt-8">
                <span>Receiver's Signature</span>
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
