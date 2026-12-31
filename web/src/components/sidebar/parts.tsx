import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Session } from '@/api/types';
import type { SortMode } from '@/state/prefs';
import { cn, timestampMs } from '@/lib/utils';
import { Spinner } from '../ui/spinner';

/** One row of the sidebar: 28 px, muted until the pointer is on it. */
export const ROW =
  'relative flex h-7 w-full items-center rounded-md text-sm leading-4 text-muted-foreground hover:bg-hover hover:text-foreground data-[state=open]:bg-hover data-[state=open]:text-foreground has-[[data-state=open]]:bg-hover has-[[data-state=open]]:text-foreground pointer-coarse:h-10';
export const ROW_ACTIVE = 'bg-pressed text-foreground hover:bg-pressed data-[state=open]:bg-pressed has-[[data-state=open]]:bg-pressed';
/** Rows of one group stand 3 px apart, groups 18 px. */
export const GROUP = 'mb-[1.125rem] flex flex-col gap-[3px]';
/** A group's name, quieter than its rows. All of it folds the group. */
export const HEADER =
  'group/head relative flex h-7 shrink-0 items-center rounded-md text-sm leading-4 text-faint hover:bg-hover hover:text-muted-foreground has-[[data-state=open]]:bg-hover pointer-coarse:h-10';
/** The rest of a long list, or of what is folded away. */
export const MORE_ROW =
  'flex h-7 w-full items-center rounded-md px-2 text-left text-sm leading-4 font-medium text-faint outline-none hover:bg-hover hover:text-muted-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:h-10';
/** The small square buttons at a row's or a header's end. */
export const END_BUTTON =
  'flex size-5 shrink-0 items-center justify-center rounded-sm text-icon-muted outline-none hover:bg-hover hover:text-icon focus-visible:outline-2 focus-visible:outline-ring aria-expanded:bg-hover aria-expanded:text-icon pointer-coarse:size-8 [&_svg]:size-4';
/** Where a header's buttons are not needed all the time. */
export const ON_HEAD_HOVER =
  'opacity-0 group-hover/head:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100';

/** A name typed in place of a row: Enter or leaving saves, Escape gives up. */
export function RowInput({
  initial = '',
  placeholder,
  onDone,
  className,
}: {
  initial?: string;
  placeholder?: string;
  /** The text, or null when it was given up. */
  onDone: (value: string | null) => void;
  className?: string;
}) {
  const [draft, setDraft] = useState(initial);
  const done = useRef(false);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      autoFocus
      value={draft}
      placeholder={placeholder}
      onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(draft.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(draft.trim());
        if (e.key === 'Escape') finish(null);
      }}
      className={cn(
        // Written in the row itself, no field drawn round it.
        'h-7 w-full shrink-0 rounded-md bg-pressed px-2 text-sm font-medium text-foreground outline-none placeholder:font-normal placeholder:text-faint pointer-coarse:h-10',
        className,
      )}
    />
  );
}

/** The head of a group: its name, which folds and unfolds it, how many are in
 *  there while it is folded, and the group's own buttons at the end. */
export function GroupHeader({ label, count, folded, onToggle, children }: {
  label: string;
  count: number;
  folded: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  return (
    <div className={HEADER}>
      <button
        type="button"
        aria-expanded={!folded}
        onClick={onToggle}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md ps-2 pe-1 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span className="min-w-0 truncate">{label}</span>
        {folded && count > 0 && (
          <span className="flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-layer-3 px-1 text-[0.625rem] leading-none text-faint tabular-nums">
            {count}
          </span>
        )}
      </button>
      {children && <div className="flex shrink-0 items-center gap-0.5 pe-1">{children}</div>}
    </div>
  );
}

export function compareSessions(mode: SortMode) {
  return (a: Session, b: Session) => {
    if (mode === 'newest') return timestampMs(b.created_at) - timestampMs(a.created_at);
    if (mode === 'name') return (a.name || '').localeCompare(b.name || '');
    return timestampMs(b.last_message_at ?? b.updated_at) - timestampMs(a.last_message_at ?? a.updated_at);
  };
}

function isTypingTarget(element: Element | null) {
  return element instanceof HTMLElement
    && (element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName));
}

/** The chat menu's letters, live while the mouse rests on a row. Never while
 *  something is being typed: with the cursor in the composer the letter belongs
 *  there, and a "d" must not delete a chat because the mouse happens to sit on it.
 *  An open menu or dialog answers for itself. */
