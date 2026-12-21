import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RefreshCw, Printer, TrendingUp } from 'lucide-react';
import { formatINR } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { LargeTitleScreen } from '../../components/ui/LargeTitleScreen.js';
import { InsetGroup, Row } from '../../components/ui/InsetGroup.js';
import { Button } from '../../components/ui/Button.js';
import { triggerNativePrint } from '../../utils/printUtils.js';
import { getDefaultFinancialYearStart } from '../../utils/syncStatus.js';

export const SalesRegisterScreen: React.FC = () => {
  const { currentCompanyId } = useAppStore();

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });
  const currentCompany = companies.find((c) => c.id === currentCompanyId);
  const defaultFyStart = getDefaultFinancialYearStart(currentCompany?.financialYear);
  const [year, setYear] = useState(defaultFyStart);

  useEffect(() => {
    setYear(getDefaultFinancialYearStart(currentCompany?.financialYear));
  }, [currentCompanyId, currentCompany?.financialYear]);

  const yearNum = Number(defaultFyStart) || 2026;
  const yearOptions = Array.from(
    new Set([year, String(yearNum + 1), String(yearNum), String(yearNum - 1), String(yearNum - 2)])
  ).sort((a, b) => Number(b) - Number(a));

  const { data: reg, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['sales-register', currentCompanyId, year],
    queryFn: () => (api.reports?.salesRegister ? api.reports.salesRegister(currentCompanyId, year) : null),
  });

  const companyLabel =
    currentCompanyId === 'all' ? 'All companies' : currentCompany?.name || 'Company';

  const handlePrint = () => {
    triggerNativePrint(`Sales Register - ${companyLabel}`);
  };

  return (
    <LargeTitleScreen
      title="Sales Register"
      subtitle={
        <div className="text-footnote text-label-3">
          {companyLabel} · FY {reg?.financialYear || `${year}-${String(Number(year) + 1).slice(-2)}`}
        </div>
      }
      showBack
      contentClassName="min-w-0 max-w-4xl"
      headerAction={
        <div className="flex items-center gap-1.5">
          <select
            aria-label="Financial year"
            value={year}
            onChange={(e) => setYear(e.target.value)}
            className="h-9 px-2.5 rounded-full bg-surface border border-separator/40 text-caption font-semibold text-label focus:outline-none focus:ring-2 focus:ring-accent/30"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                FY {y}-{String(Number(y) + 1).slice(-2)}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="Refresh Sales Register"
            onClick={() => refetch()}
            disabled={isRefetching}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${isRefetching ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            aria-label="Print Sales Register"
            onClick={handlePrint}
            className="w-9 h-9 rounded-full bg-surface border border-separator/40 flex items-center justify-center text-label-2 hover:text-label transition-all"
            title="Print Register"
          >
            <Printer className="w-4 h-4" />
          </button>
        </div>
      }
    >
      {/* Annual Summary Card */}
      <div className="bg-surface rounded-ios-card p-5 border border-separator/40 shadow-sm flex items-center justify-between">
        <div>
          <span className="text-caption uppercase tracking-wider text-label-3 font-semibold">
            Total Annual Sales
          </span>
          <div className="text-title-1 font-bold font-mono tabular-nums text-label mt-0.5">
            {formatINR(reg?.grandTotal || 0)}
          </div>
        </div>
        <div className="w-12 h-12 rounded-full bg-emerald-500/10 text-emerald-600 flex items-center justify-center">
          <TrendingUp className="w-6 h-6" />
        </div>
      </div>

      {/* Monthly Breakdown List */}
      {isLoading ? (
        <div className="p-12 text-center text-label-2 text-subhead animate-pulse">
          Loading Sales Register...
        </div>
      ) : isError ? (
        <div
          role="alert"
          className="p-8 text-center bg-surface rounded-ios-card border border-separator/40 flex flex-col items-center gap-3"
        >
          <span className="text-subhead font-semibold text-danger">
            Could not load Sales Register.
          </span>
          <Button variant="tinted" size="small" onClick={() => refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <h2 className="text-subhead font-bold uppercase tracking-wider text-label-2 px-1">
            Monthly Breakdown
          </h2>
          <InsetGroup>
            {(reg?.months || []).map((m: any) => (
              <Row
                key={m.key}
                title={
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-label">{m.label}</span>
                    {m.count > 0 && (
                      <span className="text-[11px] text-label-3">({m.count} vouchers)</span>
                    )}
                  </div>
                }
                trailing={
                  <span className={`font-mono tabular-nums font-semibold ${m.total > 0 ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-label-3'}`}>
                    {m.total > 0 ? formatINR(m.total) : '—'}
                  </span>
                }
              />
            ))}
          </InsetGroup>
        </div>
      )}
    </LargeTitleScreen>
  );
};
