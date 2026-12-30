import { useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/** Charts for the usage pages (admin Users, Settings → Usage), drawn as the
 *  monitoring charts are (components/monitoring/LineChart.tsx): a solid
 *  baseline, dashed hairline gridlines, 10px muted tabular axis labels, thin
 *  marks in the --viz-* colours, the same popover tooltip. */

/** Series colours, fixed per measure so a measure keeps its colour on every
 *  page: the monitoring palette (components/monitoring/metrics.ts), in order. */
export const VIZ = {
  tokens: 'var(--viz-answer)',
  turns: 'var(--viz-tools)',
  tools: 'var(--viz-wait)',
  users: 'var(--viz-prep)',
  time: 'var(--viz-prep)',
} as const;

/** Categorical order for share bars (modes, models). */
export const VIZ_ORDER = ['var(--viz-answer)', 'var(--viz-tools)', 'var(--viz-thinking)', 'var(--viz-wait)', 'var(--viz-prep)'];

/** Failed share inside a breakdown bar. */
export const VIZ_ERROR = 'var(--destructive)';

/** Bars of a ranked list: neutral, so colour stays with the charts and the
 *  red failure tail stands out. */
export const RANK_BAR = 'color-mix(in srgb, var(--foreground) 42%, transparent)';

/** Track behind a thin bar. */
export const TRACK = 'color-mix(in srgb, var(--foreground) 7%, transparent)';

/** Width of an element, re-measured whenever it resizes. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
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

/** Gridline step for an axis up to `top`: 1, 2, 2.5 or 5 times a power of
 *  ten, about four lines high; whole numbers for counts. */
function niceStep(top: number, integer: boolean) {
  if (top <= 0) return 1;
  const raw = top / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((s) => s * mag >= raw) ?? 10) * mag;
  return integer ? Math.max(1, Math.ceil(step)) : step;
}

/** A rect with only its top corners rounded. */
function topRounded(x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h));
  if (rr < 0.5) return `M${x},${y}h${w}v${h}h${-w}Z`;
  return `M${x},${y + h}V${y + rr}A${rr},${rr} 0 0 1 ${x + rr},${y}H${x + w - rr}A${rr},${rr} 0 0 1 ${x + w},${y + rr}V${y + h}Z`;
}

export interface BarDatum {
  key: string;
  value: number;
  /** Tooltip heading (the day, the hour, …). */
  title: string;
  /** Further tooltip lines (the other measures of that day). */
  extra?: Array<{ label: string; value: string }>;
}

/** One measure as slim vertical bars. `axis` draws the y gridlines with
 *  labels (the main chart); without it only the baseline (small multiples).
 *  Hovering a column brings it forward and shows its tooltip. */
