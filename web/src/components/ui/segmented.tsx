import { useLayoutEffect, useState } from 'react';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/** Measures the box of the element matching `selector` inside `container`, for
 *  a highlight that slides between options. Re-measures when `key` changes and
 *  whenever the container resizes (density, language or font changes). */
export function useActiveBox(container: HTMLElement | null, selector: string, key: unknown) {
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    if (!container) return;
    const el = container.querySelector<HTMLElement>(selector);
    const measure = () => {
      setBox(el ? { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight } : null);
    };
    measure();
    // A scroll list keeps its own size when its rows reflow, and the active
    // row can move without resizing, so watch every row.
    const ro = new ResizeObserver(measure);
    ro.observe(container);
    for (const child of Array.from(container.children)) ro.observe(child);
    return () => ro.disconnect();
  }, [container, selector, key]);
  return box;
}

/** The app's one segmented control: a track with the active option raised.
 *  Used wherever a view is scoped to one of a few values (a time range, a tab,
 *  a mode), so every such switch looks and moves the same. `size="sm"` is the
 *  compact form for toolbars and page headers. */
export function Segmented<T extends string>({ value, onChange, options, label, size = 'md', className }: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: React.ReactNode; title?: string }>;
  label?: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  // One raised thumb slides under the active option instead of each button
  // painting its own background, so switching reads as motion.
  const [track, setTrack] = useState<HTMLDivElement | null>(null);
  const pill = useActiveBox(track, '[aria-checked="true"]', `${value}|${options.length}`);
  return (
    <div
      ref={setTrack}
      role="radiogroup"
      aria-label={label}
      className={cn('relative inline-flex shrink-0 items-center rounded-md bg-layer-1 p-0.5 shadow-hairline dark:bg-layer-2', className)}
    >
      {pill && (
        <span
          aria-hidden
          className="absolute top-0.5 bottom-0.5 rounded-sm bg-background shadow-[0_0_0_0.5px_var(--border-strong)] transition-[left,width] duration-150 ease-out motion-reduce:transition-none dark:bg-layer-4"
          style={{ left: pill.left, width: pill.width }}
        />
      )}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          title={o.title}
          aria-label={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            'relative flex min-w-7 cursor-default items-center justify-center rounded-sm text-sm font-medium whitespace-nowrap [&_svg]:size-4 pointer-coarse:h-8',
            size === 'sm' ? 'h-5 px-2' : 'h-6 px-2.5',
            value === o.value ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
