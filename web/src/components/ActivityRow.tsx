import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { Collapse } from './ui/collapse';

/* The quiet lines a turn's work is told in: 28 px high, no icon and no frame,
   what was done in grey and what it was done to in the text colour. The arrow
   shows up under the pointer; what opens hangs on a hairline that closes it
   again when clicked. */

/** The small triangle of a row that opens. */
export function RowArrow({ open }: { open: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-4 shrink-0 items-center justify-center text-icon-muted opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100 pointer-coarse:opacity-100',
        open && 'opacity-100',
      )}
    >
      <svg viewBox="0 0 5 6" className={cn('h-1.5 w-[5px]', open && 'rotate-90')}>
        <path d="M0.6 0.5v5L4.7 3z" fill="currentColor" stroke="currentColor" strokeWidth="0.6" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

/** Words that ended badly, spelled out at the end of their row. */
export function FailBadge({ children }: { children: ReactNode }) {
  return (
    <span className="ms-1 inline-flex h-5 shrink-0 items-center rounded-sm bg-destructive-soft px-[5px] text-2xs font-medium text-destructive">
      {children}
    </span>
  );
}

/** One line of text that changes in place: the old words roll up and out, the
 *  new ones roll in from below, and the line's width glides along, so whatever
 *  stands behind it travels instead of jumping. `id` says when the words are
 *  different ones; everything else re-renders without a movement. */
export function RollingLabel({ id, children, className, textClassName }: {
  id: string;
  children: ReactNode;
  className?: string;
  /** For the words themselves: a shimmer has to sit on the element that moves. */
  textClassName?: string;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const now = { id, node: children, textClassName };
  const shown = useRef(now);
  const width = useRef<number | null>(null);
  const [leaving, setLeaving] = useState<typeof now | null>(null);
  // Read during render, so the outgoing words are in the very frame that
  // brings the new ones.
  const before = shown.current.id !== id ? shown.current : leaving;
  const out = before && before.id !== id ? before : null;

  useLayoutEffect(() => {
    const previous = shown.current;
    shown.current = now;
    const el = box.current;
    if (!el) return;
    if (width.current == null) {
      width.current = el.getBoundingClientRect().width;
      return;
    }
    if (previous.id === id) return;
    const from = width.current;
    const to = el.getBoundingClientRect().width;
    width.current = to;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setLeaving(null);
      return;
    }
    setLeaving(previous);
    if (from !== to) {
      el.animate([{ width: `${from}px` }, { width: `${to}px` }], { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' });
    }
  });

  return (
    // About 7 px a letter: close enough to tell the light how far it has to go.
    <span ref={box} style={{ '--shimmer-span': id.length * 7 + 140 } as CSSProperties} className={cn('fade-end relative -me-4 block min-w-0 pe-4 leading-5', className)}>
      {out && (
        <span key={`out-${out.id}`} aria-hidden className={cn('roll-out', out.textClassName)} onAnimationEnd={() => setLeaving(null)}>
          {out.node}
        </span>
      )}
      <span key={id} className={cn('inline-block', out && 'roll-in', textClassName)}>
        {children}
      </span>
    </span>
  );
}

/** A row that opens, and what it opens to. `rail` hangs the content on the
 *  hairline; a console or a picture brings its own edge and goes without. */
export function ActivityRow({
  label,
  labelId,
  after,
  live = false,
  open,
  onOpenChange,
  ariaLabel,
  rail = false,
  children,
}: {
  label: ReactNode;
  /** Changes when the words do, see RollingLabel. Without it the label takes
   *  care of its own movement. */
  labelId?: string;
  after?: ReactNode;
  live?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ariaLabel?: string;
  rail?: boolean;
  children?: ReactNode;
}) {
  // Mounted on the first opening and kept, so closing can move and a long turn
  // does not lay out output nobody asked for.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const opens = children != null && children !== false;
  return (
    <div data-activity-row className="min-w-0">
      <button
        type="button"
        aria-expanded={opens ? open : undefined}
        aria-label={ariaLabel}
        disabled={!opens}
        onClick={() => onOpenChange(!open)}
        className="group/row flex h-7 max-w-full min-w-0 cursor-default items-center gap-1 rounded-sm text-start text-sm font-normal text-muted-foreground outline-offset-0 pointer-coarse:h-9"
      >
        {labelId === undefined ? label : (
          <RollingLabel id={labelId} textClassName={live ? 'shimmer-text' : undefined}>
            {label}
          </RollingLabel>
        )}
        {after}
        {opens && <RowArrow open={open} />}
      </button>
      {opens && (
        <Collapse open={open}>
          {mounted && (rail ? <Rail onClose={() => onOpenChange(false)}>{children}</Rail> : children)}
        </Collapse>
      )}
    </div>
  );
}

/** Content hung on a hairline. The line is a button: from the end of a long
 *  list it is closer than the row that opened it. */
export function Rail({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <div className="relative ps-3.5">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden
        onClick={onClose}
        className="group/rail absolute inset-y-1 start-0 w-2.5 cursor-default ps-0.5"
      >
        <span className="block h-full w-px bg-border-muted group-hover/rail:bg-border-strong" />
      </button>
      {children}
    </div>
  );
}
