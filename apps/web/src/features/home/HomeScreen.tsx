import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Send,
  AlertTriangle,
  Clock3,
  MessageSquare,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  Scale,
  FileSpreadsheet,
  CheckSquare,
  Package,
  BookOpen,
} from 'lucide-react';
import { can, formatINR } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { StatusText } from '../../components/ui/StatusText.js';
import { resolveSyncStatus } from '../../utils/syncStatus.js';

export const HomeScreen: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { currentCompanyId, currentRole, currentUser, currentTenant } = useAppStore();
  const actor = currentUser || currentRole;
  const canViewLedgers = can(actor, 'ledgers.view');
  const canSend = can(actor, 'reminders.send');

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });

  const { data: agent } = useQuery({
    queryKey: ['agentStatus', currentTenant?.id || 'default'],
    queryFn: () => api.agent.status(),
    staleTime: 1000 * 30,
  });

  const { data: summary, isLoading, isError, refetch } = useQuery({
    queryKey: ['home-summary', currentTenant?.id || 'default', currentCompanyId],
    queryFn: () => api.home.summary(currentCompanyId),
  });

  const { data: reminderRules } = useQuery({
    queryKey: ['reminder-rules', currentTenant?.id || 'default'],
    queryFn: () => api.reminders.rules.get(),
  });

  const isWhatsAppAttached = summary?.whatsappAttached ?? reminderRules?.whatsappEnabled ?? false;

  // Filter most overdue parties to strictly exclude any Creditors (Suppliers)
  const visibleMostOverdue = React.useMemo(() => {
    return (summary?.mostOverdue ?? []).filter((item) => {
      const isCreditor =
        item.party.partyType === 'creditor' ||
        Boolean(item.party.parentGroup && item.party.parentGroup.toLowerCase().includes('creditor')) ||
        Boolean(item.party.notes && item.party.notes.toLowerCase().includes('creditor'));
      return !isCreditor;
    });
  }, [summary?.mostOverdue]);

  // Compute live sync status from agent telemetry + active company metadata
  const syncStatus = React.useMemo(() => {
    const conn = resolveSyncStatus(agent, companies, currentCompanyId);
    const relevant =
      currentCompanyId !== 'all'
        ? companies.filter((c) => c.id === currentCompanyId)
        : companies;
    let latestMs = 0;
    for (const c of relevant) {
      if (c.lastSyncedAt) {
        const ms = Date.parse(c.lastSyncedAt);
        if (!Number.isNaN(ms) && ms > latestMs) latestMs = ms;
      }
    }
    let timeLabel: string;
    let diffMin = Number.POSITIVE_INFINITY;
    if (!latestMs) {
      timeLabel = t('home.notSyncedYet', 'Not synced yet');
    } else {
      diffMin = Math.max(0, Math.floor((Date.now() - latestMs) / 60000));
      if (diffMin < 1) {
        timeLabel = t('home.updatedJustNow', 'Updated just now');
      } else if (diffMin < 60) {
        timeLabel = t('home.updatedMinutesAgo', {
          count: diffMin,
          defaultValue: `Updated ${diffMin} min ago`,
        });
      } else if (diffMin < 1440) {
        const hrs = Math.floor(diffMin / 60);
        timeLabel = `Updated ${hrs} hr ago`;
      } else {
        const days = Math.floor(diffMin / 1440);
        timeLabel = `Updated ${days}d ago`;
      }
    }

    if (conn.state !== 'online') {
      return {
        label: latestMs ? `${conn.label} · ${timeLabel}` : conn.label,
        dotClass: conn.dotClass,
        detail: conn.detail,
      };
    }

    return {
      label: timeLabel,
      dotClass: diffMin < 15 ? 'bg-ok' : 'bg-label-3',
      detail: undefined,
    };
  }, [agent, companies, currentCompanyId, t]);

  const shortcuts = [
    { label: t('nav.stock', 'Stock'), path: '/stock', icon: Package, allowed: can(actor, 'stock.view') },
    { label: t('nav.challans', 'Challans'), path: '/challans', icon: FileSpreadsheet, allowed: can(actor, 'challan.view') },
    { label: t('nav.tasks', 'Tasks'), path: '/tasks', icon: CheckSquare, allowed: true },
    { label: t('home.daybook', 'Daybook'), path: '/reports/daybook', icon: CalendarDays, allowed: canViewLedgers },
    { label: t('nav.notebook', 'Notebook'), path: '/notebook', icon: BookOpen, allowed: can(actor, 'notebook.view') },
  ].filter(item => item.allowed);
  const aging = [
    { label: t('home.notDue', 'Not due'), value: summary?.notDuePercentage ?? 0, color: 'bg-accent' },
    { label: t('home.late', '1–30 days late'), value: summary?.latePercentage ?? 0, color: 'bg-[#b57436]' },
    { label: t('home.over30Days', 'Over 30 days'), value: summary?.over30Percentage ?? 0, color: 'bg-danger' },
  ];
  const hasAging = (summary?.totalReceivables ?? 0) > 0;
  const showReminders = isWhatsAppAttached && canSend;

  return (
    <LargeTitleScreen
      title={t('home.title', 'Overview')}
      contentClassName="max-w-6xl"
      subtitle={
        <span
          title={syncStatus.detail}
          className="inline-flex items-center gap-2 text-footnote font-medium text-label-2"
        >
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${syncStatus.dotClass}`} />
          {syncStatus.label}
        </span>
      }
    >
      {canViewLedgers && (
        isError && !summary ? (
          <div role="alert" className="workspace-panel flex flex-wrap items-center justify-between gap-3 p-5">
            <span className="text-subhead text-label-2">{t('home.loadError', 'Could not load balances.')}</span>
            <Button variant="tinted" size="small" onClick={() => void refetch()}>{t('home.retry', 'Retry')}</Button>
          </div>
        ) : (
          <div className="grid min-w-0 gap-3 sm:gap-4 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
            <section aria-labelledby="receivables-total" className="balance-panel flex min-w-0 flex-col px-5 py-5 sm:px-7 sm:py-6">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <h2 id="receivables-total" className="min-w-0 text-subhead font-medium text-[#d0e6de]">
                  {t('home.customersOweYou', 'Customers owe you')}
                </h2>
                <button
                  type="button"
                  aria-label={t('home.balanceSheet', 'Balance sheet')}
                  onClick={() => navigate('/reports/balance-sheet')}
                  className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg px-2 text-footnote font-medium text-[#e0f0eb] transition-colors hover:bg-white/10 active:bg-white/20 focus-visible:outline-white"
                >
                  <Scale aria-hidden="true" className="h-4 w-4" strokeWidth={1.7} />
                  {t('home.balanceSheet', 'Balance sheet')}
                </button>
              </div>
              <p className="balance-value mt-1 min-w-0 font-semibold tabular-nums">
                {isLoading ? (
                  <span role="status" aria-label={t('home.loadingBalances', 'Loading balances')} className="block h-12 w-32 animate-pulse rounded-md bg-white/15" />
                ) : (
                  <>
                    <span>{formatINR(summary?.totalDebit ?? summary?.totalReceivables ?? 0)}</span>
                    <span className="ml-2 whitespace-nowrap text-subhead font-medium tracking-normal text-[#bfdfd3]">Dr</span>
                  </>
                )}
              </p>
              {!isLoading && Boolean(summary?.advanceCredit) && (
                <p className="mt-2 text-footnote text-[#d0e6de]">
                  {t('home.advanceCredit', { amount: formatINR(summary?.advanceCredit ?? 0) })}
                </p>
              )}
              <dl className="mt-5 grid grid-cols-2 gap-3 border-t border-white/20 pt-4">
                <div className="min-w-0">
                  <dt className="text-footnote font-medium text-[#d0e6de]">{t('home.overdue', 'Overdue')}</dt>
                  <dd className="mt-1 break-words text-headline font-semibold tabular-nums text-[#ffd7bf]">{isLoading ? '—' : formatINR(summary?.totalOverdue ?? 0)}</dd>
                </div>
                <div className="min-w-0 pl-3 border-l border-white/20 sm:pl-5">
                  <dt className="text-footnote font-medium text-[#d0e6de]">{t('home.dueToSuppliers', 'Due to suppliers')}</dt>
                  <dd className="mt-1 break-words text-headline font-semibold tabular-nums">{isLoading ? '—' : `${formatINR(summary?.totalCredit ?? 0)} Cr`}</dd>
                </div>
              </dl>
              <div className="mt-auto pt-5">
                <button
                  type="button"
                  onClick={() => navigate(showReminders ? '/reminders' : '/collections')}
                  className="inline-flex min-h-11 items-center gap-2.5 rounded-lg bg-[#e6f0eb] px-4 text-subhead font-semibold text-[#153d32] transition-[background-color,transform] hover:bg-white active:scale-[0.98] focus-visible:outline-white"
                >
                  {showReminders && <Send className="h-4 w-4" strokeWidth={1.8} />}
                  {showReminders ? t('home.sendReminders', 'Send reminders') : t('home.viewDues', 'View dues')}
                  <ArrowRight className="h-4 w-4" strokeWidth={1.8} />
                </button>
              </div>
            </section>
            <section aria-labelledby="receivables-aging" className="workspace-panel min-w-0 p-5 sm:px-6 sm:py-6">
              <h2 id="receivables-aging" className="text-headline font-semibold">{t('home.aging', 'Receivables aging')}</h2>
              {isLoading || hasAging ? (
                <>
                  <div aria-hidden="true" className="mt-4 flex h-2 overflow-hidden rounded-full bg-fill">
                    {aging.map(bucket => <div key={bucket.label} className={`${bucket.color} h-full`} style={{ width: `${bucket.value}%` }} />)}
                  </div>
                  <dl className="mt-3 grid grid-cols-3 gap-2 lg:block lg:divide-y lg:divide-separator/70">
                    {aging.map(bucket => (
                      <div key={bucket.label} className="flex min-w-0 flex-col gap-1 text-footnote lg:flex-row lg:items-center lg:justify-between lg:gap-2 lg:py-2.5 lg:text-subhead">
                        <dt className="flex items-baseline gap-1.5 text-label-2 lg:items-center lg:gap-2.5">
                          <span aria-hidden="true" className={`${bucket.color} h-2 w-2 shrink-0 rounded-sm`} />
                          {bucket.label}
                        </dt>
                        <dd className="pl-[14px] text-subhead font-semibold tabular-nums lg:pl-0">{isLoading ? '—' : `${bucket.value}%`}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              ) : (
                <p className="mt-3 text-subhead text-label-2">{t('home.noAging', 'No receivables to age.')}</p>
              )}
            </section>
          </div>
        )
      )}

      <nav aria-label={t('home.shortcuts', 'Shortcuts')} className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(108px,1fr))] sm:gap-3">
        {shortcuts.map(({ label, path, icon: Icon }) => (
          <button
            key={path}
            type="button"
            onClick={() => navigate(path)}
            className="workspace-panel group flex min-h-[62px] min-w-0 items-center gap-2.5 px-3 text-left text-subhead font-semibold text-label transition-[background-color,border-color,transform] hover:border-accent/40 hover:bg-accent-soft/30 active:scale-[0.98] sm:px-3.5"
          >
            <Icon aria-hidden="true" className="h-[19px] w-[19px] shrink-0 text-accent" strokeWidth={1.8} />
            <span className="min-w-0 flex-1 break-words">{label}</span>
            <ArrowUpRight aria-hidden="true" className="hidden h-3.5 w-3.5 shrink-0 text-label-3 transition-colors group-hover:text-accent xl:block" />
          </button>
        ))}
      </nav>

      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1.42fr)_minmax(0,1fr)]">
        {/* Section: Most Overdue */}
        {canViewLedgers && visibleMostOverdue.length > 0 && (
          <InsetGroup
            title={t('home.mostOverdue', 'Most overdue')}
            actionText={t('home.seeAll', 'See all')}
            onActionClick={() => navigate('/collections')}
          >
            {visibleMostOverdue.map((item) => (
              <Row
                key={item.party.id}
                onClick={() => navigate(`/collections/${item.party.id}`)}
                title={item.party.name}
                subtitle={[item.party.city, item.invoiceRef].filter(Boolean).join(' · ')}
                trailing={<span className="tabular-nums">{formatINR(item.amount)}</span>}
                trailingSubtitle={
                  <StatusText
                    text={t('home.daysLate', {
                      days: item.daysLate,
                      defaultValue: `${item.daysLate} days late`,
                    })}
                    variant={item.daysLate > 30 ? 'danger' : 'warn'}
                    dot={false}
                  />
                }
              />
            ))}
          </InsetGroup>
        )}

        {/* Section: Needs Attention */}
        {summary && summary.needsAttention.length > 0 && (
          <InsetGroup title={t('home.needsAttention', 'Needs attention')}>
            {summary.needsAttention.map((item) => (
              <Row
                key={item.id}
                onClick={() => navigate(item.actionPath)}
                leading={
                  <div className="grid h-9 w-9 place-items-center rounded-lg bg-fill text-label-2">
                    {item.type === 'overdue' ? <AlertTriangle className="h-4 w-4 text-danger" /> :
                      item.type === 'stock' ? <Package className="h-4 w-4" /> :
                      item.type === 'outbox' ? <Clock3 className="h-4 w-4" /> :
                      <MessageSquare className="h-4 w-4" />}
                  </div>
                }
                title={item.title}
                subtitle={item.subtitle}
                chevron
              />
            ))}
          </InsetGroup>
        )}

      </div>
      {/* Section: By Company (Visible when "All companies" is selected) */}
      {currentCompanyId === 'all' && Boolean(summary?.companyBreakdown?.length) && (
        <InsetGroup title={t('home.byCompany', 'By company')}>
          {summary?.companyBreakdown?.map((item) => (
            <Row
              key={item.company.id}
              onClick={() => {
                if (useAppStore.getState().currentCompanyId !== item.company.id) {
                  useAppStore.getState().setCompanyId(item.company.id);
                  void api.agent?.triggerSync?.(item.company.id).catch(() => {});
                }
              }}
              title={item.company.name}
              subtitle={`Overdue: ${formatINR(item.overdueAmount)}`}
              trailing={<span className="tabular-nums">{formatINR(item.totalAmount)}</span>}
              chevron
            />
          ))}
        </InsetGroup>
      )}

    </LargeTitleScreen>
  );
};
