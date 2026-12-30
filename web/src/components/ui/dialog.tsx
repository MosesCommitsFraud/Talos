import * as DialogPrimitive from '@radix-ui/react-dialog';
import { XIcon } from '@/lib/icons';
import type * as React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

/** The dimmed page behind a dialog. */
export const scrimClass = 'scrim-in fixed inset-0 z-50 bg-scrim';

export function DialogContent({
  className,
  children,
  title,
  description,
  bare,
  ...props
}: DialogPrimitive.DialogContentProps & {
  title: string;
  description?: string;
  /** No header bar or scroll wrapper: the title is screen-reader only and the
   *  children own the layout (and their own single scroll container). */
  bare?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={scrimClass} />
      <DialogPrimitive.Content
        className={cn(
          'dialog-in fixed top-1/2 left-1/2 z-50 flex max-h-[min(85dvh,55rem)] w-[min(35rem,calc(100vw-1.5rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl bg-layer-1 text-foreground shadow-overlay outline-none',
          className,
        )}
        {...props}
      >
        {bare ? (
          <>
            <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
            {description && <DialogPrimitive.Description className="sr-only">{description}</DialogPrimitive.Description>}
            {children}
          </>
        ) : (
          <>
            <div className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0">
                <DialogPrimitive.Title className="text-lg font-medium tracking-[-0.13px]">{title}</DialogPrimitive.Title>
                {description && (
                  <DialogPrimitive.Description className="mt-1 text-sm text-muted-foreground">
                    {description}
                  </DialogPrimitive.Description>
                )}
              </div>
              <DialogPrimitive.Close
                aria-label={t('common.close')}
                className="flex size-5 shrink-0 items-center justify-center rounded-sm text-icon-muted hover:bg-hover hover:text-icon pointer-coarse:size-8"
              >
                <XIcon />
              </DialogPrimitive.Close>
            </div>
            <div className="scroll-fade @container min-h-0 flex-1 overflow-y-auto">{children}</div>
          </>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogSection({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('px-4 pt-1 pb-4', className)} {...props} />;
}

/** The buttons that end a dialog, right-aligned under its content. */
export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex shrink-0 items-center justify-end gap-2 p-4', className)} {...props} />;
}
