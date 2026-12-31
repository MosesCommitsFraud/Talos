import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export interface Series {
  key: string;
  label: string;
  color: string;
  /** [unix seconds, value]; null leaves a gap (server down, no rate yet). */
  points: Array<[number, number | null]>;
  /** Dashed line, for a second measure of the same thing (p50 under p95). */
  dashed?: boolean;
}

/** Time series as thin lines on hairline gridlines. Hovering shows every
 *  series' value at that moment; dragging across the plot zooms into that
 *  span (`onZoom`), a double click zooms back out (`onReset`). The y axis
 *  starts at zero and grows to the largest visible value (or `yMax`). */
export function LineChart({
  series,
  start,
  end,
  format,
  timeFormat,
  yMax,
  height = 160,
  className,
  empty,
  onZoom,
  onReset,
}: {
  series: Series[];
  start: number;
  end: number;
  format: (v: number) => string;
  timeFormat: (t: number) => string;
  yMax?: number;
  height?: number;
  className?: string;
  empty?: string;
  onZoom?: (start: number, end: number) => void;
  onReset?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(200, el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const padR = 4;
  const padT = 8;
  const padB = 18;
  const h = height - padT - padB;
  const span = Math.max(1, end - start);

  const max = useMemo(() => {
    if (yMax != null) return yMax;
    let top = 0;
    for (const s of series)
      for (const [t, v] of s.points) if (v != null && t >= start && t <= end && v > top) top = v;
    if (top <= 0) return 1;
    // Round up to a tidy number so the gridlines carry readable labels.
    const mag = 10 ** Math.floor(Math.log10(top));
    const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    return (steps.find((s) => s * mag >= top) ?? 10) * mag;
  }, [series, yMax, start, end]);

  // The labels stand in a column just wide enough for the longest of them.
  const padL = Math.min(84, Math.max(28, ...[0, max / 2, max].map((v) => format(v).length * 5.6 + 10)));
  const w = width - padL - padR;

  const x = (t: number) => padL + ((t - start) / span) * w;
  const y = (v: number) => padT + h - (Math.min(v, max) / max) * h;
  const tAt = (px: number) => start + ((Math.min(Math.max(px, padL), padL + w) - padL) / w) * span;

  const paths = series.map((s) => {
    let d = '';
    let open = false;
    let lone: [number, number] | null = null;
    for (const [t, v] of s.points) {
      if (v == null || t < start || t > end) {
        open = false;
        continue;
      }
      d += `${open ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      lone = open ? null : [t, v];
      open = true;
    }
    return { ...s, d, lone };
  });

  const hasData = series.some((s) => s.points.some(([t, v]) => v != null && t >= start && t <= end));

  // Value of every series at the hovered time: the nearest point not further
  // than a few pixels away, so a gap stays a gap in the tooltip too.
  const tip = useMemo(() => {
    if (hover == null) return null;
    return series.map((s) => {
      let best: [number, number | null] | null = null;
      for (const p of s.points) {
        if (!best || Math.abs(p[0] - hover) < Math.abs(best[0] - hover)) best = p;
      }
      const near = best && Math.abs(((best[0] - hover) / span) * w) < 14 ? best[1] : null;
      return { key: s.key, label: s.label, color: s.color, value: near, dashed: s.dashed };
    });
  }, [hover, series, span, w]);

  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const tickCount = width > 500 ? 5 : 3;
  const ticks = Array.from({ length: tickCount }, (_, i) => start + (span * i) / (tickCount - 1));

  const pxOf = (e: React.MouseEvent) => e.clientX - e.currentTarget.getBoundingClientRect().left;

  return (
    <div ref={ref} className={cn('relative w-full select-none', className)}>
      <svg
        width={width}
        height={height}
        className={cn('block', onZoom && 'cursor-crosshair')}
        onMouseDown={(e) => {
          if (!onZoom || e.button !== 0) return;
          const px = pxOf(e);
          if (px < padL) return;
          setDrag({ from: tAt(px), to: tAt(px) });
        }}
        onMouseMove={(e) => {
          const px = pxOf(e);
          if (drag) setDrag({ ...drag, to: tAt(px) });
          if (px < padL || px > padL + w) return setHover(null);
          setHover(tAt(px));
        }}
        onMouseUp={() => {
          if (drag && onZoom) {
            const a = Math.min(drag.from, drag.to);
            const b = Math.max(drag.from, drag.to);
            // A click is not a zoom: needs a few pixels of drag.
            if (((b - a) / span) * w > 6) onZoom(a, b);
          }
          setDrag(null);
        }}
        onMouseLeave={() => {
          setHover(null);
          setDrag(null);
        }}
        onDoubleClick={() => onReset?.()}
        role="img"
      >
        {grid.map((g, i) => (
          <g key={g}>
            <line
              x1={padL}
              x2={padL + w}
              y1={y(g)}
              y2={y(g)}
              stroke="var(--border)"
              strokeWidth={1}
              strokeDasharray={i === 0 ? undefined : '2 4'}
            />
            {i % 2 === 0 && (
              <text
                x={padL - 8}
                y={y(g)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted-foreground text-[10px] tabular-nums"
              >
                {format(g)}
              </text>
            )}
          </g>
        ))}
        {ticks.map((t, i) => (
          <text
            key={t}
            x={x(t)}
            y={height - 4}
            textAnchor={i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle'}
            className="fill-muted-foreground text-[10px] tabular-nums"
          >
            {timeFormat(t)}
          </text>
        ))}
        <clipPath id={`clip-${padL}-${width}-${height}`}>
          <rect x={padL} y={padT - 2} width={w} height={h + 4} />
        </clipPath>
        <g clipPath={`url(#clip-${padL}-${width}-${height})`}>
          {paths.map((p) => (
            <g key={p.key}>
              <path
                d={p.d}
                fill="none"
                stroke={p.color}
                strokeWidth={1.5}
                strokeDasharray={p.dashed ? '4 3' : undefined}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {/* A single point between gaps would be invisible as a line. */}
              {p.lone && <circle cx={x(p.lone[0])} cy={y(p.lone[1])} r={2} fill={p.color} />}
            </g>
          ))}
        </g>
        {drag && (
          <rect
            x={x(Math.min(drag.from, drag.to))}
            y={padT}
            width={Math.abs(x(drag.to) - x(drag.from))}
            height={h}
            fill="var(--primary)"
            fillOpacity={0.12}
            stroke="var(--primary)"
            strokeOpacity={0.4}
          />
        )}
        {hover != null && !drag && (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={padT}
            y2={padT + h}
            stroke="var(--muted-foreground)"
            strokeWidth={1}
            strokeDasharray="2 3"
          />
        )}
      </svg>
      {!hasData && empty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
          {empty}
        </div>
      )}
      {tip && hover != null && !drag && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-md bg-popover shadow-overlay px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
          style={x(hover) > width / 2 ? { right: width - x(hover) + 8 } : { left: x(hover) + 8 }}
        >
          <div className="mb-0.5 text-[10px] text-muted-foreground tabular-nums">{timeFormat(hover)}</div>
          {tip.map((r) => (
            <div key={r.key} className="flex items-center gap-1.5">
              <span
                className="h-0.5 w-3 shrink-0 rounded-full"
                style={{ background: r.dashed ? `repeating-linear-gradient(90deg, ${r.color} 0 3px, transparent 3px 5px)` : r.color }}
              />
              <span className="max-w-48 truncate">{r.label}</span>
              <span className="ml-auto pl-3 tabular-nums">{r.value == null ? '–' : format(r.value)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Tiny line for a table cell: last minutes of one value, no axes. */
export function Sparkline({
  values,
  color,
  width = 96,
  height = 22,
}: {
  values: Array<number | null>;
  color: string;
  width?: number;
  height?: number;
}) {
  const max = Math.max(1e-9, ...values.map((v) => v ?? 0));
  const n = values.length;
  let d = '';
  let open = false;
  values.forEach((v, i) => {
    if (v == null) {
      open = false;
      return;
    }
    const px = n <= 1 ? width : (i / (n - 1)) * width;
    const py = height - 1 - (v / max) * (height - 2);
    d += `${open ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`;
    open = true;
  });
  return (
    <svg width={width} height={height} className="block" aria-hidden>
      <line x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} stroke="var(--border)" />
      <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
}
