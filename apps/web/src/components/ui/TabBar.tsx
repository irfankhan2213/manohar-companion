import React from 'react';
import { NavLink } from 'react-router-dom';
import {
  Home,
  Wallet,
  CheckSquare,
  MoreHorizontal,
  Package,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { useAppStore } from '../../app/store.js';
import { can } from '@saas/shared';

export const TabBar: React.FC = () => {
  const { t } = useTranslation();
  const { currentRole, currentUser } = useAppStore();

  const canViewStock = can(currentUser || currentRole, 'stock.view');
  const canViewLedgers = can(currentUser || currentRole, 'ledgers.view');

  const tabs = [
    { to: '/', label: t('nav.home', 'Home'), icon: Home, end: true },
    canViewStock
      ? { to: '/stock', label: t('nav.stock', 'Stock'), icon: Package }
      : null,
    { to: '/tasks', label: t('nav.tasks', 'Tasks'), icon: CheckSquare },
    canViewLedgers
      ? { to: '/collections', label: t('nav.collections', 'Collections'), icon: Wallet }
      : null,
    { to: '/more', label: t('nav.more', 'More'), icon: MoreHorizontal },
  ].filter(Boolean) as Array<{ to: string; label: string; icon: any; end?: boolean }>;

  return (
    <nav aria-label="Main navigation" className="fixed bottom-0 inset-x-0 z-40 md:hidden print:hidden no-print ios-tab-blur pb-safe">
      <div className="h-[62px] max-w-md mx-auto px-2 flex items-center justify-around">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              className={({ isActive }) =>
                clsx(
                  'flex flex-col items-center justify-center flex-1 h-full py-1 transition-[color,transform] duration-150 ease-out select-none active:scale-95 motion-reduce:transition-none motion-reduce:transform-none',
                  isActive ? 'is-current text-accent font-semibold' : 'text-label-3 hover:text-label-2'
                )
              }
            >
              <span className="grid h-7 w-11 place-items-center rounded-lg transition-colors [.is-current_&]:bg-accent-soft">
                <Icon aria-hidden="true" className="h-5 w-5" strokeWidth={1.8} />
              </span>
              <span className="text-caption mt-0.5 leading-tight">
                {tab.label}
              </span>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
};
