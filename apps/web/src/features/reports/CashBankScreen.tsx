import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Printer, Landmark, Wallet } from 'lucide-react';
import { formatINR, getTodayIST } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { triggerNativePrint } from '../../utils/printUtils.js';

export const CashBankScreen: React.FC = () => {
  const { currentCompanyId } = useAppStore();

  const { data: cb, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['cash-bank', currentCompanyId],
    queryFn: () => (api.reports?.cashBank ? api.reports.cashBank(currentCompanyId) : null),
  });

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const currentCompany = companies.find((c) => c.id === currentCompanyId);
  const companyLabel =
    currentCompanyId === 'all' ? 'All companies' : currentCompany?.name || 'Company';

  const handlePrint = () => {
    triggerNativePrint(`Cash & Bank - ${companyLabel}`);
  };

  const cashAccounts = (cb?.accounts || []).filter((a: any) => a.type === 'cash');
  const bankAccounts = (cb?.accounts || []).filter((a: any) => a.type === 'bank');

  return (
    <LargeTitleScreen
      title="Cash & Bank Summary"
      subtitle={
        <div className="text-footnote text-label-3">
          {companyLabel} · Real-time ledger balances as at {cb?.asOfDate || getTodayIST()}
        </div>
      }
      showBack
      contentClassName="min-w-0 max-w-4xl"
      headerAction={
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Refresh Cash and Bank"
            onClick={() => refetch()}
            disabled={isRefetching}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isRefetching ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            aria-label="Print Cash and Bank Summary"
            onClick={handlePrint}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Print Summary"
          >
            <Printer className="w-4 h-4" />
          </button>
        </div>
      }
    >
      {/* Key Balances Grid */}
      <div className={`grid grid-cols-1 ${bankAccounts.length > 0 ? 'sm:grid-cols-2' : ''} gap-4`}>
        <div className="bg-surface rounded-ios-card p-4 border border-separator/40 shadow-sm flex items-center justify-between">
          <div>
            <span className="text-caption uppercase tracking-wider text-label-3 font-semibold">
              Cash-in-Hand Total
            </span>
            <div className="text-title-2 font-bold font-mono tabular-nums text-label mt-0.5">
              {formatINR(cb?.totalCash || 0)}
            </div>
          </div>
          <div className="w-10 h-10 rounded-full bg-amber-500/10 text-amber-600 flex items-center justify-center">
            <Wallet className="w-5 h-5" />
          </div>
        </div>

        {bankAccounts.length > 0 && (
          <div className="bg-surface rounded-ios-card p-4 border border-separator/40 shadow-sm flex items-center justify-between">
            <div>
              <span className="text-caption uppercase tracking-wider text-label-3 font-semibold">
                Bank Accounts Total
              </span>
              <div className="text-title-2 font-bold font-mono tabular-nums text-label mt-0.5">
                {formatINR(cb?.totalBank || 0)}
              </div>
            </div>
            <div className="w-10 h-10 rounded-full bg-accent/10 text-accent flex items-center justify-center">
              <Landmark className="w-5 h-5" />
            </div>
          </div>
        )}
      </div>

      {isLoading ? (
        <div className="p-12 text-center text-label-2 text-subhead animate-pulse">
          Loading Cash accounts...
        </div>
      ) : isError ? (
        <div
          role="alert"
          className="p-8 text-center bg-surface rounded-ios-card border border-separator/40 flex flex-col items-center gap-3"
        >
          <span className="text-subhead font-semibold text-danger">
            Could not load Cash &amp; Bank balances.
          </span>
          <Button variant="tinted" size="small" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/* Bank Accounts Section (only when bank accounts exist) */}
          {bankAccounts.length > 0 && (
            <div className="flex flex-col gap-3">
              <h2 className="text-subhead font-bold uppercase tracking-wider text-label-2 px-1">
                Bank Accounts ({bankAccounts.length})
              </h2>
              <InsetGroup>
                {bankAccounts.map((a: any) => (
                  <Row
                    key={a.id}
                    title={<span className="font-semibold text-label">{a.name}</span>}
                    subtitle={a.group}
                    trailing={
                      <span className={`font-mono tabular-nums font-bold ${a.closingBalance >= 0 ? 'text-label' : 'text-red-500'}`}>
                        {formatINR(a.closingBalance)}
                      </span>
                    }
                  />
                ))}
              </InsetGroup>
            </div>
          )}

          {/* Cash Accounts Section */}
          <div className="flex flex-col gap-3">
            <h2 className="text-subhead font-bold uppercase tracking-wider text-label-2 px-1">
              Cash Ledgers ({cashAccounts.length})
            </h2>
            {cashAccounts.length === 0 ? (
              <div className="p-6 text-center bg-surface rounded-ios-card border border-separator/40 text-label-3 text-footnote">
                No cash ledgers synchronized.
              </div>
            ) : (
              <InsetGroup>
                {cashAccounts.map((a: any) => (
                  <Row
                    key={a.id}
                    title={<span className="font-semibold text-label">{a.name}</span>}
                    subtitle={a.group}
                    trailing={
                      <span className={`font-mono tabular-nums font-bold ${a.closingBalance >= 0 ? 'text-label' : 'text-red-500'}`}>
                        {formatINR(a.closingBalance)}
                      </span>
                    }
                  />
                ))}
              </InsetGroup>
            )}
          </div>
        </div>
      )}
    </LargeTitleScreen>
  );
};
