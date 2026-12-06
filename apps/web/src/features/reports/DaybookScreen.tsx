import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Search, X } from 'lucide-react';
import { formatINR, formatRate } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { Sheet } from '../../components/ui/Sheet.js';

export const DaybookScreen: React.FC = () => {
  const { currentCompanyId } = useAppStore();
  return <CompanyDaybook key={currentCompanyId} companyId={currentCompanyId} />;
};

const CompanyDaybook: React.FC<{ companyId: string }> = ({ companyId: currentCompanyId }) => {

  const [search, setSearch] = useState('');
  const [selectedType, setSelectedType] = useState('all');
  const [selectedDate, setSelectedDate] = useState('');
  const [selectedVoucherId, setSelectedVoucherId] = useState<string | null>(null);

  const { data: daybook, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['daybook', currentCompanyId, selectedDate, selectedType, search],
    queryFn: () =>
      api.reports?.daybook
        ? api.reports.daybook({
            companyId: currentCompanyId,
            date: selectedDate || undefined,
            voucherType: selectedType !== 'all' ? selectedType : undefined,
            q: search.trim() || undefined,
          })
        : null,
  });

  const { data: voucherDetail, isLoading: isLoadingDetail, isError: isDetailError } = useQuery({
    queryKey: ['daybook-detail', selectedVoucherId],
    queryFn: () => (selectedVoucherId && api.reports?.daybookDetail ? api.reports.daybookDetail(selectedVoucherId) : null),
    enabled: Boolean(selectedVoucherId),
  });

  const voucherTypes = ['Sales', 'Purchase', 'Payment', 'Receipt', 'Journal', 'Contra', 'Credit Note', 'Debit Note', 'Delivery Note', 'Receipt Note'];
  const filterClass = 'h-11 min-w-0 w-full rounded-xl border border-separator/50 bg-surface px-3 text-base text-label focus:outline-none focus:ring-2 focus:ring-accent/40';

  return (
    <LargeTitleScreen title="Daybook" showBack contentClassName="min-w-0 max-w-4xl"
      headerAction={
        <button type="button" aria-label="Refresh Daybook" onClick={() => refetch()} disabled={isRefetching}
          className="grid h-9 w-9 place-items-center rounded-full border border-separator/40 bg-surface text-label-2">
          <RefreshCw className={`h-4 w-4 ${isRefetching ? 'animate-spin' : ''}`} />
        </button>
      }
    >
      <div className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <label className="col-span-2 grid min-w-0 gap-1 md:col-span-1">
          <span className="text-footnote font-semibold text-label-2">Search</span>
          <span className="relative min-w-0">
            <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-label-3" />
            <input type="search" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Party, voucher number or narration" className={`${filterClass} pl-9`} />
          </span>
        </label>
        <label className="grid min-w-0 gap-1">
          <span className="text-footnote font-semibold text-label-2">Voucher date</span>
          <input type="date" value={selectedDate} onChange={e => setSelectedDate(e.target.value)}
            className={`${filterClass} appearance-none px-2`} />
        </label>
        <label className="grid min-w-0 gap-1">
          <span className="text-footnote font-semibold text-label-2">Voucher type</span>
          <select value={selectedType} onChange={e => setSelectedType(e.target.value)} className={filterClass}>
            <option value="all">All types</option>
            {voucherTypes.map(type => <option key={type}>{type}</option>)}
          </select>
        </label>
        {(search || selectedDate || selectedType !== 'all') && (
          <button type="button" className="col-span-full inline-flex w-fit items-center gap-1 text-footnote font-semibold text-accent"
            onClick={() => { setSearch(''); setSelectedDate(''); setSelectedType('all'); }}>
            <X className="h-3.5 w-3.5" /> Clear filters
          </button>
        )}
      </div>

      {/* Voucher Transactions List */}
      {isLoading ? (
        <div className="p-12 text-center text-label-2 text-subhead animate-pulse">
          Loading Daybook transactions...
        </div>
      ) : isError ? (
        <div role="alert" className="p-6 rounded-ios-card border border-separator/40 text-danger">Could not load Daybook. Use Refresh to try again.</div>
      ) : !daybook?.vouchers || daybook.vouchers.length === 0 ? (
        <div className="p-12 text-center bg-surface rounded-ios-card border border-separator/40 text-label-3">
          No vouchers found for the selected criteria.
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {daybook.vouchers.map((v: any) => (
            <button
              key={v.id}
              type="button"
              onClick={() => setSelectedVoucherId(v.id)}
              className="w-full bg-surface rounded-ios-card p-3 sm:p-4 border border-separator/40 shadow-sm hover:border-accent/40 transition-all text-left grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2"
            >
              <div className="flex flex-col gap-1 min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wider bg-fill text-label-2">
                    {v.voucherType}
                  </span>
                  <span className="min-w-0 break-all text-footnote text-label-3">
                    #{v.voucherNumber}
                  </span>
                  <span className="text-footnote text-label-3 whitespace-nowrap">
                    {v.date}
                  </span>
                </div>
                <div className="font-semibold text-label text-subhead break-words">
                  {v.partyName || 'Ledger Transaction'}
                </div>
                {v.narration && (
                  <div className="text-caption text-label-3 truncate">
                    {v.narration}
                  </div>
                )}
              </div>

              <div className="flex flex-col items-end shrink-0">
                <span className="text-subhead font-bold text-label tabular-nums">
                  {formatINR(v.amount || 0)}
                </span>
                {v.itemCount > 0 && (
                  <span className="text-[11px] text-label-3 mt-0.5">
                    {v.itemCount} items
                  </span>
                )}
              </div>
            </button>
          ))}
        </div>
      )}

      <Sheet
        open={Boolean(selectedVoucherId)}
        onOpenChange={open => { if (!open) setSelectedVoucherId(null); }}
        title={voucherDetail?.voucherType || 'Voucher'}
        description="Voucher details"
      >
            <div className="min-w-0 max-h-[65dvh] overflow-y-auto flex flex-col gap-4 text-footnote">
              {isDetailError ? (
                <div role="alert" className="p-6 text-danger">Could not load this voucher.</div>
              ) : isLoadingDetail || !voucherDetail ? (
                <div className="p-8 text-center text-label-3 animate-pulse">Loading voucher detail...</div>
              ) : (
                <>
                  <div className="flex justify-between gap-3 py-1 border-b border-separator/20">
                    <span className="shrink-0 text-label-3">Voucher number</span>
                    <span className="min-w-0 break-all text-right font-medium text-label">{voucherDetail.voucherNumber}</span>
                  </div>
                  <div className="flex justify-between gap-3 py-1 border-b border-separator/20">
                    <span className="text-label-3">Date:</span>
                    <span className="font-mono font-medium text-label">{voucherDetail.date}</span>
                  </div>
                  <div className="flex justify-between gap-3 py-1 border-b border-separator/20">
                    <span className="text-label-3">Party:</span>
                    <span className="min-w-0 break-words text-right font-semibold text-label">{voucherDetail.partyName || '—'}</span>
                  </div>
                  <div className="flex justify-between gap-3 py-1 border-b border-separator/20">
                    <span className="text-label-3">Amount:</span>
                    <span className="font-mono font-bold text-label text-subhead">{formatINR(voucherDetail.amount || 0)}</span>
                  </div>

                  {voucherDetail.narration && (
                    <div className="p-3 break-words bg-fill/40 rounded-xl text-caption text-label-2">
                      <span className="font-semibold text-label-3 block mb-0.5">Narration:</span>
                      {voucherDetail.narration}
                    </div>
                  )}

                  {/* Inventory Line Items */}
                  {voucherDetail.inventoryEntries?.length > 0 && (
                    <div className="mt-2">
                      <span className="font-semibold text-label-2 block mb-2 text-caption uppercase tracking-wider">
                        Inventory Items
                      </span>
                      <div className="flex flex-col divide-y divide-separator/20 bg-fill/20 rounded-xl p-3">
                        {voucherDetail.inventoryEntries.map((item: any, i: number) => (
                          <div key={i} className="py-2 flex justify-between gap-3 items-center text-caption">
                            <div>
                              <span className="font-medium text-label block break-all">{item.item}</span>
                              <span className="text-label-3 font-mono">{item.qty} {item.unit || 'pcs'} @ {formatRate(item.rate || 0)}</span>
                            </div>
                            <span className="font-mono font-semibold text-label">{formatINR(item.amount || 0)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Ledger Breakdown */}
                  {voucherDetail.ledgerEntries?.length > 0 && (
                    <div className="mt-2">
                      <span className="font-semibold text-label-2 block mb-2 text-caption uppercase tracking-wider">
                        Ledger Accounting Allocations
                      </span>
                      <div className="flex flex-col divide-y divide-separator/20 bg-fill/20 rounded-xl p-3">
                        {voucherDetail.ledgerEntries.map((led: any, i: number) => (
                          <div key={i} className="py-2 flex justify-between gap-3 items-center text-caption">
                            <span className="min-w-0 break-all font-medium text-label">{led.ledger}</span>
                            <span className={`font-mono font-semibold ${led.isDebit ? 'text-label' : 'text-emerald-600 dark:text-emerald-400'}`}>
                              {formatINR(led.amount)} {led.isDebit ? 'Dr' : 'Cr'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
      </Sheet>
    </LargeTitleScreen>
  );
};
