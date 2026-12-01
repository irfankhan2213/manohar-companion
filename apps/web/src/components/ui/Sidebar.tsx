import React from 'react';
import { NavLink } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Home,
  Wallet,
  Package,
  BookOpen,
  FileSpreadsheet,
  CheckSquare,
  BellRing,
  Activity,
  Settings,
  ShieldCheck,
  Calendar,
  Scale,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { can } from '@saas/shared';
import { api } from '../../api/index.js';
import { useAppStore } from '../../app/store.js';
import { PRODUCT_CONFIG } from '../../config/product.js';

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const { currentRole, currentUser, currentCompanyId } = useAppStore();
  const actor = currentUser || currentRole;

  const { data: companies = [] } = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.companies.list(),
  });

  const isAgentOnline = React.useMemo(() => {
    if (companies.length === 0) return true;
    if (currentCompanyId === 'all') {
      return companies.some((c) => c.agentStatus === 'online');
    }
    const active = companies.find((c) => c.id === currentCompanyId) ?? companies[0];
    return active?.agentStatus === 'online';
  }, [companies, currentCompanyId]);

  const links = [
    ...(currentRole === 'dev'
      ? [{ to: '/dev/clients', label: 'Client Orgs', icon: ShieldCheck }]
      : []),
    { to: '/', label: t('nav.home', 'Home'), icon: Home, end: true },
    ...(can(actor, 'ledgers.view')
      ? [{ to: '/collections', label: t('nav.collections', 'Collections'), icon: Wallet }]
      : []),
    ...(can(actor, 'stock.view')
      ? [{ to: '/stock', label: t('nav.stock', 'Stock'), icon: Package }]
      : []),
    ...(can(actor, 'ledgers.view')
      ? [
          { to: '/reports/daybook', label: 'Daybook', icon: Calendar },
          { to: '/reports/balance-sheet', label: 'Balance Sheet', icon: Scale },
        ]
      : []),
    ...(can(actor, 'challan.view')
      ? [{ to: '/challans', label: t('nav.challans', 'Challans'), icon: FileSpreadsheet }]
      : []),
    { to: '/tasks', label: t('nav.tasks', 'Tasks'), icon: CheckSquare },
    ...(can(actor, 'notebook.view')
      ? [{ to: '/notebook', label: t('nav.notebook', 'Notebook'), icon: BookOpen }]
      : []),
    ...(can(actor, 'reminders.view')
      ? [{ to: '/reminders', label: t('nav.reminders', 'Reminders'), icon: BellRing }]
      : []),
    ...(can(actor, 'activity.view')
      ? [{ to: '/activity', label: t('nav.activity', 'Activity'), icon: Activity }]
      : []),
    { to: '/settings', label: t('nav.settings', 'Settings'), icon: Settings },
  ];

  return (
    <aside className="hidden md:flex print:hidden no-print flex-col w-60 border-r border-separator bg-surface h-screen sticky top-0 shrink-0 select-none">
      <div className="h-16 px-5 flex items-center border-b border-separator/40 gap-3">
        <div className="w-8 h-8 rounded-lg bg-accent text-white flex items-center justify-center font-bold text-headline shadow-sm">
          M
        </div>
        <div className="flex flex-col">
          <span className="text-headline font-bold text-label leading-tight">
            {PRODUCT_CONFIG.shortName}
          </span>
          <span className="text-caption text-label-2">Tally Companion</span>
        </div>
      </div>

      <nav className="flex-1 px-3 py-4 flex flex-col gap-1 overflow-y-auto">
        {links.map((link) => {
          const Icon = link.icon;
          return (
            <NavLink
              key={link.to}
              to={link.to}
              end={link.end}
              className={({ isActive }) =>
                clsx(
                  'flex items-center gap-3 px-3 py-2.5 rounded-lg text-subhead font-semibold transition-[color,background-color,transform] duration-150 ease-out active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none',
                  isActive
                    ? 'bg-accent-soft text-accent'
                    : 'text-label-2 hover:bg-fill/50 hover:text-label'
                )
              }
            >
              <Icon className="w-5 h-5 stroke-[1.8]" />
              <span>{link.label}</span>
            </NavLink>
          );
        })}
      </nav>

      <div className="p-4 border-t border-separator/40 flex items-center justify-between text-footnote text-label-2">
        <div className="flex items-center gap-1.5">
          <span className={`w-2 h-2 rounded-full ${isAgentOnline ? 'bg-ok' : 'bg-label-3/60'}`} />
          <span>{isAgentOnline ? 'Office PC Online' : 'Office PC Offline'}</span>
        </div>
        <span>v1.4.2</span>
      </div>
    </aside>
  );
};
