import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Icon } from '@/lib/icons';
import { cn } from '@/lib/utils';

/* How the app shows figures, on every page that has any: the dock, usage,
 * users, monitoring.
 *
 *   Ledger   rows of name and value. A thin bar in a row says how it compares,
 *            and in a chart's ledger also names its colour, so no chart needs
 *            a legend of its own.
 *   Plot     a flat chart on a dotted ground: no axes and no grid. The line
 *            under it says where it starts, how high it goes, where it ends.
 *   TextTabs what a plot shows, as plain words over it.
 *   Meter    how much of a limit is used.
 *
 * One measure is drawn in the text colour; hues are for telling parts apart. */

export const INK = 'var(--icon)';

/** Width of an element, re-measured whenever it resizes. */
export function useWidth<T extends HTMLElement>(initial = 0) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export function TextTabs<T extends string>({ value, onChange, options, label, className }: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  label: string;
  className?: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cn('-mx-1 flex flex-wrap gap-0.5', className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            'h-4.5 cursor-default rounded-xs px-1 text-2xs outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-7',
            o.value === value ? 'font-medium text-foreground' : 'text-faint hover:text-muted-foreground',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ── Ledger ─────────────────────────────────────────────────────────────── */

const Roomy = createContext(false);

/** `roomy` for pages, the plain height for the dock. With `columns={2}` the
 *  rows stand in two columns as soon as there is room. */
export function Ledger({ roomy = false, columns = 1, className, children }: {
  roomy?: boolean;
  columns?: 1 | 2;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Roomy.Provider value={roomy}>
      <div className={cn('@container/ledger overflow-hidden rounded-md bg-background shadow-hairline', className)}>
        {/* Each cell draws the line above it and the one to its left; the
            outermost ones lie outside the frame. */}
        <div className={cn('-mt-px -ml-px grid grid-cols-1', columns === 2 && '@lg/ledger:grid-cols-2')}>{children}</div>
      </div>
    </Roomy.Provider>
  );
}

export interface LedgerRowProps {
  icon?: Icon;
  /** Colour of the icon and the bar: the row's colour in the chart above. */
  color?: string;
  label: ReactNode;
  /** A few quiet words after the name. */
  note?: ReactNode;
  /** 0–1, drawn as a thin bar. */
  share?: number;
  /** Stands where the bar would. */
  mark?: ReactNode;
  value: ReactNode;
  /** The share in words, after the value. */
  percent?: ReactNode;
  warn?: boolean;
  /** Steps back while another row is pointed at. */
  dim?: boolean;
  active?: boolean;
  title?: string;
  onClick?: () => void;
  onPointerEnter?: () => void;
}

export function LedgerRow({ icon: Mark, color = INK, label, note, share, mark, value, percent, warn, dim, active, title, onClick, onPointerEnter }: LedgerRowProps) {
  const roomy = useContext(Roomy);
  const look = cn(
    'flex w-full min-w-0 items-center gap-2 border-t-[0.5px] border-l-[0.5px] border-border-muted text-left text-sm leading-4',
    roomy ? 'min-h-9 px-4 py-1.5' : 'min-h-7 px-3 py-1',
    active && 'bg-layer-1',
    dim && '*:opacity-60',
  );
  const body = (
    <>
      {Mark && <Mark className="size-3.5 shrink-0" style={{ color }} />}
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span className={cn('min-w-0 truncate', active && 'font-medium')}>{label}</span>
        {note && <span className="min-w-0 truncate text-2xs text-faint tabular-nums">{note}</span>}
      </span>
      {mark}
      {share != null && (
        <span aria-hidden className={cn('h-[3px] w-[18%] max-w-29 min-w-11 shrink-0 overflow-hidden rounded-full bg-layer-3', roomy && 'w-[26%] max-w-40')}>
          {share > 0 && (
            <span className="block h-full min-w-0.5 rounded-full transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${Math.min(1, share) * 100}%`, background: color }} />
          )}
        </span>
      )}
      <span className={cn('min-w-11 shrink-0 text-end font-medium tabular-nums', warn && 'text-destructive')}>{value}</span>
      {percent != null && <span className="w-9 shrink-0 text-end text-2xs text-faint tabular-nums">{percent}</span>}
    </>
  );
  return onClick ? (
    <button type="button" aria-pressed={active} title={title} onClick={onClick} onPointerEnter={onPointerEnter} className={cn(look, 'cursor-default outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring')}>
      {body}
    </button>
  ) : (
    <div title={title} onPointerEnter={onPointerEnter} className={look}>{body}</div>
  );
}

/* ── Plot ───────────────────────────────────────────────────────────────── */

/** The dotted ground every chart stands on. */
export function Plot({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('relative min-w-0 rounded-md bg-layer-1 px-2.5 pt-2 pb-1.5 shadow-hairline-muted', className)}>{children}</div>;
}

/** Where the chart starts, its highest value, where it ends. */
export function PlotFoot({ start, peak, end }: { start: ReactNode; peak?: ReactNode; end: ReactNode }) {
  return (
    <div className="mt-1.5 grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-[0.625rem] leading-3.5 text-faint tabular-nums">
      <span className="truncate">{start}</span>
      <span className="truncate">{peak}</span>
      <span className="truncate text-end">{end}</span>
    </div>
  );
}

export interface PlotBar {
  key: string;
  /** Stacked from the bottom up. */
  values: number[];
}

/** Bars, one per day, hour or turn. Which one is pointed at belongs to the
 *  caller, so the figures around the plot can follow it. */
export function BarPlot({ bars, colors = [INK], height = 44, max, at, onAt, label, empty }: {
  bars: PlotBar[];
  colors?: string[];
  height?: number;
  /** Top of the scale; default the highest bar. */
  max?: number;
  at: number | null;
  onAt: (i: number | null) => void;
  label: string;
  empty?: string;
}) {
  const sums = bars.map((b) => b.values.reduce((a, v) => a + v, 0));
  const top = max || Math.max(...sums, 0) || 1;
  const nothing = sums.every((s) => s <= 0);
  return (
    <div role="img" aria-label={label} className={cn('dot-matrix relative flex items-end', bars.length > 60 ? 'gap-px' : 'gap-0.5')} style={{ height }} onPointerLeave={() => onAt(null)}>
      {bars.map((b, i) => (
        <div
          key={b.key}
          className={cn('flex h-full min-w-px flex-1 flex-col-reverse items-center transition-opacity duration-150', at != null && at !== i && 'opacity-35')}
          onPointerEnter={() => onAt(i)}
          onPointerDown={() => onAt(i)}
        >
          {sums[i] <= 0 ? <span className="h-px w-full max-w-7 bg-layer-4" /> : b.values.map((v, k) => v > 0 && (
            <span
              key={k}
              className="block w-full max-w-7 rounded-[1px] not-first:mb-px"
              style={{ height: `${(v / top) * 100}%`, minHeight: 2, background: colors[k % colors.length], opacity: colors.length > 1 || at === i ? 1 : 0.8 }}
            />
          ))}
        </div>
      ))}
      {nothing && empty && <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-faint">{empty}</span>}
    </div>
  );
}

/** A value over time in a line of a table: no axes, only the course. */
export function Sparkline({ values, color = INK, width = 72, height = 16 }: {
  values: Array<number | null>;
  color?: string;
  width?: number;
  height?: number;
}) {
  const id = useId();
  const max = Math.max(1e-9, ...values.map((v) => v ?? 0));
  const y = (v: number) => height - 1 - (v / max) * (height - 2.5);
  const x = (i: number) => (values.length <= 1 ? width : (i / (values.length - 1)) * width);
  let line = '';
  let area = '';
  let from: number | null = null;
  values.forEach((v, i) => {
    if (v != null) {
      line += `${from == null ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      area += `${from == null ? `M${x(i).toFixed(1)},${height}L` : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      from ??= i;
    }
    if (from != null && (v == null || i === values.length - 1)) {
      area += `L${x(v == null ? i - 1 : i).toFixed(1)},${height}Z`;
      from = null;
    }
  });
  return (
    <svg width={width} height={height} className="block shrink-0" aria-hidden>
      <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={color} stopOpacity={0.16} />
        <stop offset="100%" stopColor={color} stopOpacity={0} />
      </linearGradient>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.25} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** How much of a limit is used. Turns red once it is reached. */
export function Meter({ value, max, label }: { value: number; max: number; label: string }) {
  const part = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="h-2 w-full overflow-hidden rounded-[2px] bg-layer-3">
      <div className={cn('h-full rounded-[2px] transition-[width] duration-300 motion-reduce:transition-none', part >= 1 ? 'bg-destructive' : 'bg-icon')} style={{ width: `${part * 100}%` }} />
    </div>
  );
}

export function usePeak() {
  const { t } = useTranslation();
  return (value: string) => t('charts.peak', { value });
}
