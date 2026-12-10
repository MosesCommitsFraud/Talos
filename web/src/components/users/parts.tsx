import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { BarChart, ChartLegend, CHART_ERROR, CHART_PRIMARY, CHART_SECONDARY } from './charts';

/** Shared visual vocabulary for every place the app reports usage: the home
 *  screen's activity block (components/Welcome.tsx), the admin Users page,
 *  Settings → Usage, the monitoring tabs. The flat pieces (StatGrid, BarList,
 *  Section) sit straight on a page; the card pieces (StatTiles,
 *  BreakdownRows, CardFoot) go inside the settings-style card Section
 *  (SettingsDialog.tsx). Charts come from ./charts. */

export function useNum() {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  return {
    num: (n: number) => Math.round(n).toLocaleString(lang),
    compact: (n: number) =>
      new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(n),
    bytes: (n: number) => {
      if (!n) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
      const v = n / 1024 ** i;
      return `${v.toLocaleString(lang, { maximumFractionDigits: v < 10 && i > 0 ? 1 : 0 })} ${units[i]}`;
    },
    hour: (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(lang, { hour: 'numeric' }),
    /** Milliseconds → "4.2s" / "3m 20s" / "5h 12m". Used for both a single
     *  turn's latency and a whole window's accumulated generation time. */
    duration: (ms: number) => {
      if (ms < 1000) return `${Math.round(ms)} ms`;
      const s = ms / 1000;
      if (s < 60) return `${s.toLocaleString(lang, { maximumFractionDigits: 1 })}s`;
      const m = Math.floor(s / 60);
      if (m < 60) return `${m}m ${Math.round(s % 60)}s`;
      const h = Math.floor(m / 60);
      return `${h}h ${m % 60}m`;
    },
    date: (iso: string) =>
      new Date(iso).toLocaleDateString(lang, { day: 'numeric', month: 'short', year: 'numeric' }),
  };
}

/** Hover tooltip with the home screen's timing (components/Welcome.tsx): the
 *  first hover waits ~400ms, then moving between neighbouring cells updates it
 *  instantly until the pointer leaves the chart and it goes cold again.
 *
 *  Returns the props to spread on the positioned wrapper plus the rendered
 *  bubble, so any chart in this file gets identical behaviour. */
export function useHoverTip() {
  const [tip, setTip] = useState<{ x: number; y: number; label: string } | null>(null);
  const warm = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = (next: { x: number; y: number; label: string }) => {
    if (timer.current) clearTimeout(timer.current);
    if (warm.current) {
      setTip(next);
    } else {
      timer.current = setTimeout(() => { warm.current = true; setTip(next); }, 400);
    }
  };
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    warm.current = false;
    setTip(null);
  };

  const node = tip ? (
    <div
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
      style={{ left: tip.x, top: tip.y - 4 }}
    >
      {tip.label}
    </div>
  ) : null;

  return { show, clear, node };
}

export interface Stat {
  label: string;
  value: string;
  hint?: string;
  /** `warn` flags a number that deserves attention (errors, limit pressure). */
  tone?: 'warn';
}

/** Numbers as a ledger: cells ruled off by hairlines, no boxes around them.
 *  The same block wherever the app reports usage (home screen, the admin
 *  Users page, Settings → Usage), so a figure looks the same in all three.
 *  The rules are each cell's own top and left border; the outermost ones are
 *  pulled out of view, which leaves lines only *between* cells and lets the
 *  grid sit on any surface. */
