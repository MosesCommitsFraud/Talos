import type * as React from 'react';
import { cn } from '@/lib/utils';
import { Spinner } from './spinner';

/* Three small marks, used the same way on every page:
     Badge   what something is: a role, a kind, a version. Never a state.
     Count   how many.
     Status  how something is doing, in plain words. A dot stands before them
             only where someone should look, or where the words are about a
             connection (`live`). What is done, idle or fine carries none. */

const BADGE_TONES = {
  default: 'bg-layer-2 text-muted-foreground shadow-hairline',
  /** On a surface that is grey already. */
  subtle: 'bg-layer-3 text-muted-foreground',
  accent: 'bg-primary text-primary-foreground',
  danger: 'bg-destructive-soft text-destructive shadow-[0_0_0_0.5px_var(--destructive-line)]',
};

export function Badge({ tone = 'default', className, ...props }: React.HTMLAttributes<HTMLSpanElement> & { tone?: keyof typeof BADGE_TONES }) {
  return (
    <span
      className={cn(
        'inline-flex h-4 max-w-full shrink-0 items-center gap-1 rounded-[2px] px-1 text-2xs leading-none font-medium tracking-[0.05px] whitespace-nowrap tabular-nums [&>svg]:size-3 [&>svg]:shrink-0',
        BADGE_TONES[tone],
        className,
      )}
      {...props}
    />
  );
}

export function Count({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn('inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[3px] bg-layer-2 px-1 text-2xs leading-none font-medium text-muted-foreground tabular-nums', className)}
      {...props}
    />
  );
}

const DOT_TONES = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  accent: 'bg-primary',
  neutral: 'bg-faint',
  /** Switched off: there, but empty. */
  off: 'shadow-[inset_0_0_0_1px_var(--faint)]',
};
export type DotTone = keyof typeof DOT_TONES;

export function Dot({ tone, className, ...props }: { tone: DotTone } & React.HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn('inline-block size-1.5 shrink-0 rounded-full', DOT_TONES[tone], className)} {...props} />;
}

export function Status({ tone, busy, live, className, children, ...props }: {
  tone: DotTone;
  /** The health of a connection: a dot in every state. */
  live?: boolean;
  /** The model is at it right now: the spinner takes the dot's place. */
  busy?: boolean;
} & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn('inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap', tone === 'danger' ? 'text-destructive' : 'text-muted-foreground', className)}
      {...props}
    >
      {busy ? <Spinner className="size-3" /> : (live || tone === 'warning' || tone === 'danger' || tone === 'accent') && <Dot tone={tone} />}
      {children}
    </span>
  );
}
