import React, { useState } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '../../app/store.js';
import { api } from '../../api/index.js';

export const CompanyMenu: React.FC = () => {
  const { currentCompanyId, setCompanyId, currentUser } = useAppStore();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const handleSelectCompany = (id: string) => {
    setCompanyId(id);
    if (id !== 'all') {
      void api.agent?.triggerSync?.(id).catch(() => {});
    }
    void queryClient.invalidateQueries();
  };

  const { data: rawCompanies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });

  const companies =
    currentUser && currentUser.companyIds !== 'all' && Array.isArray(currentUser.companyIds)
      ? rawCompanies.filter((c) => currentUser.companyIds.includes(c.id))
      : rawCompanies;

  const canSelectAll = !currentUser || currentUser.companyIds === 'all' || companies.length > 1;

  const currentCompany =
    currentCompanyId === 'all' && canSelectAll
      ? { name: 'All companies', agentStatus: companies.some((c) => c.agentStatus === 'online') ? 'online' : 'offline' }
      : companies.find((c) => c.id === currentCompanyId) ?? {
          name: companies[0]?.name || 'My Company',
          agentStatus: companies[0]?.agentStatus || 'offline',
        };

  const isOnline = currentCompany.agentStatus === 'online';
  const syncLabel = isOnline ? 'Tally Online' : 'Tally Offline';
  const dotColor = isOnline
    ? 'bg-ok shadow-[0_0_5px_rgba(46,125,79,0.8)]'
    : 'bg-label-3/60';

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label="Select company"
          className="flex items-center gap-1.5 sm:gap-2 h-10 px-2 sm:px-2.5 -ml-1 sm:-ml-1.5 rounded-xl text-left bg-surface/80 border border-separator/40 shadow-sm active:scale-[0.98] transition-[transform,background-color,border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none min-w-0 max-w-full"
        >
          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-1 min-w-0">
              <span className="text-subhead sm:text-headline text-label font-semibold leading-tight tracking-tight truncate min-w-0 max-w-[115px] sm:max-w-[200px]">
                {currentCompany.name}
              </span>
              <ChevronDown className="w-4 h-4 text-label-2 shrink-0" />
            </div>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColor}`} />
              <span className="text-caption text-label-2 font-medium truncate">
                {syncLabel}
              </span>
            </div>
          </div>
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-50 min-w-[200px] sm:min-w-[220px] max-w-[calc(100vw-24px)] bg-surface rounded-ios-card p-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.12)] border border-separator/50 divide-y divide-separator/30 animate-in fade-in-50 zoom-in-95"
        >
          <div className="py-1">
            {companies.map((company) => {
              const isSelected = currentCompanyId === company.id;
              return (
                <DropdownMenu.Item
                  key={company.id}
                  onSelect={() => handleSelectCompany(company.id)}
                  onClick={() => handleSelectCompany(company.id)}
                  className="flex items-center justify-between px-3 py-2.5 rounded-lg text-subhead font-semibold text-label hover:bg-fill/60 active:bg-fill active:scale-[0.99] transition-[background-color,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none cursor-pointer select-none outline-none"
                >
                  <div className="flex flex-col">
                    <span>{company.name}</span>
                    <span className="text-footnote font-normal text-label-2">
                      FY {company.financialYear}
                    </span>
                  </div>
                  {isSelected && <Check className="w-4 h-4 text-accent stroke-[2.5]" />}
                </DropdownMenu.Item>
              );
            })}
          </div>

          {canSelectAll && (
            <div className="pt-1">
              <DropdownMenu.Item
                onSelect={() => handleSelectCompany('all')}
                onClick={() => handleSelectCompany('all')}
                className="flex items-center justify-between px-3 py-2.5 rounded-lg text-subhead font-semibold text-label hover:bg-fill/60 active:bg-fill active:scale-[0.99] transition-[background-color,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none cursor-pointer select-none outline-none"
              >
                <div className="flex flex-col">
                  <span>All companies</span>
                  <span className="text-footnote font-normal text-label-2">
                    Combined receivables & stock
                  </span>
                </div>
                {currentCompanyId === 'all' && (
                  <Check className="w-4 h-4 text-accent stroke-[2.5]" />
                )}
              </DropdownMenu.Item>
            </div>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
};
