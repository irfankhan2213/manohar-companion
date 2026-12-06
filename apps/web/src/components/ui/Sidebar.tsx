import React from 'react';
import { NavLink } from 'react-router-dom';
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
import { useAppStore } from '../../app/store.js';
import { PRODUCT_CONFIG } from '../../config/product.js';

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const { currentRole, currentUser } = useAppStore();
  const actor = currentUser || currentRole;

  const links = [
    ...(currentRole === 'dev'
      ? [{ to: '/dev/clients', label: 'Client Orgs', icon: ShieldCheck }]
      : []),
    { to: '/', label: t('home.title', 'Overview'), icon: Home, end: true },
    ...(can(actor, 'ledgers.view')
      ? [{ to: '/collections', label: t('nav.collections', 'Collections'), icon: Wallet }]
      : []),
    ...(can(actor, 'stock.view')
      ? [{ to: '/stock', label: t('nav.stock', 'Stock'), icon: Package }]
      : []),
    ...(can(actor, 'challan.view')
      ? [{ to: '/challans', label: t('nav.challans', 'Challans'), icon: FileSpreadsheet }]
      : []),
    { to: '/tasks', label: t('nav.tasks', 'Tasks'), icon: CheckSquare },
    ...(can(actor, 'ledgers.view')
      ? [
          { to: '/reports/daybook', label: t('home.daybook', 'Daybook'), icon: Calendar },
          { to: '/reports/balance-sheet', label: t('home.balanceSheet', 'Balance sheet'), icon: Scale },
        ]
      : []),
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
    <aside className="hidden md:flex print:hidden no-print flex-col w-[210px] xl:w-[224px] border-r border-separator bg-[#f0f3ed] h-dvh sticky top-0 shrink-0 select-none">
      <div className="h-16 shrink-0 px-5 flex items-center gap-2.5 border-b border-separator">
        <div aria-hidden="true" className="grid h-8 w-8 place-items-center rounded-[8px] bg-[#163b30] text-sm font-semibold text-[#f4faf6]">
          M
        </div>
        <div className="flex flex-col">
          <span className="text-[17px] font-semibold tracking-tight text-label leading-tight">
            {PRODUCT_CONFIG.shortName}
          </span>
        </div>
      </div>

      <nav aria-label="Main navigation" className="flex-1 px-3 py-4 flex flex-col gap-0.5 overflow-y-auto">
        {links.map((link) => {
          const Icon = link.icon;
          return (
            <NavLink
              key={link.to}
              to={link.to}
              end={link.end}
              className={({ isActive }) =>
                clsx(
                  'flex min-h-10 items-center gap-2.5 px-3 rounded-lg text-sm font-medium transition-colors duration-150 motion-reduce:transition-none',
                  isActive
                    ? 'bg-[#dfece3] text-[#184a37] font-semibold'
                    : 'text-label-2 hover:bg-[#e7eee6] hover:text-label'
                )
              }
            >
              <Icon aria-hidden="true" className="h-[18px] w-[18px] shrink-0" strokeWidth={1.75} />
              <span>{link.label}</span>
            </NavLink>
          );
        })}
      </nav>

    </aside>
  );
};
