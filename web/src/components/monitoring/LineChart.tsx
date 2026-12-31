import { useId, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { PlotFoot, usePeak, useWidth } from '../ui/metrics';

export interface Series {
  key: string;
  label: string;
  color: string;
  /** [unix seconds, value]; null leaves a gap (server down, no rate yet). */
  points: Array<[number, number | null]>;
  /** Dashed line, for a second measure of the same thing (p50 under p95). */
  dashed?: boolean;
}

/** Pixels one drawn point stands for. The live page brings a value every
 *  second or two, far more than there are pixels: drawn one by one they fill
 *  the plot with a solid block. Zooming in brings out the single values. */
const STEP = 4;

/** Means over STEP pixels each, split where the series has a gap. */
function stretches(points: Series['points'], start: number, end: number, width: number): Array<Array<[number, number]>> {
  const size = ((end - start) / Math.max(1, width)) * STEP;
  const out: Array<Array<[number, number]>> = [];
  let run: Array<[number, number]> = [];
  let bucket = -1;
  let n = 0;
  const flush = () => {
    if (run.length) out.push(run);
    run = [];
    bucket = -1;
  };
  for (const [t, v] of points) {
    if (t < start || t > end) continue;
    if (v == null) {
      flush();
      continue;
    }
    const at = Math.floor((t - start) / size);
    if (at !== bucket) {
      run.push([t, v]);
      bucket = at;
      n = 1;
    } else {
      const last = run[run.length - 1];
      n += 1;
      last[0] += (t - last[0]) / n;
      last[1] += (v - last[1]) / n;
    }
  }
  flush();
  return out;
}

/** Time series as thin lines over the dotted ground (goes inside a Plot).
 *  Hovering shows every series' value at that moment; dragging across the plot
 *  zooms into that span (`onZoom`), a double click zooms back out (`onReset`).
 *  The scale starts at zero and ends at the highest visible value, which the
 *  line below names, or at `yMax`. */
export function LineChart({ series, start, end, format, timeFormat, yMax, height = 120, className, empty, onZoom, onReset }: {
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
  const id = useId();
  const peak = usePeak();
  const [ref, width] = useWidth<HTMLDivElement>(600);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const span = Math.max(1, end - start);

  const highest = useMemo(() => {
    let top: number | null = null;
    for (const s of series) for (const [t, v] of s.points) if (v != null && t >= start && t <= end && (top == null || v > top)) top = v;
    return top;
  }, [series, start, end]);
  const max = yMax ?? (highest || 1);

  const padT = 4;
  const h = height - padT - 1;
  const x = (t: number) => ((t - start) / span) * width;
  const y = (v: number) => padT + h - (Math.min(v, max) / max) * h;
  const tAt = (px: number) => start + (Math.min(Math.max(px, 0), width) / width) * span;

  const paths = series.map((s) => {
    const runs = stretches(s.points, start, end, width);
    const draw = (run: Array<[number, number]>) => run.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join('');
    return {
      ...s,
      line: runs.map(draw).join(''),
      area: runs.filter((r) => r.length > 1).map((r) => `${draw(r)}L${x(r[r.length - 1][0]).toFixed(1)},${height}L${x(r[0][0]).toFixed(1)},${height}Z`).join(''),
      // A single point between gaps would be invisible as a line.
      lone: runs.filter((r) => r.length === 1).map((r) => r[0]),
    };
  });

  // Value of every series at the hovered time: the nearest point not further
  // than a few pixels away, so a gap stays a gap in the tooltip too.
  const tip = useMemo(() => {
    if (hover == null) return null;
    return series.map((s) => {
      let best: [number, number | null] | null = null;
      for (const p of s.points) {
        if (!best || Math.abs(p[0] - hover) < Math.abs(best[0] - hover)) best = p;
      }
      const near = best && Math.abs(((best[0] - hover) / span) * width) < 14 ? best[1] : null;
      return { key: s.key, label: s.label, color: s.color, value: near, dashed: s.dashed };
    });
  }, [hover, series, span, width]);

  const pxOf = (e: React.MouseEvent) => e.clientX - e.currentTarget.getBoundingClientRect().left;

  return (
    <div ref={ref} className={cn('relative w-full select-none', className)}>
      <svg
        width={width}
        height={height}
        className={cn('dot-matrix block', onZoom && 'cursor-crosshair')}
        onMouseDown={(e) => {
          if (!onZoom || e.button !== 0) return;
          setDrag({ from: tAt(pxOf(e)), to: tAt(pxOf(e)) });
        }}
        onMouseMove={(e) => {
          const t = tAt(pxOf(e));
          if (drag) setDrag({ ...drag, to: t });
          setHover(t);
        }}
        onMouseUp={() => {
          if (drag && onZoom) {
            const a = Math.min(drag.from, drag.to);
            const b = Math.max(drag.from, drag.to);
            // A click is not a zoom: needs a few pixels of drag.
            if (((b - a) / span) * width > 6) onZoom(a, b);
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
        {paths.map((p, i) => (
          <g key={p.key}>
            <linearGradient id={`${id}${i}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={p.color} stopOpacity={paths.length > 1 ? 0.09 : 0.16} />
              <stop offset="100%" stopColor={p.color} stopOpacity={0} />
            </linearGradient>
            {!p.dashed && <path d={p.area} fill={`url(#${id}${i})`} />}
            <path d={p.line} fill="none" stroke={p.color} strokeWidth={1.5} strokeDasharray={p.dashed ? '4 3' : undefined} strokeLinejoin="round" strokeLinecap="round" />
            {p.lone.map(([t, v]) => <rect key={t} x={x(t) - 1} y={y(v) - 1} width={2} height={2} fill={p.color} />)}
          </g>
        ))}
        {drag && (
          <rect
            x={x(Math.min(drag.from, drag.to))}
            y={0}
            width={Math.abs(x(drag.to) - x(drag.from))}
            height={height}
            fill="var(--primary)"
            fillOpacity={0.12}
          />
        )}
        {hover != null && !drag && <line x1={x(hover)} x2={x(hover)} y1={0} y2={height} stroke="var(--border-strong)" />}
      </svg>
      <PlotFoot start={timeFormat(start)} peak={highest != null && peak(format(highest))} end={timeFormat(end)} />
      {highest == null && empty && (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center text-xs text-faint" style={{ height }}>
          {empty}
        </div>
      )}
      {tip && hover != null && !drag && highest != null && (
        <PlotTip x={x(hover)} width={width} title={timeFormat(hover)} rows={tip.map((r) => ({ ...r, value: r.value == null ? '–' : format(r.value) }))} />
      )}
    </div>
  );
}

/** The values under the pointer, beside it. */
function PlotTip({ x, width, title, rows }: {
  x: number;
  width: number;
  title: string;
  rows: Array<{ key: string; label: string; color: string; value: string; dashed?: boolean }>;
}) {
  return (
    <div
      className="pointer-events-none absolute top-1 z-10 min-w-40 rounded-md bg-popover px-2 py-1.5 text-xs whitespace-nowrap text-popover-foreground shadow-overlay"
      style={x > width / 2 ? { right: width - x + 8 } : { left: x + 8 }}
    >
      <div className="mb-1 text-2xs text-faint tabular-nums">{title}</div>
      {rows.map((r) => (
        <div key={r.key} className="flex h-5 items-center gap-2">
          <span
            className="h-0.5 w-2.5 shrink-0 rounded-full"
            style={{ background: r.dashed ? `repeating-linear-gradient(90deg, ${r.color} 0 3px, transparent 3px 5px)` : r.color }}
          />
          <span className="max-w-48 truncate text-muted-foreground">{r.label}</span>
          <span className="ms-auto ps-3 font-medium tabular-nums">{r.value}</span>
        </div>
      ))}
    </div>
  );
}
