import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Printer, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { formatINR, getTodayIST } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { Button } from '../../components/ui/Button.js';
import { triggerNativePrint } from '../../utils/printUtils.js';

export const TrialBalanceScreen: React.FC = () => {
  const { currentCompanyId } = useAppStore();
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedGroups({});
  }, [currentCompanyId]);

  const { data: tb, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['trial-balance', currentCompanyId],
    queryFn: () => (api.reports?.trialBalance ? api.reports.trialBalance(currentCompanyId) : null),
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const currentCompany = companies.find((c) => c.id === currentCompanyId);
  const companyLabel =
    currentCompanyId === 'all'
      ? 'All companies'
      : currentCompany?.name || tb?.companyName || 'Company';

  const toggleGroup = (groupName: string) => {
    setExpandedGroups((prev) => ({
      ...prev,
      [groupName]: !prev[groupName],
    }));
  };

  const handlePrint = () => {
    triggerNativePrint(`Trial Balance - ${companyLabel}`);
  };

  return (
    <LargeTitleScreen
      title="Trial Balance"
      subtitle={
        <div className="text-footnote text-label-3">
          {companyLabel} · As at {tb?.asOfDate || getTodayIST()}
        </div>
      }
      showBack
      contentClassName="min-w-0 max-w-4xl"
      headerAction={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Refresh Trial Balance"
            onClick={() => refetch()}
            disabled={isRefetching}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isRefetching ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            aria-label="Print Trial Balance"
            onClick={handlePrint}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Print Trial Balance"
          >
            <Printer className="w-4 h-4" />
          </button>
        </div>
      }
    >
      {isLoading ? (
        <div className="p-12 text-center text-label-2 text-subhead animate-pulse">
          Loading Trial Balance...
        </div>
      ) : isError || !tb ? (
        <div
          role="alert"
          className="p-8 text-center bg-surface rounded-ios-card border border-separator/40 flex flex-col items-center gap-3"
        >
          <span className="text-subhead font-semibold text-danger">
            Could not load Trial Balance.
          </span>
          <Button variant="tinted" size="small" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/* Header Balancing Banner */}
          <div className="bg-surface rounded-ios-card p-4 border border-separator/40 shadow-sm flex items-center justify-between">
            <div>
              <span className="text-caption uppercase tracking-wider text-label-3 font-semibold">
                Debit Total
              </span>
              <div className="text-title-2 font-bold font-mono tabular-nums text-label mt-0.5">
                {formatINR(tb.grandTotalDebit || 0)} Dr
              </div>
            </div>
            <div className="text-right">
              <span className="text-caption uppercase tracking-wider text-label-3 font-semibold">
                Credit Total
              </span>
              <div className="text-title-2 font-bold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-0.5">
                {formatINR(tb.grandTotalCredit || 0)} Cr
              </div>
            </div>
          </div>

          {/* Group Hierarchy Tree */}
          <div className="flex flex-col gap-3">
            <h2 className="text-subhead font-bold uppercase tracking-wider text-label-2 px-1">
              Groups &amp; Ledgers
            </h2>

            <div className="flex flex-col gap-3">
              {(tb.groups || []).map((grp: any) => {
                const isExpanded = expandedGroups[grp.groupName] ?? false;
                return (
                  <div key={grp.groupName} className="bg-surface rounded-ios-card border border-separator/40 overflow-hidden shadow-sm">
                    {/* Group Header Row */}
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => toggleGroup(grp.groupName)}
                      className="w-full flex items-center justify-between p-3.5 hover:bg-fill/40 transition-colors text-left"
                    >
                      <div className="flex items-center gap-2">
                        {isExpanded ? (
                          <ChevronDown className="w-4 h-4 text-label-3" />
                        ) : (
                          <ChevronRight className="w-4 h-4 text-label-3" />
                        )}
                        <span className="font-semibold text-label">{grp.groupName}</span>
                        <span className="text-caption text-label-3">({grp.ledgers?.length || 0})</span>
                      </div>
                      <div className="flex items-center gap-4 font-mono text-footnote tabular-nums">
                        <span className="font-semibold text-label">
                          {grp.totalDebit > 0 ? `${formatINR(grp.totalDebit)} Dr` : '—'}
                        </span>
                        <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                          {grp.totalCredit > 0 ? `${formatINR(grp.totalCredit)} Cr` : '—'}
                        </span>
                      </div>
                    </button>

                    {/* Expanded Ledgers List */}
                    {isExpanded && (
                      <div className="border-t border-separator/30 bg-fill/20 px-4 py-2 flex flex-col divide-y divide-separator/20">
                        {grp.ledgers?.map((led: any) => (
                          <div key={led.id} className="py-2 flex items-center justify-between text-footnote">
                            <span className="text-label-2 font-medium">{led.name}</span>
                            <div className="flex items-center gap-4 font-mono tabular-nums">
                              <span className="text-label">
                                {led.debit > 0 ? `${formatINR(led.debit)} Dr` : '—'}
                              </span>
                              <span className="text-emerald-600 dark:text-emerald-400">
                                {led.credit > 0 ? `${formatINR(led.credit)} Cr` : '—'}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </LargeTitleScreen>
  );
};
