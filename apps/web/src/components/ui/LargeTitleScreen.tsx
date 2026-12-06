import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import clsx from 'clsx';
import { CompanyMenu } from './CompanyMenu.js';
import { NotificationBell } from './NotificationBell.js';
import { UserAuthMenu } from './UserAuthMenu.js';

interface LargeTitleScreenProps {
  title: string;
  subtitle?: React.ReactNode;
  showBack?: boolean;
  onBack?: () => void;
  headerAction?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
}

export const LargeTitleScreen: React.FC<LargeTitleScreenProps> = ({
  title,
  subtitle,
  showBack = false,
  onBack,
  headerAction,
  children,
  className,
  contentClassName,
}) => {
  const navigate = useNavigate();

  const handleBack = () => {
    if (onBack) {
      onBack();
    } else {
      navigate(-1);
    }
  };

  return (
    <div className={clsx('flex flex-col w-full min-h-screen bg-bg', className)}>
      {/* Top Floating App Bar */}
      <header className="sticky top-0 z-40 w-full ios-nav-blur pt-safe no-print print:hidden">
        <div className="h-14 px-3 sm:px-5 flex items-center justify-between gap-1.5 sm:gap-2">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
            {showBack && (
              <button
                type="button"
                onClick={handleBack}
                aria-label="Back"
                className="flex items-center gap-1 text-accent font-semibold text-headline -ml-1 sm:-ml-2.5 px-1.5 sm:px-2 py-1 rounded-lg active:opacity-60 active:scale-[0.98] transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none shrink-0"
              >
                <ChevronLeft className="w-6 h-6 stroke-[2.2] shrink-0" />
                <span className="hidden sm:inline">Back</span>
              </button>
            )}
            <CompanyMenu />
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            <NotificationBell />
            <UserAuthMenu />
            {headerAction}
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className={clsx('flex-1 min-w-0 w-full mx-auto px-4 sm:px-6 xl:px-8 pt-5 sm:pt-7 pb-24 md:pb-12', contentClassName ?? 'max-w-xl md:max-w-3xl lg:max-w-4xl')}>
        {/* Large Title Area */}
        <div className="mb-4 sm:mb-5">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 min-w-0">
            <h1 className="min-w-0 text-[1.75rem] sm:text-[2.15rem] leading-[1.12] font-semibold tracking-[-0.04em] text-label [overflow-wrap:anywhere]">
              {title}
            </h1>
            {subtitle && (
              <div className="min-w-0 max-w-full">{subtitle}</div>
            )}
          </div>
        </div>

        {/* Child Views */}
        <div className="flex min-w-0 flex-col gap-4 sm:gap-5">{children}</div>
      </main>
    </div>
  );
};