export function Bars({
  data,
  color,
  label,
  format,
  xLabel,
  xTicks,
  axis = true,
  height = 180,
  empty,
  className,
}: {
  data: BarDatum[];
  color: string;
  /** Name of the measure, first line of the tooltip. */
  label: string;
  format: (v: number) => string;
  xLabel: (i: number) => string;
  /** Which bars get an axis label; default: a few evenly spaced. */
  xTicks?: number[];
  axis?: boolean;
  height?: number;
  empty?: string;
  className?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const n = data.length;
  const top = Math.max(0, ...data.map((d) => d.value));
  const hasData = top > 0;
  const integer = data.every((d) => Number.isInteger(d.value));
  const step = niceStep(top, integer);
  const max = hasData ? step * Math.ceil(top / step) : 1;
  const lines = Math.round(max / step);
  // Fractions of `max` the gridlines sit at; every other one is labelled.
  const grid = axis ? Array.from({ length: lines + 1 }, (_, i) => i / lines) : [0];
  const labelled = (i: number) => (lines - i) % 2 === 0 || lines <= 3;
  const padL = axis ? Math.max(28, format(max).length * 6 + 12) : 0;
  const padR = 0;
  const padT = axis ? 8 : 4;
  const padB = 18;
  const w = Math.max(0, width - padL - padR);
  const h = height - padT - padB;
  const slot = n ? w / n : 0;
  // Slim bars with air between them, so 7 days don't turn into slabs and
  // 90 days stay a readable comb.
  const barW = Math.max(1, Math.min(slot * (slot > 12 ? 0.36 : 0.6), axis ? 8 : 12));
  const radius = Math.min(2.5, barW / 2);
  const y = (v: number) => padT + h - (v / max) * h;
  const center = (i: number) => padL + i * slot + slot / 2;

  const ticks = xTicks ?? (() => {
    if (n === 0) return [];
    if (n <= 8 && width > 360) return data.map((_, i) => i);
    const count = Math.min(n, width > 520 ? 5 : 3);
    if (count <= 1) return [0];
    return Array.from({ length: count }, (_, k) => Math.round(((n - 1) * k) / (count - 1)));
  })();
  const sparse = ticks.length < n;

  const pick = (e: React.PointerEvent) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    if (px < padL || px > padL + w || !n) return setHover(null);
    setHover(Math.min(n - 1, Math.floor((px - padL) / slot)));
  };

  const hovered = hover != null ? data[hover] : null;
  const hx = hover != null ? center(hover) : 0;

  return (
    <div ref={ref} className={cn('relative w-full select-none', className)}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          className="block"
          role="img"
          aria-label={label}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => setHover(null)}
        >
          {grid.map((f, i) => (
            <g key={f}>
              <line
                x1={padL}
                x2={padL + w}
                y1={y(f * max)}
                y2={y(f * max)}
                stroke="var(--border)"
                strokeWidth={1}
                strokeDasharray={i === 0 ? undefined : '2 4'}
              />
              {axis && labelled(i) && (
                <text
                  x={padL - 8}
                  y={y(f * max)}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="fill-muted-foreground text-[10px] tabular-nums"
                >
                  {hasData || i === 0 ? format(f * max) : ''}
                </text>
              )}
            </g>
          ))}
          {hover != null && (
            <line
              x1={hx}
              x2={hx}
              y1={padT}
              y2={padT + h}
              stroke="var(--muted-foreground)"
              strokeWidth={1}
              strokeDasharray="2 3"
              opacity={0.6}
            />
          )}
          <g>
            {data.map((d, i) => {
              if (d.value <= 0) return null;
              const y1 = Math.min(y(d.value), padT + h - 1.5);
              return (
                <path
                  key={d.key}
                  d={topRounded(center(i) - barW / 2, y1, barW, padT + h - y1, radius)}
                  fill={color}
                  opacity={hover == null || hover === i ? 1 : 0.4}
                  className="transition-opacity duration-150"
                />
              );
            })}
          </g>
          {ticks.map((i, k) => {
            const anchor = sparse && k === 0 ? 'start' : sparse && k === ticks.length - 1 ? 'end' : 'middle';
            const tx = anchor === 'start' ? padL + i * slot : anchor === 'end' ? padL + (i + 1) * slot : center(i);
            return (
              <text
                key={i}
                x={tx}
                y={height - 4}
                textAnchor={anchor}
                className="fill-muted-foreground text-[10px] tabular-nums"
              >
                {xLabel(i)}
              </text>
            );
          })}
        </svg>
      )}
      {width === 0 && <div style={{ height }} />}
      {!hasData && empty && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center text-xs text-muted-foreground"
          style={{ height: height - padB, paddingLeft: padL }}
        >
          {empty}
        </div>
      )}
      {hovered && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-md bg-popover shadow-overlay px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
          style={hx > width / 2 ? { right: width - hx + 8 } : { left: hx + 8 }}
        >
          <div className="mb-0.5 text-[10px] text-muted-foreground tabular-nums">{hovered.title}</div>
          <div className="flex items-center gap-1.5">
            <span className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: color }} />
            <span>{label}</span>
            <span className="ml-auto pl-4 font-medium tabular-nums">{format(hovered.value)}</span>
          </div>
          {hovered.extra?.map((e) => (
            <div key={e.label} className="flex items-center gap-1.5 text-muted-foreground">
              <span className="w-3 shrink-0" />
              <span>{e.label}</span>
              <span className="ml-auto pl-4 tabular-nums">{e.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Parts of a whole as one thin segmented bar (2px gaps), keyed below by
 *  dot, name, count and share. Colours follow the entry's position in a
 *  fixed order (VIZ_ORDER), never its rank. */
export function ShareBar({ items, format }: {
  items: Array<{ key: string; label: string; value: number; color: string }>;
  format: (v: number) => string;
}) {
  const total = items.reduce((a, b) => a + b.value, 0) || 1;
  return (
    <div className="py-3">
      <div className="flex h-2 gap-0.5 overflow-hidden rounded-full" aria-hidden>
        {items.map((it) => (
          <span
            key={it.key}
            className="h-full first:rounded-l-full last:rounded-r-full"
            style={{ width: `${(it.value / total) * 100}%`, background: it.color, minWidth: it.value > 0 ? 2 : 0 }}
          />
        ))}
      </div>
      <ul className="mt-3 space-y-1.5">
        {items.map((it) => (
          <li key={it.key} className="flex items-center gap-2 text-sm">
            <span className="size-2 shrink-0 rounded-full" style={{ background: it.color }} />
            <span className="min-w-0 flex-1 truncate" title={it.label}>{it.label}</span>
            <span className="text-muted-foreground tabular-nums">{format(it.value)}</span>
            <span className="w-10 text-right text-xs text-muted-foreground tabular-nums">
              {Math.round((it.value / total) * 100)}%
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