export function StatGrid({ stats, columns = 4, className }: {
  stats: Stat[];
  columns?: 2 | 3 | 4;
  className?: string;
}) {
  return (
    <div className={cn('@container/stats overflow-hidden border-y border-border', className)}>
      <dl
        className={cn(
          '-mt-px -ml-px grid',
          columns === 2 ? 'grid-cols-2' : columns === 3 ? 'grid-cols-3' : 'grid-cols-2 @lg/stats:grid-cols-4',
        )}
      >
        {stats.map((s) => (
          <div key={s.label} className="min-w-0 border-t border-l border-border px-3 py-2">
            <dt className="truncate text-[11px] text-muted-foreground">{s.label}</dt>
            <dd
              className={cn(
                'truncate text-[15px] leading-snug font-semibold tracking-[-0.01em] tabular-nums',
                s.tone === 'warn' ? 'text-destructive-foreground' : 'text-strong',
              )}
              title={s.value}
            >
              {s.value}
            </dd>
            {s.hint && <dd className="truncate text-[11px] leading-tight text-muted-foreground">{s.hint}</dd>}
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A titled block of a usage page: a heading with an optional note at the
 *  right, then content straight on the page. Blocks separate by the space
 *  between them, not by a frame each. */
export function Section({ title, action, children, className }: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('min-w-0', className)}>
      <div className="mb-1.5 flex min-h-6 items-center justify-between gap-3">
        <h2 className="text-[13px] font-semibold text-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A caption inside a section, for its second list ("Authored skills"). */
export function SubLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('text-[11px] font-medium tracking-wide text-muted-foreground uppercase', className)}>
      {children}
    </div>
  );
}

/** A quiet line standing in for a list that has nothing in it. */
export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-1 text-xs text-muted-foreground">{children}</p>;
}

/** Horizontal bar list — the top-N breakdown used for tools, skills, modes.
 *  Name, a thin bar, the count: the bar is its own column so names never sit
 *  on a coloured ground and the counts line up. Bars are proportional to the
 *  largest entry, not the total, so a long tail stays visible. */
export function BarList({ rows, empty }: {
  rows: Array<{ key: string; label: string; value: number; sub?: string; tone?: 'warn' }>;
  empty: string;
}) {
  const { num } = useNum();
  if (rows.length === 0) return empty ? <Empty>{empty}</Empty> : null;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div className="grid grid-cols-[minmax(0,auto)_minmax(2rem,1fr)_auto] items-center gap-x-3 text-xs">
      {rows.map((r) => (
        <div key={r.key} className="col-span-3 grid h-6 grid-cols-subgrid items-center">
          <span className="min-w-0 max-w-36 truncate" title={r.label}>{r.label}</span>
          <span className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <span
              className="block h-full rounded-full"
              style={{
                width: `${Math.max(2, (r.value / max) * 100)}%`,
                background: `color-mix(in srgb, var(--primary) ${r.tone === 'warn' ? 45 : 80}%, transparent)`,
              }}
            />
          </span>
          <span className="text-right tabular-nums text-muted-foreground">
            {r.sub && <span className="mr-2 text-destructive-foreground">{r.sub}</span>}
            {num(r.value)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Figures in a card (`rounded-xl border bg-card`, as Section in
 *  SettingsDialog.tsx draws it): tiles ruled off by hairlines, a label over
 *  a tabular value. Goes straight into such a card — it reaches out over the
 *  card's `px-4` so the rules run edge to edge — or, with `framed`, brings its
 *  own card (for places with no Section around it). */
export function StatTiles({ stats, columns = 'auto', framed, className }: {
  stats: Stat[];
  /** `2`: always two columns (narrow rails); `auto`: 2 → 3 → 4 with the room. */
  columns?: 2 | 'auto';
  framed?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        '@container/tiles overflow-hidden rounded-xl',
        framed ? 'border bg-card text-card-foreground' : '-mx-4',
        className,
      )}
    >
      <dl
        className={cn(
          '-mt-px -ml-px grid',
          columns === 2 ? 'grid-cols-2' : 'grid-cols-2 @md/tiles:grid-cols-3 @2xl/tiles:grid-cols-4',
        )}
      >
        {stats.map((s) => (
          <div
            key={s.label}
            className={cn('min-w-0 border-t border-l border-border/60', columns === 2 ? 'px-3 py-2' : 'px-4 py-3')}
          >
            <dt className="truncate text-xs text-muted-foreground">{s.label}</dt>
            <dd
              className={cn(
                'mt-0.5 truncate leading-tight font-semibold tracking-[-0.01em] tabular-nums',
                columns === 2 ? 'text-[15px]' : 'text-lg',
                s.tone === 'warn' ? 'text-destructive-foreground' : 'text-strong',
              )}
              title={s.value}
            >
              {s.value}
            </dd>
            {s.hint && <dd className="mt-0.5 truncate text-[11px] leading-tight text-muted-foreground">{s.hint}</dd>}
          </div>
        ))}
      </dl>
    </div>
  );
}

/** A full-width strip at the foot of a card (notes under the figures). */
export function CardFoot({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('-mx-4 border-t border-border/60 px-4 py-2.5 text-xs text-muted-foreground', className)}>
      {children}
    </div>
  );
}

/** A quiet line in a card standing in for a list that has nothing in it. */
export function CardEmpty({ children }: { children: React.ReactNode }) {
  return <p className="py-3 text-[13px] text-muted-foreground">{children}</p>;
}

export interface BreakdownRow {
  key: string;
  label: string;
  value: number;
  /** Failed share of `value`, drawn as the bar's tail and named after the label. */
  errors?: number;
  errorLabel?: string;
}

/** Top-N breakdown (tools, skills, modes, models) as card rows: the name,
 *  a thin rounded bar, the count, hairlines between rows. Bars are
 *  proportional to the largest entry, not the total, so a long tail stays
 *  visible. Goes inside a card with `px-4`. */
export function BreakdownRows({ rows, empty }: { rows: BreakdownRow[]; empty: string }) {
  const { num } = useNum();
  if (rows.length === 0) return <CardEmpty>{empty}</CardEmpty>;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div>
      {rows.map((r) => {
        const pct = Math.max(2, (r.value / max) * 100);
        const errPct = r.errors && r.value ? Math.min(1, r.errors / r.value) * pct : 0;
        return (
          <div key={r.key} className="flex h-9 items-center gap-3 border-t border-border/60 text-[13px] first:border-t-0">
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="truncate" title={r.label}>{r.label}</span>
              {r.errorLabel && <span className="shrink-0 text-[11px] text-destructive-foreground">{r.errorLabel}</span>}
            </span>
            <span
              className="relative h-1.5 w-[28%] max-w-40 min-w-10 shrink-0 overflow-hidden rounded-full"
              style={{ background: 'color-mix(in srgb, var(--foreground) 7%, transparent)' }}
              aria-hidden
            >
              <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct}%`, background: CHART_PRIMARY }} />
              {errPct > 0 && (
                <span
                  className="absolute inset-y-0 rounded-r-full"
                  style={{ left: `${pct - errPct}%`, width: `${errPct}%`, background: CHART_ERROR }}
                />
              )}
            </span>
            <span className="w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{num(r.value)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** A caption between two blocks inside a card ("Day of week"). */
export function CardLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('mb-1 text-xs font-medium text-muted-foreground', className)}>{children}</div>;
}

/** Avatar disc with the account's initial. */
export function UserAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-primary/15 font-semibold text-primary',
        className,
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** A small label after a name: role, state. */
export function Badge({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'primary' | 'muted' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium',
        tone === 'primary' ? 'bg-primary/12 text-primary' : 'bg-muted text-muted-foreground',
      )}
    >
      {children}
    </span>
  );
}

export interface DailyPoint {
  date: string;
  turns: number;
  tokens: number;
  input: number;
  output: number;
  tools: number;
}

/** Daily bars for the selected window, each split into input (lower, muted)
 *  and output (upper, solid) tokens — output is the half that actually costs
 *  GPU time, so the stack shows where the load really is. */
export function DailyChart({ daily, days }: { daily: DailyPoint[]; days: number }) {
  const { t, i18n } = useTranslation();
  const { num, compact, date } = useNum();
  // The API always returns a fixed-length series; the range selector trims it
  // so switching to 7d doesn't render 91 near-empty columns.
  const rows = days > 0 ? daily.slice(-days) : daily;
  const short = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, { day: 'numeric', month: 'short' });
  return (
    <BarChart
      label={t('users.chart.label')}
      empty={t('users.chart.empty', { defaultValue: 'No activity' })}
      height={170}
      format={compact}
      tipFormat={num}
      series={[
        { key: 'input', label: t('users.chart.input'), color: CHART_SECONDARY },
        { key: 'output', label: t('users.chart.output'), color: CHART_PRIMARY },
      ]}
      xLabel={(i) => (rows[i] ? short(rows[i].date) : '')}
      data={rows.map((d) => ({
        key: d.date,
        title: date(d.date),
        values: [d.input, d.output],
        extra: [
          { label: t('users.tiles.turns'), value: num(d.turns) },
          ...(d.tools ? [{ label: t('users.tiles.toolCalls'), value: num(d.tools) }] : []),
        ],
      }))}
    />
  );
}

/** Key for the daily chart's two shades, for the heading of its section. */
export function DailyLegend() {
  const { t } = useTranslation();
  return (
    <ChartLegend
      items={[
        { label: t('users.chart.output'), color: CHART_PRIMARY },
        { label: t('users.chart.input'), color: CHART_SECONDARY },
      ]}
    />
  );
}

/** 24-column hour histogram — shows when this user actually loads the box,
 *  which is what tells you whose peaks overlap. */
export function HourStrip({ hours }: { hours: number[] }) {
  const { t } = useTranslation();
  const { num, hour } = useNum();
  return (
    <BarChart
      label={t('users.section.hours')}
      height={96}
      format={num}
      series={[{ key: 'turns', label: t('users.tiles.turns'), color: CHART_PRIMARY }]}
      xTicks={[0, 6, 12, 18, 23].filter((h) => h < hours.length)}
      xLabel={(h) => hour(h)}
      data={hours.map((n, h) => ({ key: String(h), title: hour(h), values: [n] }))}
    />
  );
}

/** Monday-first weekday histogram. Separates "works weekends" from "9-to-5",
 *  which the hour strip alone can't tell you. */
export function WeekdayStrip({ weekday }: { weekday: number[] }) {
  const { t, i18n } = useTranslation();
  const { num } = useNum();
  // Locale weekday names, Monday first (2024-01-01 was a Monday).
  const names = weekday.map((_, i) =>
    new Date(2024, 0, 1 + i).toLocaleDateString(i18n.language, { weekday: 'short' }));
  const long = weekday.map((_, i) =>
    new Date(2024, 0, 1 + i).toLocaleDateString(i18n.language, { weekday: 'long' }));
  return (
    <BarChart
      label={t('users.section.weekday')}
      height={96}
      format={num}
      series={[{ key: 'turns', label: t('users.tiles.turns'), color: CHART_PRIMARY }]}
      xTicks={weekday.map((_, i) => i)}
      xLabel={(i) => names[i] ?? ''}
      data={weekday.map((n, i) => ({ key: String(i), title: long[i] ?? '', values: [n] }))}
    />
  );
}

/** "2× the median" style comparison line. */
export function VersusMedian({ mine, median, label }: { mine: number; median: number; label: string }) {
  const { t, i18n } = useTranslation();
  const { num } = useNum();
  if (median <= 0) return <span className="text-muted-foreground">{label}: {num(mine)}</span>;
  const ratio = mine / median;
  return (
    <span className="text-muted-foreground">
      {label}: <span className="tabular-nums text-foreground">{num(mine)}</span>{' '}
      {t('users.vsMedian', {
        ratio: ratio.toLocaleString(i18n.language, { maximumFractionDigits: ratio < 10 ? 1 : 0 }),
      })}
    </span>
  );
}
