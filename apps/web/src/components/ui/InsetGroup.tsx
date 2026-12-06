import React from 'react';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';

export interface InsetGroupProps {
  title?: string;
  actionText?: string;
  onActionClick?: () => void;
  children: React.ReactNode;
  className?: string;
}

export const InsetGroup: React.FC<InsetGroupProps> = ({
  title,
  actionText,
  onActionClick,
  children,
  className,
}) => {
  return (
    <div className={clsx('flex flex-col w-full', className)}>
      {(title || actionText) && (
        <div className="flex items-center justify-between gap-3 px-0.5 mb-2.5">
          {title && (
            <h2 className="text-headline font-semibold tracking-tight text-label">
              {title}
            </h2>
          )}
          {actionText && (
            <button
              type="button"
              onClick={onActionClick}
              className="text-subhead font-semibold text-accent hover:opacity-80 active:opacity-60 active:scale-[0.98] transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none"
            >
              {actionText}
            </button>
          )}
        </div>
      )}
      <div className="workspace-panel overflow-hidden divide-y divide-separator/60">
        {children}
      </div>
    </div>
  );
};

export interface RowProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  trailingSubtitle?: React.ReactNode;
  chevron?: boolean;
  onClick?: () => void;
  className?: string;
}

export const Row: React.FC<RowProps> = ({
  title,
  subtitle,
  leading,
  trailing,
  trailingSubtitle,
  chevron = false,
  onClick,
  className,
}) => {
  const isClickable = Boolean(onClick);

  return (
    <div
      role={isClickable ? 'button' : undefined}
      tabIndex={isClickable ? 0 : undefined}
      onClick={onClick}
      onKeyDown={(e) => {
        if (isClickable && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onClick?.();
        }
      }}
      className={clsx(
        'w-full min-h-[58px] px-3.5 py-3 flex items-center justify-between text-left transition-[background-color,transform] duration-150 ease-out select-none gap-3 motion-reduce:transition-none motion-reduce:transform-none',
        isClickable && 'hover:bg-fill/40 active:bg-fill cursor-pointer focus-visible:-outline-offset-2',
        className
      )}
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {leading && <div className="shrink-0">{leading}</div>}
        <div className="flex flex-col min-w-0 flex-1">
          <div className="text-subhead text-label font-semibold leading-snug truncate">
            {title}
          </div>
          {subtitle && (
            <div className="text-footnote text-label-2 leading-tight mt-1 line-clamp-2 text-pretty">
              {subtitle}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 max-w-[48%]">
        {(trailing || trailingSubtitle) && (
          <div className="flex min-w-0 flex-col items-end text-right">
            {trailing && (
              <div className="text-subhead font-semibold text-label tabular-nums [overflow-wrap:anywhere]">
                {trailing}
              </div>
            )}
            {trailingSubtitle && (
              <div className="text-footnote mt-0.5">
                {trailingSubtitle}
              </div>
            )}
          </div>
        )}
        {chevron && (
          <ChevronRight className="w-4 h-4 text-label-3 shrink-0" />
        )}
      </div>
    </div>
  );
};
