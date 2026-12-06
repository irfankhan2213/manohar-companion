import React from 'react';
import { Drawer } from 'vaul';
import clsx from 'clsx';
import { X } from 'lucide-react';

interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  children: React.ReactNode;
  snapPoints?: (number | string)[];
  activeSnapPoint?: number | string | null;
  setActiveSnapPoint?: (snapPoint: number | string | null) => void;
  className?: string;
}

export const Sheet: React.FC<SheetProps> = ({
  open,
  onOpenChange,
  title,
  description,
  children,
  snapPoints,
  activeSnapPoint,
  setActiveSnapPoint,
  className,
}) => {
  return (
    <Drawer.Root
      open={open}
      onOpenChange={onOpenChange}
      snapPoints={snapPoints}
      activeSnapPoint={activeSnapPoint}
      setActiveSnapPoint={setActiveSnapPoint}
      shouldScaleBackground
    >
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 bg-black/40 z-50 transition-opacity duration-200 ease-out backdrop-blur-[1px] motion-reduce:transition-none" />
        <Drawer.Content
          className={clsx(
            'fixed bottom-0 inset-x-0 z-50 bg-surface rounded-t-ios-sheet outline-none flex flex-col max-h-[92dvh] max-w-lg mx-auto shadow-[0_-12px_40px_rgba(19,39,29,0.14)]',
            className
          )}
        >
          {/* iOS Grabber */}
          <div className="w-full flex items-center justify-center pt-3 pb-2 shrink-0">
            <div className="w-9 h-1 rounded-full bg-separator" />
          </div>

          {/* Header */}
          {(title || description) && (
            <div className="px-5 pb-3 flex items-start justify-between gap-4 shrink-0 border-b border-separator">
              <div className="flex min-w-0 flex-col">
                {title && (
                  <Drawer.Title className="text-title font-semibold text-label [overflow-wrap:anywhere]">
                    {title}
                  </Drawer.Title>
                )}
                {description && (
                  <Drawer.Description className="text-subhead text-label-2 mt-0.5">
                    {description}
                  </Drawer.Description>
                )}
              </div>
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="w-10 h-10 shrink-0 rounded-lg bg-fill/60 flex items-center justify-center text-label-2 hover:text-label active:scale-95 transition-[transform,color,background-color] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none"
                aria-label="Close"
              >
                <X className="w-4 h-4 stroke-[2.2]" />
              </button>
            </div>
          )}

          {/* Content Body */}
          <div className="flex-1 overflow-y-auto px-5 py-4 pb-safe">
            {children}
          </div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
