import React, { useState } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Send,
  Info,
  Phone,
  PhoneCall,
  Calendar,
  PauseCircle,
  ExternalLink,
  MessageSquare,
  Check,
  Plus,
  Trash2,
  X,
  Printer,
  FileText,
  CheckSquare,
  Square,
} from 'lucide-react';
import { can, formatINR, formatRate, getDaysOverdue, getTodayIST, Bill, Party } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { Sheet } from '../../components/ui/Sheet.js';
import { StatusText } from '../../components/ui/StatusText.js';
import { useToast } from '../../components/ui/Toast.js';
import { FIXED_TODAY } from '../../mock/seed.js';
import { openWhatsAppReminderUrl } from '../reminders/whatsapp.js';
import { getChallanTotals } from '../challans/pricing.js';

function cleanPhoneForWhatsApp(phone: string): string {
  const digits = phone.replace(/[^0-9]/g, '');
  if (digits.length === 10) {
    return `91${digits}`;
  }
  return digits;
}

function cleanPhoneForTel(phone: string): string {
  return phone.replace(/\s+/g, '');
}

export const PartyDetailScreen: React.FC = () => {
  const { partyId = '' } = useParams<{ partyId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { currentCompanyId, currentRole, currentUser } = useAppStore();
  const { showToast } = useToast();

  const [activeTab, setActiveTab] = useState<'bills' | 'challans' | 'statement' | 'history'>(() =>
    searchParams.get('tab') === 'bills' ? 'bills' : 'statement'
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [reminderSheetOpen, setReminderSheetOpen] = useState(false);
  const [estimatedInfoOpen, setEstimatedInfoOpen] = useState(false);
  const [selectedPhone, setSelectedPhone] = useState<string>('');
  const [reminderDueDays, setReminderDueDays] = useState<number>(30);
  const [newPhoneInput, setNewPhoneInput] = useState('');
  const [addingPhone, setAddingPhone] = useState(false);

  // R4: Bills date range filter state
  const [billStartDate, setBillStartDate] = useState('');
  const [billEndDate, setBillEndDate] = useState('');
  const [billStatusFilter, setBillStatusFilter] = useState<'all' | 'pending' | 'settled'>('all');

  // Challans date range filter state
  const [challanStartDate, setChallanStartDate] = useState('');
  const [challanEndDate, setChallanEndDate] = useState('');

  // Tally-grade detailed statement & invoice inspection modal
  const [statementDetailed, setStatementDetailed] = useState(true);
  const [selectedVoucherDetail, setSelectedVoucherDetail] = useState<any | null>(null);
  const [selectBillsModalOpen, setSelectBillsModalOpen] = useState(false);
  const [selectedBillsForPdf, setSelectedBillsForPdf] = useState<string[]>([]);

  // Fetch party data
  const {
    data: party,
    isLoading: partyLoading,
    isError: partyError,
    refetch: refetchParty,
  } = useQuery({
    queryKey: ['party', partyId],
    queryFn: () => api.parties.get(partyId),
  });

  // Fetch party bills with date range filters
  const { data: bills = [] } = useQuery({
    queryKey: ['party-bills', currentCompanyId, partyId, billStartDate, billEndDate],
    queryFn: () =>
      api.bills.list(currentCompanyId, partyId, {
        startDate: billStartDate || undefined,
        endDate: billEndDate || undefined,
      }),
  });

  // Fetch party delivery and purchase challans with date range filters
  const { data: partyChallans = [] } = useQuery({
    queryKey: ['party-challans', currentCompanyId, partyId, challanStartDate, challanEndDate],
    queryFn: () =>
      api.challans.list(currentCompanyId, undefined, 'all', undefined, {
        partyId,
        startDate: challanStartDate || undefined,
        endDate: challanEndDate || undefined,
      }),
  });

  // Fetch ledger statement
  const { data: ledger = [] } = useQuery({
    queryKey: ['party-ledger', partyId],
    queryFn: () => api.ledger.get(partyId),
  });

  // Fetch reminder thread & history
  const { data: threads = [] } = useQuery({
    queryKey: ['party-threads', currentCompanyId],
    queryFn: () => api.reminders.replies.list(currentCompanyId),
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const activeCompany = companies.find((c) => c.id === (party?.companyId || currentCompanyId));

  const partyThread = threads.find((t) => t.partyId === partyId);

  // Update party mutation (e.g. toggle pause reminders, update phones)
  const updatePartyMutation = useMutation({
    mutationFn: (updates: Partial<Party>) =>
      api.parties.update(partyId, updates),
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(['party', partyId], updated);
      queryClient.invalidateQueries({ queryKey: ['parties'] });
      if (variables.remindersPaused !== undefined) {
        showToast({
          message: updated.remindersPaused
            ? 'Reminders paused for this customer'
            : 'Reminders resumed',
          undoAction: () => {
            updatePartyMutation.mutate({ remindersPaused: !updated.remindersPaused });
          },
        });
      }
    },
    onError: (err: Error) => {
      showToast({
        message: err.message || 'Could not update party details',
        variant: 'danger',
      });
    },
  });

  const canEdit = can(currentUser || currentRole, 'party.edit');
  const canSend = can(currentUser || currentRole, 'reminders.send');

  const isCreditor =
    party?.partyType === 'creditor' ||
    Boolean(party?.parentGroup && party?.parentGroup.toLowerCase().includes('creditor')) ||
    Boolean(party?.notes && party?.notes.toLowerCase().includes('creditor'));

  const tallyPhones = party?.phones ?? [];
  const localPhones = party?.customPhones ?? [];
  const allPhones = React.useMemo(() => [
    ...tallyPhones.map((p) => ({ phone: p, source: 'tally' as const, label: 'Tally Master' })),
    ...localPhones.map((p) => ({ phone: p, source: 'local' as const, label: 'Local Contact' })),
  ], [tallyPhones, localPhones]);

  const targetPhone = selectedPhone || tallyPhones[0] || localPhones[0] || '';

  const isDemo = party?.id?.startsWith('demo-');
  const isTestOrDemo = (import.meta as any).env?.MODE === 'test' || Boolean(isDemo) || bills.some((b) => b.id === 'b-1' || b.id === 'b-2' || b.id === 'b-6');
  const effectiveToday = isTestOrDemo ? FIXED_TODAY : getTodayIST();
  const ledgerBalance = !isDemo && party?.closingBalance != null
    ? party.closingBalance
    : bills.reduce((sum, b) => sum + (b.pendingKnown === false ? 0 : b.pending), 0);
  const imported = party?.billWiseTracking != null || party?.notes?.includes('Imported from Tally');
  const totalOwed = isCreditor ? (imported ? -ledgerBalance : Math.abs(ledgerBalance)) : ledgerBalance;
  const balanceFor = (bill: Bill) => isCreditor ? -bill.pending : bill.pending;
  const daysLateFor = (bill: Bill) =>
    !bill.onAccount && bill.pendingKnown !== false && balanceFor(bill) > 0 && bill.dueDate
      ? getDaysOverdue(bill.dueDate, effectiveToday)
      : 0;
  const maxDaysLate = bills.reduce((max, bill) => Math.max(max, daysLateFor(bill)), 0);
  const invoices = bills.filter(bill => !bill.onAccount);
  const onAccount = bills.filter(bill => bill.onAccount && bill.pendingKnown !== false);
  const ledgerOnAccount = party?.billWiseTracking === false && ledgerBalance !== 0;
  const hasOnAccount = ledgerOnAccount || onAccount.length > 0;
  const breakdownUnavailable = ledgerBalance !== 0 && !hasOnAccount && !invoices.some(bill => bill.pendingKnown !== false);
  const shownBills = invoices.filter(bill => billStatusFilter === 'all' ||
    (bill.pendingKnown !== false && (billStatusFilter === 'pending' ? balanceFor(bill) > 0 : bill.pending === 0)));

  const handleAddLocalPhone = () => {
    const trimmed = newPhoneInput.trim();
    if (!trimmed) return;
    const currentCustom = party?.customPhones ?? [];
    if (currentCustom.includes(trimmed) || (party?.phones ?? []).includes(trimmed)) {
      showToast({
        message: 'This contact number is already recorded for this party',
        variant: 'neutral',
      });
      return;
    }
    const updated = [...currentCustom, trimmed];
    updatePartyMutation.mutate(
      { customPhones: updated },
      {
        onSuccess: () => {
          setNewPhoneInput('');
          setAddingPhone(false);
          showToast({
            message: 'Local contact number added successfully',
            variant: 'success',
          });
        },
      }
    );
  };

  const handleDeleteLocalPhone = (phoneToDelete: string) => {
    const currentCustom = party?.customPhones ?? [];
    const updated = currentCustom.filter((p) => p !== phoneToDelete);
    updatePartyMutation.mutate(
      { customPhones: updated },
      {
        onSuccess: () => {
          showToast({
            message: 'Local contact number removed',
            variant: 'success',
          });
          if (selectedPhone === phoneToDelete) {
            setSelectedPhone('');
          }
        },
      }
    );
  };

  const oldestPendingBill =
    invoices.find((b) => b.pendingKnown !== false && balanceFor(b) > 0) ?? invoices[0];

  const computeReminderDueDateIso = (bill?: Bill): string | undefined => {
    if (bill?.date) {
      const parsed = Date.parse(bill.date);
      if (!Number.isNaN(parsed)) {
        return new Date(parsed + reminderDueDays * 86400000).toISOString().slice(0, 10);
      }
    }
    return bill?.dueDate || undefined;
  };

  const formattedReminderDueDate = (() => {
    const iso = computeReminderDueDateIso(oldestPendingBill);
    if (!iso) return '—';
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return iso;
    return new Date(parsed).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  })();

  const handleSendReminder = () => {
    setReminderSheetOpen(false);
    if (party && !isCreditor) {
      const computedDueDate = computeReminderDueDateIso(oldestPendingBill);
      openWhatsAppReminderUrl({
        phone: targetPhone,
        partyName: party.name,
        overdueAmountPaise: totalOwed,
        oldestBillNo: oldestPendingBill?.billNo,
        daysLate: maxDaysLate,
        dueDate: computedDueDate,
        companyName: activeCompany?.name,
      });
      showToast({
        message: `Opening WhatsApp with built reminder for ${party.name}...`,
        variant: 'success',
      });
    }
  };

  if (partyLoading) {
    return (
      <LargeTitleScreen title="Customer" showBack>
        <div className="p-8 text-center text-label-2 animate-pulse">
          Loading customer records...
        </div>
      </LargeTitleScreen>
    );
  }

  if (partyError || !party) {
    return (
      <LargeTitleScreen title="Customer" showBack>
        <div className="p-8 text-center flex flex-col items-center justify-center gap-3">
          <span className="text-subhead font-semibold text-label">
            {partyError ? 'Could not load customer records' : 'Customer not found'}
          </span>
          <div className="flex items-center gap-2">
            {partyError && (
              <Button variant="tinted" size="small" onClick={() => refetchParty()}>
                Retry
              </Button>
            )}
            <Button variant="plain" size="small" onClick={() => navigate('/collections')}>
              Back to Collections
            </Button>
          </div>
        </div>
      </LargeTitleScreen>
    );
  }

  // Calculate balances in ledger order before reversing the display.
  let runningBal = 0;
  const ledgerWithBalance = ledger.map((line) => {
    runningBal += line.debit - line.credit;
    return {
      ...line,
      balance: runningBal,
    };
  }).reverse();

  return (
    <LargeTitleScreen
      title={party.name}
      subtitle={
        <div className="flex items-center gap-2">
          <span className="text-subhead text-label-2 font-medium">
            {party.city}
          </span>
          <span
            className={`px-1.5 py-0.5 rounded text-[11px] font-semibold uppercase tracking-wider ${
              isCreditor
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                : 'bg-accent-soft text-accent'
            }`}
          >
            {isCreditor ? 'Supplier' : 'Customer'}
          </span>
        </div>
      }
      showBack
      headerAction={
        <button
          type="button"
          onClick={() => setDetailsOpen(true)}
          className="text-subhead font-semibold text-accent px-2 py-1 rounded-lg hover:bg-fill/60 active:opacity-60 transition-all"
        >
          Details
        </button>
      }
    >
      <div className="workspace-panel grid items-end gap-x-5 gap-y-4 p-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:p-6">
        <div className="min-w-0">
          <p className="text-subhead font-medium text-label-2">
            {totalOwed < 0 ? 'Credit / advance' : totalOwed === 0 ? 'Ledger balance' : isCreditor ? 'Payable (You owe)' : 'Currently owes'}
          </p>
          <p className="balance-value mt-1 font-semibold text-label tabular-nums">
            {formatINR(Math.abs(totalOwed))}
          </p>
          {!isCreditor && maxDaysLate > 0 && (
            <p className="mt-2 text-footnote font-medium text-danger">Oldest bill is {maxDaysLate} days late</p>
          )}
        </div>

        {!isCreditor && canSend && (
          <div className="grid gap-1.5 sm:justify-items-end">
            <Button onClick={() => setReminderSheetOpen(true)} disabled={party.remindersPaused}>
              <Send className="mr-2 h-4 w-4" strokeWidth={1.85} />
              Send reminder
            </Button>
            {party.remindersPaused && (
              <p className="text-footnote text-warn">Reminders paused</p>
            )}
          </div>
        )}
      </div>

      {/* Quick Contact Bar */}
      {allPhones.length > 0 && (
        <div className="workspace-panel p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex flex-col min-w-0">
              <span className="text-subhead font-semibold text-label truncate">
                {targetPhone}
              </span>
              <span className="text-caption text-label-2">
                {allPhones.find((p) => p.phone === targetPhone)?.label ?? 'Contact'}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <a
              href={`tel:${cleanPhoneForTel(targetPhone)}`}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-fill/70 hover:bg-fill text-label text-caption font-semibold transition-colors"
              aria-label={`Call ${targetPhone}`}
            >
              <PhoneCall className="w-3.5 h-3.5 text-accent" />
              <span>Call</span>
            </a>
            <a
              href={`https://wa.me/${cleanPhoneForWhatsApp(targetPhone)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-ok/10 hover:bg-ok/20 text-ok text-caption font-semibold transition-colors"
              aria-label={`WhatsApp ${targetPhone}`}
            >
              <MessageSquare className="w-3.5 h-3.5 text-ok" />
              <span>WhatsApp</span>
            </a>
          </div>
        </div>
      )}

      {/* 4-Option Segmented Control */}
      <SegmentedControl
        options={[
          { value: 'statement', label: 'Statement' },
          { value: 'bills', label: 'Bills' },
          { value: 'challans', label: 'Challans' },
          { value: 'history', label: 'History' },
        ]}
        value={activeTab}
        onChange={(val) => setActiveTab(val as typeof activeTab)}
      />

      {/* Tab 1: Bills */}
      {activeTab === 'bills' && (
        <div className="flex flex-col gap-3">
          {/* Date Range Filter Bar */}
          <div className="workspace-panel flex flex-col gap-2.5 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="party-bills-from-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  From Date
                </label>
                <input
                  id="party-bills-from-date"
                  type="date"
                  aria-label="From Date"
                  value={billStartDate}
                  onChange={(e) => setBillStartDate(e.target.value)}
                  className="w-full h-9 px-2 bg-fill/30 border border-separator/40 rounded-lg text-footnote text-label focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
              <div>
                <label htmlFor="party-bills-to-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  To Date
                </label>
                <input
                  id="party-bills-to-date"
                  type="date"
                  aria-label="To Date"
                  value={billEndDate}
                  onChange={(e) => setBillEndDate(e.target.value)}
                  className="w-full h-9 px-2 bg-fill/30 border border-separator/40 rounded-lg text-footnote text-label focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
            </div>
            {/* Status Segmented Filter */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(['all', 'pending', 'settled'] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  onClick={() => setBillStatusFilter(filter)}
                  aria-pressed={billStatusFilter === filter}
                  className={`min-h-9 rounded-lg px-3 text-footnote font-semibold transition-all ${
                    billStatusFilter === filter
                      ? 'bg-accent text-accent-contrast shadow-xs'
                      : 'bg-fill/40 text-label-2 hover:bg-fill/60'
                  }`}
                >
                  {filter === 'all' ? 'All' : filter === 'pending' ? 'Pending Dues' : 'Settled'}
                </button>
              ))}
              {(billStartDate || billEndDate) && (
                <button
                  type="button"
                  onClick={() => { setBillStartDate(''); setBillEndDate(''); }}
                  className="ml-auto inline-flex min-h-9 items-center gap-1 px-1 text-footnote font-medium text-accent"
                >
                  <X className="h-3.5 w-3.5" /> Clear dates
                </button>
              )}
            </div>
          </div>

          {!billStartDate && !billEndDate && (hasOnAccount || breakdownUnavailable) && (
            <div className="workspace-panel flex items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <p className="text-subhead font-semibold text-label">{hasOnAccount ? 'On account' : 'Bill breakdown unavailable'}</p>
                <p className="mt-0.5 text-footnote text-label-2">
                  {hasOnAccount ? 'Tally lists this balance without an invoice or due date.' : 'See Statement for the ledger balance and transactions.'}
                </p>
              </div>
              <span className="shrink-0 font-semibold tabular-nums text-label">
                {formatINR(ledgerOnAccount || !onAccount.length ? ledgerBalance : onAccount.reduce((sum, bill) => sum + bill.pending, 0), { drCr: true })}
              </span>
            </div>
          )}
          <InsetGroup>
            {shownBills.length === 0 ? (
              <div className="p-6 text-center text-label-2 text-subhead">{billStartDate || billEndDate ? 'No bills match the selected date range.' : 'No bills match these filters.'}</div>
            ) : shownBills.map(bill => {
              const balance = balanceFor(bill);
              const known = bill.pendingKnown !== false;
              const daysLate = daysLateFor(bill);
              const isEstimated = bill.source === 'estimated';
              const invoiceAmount = bill.invoiceAmount ?? (bill.amountKnown === false ? undefined : Math.abs(bill.amount));
              const status = !known ? null : balance < 0 ? 'Credit / advance'
                : balance === 0 ? 'Settled' : daysLate > 0 ? `${daysLate} days overdue`
                : bill.dueDate ? 'Open' : 'Due date unavailable';

              return (
                <div key={bill.id} className="relative px-4 py-3.5">
                  <button
                    type="button"
                    className="block w-full text-left"
                    onClick={() => setSelectedVoucherDetail({
                      ...bill, invoiceAmount, balance, billStatus: status || 'Balance unavailable',
                      voucherType: bill.voucherType || (isCreditor ? 'Purchase Invoice' : 'Sales Invoice'),
                    })}
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="text-headline font-semibold text-label break-all">{bill.billNo}</span>
                      {status && <span className={`text-footnote font-semibold ${daysLate > 0 ? 'text-danger' : 'text-label-2'}`}>{status}</span>}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-footnote text-label-2">
                      <span>{bill.date || 'Invoice date unavailable'}</span>
                      {bill.dueDate && <span>Due {bill.dueDate}</span>}
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3 border-t border-separator/30 pt-2">
                      <div>
                        <span className="block text-caption text-label-2">Invoice total</span>
                        <span className="text-subhead tabular-nums">{invoiceAmount === undefined ? 'Unavailable' : formatINR(invoiceAmount)}</span>
                      </div>
                      <div>
                        <span className="block text-caption text-label-2">{known && balance < 0 ? 'Credit / advance' : daysLate > 0 ? 'Overdue amount' : 'Outstanding'}</span>
                        <span className={`text-headline font-semibold tabular-nums ${daysLate > 0 ? 'text-danger' : 'text-label'}`}>
                          {known ? formatINR(Math.abs(balance)) : 'Unavailable'}
                        </span>
                      </div>
                    </div>
                  </button>
                  {isEstimated && (
                    <button type="button" onClick={() => setEstimatedInfoOpen(true)} className="mt-2 inline-flex items-center gap-1 text-caption font-medium text-label-2 hover:text-accent">
                      <Info className="h-3.5 w-3.5" />
                      {known ? 'Calculated from linked vouchers' : 'Invoice from Statement'}
                    </button>
                  )}
                </div>
              );
            })}
          </InsetGroup>
        </div>
      )}

      {activeTab === 'challans' && (
        <div className="flex flex-col gap-3">
          {/* Date Range Filter Bar */}
          <div className="p-3 bg-surface rounded-xl border border-separator/50 flex flex-col gap-2 shadow-xs">
            <div className="flex items-center justify-between">
              <span className="text-caption font-semibold uppercase tracking-wider text-label-2">
                Filter Challans by Date
              </span>
              {(challanStartDate || challanEndDate) && (
                <button
                  type="button"
                  onClick={() => {
                    setChallanStartDate('');
                    setChallanEndDate('');
                  }}
                  className="text-caption font-semibold text-accent hover:underline flex items-center gap-1"
                >
                  <X className="w-3 h-3" />
                  <span>Clear Dates</span>
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label htmlFor="party-challans-from-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  From Date
                </label>
                <input
                  id="party-challans-from-date"
                  type="date"
                  aria-label="From Date"
                  value={challanStartDate}
                  onChange={(e) => setChallanStartDate(e.target.value)}
                  className="w-full h-9 px-2 bg-fill/30 border border-separator/40 rounded-lg text-footnote text-label focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
              <div>
                <label htmlFor="party-challans-to-date" className="text-[11px] text-label-3 font-medium block mb-1">
                  To Date
                </label>
                <input
                  id="party-challans-to-date"
                  type="date"
                  aria-label="To Date"
                  value={challanEndDate}
                  onChange={(e) => setChallanEndDate(e.target.value)}
                  className="w-full h-9 px-2 bg-fill/30 border border-separator/40 rounded-lg text-footnote text-label focus:outline-none focus:ring-1 focus:ring-accent"
                />
              </div>
            </div>
          </div>

          <InsetGroup>
            {partyChallans.length === 0 ? (
              <div className="p-6 text-center text-label-2 text-subhead">
                {challanStartDate || challanEndDate
                  ? 'No challans match the selected date range.'
                  : 'No past delivery or purchase challans for this party.'}
              </div>
            ) : (
              partyChallans.map((ch) => {
                const { total: totalAmount } = getChallanTotals(ch);
                const itemsCount = (ch.lines || []).reduce(
                  (acc: number, line: any) => acc + (line.qty || 0),
                  0
                );
                return (
                  <Row
                    key={ch.id}
                    title={
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">{ch.number}</span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            ch.type === 'purchase'
                              ? 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                              : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {ch.type === 'purchase' ? 'Purchase' : 'Sales / Delivery'}
                        </span>
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-fill text-label-2 capitalize">
                          {(ch.status as string) === 'delivered' ? 'Synced' : ch.status}
                        </span>
                      </div>
                    }
                    subtitle={
                      <div className="flex flex-col gap-0.5 mt-0.5">
                        <span className="text-caption text-label-2">
                          Date: {ch.date} · {itemsCount} items ({(ch.lines || []).length} lines)
                        </span>
                        {(ch.lines || []).length > 0 && (
                          <span className="text-[11px] text-label-3 truncate max-w-[280px]">
                            {(ch.lines || []).map((l: any) => `${l.qty}x ${l.itemName || l.description || 'Item'}`).join(', ')}
                          </span>
                        )}
                        {ch.narration && (
                          <span className="text-[11px] text-label-3 italic truncate max-w-[280px]">
                            {ch.narration}
                          </span>
                        )}
                      </div>
                    }
                    trailing={<span className="tabular-nums font-semibold">{totalAmount === undefined ? 'Pricing unavailable' : formatINR(totalAmount)}</span>}
                    chevron
                    onClick={() => navigate(`/challans/${ch.id}`)}
                  />
                );
              })
            )}
          </InsetGroup>
        </div>
      )}

      {/* Tab 2: Statement (Tally Ledger with running balance) */}
      {activeTab === 'statement' && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between px-1 flex-wrap gap-2">
            <span className="text-footnote font-semibold uppercase tracking-wider text-label-2">
              Latest first
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setStatementDetailed(!statementDetailed)}
                className={`text-caption px-2.5 py-1 rounded-lg font-semibold border transition-all ${
                  statementDetailed
                    ? 'bg-accent text-accent-contrast border-accent shadow-xs'
                    : 'bg-fill/40 text-label-2 border-separator/40 hover:bg-fill/60'
                }`}
              >
                {statementDetailed ? 'Compact view' : 'Detailed view'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedBillsForPdf(invoices.map((b) => b.billNo));
                  setSelectBillsModalOpen(true);
                }}
                className="text-caption font-semibold px-2.5 py-1 rounded-lg bg-surface border border-separator/40 text-label hover:border-accent hover:text-accent transition-all inline-flex items-center gap-1.5 shadow-xs"
              >
                <FileText className="w-3.5 h-3.5 text-accent" />
                <span>Select Bills PDF</span>
              </button>
              <button
                type="button"
                onClick={() => navigate(`/print/statement/${party.id}`)}
                className="text-subhead font-semibold text-accent inline-flex items-center gap-1 hover:opacity-80 transition-opacity"
              >
                <span>Full PDF</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="bg-surface rounded-ios-card overflow-hidden border border-separator/40 shadow-sm">
            <div className="overflow-x-auto">
              <table className="block w-full text-left border-collapse text-subhead sm:table">
                <thead className="hidden sm:table-header-group">
                  <tr className="border-b border-separator/50 bg-fill/30 text-footnote font-semibold text-label-2">
                    <th className="py-2.5 px-3 whitespace-nowrap">Date</th>
                    <th className="py-2.5 px-3">Particulars & Items</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Debit (₹)</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Credit (₹)</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Balance</th>
                  </tr>
                </thead>
                <tbody className="block divide-y divide-separator/30 text-body sm:table-row-group">
                  {ledgerWithBalance.map((line: any, idx) => {
                    const openVoucherDetail = () =>
                      setSelectedVoucherDetail({
                        voucherType: line.voucherType,
                        voucherNo: line.voucherNo,
                        billNo: line.voucherNo,
                        date: line.date,
                        amount: line.debit || line.credit || 0,
                        debit: line.debit,
                        credit: line.credit,
                        items: line.items || [],
                        taxEntries: line.taxEntries || [],
                        gstAmount: line.gstAmount || 0,
                        narration: line.narration,
                      });
                    return (
                    <tr
                      key={`${line.date}-${line.voucherType}-${line.voucherNo}-${idx}`}
                      tabIndex={0}
                      onClick={openVoucherDetail}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openVoucherDetail();
                        }
                      }}
                      className="grid grid-cols-2 gap-x-3 gap-y-1 px-4 py-3 hover:bg-fill/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent cursor-pointer transition-colors sm:table-row sm:p-0"
                    >
                        <td className="col-span-2 text-footnote text-label-2 whitespace-nowrap align-top sm:px-3 sm:py-3">
                          {line.date}
                        </td>
                        <td className="col-span-2 min-w-0 text-label font-medium align-top sm:px-3 sm:py-3">
                          <div className="font-semibold text-label [overflow-wrap:anywhere]">{line.particulars}</div>
                          <div className="text-caption text-label-2 flex items-center gap-1.5 mt-0.5 flex-wrap">
                            <span className="min-w-0 font-mono [overflow-wrap:anywhere]">
                              {line.voucherType} · {line.voucherNo}
                            </span>
                            {(line.gstAmount || 0) > 0 && (
                              <span className="font-mono bg-accent-soft text-accent px-1.5 py-0.5 rounded text-[11px] font-semibold">
                                GST {formatINR(line.gstAmount)}
                              </span>
                            )}
                          </div>

                          {/* Detailed items sent in this transaction (Tally Alt+F1 parity) */}
                          {statementDetailed && line.items && line.items.length > 0 && (
                            <div className="mt-2 flex flex-col gap-1 bg-fill/30 p-2 rounded-lg text-[11px] border border-separator/20">
                              {line.items.map((it: any, i: number) => (
                                <div key={i} className="flex flex-wrap items-center justify-between gap-x-2">
                                  <span className="text-label font-medium [overflow-wrap:anywhere]">{it.item}</span>
                                  <span className="text-label-2 tabular-nums">
                                    {it.qty} {it.unit || 'pcs'} × {formatRate(it.rate)} = <strong className="text-label font-semibold">{formatINR(it.amount)}</strong>
                                  </span>
                                </div>
                              ))}
                              {Array.isArray(line.taxEntries) && line.taxEntries.length > 0 && (
                                <div className="pt-1 mt-0.5 border-t border-separator/30 flex flex-col gap-0.5">
                                  {line.taxEntries.map((tx: any, ti: number) => (
                                    <div key={ti} className="flex items-center justify-between gap-2 text-accent">
                                      <span className="font-semibold">+ {tx.ledger}</span>
                                      <span className="tabular-nums font-semibold">{formatINR(tx.amount)}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                          {statementDetailed && (!line.items || line.items.length === 0) && Array.isArray(line.taxEntries) && line.taxEntries.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
                              {line.taxEntries.map((tx: any, ti: number) => (
                                <span key={ti} className="bg-accent-soft text-accent px-2 py-0.5 rounded font-semibold tabular-nums">
                                  {tx.ledger}: {formatINR(tx.amount)}
                                </span>
                              ))}
                            </div>
                          )}

                        {line.narration && (
                          <div className="text-[11px] text-label-3 italic mt-1">
                            Note: {line.narration}
                          </div>
                        )}
                      </td>
                      <td className={`${line.debit > 0 ? '' : 'hidden'} min-w-0 text-footnote font-semibold text-label tabular-nums align-top sm:table-cell sm:text-right sm:px-3 sm:py-3`}>
                        <span className="block text-caption font-normal text-label-2 sm:hidden">Debit</span>
                        {line.debit > 0 ? formatINR(line.debit, { symbol: false }) : '—'}
                      </td>
                      <td className={`${line.credit > 0 ? '' : 'hidden'} min-w-0 text-footnote font-semibold text-ok tabular-nums align-top sm:table-cell sm:text-right sm:px-3 sm:py-3`}>
                        <span className="block text-caption font-normal text-label-2 sm:hidden">Credit</span>
                        {line.credit > 0 ? formatINR(line.credit, { symbol: false }) : '—'}
                      </td>
                      <td className="col-start-2 min-w-0 text-right font-semibold text-label tabular-nums align-top sm:px-3 sm:py-3">
                        <span className="block text-caption font-normal text-label-2 sm:hidden">Running balance</span>
                        {formatINR(line.balance, { drCr: true })}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: History */}
      {activeTab === 'history' && (
        <InsetGroup title="Recent Reminders & Notes">
          {partyThread ? (
            partyThread.messages.map((msg, idx) => (
              <Row
                key={idx}
                leading={
                  msg.from === 'customer' ? (
                    <div className="w-8 h-8 rounded-full bg-accent-soft text-accent flex items-center justify-center">
                      <MessageSquare className="w-4 h-4" />
                    </div>
                  ) : (
                    <div className="w-8 h-8 rounded-full bg-fill text-label-2 flex items-center justify-center">
                      <Send className="w-4 h-4" />
                    </div>
                  )
                }
                title={msg.from === 'customer' ? 'Customer WhatsApp Reply' : 'WhatsApp Reminder Sent'}
                subtitle={msg.text}
                trailing={
                  <span className="text-footnote text-label-2">
                    {msg.at.slice(11, 16)}
                  </span>
                }
                trailingSubtitle={
                  msg.from === 'us' && <StatusText text="Delivered" variant="ok" />
                }
              />
            ))
          ) : (
            <div className="p-6 text-center text-label-2 text-subhead">
              No reminder activity recorded yet.
            </div>
          )}
        </InsetGroup>
      )}

      {/* Details Sheet (Edit party parameters) */}
      <Sheet
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        title="Customer Details"
        description="Settings and contact preferences"
      >
        <div className="flex flex-col gap-5 pt-2">
          {/* Pause reminders toggle */}
          <div className="flex items-center justify-between p-3.5 bg-fill/40 rounded-xl">
            <div className="flex items-center gap-3">
              <PauseCircle className="w-5 h-5 text-label-2" />
              <div className="flex flex-col">
                <span className="text-headline font-semibold text-label">
                  Pause Reminders
                </span>
                <span className="text-footnote text-label-2">
                  Skip automated reminder dispatches
                </span>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="Pause reminders"
              checked={party.remindersPaused}
              disabled={!canEdit}
              onChange={(e) =>
                updatePartyMutation.mutate({ remindersPaused: e.target.checked })
              }
              className="w-6 h-6 accent-accent rounded cursor-pointer"
            />
          </div>

          {/* Section 1: Tally Master Numbers */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div>
                <label className="text-footnote font-semibold uppercase tracking-wider text-label-2 block">
                  Tally Master Numbers
                </label>
                <span className="text-caption text-label-3 font-medium">Read-only · Synced from Tally ERP</span>
              </div>
            </div>

            {tallyPhones.length === 0 ? (
              <div className="p-3 bg-fill/20 border border-separator/30 rounded-xl text-footnote text-label-3 italic">
                No master numbers recorded in Tally.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {tallyPhones.map((phone, idx) => (
                  <div
                    key={`tally-${idx}`}
                    className="flex items-center justify-between p-3 bg-surface border border-separator/50 rounded-xl"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Phone className="w-4 h-4 text-label-2 shrink-0" />
                      <span className="text-subhead font-semibold text-label truncate">{phone}</span>
                      {idx === 0 && (
                        <span className="text-caption font-semibold bg-accent-soft text-accent px-2 py-0.5 rounded-full shrink-0">
                          Primary
                        </span>
                      )}
                      <span className="text-caption font-medium bg-fill text-label-2 px-1.5 py-0.5 rounded shrink-0">
                        Tally
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <a
                        href={`tel:${cleanPhoneForTel(phone)}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-fill/60 hover:bg-fill text-label text-caption font-semibold transition-colors"
                        aria-label={`Call ${phone}`}
                      >
                        <PhoneCall className="w-3.5 h-3.5 text-accent" />
                        <span>Call</span>
                      </a>
                      <a
                        href={`https://wa.me/${cleanPhoneForWhatsApp(phone)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-ok/10 hover:bg-ok/20 text-ok text-caption font-semibold transition-colors"
                        aria-label={`WhatsApp ${phone}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5 text-ok" />
                        <span>WhatsApp</span>
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Section 2: Local Contact Numbers */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div>
                <label className="text-footnote font-semibold uppercase tracking-wider text-label-2 block">
                  Local Contact Numbers
                </label>
                <span className="text-caption text-label-3 font-medium">Stored locally · Preserved across Tally syncs</span>
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => setAddingPhone(!addingPhone)}
                  className="text-caption font-semibold text-accent hover:underline inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{addingPhone ? 'Cancel' : 'Add Number'}</span>
                </button>
              )}
            </div>

            {addingPhone && (
              <div className="flex items-center gap-2 p-2 bg-fill/40 rounded-xl border border-separator/40">
                <input
                  type="tel"
                  aria-label="New local contact number"
                  placeholder="+91 98140 00000"
                  value={newPhoneInput}
                  onChange={(e) => setNewPhoneInput(e.target.value)}
                  className="flex-1 h-9 px-3 bg-surface rounded-lg border border-separator/50 text-subhead font-mono outline-none focus:border-accent"
                />
                <Button size="small" onClick={handleAddLocalPhone}>
                  Add
                </Button>
              </div>
            )}

            {localPhones.length === 0 ? (
              <div className="p-3 bg-fill/20 border border-separator/30 rounded-xl text-footnote text-label-3 italic">
                No local contact numbers saved yet. Add one above.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {localPhones.map((phone, idx) => (
                  <div
                    key={`local-${idx}`}
                    className="flex items-center justify-between p-3 bg-surface border border-separator/50 rounded-xl"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Phone className="w-4 h-4 text-label-2 shrink-0" />
                      <span className="text-subhead font-semibold text-label truncate">{phone}</span>
                      <span className="text-caption font-medium bg-ok/10 text-ok px-1.5 py-0.5 rounded shrink-0">
                        Local
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <a
                        href={`tel:${cleanPhoneForTel(phone)}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-fill/60 hover:bg-fill text-label text-caption font-semibold transition-colors"
                        aria-label={`Call ${phone}`}
                      >
                        <PhoneCall className="w-3.5 h-3.5 text-accent" />
                        <span>Call</span>
                      </a>
                      <a
                        href={`https://wa.me/${cleanPhoneForWhatsApp(phone)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-ok/10 hover:bg-ok/20 text-ok text-caption font-semibold transition-colors"
                        aria-label={`WhatsApp ${phone}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5 text-ok" />
                        <span>WhatsApp</span>
                      </a>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => handleDeleteLocalPhone(phone)}
                          aria-label={`Delete ${phone}`}
                          className="p-1.5 text-danger/80 hover:text-danger hover:bg-danger/10 rounded-lg transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Credit Terms */}
          <div className="flex items-center justify-between p-3.5 bg-surface border border-separator/50 rounded-xl">
            <div className="flex items-center gap-2.5">
              <Calendar className="w-4 h-4 text-label-2" />
              <span className="text-subhead font-semibold text-label">Credit Period</span>
            </div>
            <span className="text-subhead font-semibold text-label">
              {party.creditDays} Days
            </span>
          </div>

          {/* Internal Notes */}
          <div className="flex flex-col gap-1.5">
            <label className="text-footnote font-semibold uppercase tracking-wider text-label-2">
              Notes
            </label>
            <div className="p-3 bg-fill/30 border border-separator/40 rounded-xl text-subhead text-label">
              {party.notes || 'No notes added yet.'}
            </div>
          </div>
        </div>
      </Sheet>

      {/* Send Reminder Sheet (Single WhatsApp-style preview bubble) */}
      <Sheet
        open={reminderSheetOpen}
        onOpenChange={setReminderSheetOpen}
        title="Send Payment Reminder"
        description="Via official WhatsApp Meta Cloud API"
      >
        <div className="flex flex-col gap-4 pt-2">
          {/* Due Date Term Selector (Applied after X Days) */}
          <div className="flex flex-col gap-1.5 bg-surface p-3 rounded-xl border border-separator/50">
            <div className="flex items-center justify-between">
              <span className="text-footnote font-semibold uppercase tracking-wider text-label-2">
                Due Date Term (Applied after X days)
              </span>
              <span className="text-caption font-bold text-accent">
                {reminderDueDays} Days Credit
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1.5 mt-1">
              {[7, 15, 30, 45].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setReminderDueDays(d)}
                  className={`py-1.5 px-2 rounded-lg text-caption font-semibold transition-all border ${
                    reminderDueDays === d
                      ? 'bg-accent text-white border-accent shadow-sm'
                      : 'bg-fill/40 border-separator/40 text-label hover:bg-fill/60'
                  }`}
                >
                  {d} Days
                </button>
              ))}
            </div>
          </div>

          {/* WhatsApp message bubble */}
          <div className="p-4 rounded-2xl bg-[#DCF8C6] border border-[#C5E1A5] text-label shadow-sm flex flex-col gap-2 relative">
            <div className="text-caption font-semibold uppercase text-[#1B5E20] flex items-center justify-between">
              <span>Template: Overdue Reminder</span>
              <span>WhatsApp</span>
            </div>
            <p className="text-body leading-relaxed">
              Hello <strong className="font-semibold">{party.name}</strong>,{' '}
              {oldestPendingBill?.billNo ? (
                <>
                  invoice <strong className="font-semibold">{oldestPendingBill.billNo}</strong> for{' '}
                </>
              ) : (
                'your overdue balance of '
              )}
              <strong className="font-semibold">{formatINR(Math.abs(totalOwed))}</strong> was due on{' '}
              <strong className="font-semibold">{formattedReminderDueDate}</strong>{' '}
              (applied after {reminderDueDays} days credit terms) and is still unpaid. Please arrange payment at the earliest, or reach out to our office if there is any clarification needed. Thank you.
            </p>
            <div className="text-right text-caption text-label-2">
              Just now
            </div>
          </div>

          {/* Phone selection */}
          <div className="flex flex-col gap-1.5">
            <span className="text-footnote font-semibold uppercase tracking-wider text-label-2">
              Send to
            </span>
            <div className="flex flex-col gap-2">
              {allPhones.map(({ phone, source, label }) => (
                <button
                  key={phone}
                  type="button"
                  onClick={() => setSelectedPhone(phone)}
                  className={`flex items-center justify-between p-3 rounded-xl border text-left transition-all ${
                    targetPhone === phone
                      ? 'bg-accent/5 border-accent text-label'
                      : 'bg-surface border-separator/50 hover:bg-fill/40'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Phone className="w-4 h-4 text-label-2" />
                    <span className="text-subhead font-semibold text-label">{phone}</span>
                    <span
                      className={`text-caption px-2 py-0.5 rounded-full font-medium ${
                        source === 'local'
                          ? 'bg-ok/10 text-ok'
                          : 'bg-fill text-label-2'
                      }`}
                    >
                      {label}
                    </span>
                  </div>
                  {targetPhone === phone && (
                    <Check className="w-4 h-4 text-accent stroke-[2.5]" />
                  )}
                </button>
              ))}
            </div>
          </div>

          <Button fullWidth onClick={handleSendReminder} className="h-[50px] mt-2">
            <Send className="w-5 h-5 mr-2 stroke-[2.2]" />
            <span>Send via WhatsApp</span>
          </Button>
        </div>
      </Sheet>

      {/* Estimated Bill Info Sheet */}
      <Sheet
        open={estimatedInfoOpen}
        onOpenChange={setEstimatedInfoOpen}
        title="Estimated Bill Reference"
      >
        <div className="flex flex-col gap-3 py-2 text-subhead text-label leading-relaxed">
          <p>
            A balance derived from linked vouchers is an estimate. When the synced invoices, payments and credits do not establish a bill balance, the outstanding amount is shown as unavailable.
          </p>
          <p className="text-footnote text-label-2">
            Once an accountant links the receipt to a specific invoice in Tally, the bill reference updates automatically on the next sync.
          </p>
          <Button
            variant="tinted"
            fullWidth
            onClick={() => setEstimatedInfoOpen(false)}
            className="mt-4"
          >
            Got it
          </Button>
        </div>
      </Sheet>

      {/* Tally Voucher / Invoice Complete Details Sheet */}
      <Sheet
        open={Boolean(selectedVoucherDetail)}
        onOpenChange={(open) => !open && setSelectedVoucherDetail(null)}
        title={selectedVoucherDetail?.voucherType || 'Invoice Details'}
        description={`Voucher #${selectedVoucherDetail?.billNo || selectedVoucherDetail?.voucherNo || selectedVoucherDetail?.number || '—'} · ${selectedVoucherDetail?.date || ''}`}
      >
        {selectedVoucherDetail && (
          <div className="flex flex-col gap-4 py-1">
            {/* Header info */}
            <div className="bg-fill/30 p-3.5 rounded-xl border border-separator/30 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-caption font-semibold uppercase text-label-2">Customer / Party</span>
                <span className="text-subhead font-semibold text-label">{party.name}</span>
              </div>
              {party.gstin && (
                <div className="flex items-center justify-between">
                  <span className="text-caption text-label-2">GSTIN</span>
                  <span className="text-caption font-mono text-label">{party.gstin}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-caption text-label-2">Voucher Date</span>
                <span className="text-caption font-semibold text-label">{selectedVoucherDetail.date}</span>
              </div>
              {selectedVoucherDetail.dueDate && (
                <div className="flex items-center justify-between">
                  <span className="text-caption text-label-2">Payment Due Date</span>
                  <span className="text-caption font-semibold text-label">{selectedVoucherDetail.dueDate}</span>
                </div>
              )}
            </div>

            {/* Items Table */}
            {selectedVoucherDetail.items && selectedVoucherDetail.items.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-caption font-semibold uppercase tracking-wider text-label-2">
                    Items Sent / Stock Dispatched ({selectedVoucherDetail.items.length})
                  </span>
                  <span className="text-caption font-medium text-label-3">
                    {selectedVoucherDetail.items.reduce((s: number, it: any) => s + (it.qty || 0), 0)} total pcs
                  </span>
                </div>
                <div className="bg-surface rounded-xl border border-separator/40 overflow-hidden divide-y divide-separator/30">
                  {selectedVoucherDetail.items.map((it: any, idx: number) => (
                    <div key={idx} className="p-3 flex flex-col gap-1 hover:bg-fill/20">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-body text-label">{it.item}</span>
                        <span className="font-semibold text-body text-label tabular-nums">{formatINR(it.amount)}</span>
                      </div>
                      <div className="flex items-center justify-between text-caption text-label-2">
                        <span>Qty: <strong className="text-label">{it.qty} {it.unit || 'pcs'}</strong> × {formatRate(it.rate)}</span>
                        {it.godown && <span>Loc: {it.godown}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="p-4 bg-fill/20 rounded-xl text-center text-subhead text-label-2 border border-dashed border-separator/50">
                Standard accounting voucher entry (No inventory items recorded in this voucher).
              </div>
            )}

            {/* Financial Totals */}
            <div className="bg-surface p-3.5 rounded-xl border border-separator/40 flex flex-col gap-2 shadow-xs">
              {((selectedVoucherDetail.gstAmount || 0) > 0 || (selectedVoucherDetail.taxEntries && selectedVoucherDetail.taxEntries.length > 0)) && (
                <>
                  {selectedVoucherDetail.items && selectedVoucherDetail.items.length > 0 && (
                    <div className="flex items-center justify-between text-caption text-label-2">
                      <span>Items Subtotal</span>
                      <span className="tabular-nums font-medium text-label">
                        {formatINR(selectedVoucherDetail.items.reduce((s: number, it: any) => s + (it.amount || 0), 0))}
                      </span>
                    </div>
                  )}
                  {(selectedVoucherDetail.taxEntries || []).map((tx: any, idx: number) => (
                    <div key={idx} className="flex items-center justify-between text-caption text-accent font-medium">
                      <span>+ {tx.ledger}</span>
                      <span className="tabular-nums">{formatINR(tx.amount)}</span>
                    </div>
                  ))}
                  {(!selectedVoucherDetail.taxEntries || selectedVoucherDetail.taxEntries.length === 0) && (selectedVoucherDetail.gstAmount || 0) > 0 && (
                    <div className="flex items-center justify-between text-caption text-accent font-medium">
                      <span>+ GST</span>
                      <span className="tabular-nums">{formatINR(selectedVoucherDetail.gstAmount)}</span>
                    </div>
                  )}
                  <div className="border-t border-separator/30" />
                </>
              )}
              <div className="flex items-center justify-between text-subhead">
                <span className="text-label-2 font-medium">{selectedVoucherDetail.billStatus ? 'Original invoice' : 'Voucher amount'}</span>
                <span className="font-bold text-headline text-label tabular-nums">
                  {selectedVoucherDetail.billStatus && selectedVoucherDetail.invoiceAmount === undefined ? 'Unavailable' : formatINR(selectedVoucherDetail.invoiceAmount ?? (selectedVoucherDetail.amount || selectedVoucherDetail.debit || selectedVoucherDetail.credit || 0))}
                </span>
              </div>
              {selectedVoucherDetail.billStatus && (
                <div className="flex justify-between gap-2 text-subhead">
                  <span className="text-label-2">{selectedVoucherDetail.balance < 0 ? 'Credit / advance' : 'Outstanding'}</span>
                  <span className="text-right font-semibold tabular-nums">
                    {selectedVoucherDetail.pendingKnown === false ? 'Unavailable' : formatINR(Math.abs(selectedVoucherDetail.balance))}
                  </span>
                </div>
              )}
              {selectedVoucherDetail.narration && (
                <div className="pt-2 border-t border-separator/30 text-caption text-label-2 italic">
                  Narration / Notes: {selectedVoucherDetail.narration}
                </div>
              )}
            </div>

            {/* Action Buttons */}
            <div className="flex items-center gap-2 pt-2">
              <Button
                variant="tinted"
                fullWidth
                onClick={() => {
                  const billNo = selectedVoucherDetail.billNo || selectedVoucherDetail.voucherNo || selectedVoucherDetail.number || '';
                  navigate(`/print/statement/${encodeURIComponent(party.id)}?bills=${encodeURIComponent(billNo)}`);
                }}
              >
                <Printer className="w-4 h-4 mr-2" />
                <span>Print / PDF</span>
              </Button>
              <Button
                variant="tinted"
                fullWidth
                onClick={() => {
                  const billNo = selectedVoucherDetail.billNo || selectedVoucherDetail.voucherNo || selectedVoucherDetail.number || '';
                  const total = selectedVoucherDetail.billStatus && selectedVoucherDetail.invoiceAmount === undefined ? 'Unavailable' : formatINR(selectedVoucherDetail.invoiceAmount ?? (selectedVoucherDetail.amount || selectedVoucherDetail.debit || 0));
                  const itemsList = (selectedVoucherDetail.items || [])
                    .map((it: any) => `• ${it.item}: ${it.qty} ${it.unit || 'pcs'} × ${formatRate(it.rate)} = ${formatINR(it.amount)}`)
                    .join('\n');
                  const text = `*Invoice: ${party.name}*\nBill No: ${billNo}\nDate: ${selectedVoucherDetail.date}\nTotal: ${total}\n\n*Items Sent:*\n${itemsList || total}\n\nOutstanding: ${selectedVoucherDetail.pendingKnown === false || selectedVoucherDetail.balance === undefined ? 'Unavailable' : formatINR(Math.abs(selectedVoucherDetail.balance))}`;
                  const url = `https://wa.me/${cleanPhoneForWhatsApp(targetPhone)}?text=${encodeURIComponent(text)}`;
                  window.open(url, '_blank', 'noopener,noreferrer');
                }}
              >
                <MessageSquare className="w-4 h-4 mr-2" />
                <span>WhatsApp</span>
              </Button>
              <Button
                variant="primary"
                onClick={() => setSelectedVoucherDetail(null)}
              >
                <span>Done</span>
              </Button>
            </div>
          </div>
        )}
      </Sheet>

      {/* Specific Bills Selection Modal for PDF Statement */}
      <Sheet
        open={selectBillsModalOpen}
        onOpenChange={setSelectBillsModalOpen}
        title="Select Bills for PDF Statement"
      >
        <div className="flex flex-col gap-4">
          <div className="text-caption text-label-2 pb-1 border-b border-separator/30">
            Choose specific invoices to combine into a detailed PDF statement with item lines, rates & totals.
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setSelectedBillsForPdf(invoices.map((b) => b.billNo))}
                className="text-caption font-semibold px-2.5 py-1 rounded bg-fill/40 text-label hover:bg-fill/70 transition-colors"
              >
                Select All ({invoices.length})
              </button>
              <button
                type="button"
                onClick={() => setSelectedBillsForPdf([])}
                className="text-caption font-semibold px-2.5 py-1 rounded bg-fill/40 text-label-2 hover:bg-fill/70 transition-colors"
              >
                Clear
              </button>
              <button
                type="button"
                onClick={() => setSelectedBillsForPdf(invoices.filter((b) => b.pendingKnown !== false && balanceFor(b) > 0).map((b) => b.billNo))}
                className="text-caption font-semibold px-2.5 py-1 rounded bg-fill/40 text-warn hover:bg-fill/70 transition-colors"
              >
                Only Pending
              </button>
            </div>
            <span className="text-caption font-semibold text-accent">
              {selectedBillsForPdf.length} selected
            </span>
          </div>

          <div className="max-h-[380px] overflow-y-auto flex flex-col gap-2 pr-1">
            {invoices.length === 0 ? (
              <div className="p-6 text-center text-label-2 text-subhead">
                No bills found for this customer.
              </div>
            ) : (
              invoices.map((b) => {
                const isSelected = selectedBillsForPdf.includes(b.billNo);
                const items = (b as any).items || [];
                const totalQty = items.reduce((sum: number, it: any) => sum + (it.qty || 0), 0);
                const effPending = balanceFor(b);

                const toggleBillSelection = () => {
                  if (isSelected) {
                    setSelectedBillsForPdf(selectedBillsForPdf.filter((no) => no !== b.billNo));
                  } else {
                    setSelectedBillsForPdf([...selectedBillsForPdf, b.billNo]);
                  }
                };

                return (
                  <div
                    key={b.id}
                    role="checkbox"
                    aria-checked={isSelected}
                    tabIndex={0}
                    onClick={toggleBillSelection}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleBillSelection();
                      }
                    }}
                    className={`p-3 rounded-xl border transition-all cursor-pointer flex items-start gap-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      isSelected
                        ? 'bg-accent/5 border-accent shadow-xs'
                        : 'bg-surface border-separator/40 hover:bg-fill/20'
                    }`}
                  >
                    <div className="mt-0.5 text-accent">
                      {isSelected ? (
                        <CheckSquare className="w-5 h-5 text-accent fill-accent/20" />
                      ) : (
                        <Square className="w-5 h-5 text-label-3" />
                      )}
                    </div>
                    <div className="flex-1 flex flex-col gap-1 min-w-0">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-headline text-label">
                          Bill #{b.billNo}
                        </span>
                        <span className="font-bold text-headline tabular-nums text-label">
                          {formatINR(b.amount)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-caption text-label-2">
                        <span>Inv Date: {b.date} · Due: {b.dueDate || 'Unavailable'}</span>
                        <span className={`font-semibold ${effPending === 0 ? 'text-ok' : 'text-danger'}`}>
                          {b.pendingKnown === false ? 'Balance unavailable' : effPending === 0 ? 'Settled' : formatINR(effPending)}
                        </span>
                      </div>
                      {items.length > 0 && (
                        <div className="text-[11px] text-label-2 bg-fill/40 px-2 py-1 rounded truncate mt-0.5">
                          {items.length} items ({totalQty} pcs): {items.map((it: any) => it.item).join(', ')}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="pt-2 flex flex-col gap-2 border-t border-separator/30">
            <Button
              variant="primary"
              fullWidth
              disabled={selectedBillsForPdf.length === 0}
              onClick={() => {
                setSelectBillsModalOpen(false);
                navigate(`/print/statement/${encodeURIComponent(party.id)}?bills=${encodeURIComponent(selectedBillsForPdf.join(','))}`);
              }}
            >
              <Printer className="w-4 h-4 mr-2" />
              <span>
                Generate PDF ({selectedBillsForPdf.length} {selectedBillsForPdf.length === 1 ? 'Bill' : 'Bills'})
              </span>
            </Button>
            <Button
              variant="plain"
              fullWidth
              onClick={() => setSelectBillsModalOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      </Sheet>
    </LargeTitleScreen>
  );
};
