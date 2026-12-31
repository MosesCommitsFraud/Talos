import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import type * as React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';

/* ── Tooltip ── */
/** How long the pointer rests before a tip shows, and for how long after one
 *  has closed the next one opens at once. */
export const TIP_DELAY = 600;
export const TIP_SKIP = 300;
export const TIP = 'tooltip-in pointer-events-none z-[90] max-w-80 rounded-sm bg-popover px-1.5 py-1 text-2xs font-medium tracking-[0.05px] break-words text-foreground tabular-nums shadow-floating select-none';

export const TooltipProvider = ({ children }: { children: React.ReactNode }) => (
  <TooltipPrimitive.Provider delayDuration={TIP_DELAY} skipDelayDuration={TIP_SKIP}>{children}</TooltipPrimitive.Provider>
);

export function Tooltip({ label, children, side = 'bottom', open, onOpenChange }: { label: React.ReactNode; children: React.ReactNode; side?: 'top' | 'bottom' | 'left' | 'right'; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  return (
    <TooltipPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={4}
          collisionPadding={8}
          className={cn(TIP, 'origin-[var(--radix-tooltip-content-transform-origin)]')}
        >
          {label}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

/** Something a control has to say right now, over it until it is settled. Comes
 *  and goes with its content, not with the pointer. */
export function Notice({ content, children }: { content: React.ReactNode; children: React.ReactNode }) {
  return (
    <TooltipPrimitive.Root open>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side="top"
          sideOffset={8}
          collisionPadding={8}
          className="z-[90] max-w-[min(22.5rem,calc(100vw-1rem))] rounded-lg bg-popover px-2.5 py-2 text-foreground shadow-floating"
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

/* ── On or off ──
   Two words side by side, the one that applies raised. It says its state in
   text, so nobody has to know which way a knob points. One click anywhere on
   it changes over. For a row of its own; lists and tables use `Checkbox`. */
export interface OnOffProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked: boolean;
  onCheckedChange: (on: boolean) => void;
}

export function OnOff({ checked, onCheckedChange, className, onClick, ...props }: OnOffProps) {
  const { t } = useTranslation();
  const side = (on: boolean) => (
    <span
      className={cn(
        'flex h-6 min-w-9 items-center justify-center rounded-sm px-2 pointer-coarse:h-8',
        on === checked
          ? 'bg-background text-foreground shadow-[0_0_0_0.5px_var(--border-strong)] dark:bg-layer-4'
          : 'text-faint group-hover/onoff:text-muted-foreground',
      )}
    >
      {t(on ? 'common.on' : 'common.off')}
    </span>
  );
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cn(
        'group/onoff inline-flex shrink-0 cursor-default items-center rounded-md bg-layer-1 p-0.5 text-sm font-medium shadow-hairline outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 dark:bg-layer-2',
        className,
      )}
      {...props}
    >
      {side(false)}
      {side(true)}
    </button>
  );
}

/* ── Checkbox ── */
export function Checkbox({ checked, onCheckedChange, className, onClick, ...props }: OnOffProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cn(
        // The hit area reaches past the 16 px box, without taking up room.
        "relative inline-flex size-4 shrink-0 cursor-default items-center justify-center rounded-sm outline-none after:absolute after:-inset-1.5 after:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 pointer-coarse:after:-inset-3",
        checked ? 'bg-contrast text-contrast-foreground' : 'shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-hover',
        className,
      )}
      {...props}
    >
      {checked && <CheckIcon className="size-3.5" strokeWidth={1.5} />}
    </button>
  );
}

/* Kbd lives in ./kbd — one keycap implementation for every hotkey in the app. */

/* ── Input ── */
export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'h-7 w-full min-w-0 rounded-md bg-background px-2 text-sm shadow-field outline-none placeholder:text-faint focus-visible:shadow-[0_0_0_1px_var(--ring)] focus-visible:outline-none disabled:opacity-50 pointer-coarse:h-9 pointer-coarse:text-[16px]',
        className,
      )}
      {...props}
    />
  );
}

/* ── Form field ──
   One input of a form with its name over it and, where it helps, a line under
   it saying what belongs in there. A form is a grid of these (`FormGrid`), so
   related fields share a row on a wide panel and stack on a narrow one — a
   field is never told apart only by a placeholder that vanishes on typing. */
export function Field({ label, hint, className, children }: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-sm font-medium text-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** Two columns of fields that fold to one when the panel is narrow. A field
 *  spans both with `className="@lg/form:col-span-2"`. */
export function FormGrid({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className="@container/form">
      <div className={cn('grid grid-cols-1 max-w-2xl gap-x-4 gap-y-5 @lg/form:grid-cols-2', className)} {...props} />
    </div>
  );
}

/* ── Textarea ── */
export function Textarea({ className, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        'min-h-20 w-full min-w-0 resize-y rounded-md bg-background p-2 text-sm shadow-field outline-none placeholder:text-faint focus-visible:shadow-[0_0_0_1px_var(--ring)] focus-visible:outline-none disabled:opacity-50 pointer-coarse:text-[16px]',
        className,
      )}
      {...props}
    />
  );
}

/* ── Skeleton ──
   Loading placeholder for a piece of text that has not arrived yet (today: the
   auto-generated session title, in the sidebar and the chat header).

   Pass `text` to size the bar off the words it stands in for: the text is laid
   out invisibly inside the bar (in the inherited font), so the placeholder
   inherits its real width and every row gets a bar of its own length instead of
   a uniform stub. Without it the bar falls back to a fixed width; `w-*` / `h-*`
   from the caller override either. A floor on the width keeps a one-word
   placeholder from rendering as a stub that reads like a glitch. */
export function Skeleton({ className, label, text, ...props }: React.HTMLAttributes<HTMLDivElement> & { label?: string; text?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      className={cn('skeleton-bar h-3.5', text ? 'inline-block min-w-16 max-w-full align-middle' : 'w-32', className)}
      {...props}
    >
      {/* Clipped by the bar's own overflow, so the taller line box of the text
          doesn't stretch it past the bar height. */}
      {text ? <span className="invisible whitespace-pre">{text}</span> : null}
    </div>
  );
}