export function useHoverShortcuts(run: (key: string) => boolean, enabled: boolean) {
  const runRef = useRef(run);
  runRef.current = run;
  const stopRef = useRef<(() => void) | null>(null);
  const stop = () => {
    stopRef.current?.();
    stopRef.current = null;
  };
  useEffect(() => stop, []);
  useEffect(() => {
    if (!enabled) stop();
  }, [enabled]);
  return {
    onMouseEnter: () => {
      stop();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.repeat) return;
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.key.length !== 1) return;
        if (isTypingTarget(document.activeElement)) return;
        if (document.querySelector('[role="menu"],[role="dialog"],[role="alertdialog"]')) return;
        if (runRef.current(event.key.toLowerCase())) event.preventDefault();
      };
      window.addEventListener('keydown', onKeyDown);
      stopRef.current = () => window.removeEventListener('keydown', onKeyDown);
    },
    onMouseLeave: stop,
  };
}

/** What is going on in a chat or a project. */
export type RowStatus = 'working' | 'awaiting' | 'unread';

/** The mark at a row's end: accent when something finished or is unread, yellow
 *  when a chat waits for the user, the spinner while it is being answered. */
export function StatusMark({ status, label }: { status: RowStatus; label: string }) {
  if (status === 'working') return <Spinner className="size-3.5" label={label} />;
  return (
    <span
      role="img"
      aria-label={label}
      className={cn('size-[7px] shrink-0 rounded-full', status === 'awaiting' ? 'bg-warning' : 'bg-primary')}
    />
  );
}

/** Splits a list of chats into top-level rows and the forks nested under each.
 *  Forks of forks sit flat under the chat they all started from, since the
 *  sidebar has no width for deeper indents. A fork whose source is not in this
 *  list (deleted, archived, pinned or filed elsewhere) is simply a row of its own. */
export function nestForks(list: Session[]) {
  const byId = new Map(list.map((s) => [s.id, s]));
  const rootOf = (session: Session) => {
    const seen = new Set([session.id]);
    let current = session;
    for (;;) {
      const parent = current.forked_from ? byId.get(current.forked_from) : undefined;
      if (!parent || seen.has(parent.id)) return current;
      seen.add(parent.id);
      current = parent;
    }
  };
  const roots: Session[] = [];
  const forks = new Map<string, Session[]>();
  for (const session of list) {
    const root = rootOf(session);
    if (root === session) roots.push(session);
    else forks.set(root.id, [...(forks.get(root.id) ?? []), session]);
  }
  return { roots, forks };
}

/** Width of the fade a clipped title ends in. */
const TITLE_FADE_PX = 16;

/** A title too long for its row ends in a short fade, then slowly pans only the
 *  hidden portion on hover. The animation stops at the end so the full title can
 *  be read without looping, and goes the fade's width further so the last letters
 *  end up clear of it. */
export function RowTitle({ children }: { children: string }) {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const animationRef = useRef<Animation | null>(null);
  const [overflows, setOverflows] = useState(false);

  const stop = () => {
    animationRef.current?.cancel();
    animationRef.current = null;
  };
  const start = () => {
    stop();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    const hidden = Math.ceil(text.offsetWidth - viewport.clientWidth);
    if (hidden <= 1) return;
    const distance = hidden + TITLE_FADE_PX;
    // Roughly 22 px/s plus a short initial pause: calm enough to read, without
    // making moderately long titles take forever to reveal.
    const duration = Math.max(4_000, (distance / 22) * 1_000 + 1_200);
    animationRef.current = text.animate(
      [
        { transform: 'translateX(0)', offset: 0 },
        { transform: 'translateX(0)', offset: 0.14 },
        { transform: `translateX(-${distance}px)`, offset: 1 },
      ],
      { duration, easing: 'ease-in-out', fill: 'forwards' },
    );
  };

  useEffect(() => stop, []);

  // Fading only what is actually clipped: the row makes room for the three dots
  // on hover, so a title can start overflowing without having changed.
  useEffect(() => {
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    const measure = () => setOverflows(text.offsetWidth > viewport.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(text);
    return () => observer.disconnect();
  }, []);

  return (
    <span
      ref={viewportRef}
      className="min-w-0 flex-1 overflow-hidden whitespace-nowrap"
      style={
        overflows
          ? { maskImage: `linear-gradient(to right, black calc(100% - ${TITLE_FADE_PX}px), transparent)` }
          : undefined
      }
      onMouseEnter={start}
      onMouseLeave={stop}
    >
      <span ref={textRef} className="inline-block">{children}</span>
    </span>
  );
}
