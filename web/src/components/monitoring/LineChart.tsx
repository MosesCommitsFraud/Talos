import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export interface Series {
  key: string;
  label: string;
  color: string;
  /** [unix seconds, value]; null leaves a gap (server down, no rate yet). */
  points: Array<[number, number | null]>;
}

/** Time series as thin lines on hairline gridlines, one color per server.
 *  Hovering shows every series' value at that moment. Sized to its container;
 *  the y axis starts at zero and grows to the largest value (or `yMax`). */
export function LineChart({
  series,
  start,
  end,
  format,
  timeFormat,
  yMax,
  height = 140,
  className,
  empty,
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
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(200, el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const padL = 44;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const w = width - padL - padR;
  const h = height - padT - padB;

  const max = useMemo(() => {
    let m = 0;
    for (const s of series) for (const [, v] of s.points) if (v != null && v > m) m = v;
    if (yMax != null) return yMax;
    if (m <= 0) return 1;
    // Round up to a tidy number so the gridlines carry readable labels.
    const mag = 10 ** Math.floor(Math.log10(m));
    const steps = [1, 2, 2.5, 5, 10];
    return (steps.find((s) => s * mag >= m) ?? 10) * mag;
  }, [series, yMax]);

  const span = Math.max(1, end - start);
  const x = (t: number) => padL + ((t - start) / span) * w;
  const y = (v: number) => padT + h - (Math.min(v, max) / max) * h;

  const paths = series.map((s) => {
    let d = '';
    let open = false;
    for (const [t, v] of s.points) {
      if (v == null || t < start) {
        open = false;
        continue;
      }
      d += `${open ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      open = true;
    }
    return { key: s.key, color: s.color, d };
  });

  const hasData = series.some((s) => s.points.some(([, v]) => v != null));

  // Value of every series at the hovered time: the nearest point not further
  // than a few pixels away, so a gap stays a gap in the tooltip too.
  const tip = useMemo(() => {
    if (hover == null) return null;
    const rows = series.map((s) => {
      let best: [number, number | null] | null = null;
      for (const p of s.points) {
        if (!best || Math.abs(p[0] - hover) < Math.abs(best[0] - hover)) best = p;
      }
      const near = best && Math.abs(x(best[0]) - x(hover)) < 12 ? best[1] : null;
      return { key: s.key, label: s.label, color: s.color, value: near };
    });
    return rows;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hover, series, start, end, width]);

  const grid = [0, 0.5, 1].map((f) => f * max);
  const ticks = [start, start + span / 2, end];

  return (
    <div ref={ref} className={cn('relative w-full select-none', className)}>
      <svg
        width={width}
        height={height}
        className="block"
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          const px = e.clientX - box.left;
          if (px < padL || px > padL + w) return setHover(null);
          setHover(start + ((px - padL) / w) * span);
        }}
        onMouseLeave={() => setHover(null)}
        role="img"
      >
        {grid.map((g) => (
          <g key={g}>
            <line x1={padL} x2={padL + w} y1={y(g)} y2={y(g)} stroke="var(--border)" strokeWidth={1} />
            <text
              x={padL - 6}
              y={y(g)}
              textAnchor="end"
              dominantBaseline="middle"
              className="fill-muted-foreground text-[10px] tabular-nums"
            >
              {format(g)}
            </text>
          </g>
        ))}
        {ticks.map((t, i) => (
          <text
            key={t}
            x={x(t)}
            y={height - 4}
            textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}
            className="fill-muted-foreground text-[10px] tabular-nums"
          >
            {timeFormat(t)}
          </text>
        ))}
        {paths.map((p) => (
          <path
            key={p.key}
            d={p.d}
            fill="none"
            stroke={p.color}
            strokeWidth={1.75}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {hover != null && (
          <line x1={x(hover)} x2={x(hover)} y1={padT} y2={padT + h} stroke="var(--muted-foreground)" strokeWidth={1} strokeDasharray="2 3" />
        )}
      </svg>
      {!hasData && empty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center pl-11 text-xs text-muted-foreground">
          {empty}
        </div>
      )}
      {tip && hover != null && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
          style={x(hover) > width / 2 ? { right: width - x(hover) + 8 } : { left: x(hover) + 8 }}
        >
          <div className="mb-0.5 text-[10px] text-muted-foreground tabular-nums">{timeFormat(hover)}</div>
          {tip.map((r) => (
            <div key={r.key} className="flex items-center gap-1.5">
              <span className="size-2 shrink-0 rounded-full" style={{ background: r.color }} />
              <span className="max-w-40 truncate">{r.label}</span>
              <span className="ml-auto pl-3 tabular-nums">{r.value == null ? '–' : format(r.value)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Tiny line for a table cell: last minutes of one value, no axes. */
export function Sparkline({ values, color, width = 96, height = 22 }: {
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
