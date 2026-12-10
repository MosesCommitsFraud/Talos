import { useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/** Bar charts for the usage pages (admin Users, Settings → Usage). Drawn in
 *  the monitoring charts' manner (components/monitoring/LineChart.tsx): a
 *  solid baseline, dashed hairline gridlines, 10px muted tabular axis labels,
 *  a tooltip with a swatch per series. Bars get rounded tops and a 2px gap
 *  between stacked segments.
 *
 *  Colours: one primary series, one muted secondary mixed from it against
 *  the card, so both themes get their own step without extra tokens. */

export const CHART_PRIMARY = 'var(--primary)';
export const CHART_SECONDARY = 'color-mix(in oklab, var(--primary) 40%, var(--card))';
/** Error share inside a breakdown bar. */
export const CHART_ERROR = 'color-mix(in oklab, var(--destructive-foreground) 80%, var(--card))';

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

/** Round the top of the axis up to a tidy number, as LineChart does. */
function niceMax(top: number) {
  if (top <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(top));
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  return (steps.find((s) => s * mag >= top) ?? 10) * mag;
}

/** A rect with only its top corners rounded. */
function topRounded(x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h));
  if (rr < 0.5) return `M${x},${y}h${w}v${h}h${-w}Z`;
  return `M${x},${y + h}V${y + rr}A${rr},${rr} 0 0 1 ${x + rr},${y}H${x + w - rr}A${rr},${rr} 0 0 1 ${x + w},${y + rr}V${y + h}Z`;
}

export interface BarSeries {
  key: string;
  label: string;
  color: string;
}

export interface BarDatum {
  key: string;
  /** Tooltip heading (the day, the hour, …). */
  title: string;
  /** One value per series, bottom segment first. */
  values: number[];
  /** Further tooltip lines without a bar of their own (turns, tool calls). */
  extra?: Array<{ label: string; value: string }>;
}

/** Vertical bars, stacked when there is more than one series. Fills its
 *  container's width. Hovering a column highlights it and shows every
 *  series' value plus `extra`. */
export function BarChart({
  data,
  series,
  format,
  tipFormat,
  xLabel,
  xTicks,
  height = 160,
  label,
  empty,
  className,
}: {
  data: BarDatum[];
  series: BarSeries[];
  format: (v: number) => string;
  /** Tooltip values; defaults to `format`. */
  tipFormat?: (v: number) => string;
  /** Text under the axis for the bar at `i`. */
  xLabel: (i: number) => string;
  /** Which bars get an axis label; default: a few evenly spaced. */
  xTicks?: number[];
  height?: number;
  label?: string;
  empty?: string;
  className?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const n = data.length;
  const top = Math.max(0, ...data.map((d) => d.values.reduce((a, b) => a + b, 0)));
  const max = niceMax(top);
  const hasData = top > 0;

  const compactAxis = height < 120;
  const grid = compactAxis ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
  const labelled = (i: number) => (compactAxis ? i !== 1 : i % 2 === 0);
  const padL = Math.min(52, Math.max(22, format(max).length * 6 + 10));
  const padR = 2;
  const padT = 6;
  const padB = 18;
  const w = Math.max(0, width - padL - padR);
  const h = height - padT - padB;
  const slot = n ? w / n : 0;
  // Gaps and rounding shrink with the slot, so 90 days stay legible and 7
  // days don't turn into slabs.
  const gap = slot >= 6 ? Math.min(6, Math.max(1.5, slot * 0.22)) : slot >= 3 ? 1 : 0;
  const barW = Math.max(0.5, Math.min(slot - gap, 40));
  const radius = barW >= 4 ? Math.min(4, barW / 3) : 0;
  const y = (v: number) => padT + h - (v / max) * h;
  const barX = (i: number) => padL + i * slot + (slot - barW) / 2;

  const ticks = xTicks ?? (() => {
    if (n === 0) return [];
    const count = Math.min(n, width > 480 ? 5 : 3);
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
  const hx = hover != null ? padL + hover * slot + slot / 2 : 0;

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
              {labelled(i) && (
                <text
                  x={padL - 6}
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
            <rect
              x={padL + hover * slot}
              y={padT}
              width={slot}
              height={h}
              rx={Math.min(4, slot / 2)}
              fill="color-mix(in srgb, var(--foreground) 6%, transparent)"
            />
          )}
          {data.map((d, i) => {
            const x = barX(i);
            const lastIdx = d.values.reduce((acc, v, k) => (v > 0 ? k : acc), -1);
            let base = 0;
            return (
              <g key={d.key}>
                {d.values.map((v, k) => {
                  if (v <= 0) return null;
                  const y0 = y(base);
                  base += v;
                  let y1 = Math.min(y(base), y0 - 1.5);
                  const isTop = k === lastIdx;
                  // A surface gap between stacked segments, when there is room.
                  const segH = y0 - y1;
                  const sep = !isTop && segH > 4 ? 2 : 0;
                  y1 += sep;
                  return (
                    <path
                      key={series[k]?.key ?? k}
                      d={isTop ? topRounded(x, y1, barW, y0 - y1, radius) : `M${x},${y1}h${barW}V${y0}h${-barW}Z`}
                      fill={series[k]?.color ?? CHART_PRIMARY}
                    />
                  );
                })}
              </g>
            );
          })}
          {ticks.map((i, k) => {
            const anchor = sparse && k === 0 ? 'start' : sparse && k === ticks.length - 1 ? 'end' : 'middle';
            const tx = anchor === 'start' ? barX(i) : anchor === 'end' ? barX(i) + barW : padL + i * slot + slot / 2;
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
          className="pointer-events-none absolute top-0 z-10 min-w-28 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
          style={hx > width / 2 ? { right: width - hx + slot / 2 + 6 } : { left: hx + slot / 2 + 6 }}
        >
          <div className="mb-0.5 text-[10px] text-muted-foreground tabular-nums">{hovered.title}</div>
          {/* Top segment first, as the bar reads. */}
          {series.map((s, k) => ({ s, v: hovered.values[k] ?? 0 })).reverse().map(({ s, v }) => (
            <div key={s.key} className="flex items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-[2px]" style={{ background: s.color }} />
              <span className="max-w-40 truncate">{s.label}</span>
              <span className="ml-auto pl-3 tabular-nums">{(tipFormat ?? format)(v)}</span>
            </div>
          ))}
          {hovered.extra?.map((e) => (
            <div key={e.label} className="flex items-center gap-1.5 text-muted-foreground">
              <span className="size-2 shrink-0" />
              <span className="max-w-40 truncate">{e.label}</span>
              <span className="ml-auto pl-3 tabular-nums">{e.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Key for a chart, in a section heading: a swatch and a name per series. */
export function ChartLegend({ items }: { items: Array<{ label: string; color: string }> }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
      {items.map((it) => (
        <span key={it.label} className="flex items-center gap-1.5">
          <i className="size-2 rounded-[2px]" style={{ background: it.color }} />
          {it.label}
        </span>
      ))}
    </span>
  );
}
