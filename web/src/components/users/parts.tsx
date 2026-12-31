import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageDetail } from '@/api/client';
import { cn } from '@/lib/utils';
import { Bars, RANK_BAR, TRACK, VIZ_ERROR } from './charts';

/** Shared visual vocabulary for every place the app reports usage: the home
 *  screen's activity block (components/Welcome.tsx), the admin Users page,
 *  Settings → Usage, the monitoring tabs. The flat pieces (StatGrid, BarList,
 *  Section) sit straight on a page; the card pieces (KpiChart, DetailList,
 *  RankedRows) go inside the settings-style card Section (settings/parts.tsx).
 *  Charts come from ./charts. */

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
    /** Day and month only, for axis labels and tooltips. */
    day: (iso: string) => new Date(iso).toLocaleDateString(lang, { day: 'numeric', month: 'short' }),
    /** "5 hours ago" / "yesterday" / "3 weeks ago". */
    ago: (iso: string) => {
      const diff = (new Date(iso).getTime() - Date.now()) / 1000;
      const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
      const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
        ['year', 31557600], ['month', 2629800], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60],
      ];
      for (const [unit, size] of units) {
        if (Math.abs(diff) >= size) return rtf.format(Math.round(diff / size), unit);
      }
      return rtf.format(0, 'minute');
    },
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
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md bg-popover shadow-overlay px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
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
    <div className={cn('@container/stats overflow-hidden rounded-lg bg-card shadow-hairline-muted', className)}>
      <dl
        className={cn(
          '-mt-px -ml-px grid',
          columns === 2 ? 'grid-cols-2' : columns === 3 ? 'grid-cols-2 @xs/stats:grid-cols-3' : 'grid-cols-2 @lg/stats:grid-cols-4',
        )}
      >
        {stats.map((s) => (
          <div key={s.label} className="min-w-0 border-t-[0.5px] border-l-[0.5px] border-border px-4 py-4 @sm/stats:px-5">
            <dt className="mb-1 text-xs leading-4 text-muted-foreground">{s.label}</dt>
            <dd
              className={cn(
                'text-lg leading-snug font-semibold tracking-[-0.01em] tabular-nums',
                s.tone === 'warn' ? 'text-destructive-foreground' : 'text-strong',
              )}
              title={s.value}
            >
              {s.value}
            </dd>
            {s.hint && <dd className="text-2xs leading-tight text-balance text-muted-foreground">{s.hint}</dd>}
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
      <div className="mb-3 flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm leading-4 font-medium text-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** A caption inside a section, for its second list ("Authored skills"). */
export function SubLabel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('text-2xs font-medium text-muted-foreground', className)}>
      {children}
    </div>
  );
}

/** A card of rows that divide themselves with a hairline. */
export function Panel({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('divide-y-[0.5px] divide-border overflow-hidden rounded-lg bg-card px-5 text-sm shadow-hairline-muted', className)}>
      {children}
    </div>
  );
}

/** Stands in for a list that has nothing in it. */
export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-24 items-center justify-center rounded-lg bg-card px-5 py-6 text-center text-sm text-balance text-muted-foreground shadow-hairline-muted">
      {children}
    </div>
  );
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

/** "1.6×" against a reference, or nothing when there is none to compare to. */
export function useRatio() {
  const { i18n } = useTranslation();
  return (mine: number, ref: number) => {
    if (!(ref > 0)) return null;
    const r = mine / ref;
    return `${r.toLocaleString(i18n.language, { maximumFractionDigits: r < 10 ? 1 : 0 })}×`;
  };
}

export interface Kpi {
  key: string;
  label: string;
  value: string;
  /** A short line under the value (a comparison, a share). */
  sub?: React.ReactNode;
  tone?: 'warn';
  /** Daily values, aligned with KpiChart's `dates`. A figure with a series
   *  is a tab: clicking it puts its days into the chart below. */
  series?: number[];
  color?: string;
  /** Formats the series for the axis and the tooltip. */
  format?: (v: number) => string;
}

/** The headline figures of a usage page with the daily chart under them, in
 *  one card. The figures are the chart's tabs, so the numbers and the curve
 *  they come from read as one thing; the active one is marked in its series
 *  colour. Goes inside a Section card (it reaches out over the card's
 *  `px-4`). Two figures a row when narrow, four when there is room. */
export function KpiChart({ kpis, dates, days, empty, initial }: {
  kpis: Kpi[];
  /** Figure the chart opens on; default the first with a series. */
  initial?: string;
  /** ISO days of the series, oldest first, ending today. */
  dates?: string[];
  /** Window in days (0 = all the series has). */
  days: number;
  empty: string;
}) {
  const { day, date } = useNum();
  const charted = dates && dates.length > 0 ? kpis.filter((k) => k.series) : [];
  const [activeKey, setActiveKey] = useState<string | null>(initial ?? null);
  const active = charted.find((k) => k.key === activeKey) ?? charted[0];

  const total = dates?.length ?? 0;
  const n = days > 0 ? Math.min(days, total) : total;
  const from = total - n;
  const slice = (s?: number[]) => (s ?? []).slice(from);
  const shownDates = (dates ?? []).slice(from);
  const hasSub = kpis.some((k) => k.sub);

  return (
    <div className="@container/kpi -mx-4">
      <div className="overflow-hidden rounded-t-xl" role={charted.length > 1 ? 'tablist' : undefined}>
        <div className="-mt-px -ml-px grid grid-cols-2 @xl/kpi:grid-cols-4">
          {kpis.map((k) => {
            const selectable = !!k.series && charted.length > 1;
            const on = active?.key === k.key;
            const body = (
              <>
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  {k.series && charted.length > 0 && (
                    <span
                      className={cn('size-1.5 shrink-0 rounded-full transition-opacity', on ? 'opacity-100' : 'opacity-50')}
                      style={{ background: k.color }}
                    />
                  )}
                  <span className="min-w-0">{k.label}</span>
                </div>
                <div
                  className={cn(
                    'mt-1.5 text-[22px] leading-none font-semibold tracking-[-0.02em] tabular-nums',
                    k.tone === 'warn' ? 'text-destructive-foreground' : 'text-strong',
                  )}
                  title={k.value}
                >
                  {k.value}
                </div>
                {hasSub && <div className="mt-1.5 min-h-4 text-2xs leading-4 text-muted-foreground">{k.sub}</div>}
                {on && charted.length > 0 && (
                  <span className="absolute inset-x-0 bottom-0 h-0.5" style={{ background: k.color }} aria-hidden />
                )}
              </>
            );
            const cell = 'relative min-w-0 border-t-[0.5px] border-l-[0.5px] border-border px-4 pt-3 pb-3 text-left';
            return selectable ? (
              <button
                key={k.key}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setActiveKey(k.key)}
                className={cn(cell, 'cursor-pointer transition-colors', on ? 'bg-foreground/[0.035]' : 'hover:bg-foreground/[0.02]')}
              >
                {body}
              </button>
            ) : (
              <div key={k.key} className={cell}>{body}</div>
            );
          })}
        </div>
      </div>
      {active && (
        <div className="border-t-[0.5px] border-border px-4 pt-5 pb-3">
          <Bars
            key={active.key}
            data={shownDates.map((d, i) => ({
              key: d,
              value: slice(active.series)[i] ?? 0,
              title: date(d),
              extra: charted
                .filter((k) => k.key !== active.key)
                .map((k) => ({ label: k.label, value: (k.format ?? String)(slice(k.series)[i] ?? 0) })),
            }))}
            color={active.color ?? 'var(--viz-answer)'}
            label={active.label}
            format={active.format ?? String}
            xLabel={(i) => (shownDates[i] ? day(shownDates[i]) : '')}
            height={190}
            empty={empty}
          />
        </div>
      )}
    </div>
  );
}

export interface DetailItem {
  label: string;
  value: React.ReactNode;
  /** Explains the figure on hover. */
  hint?: string;
  tone?: 'warn';
}

/** Secondary figures as label/value rows ruled by hairlines; two columns once
 *  the page is wide enough. Goes inside a Section card. */
export function DetailList({ items }: { items: DetailItem[] }) {
  return (
    <dl className="grid grid-cols-1 @xl/settings:grid-cols-2 @xl/settings:gap-x-8 [&>div:first-child]:border-t-0 @xl/settings:[&>div:nth-child(2)]:border-t-0">
      {items.map((it) => (
        <div key={it.label} className="flex min-h-10 min-w-0 items-center justify-between gap-4 py-2 border-t-[0.5px] border-border text-sm" title={it.hint}>
          <dt className="min-w-0 text-muted-foreground">{it.label}</dt>
          <dd className={cn('shrink-0 tabular-nums', it.tone === 'warn' ? 'text-destructive-foreground' : 'text-foreground')}>
            {it.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Secondary figures of a usage detail, shared with Settings → Usage. */
function useDetailItems(data: UsageDetail, withLimit: boolean): DetailItem[] {
  const { t, i18n } = useTranslation();
  const { num, compact, date, duration } = useNum();
  const pct = (f: number) => f.toLocaleString(i18n.language, { style: 'percent', maximumFractionDigits: 1 });
  const { tiles, limit } = data;
  const items: DetailItem[] = [
    { label: t('users.detail.input'), value: compact(tiles.input_tokens), hint: t('users.detail.inputHint') },
    { label: t('users.detail.output'), value: compact(tiles.output_tokens), hint: t('users.detail.outputHint') },
    { label: t('users.detail.avgPerTurn'), value: compact(tiles.avg_tokens_per_turn) },
    { label: t('users.detail.sessions'), value: num(tiles.sessions) },
    { label: t('users.detail.activeDays'), value: num(tiles.active_days) },
    {
      label: t('users.detail.toolErrors'),
      value: tiles.tool_calls
        ? `${num(tiles.tool_errors)} · ${pct(tiles.tool_errors / tiles.tool_calls)}`
        : num(tiles.tool_errors),
      tone: tiles.tool_errors > 0 ? 'warn' : undefined,
    },
    { label: t('users.detail.webSearches'), value: num(tiles.web_searches) },
    { label: t('users.detail.skillLoads'), value: num(tiles.skill_loads) },
    {
      label: t('users.detail.compute'),
      value: tiles.total_compute_ms ? duration(tiles.total_compute_ms) : '—',
      hint: t('users.detail.computeHint'),
    },
    {
      label: t('users.detail.busiestDay'),
      value: tiles.busiest_day ? `${date(tiles.busiest_day)} · ${compact(tiles.busiest_day_tokens)}` : '—',
    },
  ];
  if (withLimit && limit.max_messages_per_day > 0) {
    items.push({
      label: t('users.detail.limit'),
      value: t('users.detail.limitValue', { limit: num(limit.max_messages_per_day), days: limit.hit_days }),
    });
  }
  return items;
}

/** The secondary figures of a usage detail as a DetailList. `withLimit`
 *  adds the daily limit (pages that do not show it elsewhere). */
export function UsageDetailList({ data, withLimit = true }: { data: UsageDetail; withLimit?: boolean }) {
  return <DetailList items={useDetailItems(data, withLimit)} />;
}

/** A full-width strip at the foot of a card (notes under the figures). */
export function CardFoot({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('-mx-4 border-t-[0.5px] border-border px-4 py-2.5 text-xs text-muted-foreground', className)}>
      {children}
    </div>
  );
}

/** A quiet line in a card standing in for a list that has nothing in it. */
export function CardEmpty({ children }: { children: React.ReactNode }) {
  return <p className="py-3 text-sm text-muted-foreground">{children}</p>;
}

export interface RankedRow {
  key: string;
  label: string;
  value: number;
  /** Failed share of `value`, drawn as the bar's tail and named after the label. */
  errors?: number;
  errorLabel?: string;
}

/** Top-N breakdown (tools, skills) as card rows: the name, a thin bar, the
 *  count, hairlines between rows. Bars are proportional to the largest
 *  entry, not the total, so a long tail stays visible. */
export function RankedRows({ rows, empty, color = RANK_BAR }: { rows: RankedRow[]; empty: string; color?: string }) {
  const { num } = useNum();
  if (rows.length === 0) return <CardEmpty>{empty}</CardEmpty>;
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <div>
      {rows.map((r) => {
        const pct = Math.max(1.5, (r.value / max) * 100);
        const errPct = r.errors && r.value ? Math.min(1, r.errors / r.value) * pct : 0;
        return (
          <div key={r.key} className="flex h-10 items-center gap-3 border-t-[0.5px] border-border text-sm first:border-t-0">
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="truncate" title={r.label}>{r.label}</span>
              {r.errorLabel && <span className="shrink-0 text-2xs text-destructive-foreground">{r.errorLabel}</span>}
            </span>
            <span className="relative h-1 w-[30%] max-w-36 min-w-12 shrink-0 overflow-hidden rounded-full" style={{ background: TRACK }} aria-hidden>
              <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct}%`, background: color }} />
              {errPct > 0 && (
                <span className="absolute inset-y-0 rounded-r-full" style={{ left: `${pct - errPct}%`, width: `${errPct}%`, background: VIZ_ERROR }} />
              )}
            </span>
            <span className="w-10 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{num(r.value)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** When someone works: turns by hour of day and by weekday (Monday first),
 *  as two small bar charts side by side. Goes in a padded Section card. */
export function Rhythm({ hours, weekday, label, color }: {
  hours: number[];
  weekday: number[];
  /** Name of the measure (turns), for the tooltips. */
  label: string;
  color: string;
}) {
  const { t, i18n } = useTranslation();
  const { num, hour } = useNum();
  // Monday first (2024-01-01 was a Monday).
  const wd = (i: number, weekdayStyle: 'short' | 'long') =>
    new Date(2024, 0, 1 + i).toLocaleDateString(i18n.language, { weekday: weekdayStyle });
  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-5 @xl/settings:grid-cols-[minmax(0,2.4fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <div className="mb-2 text-xs text-muted-foreground">{t('users.section.hours')}</div>
        <Bars
          axis={false}
          height={84}
          data={hours.map((v, h) => ({ key: String(h), value: v, title: hour(h) }))}
          color={color}
          label={label}
          format={num}
          xTicks={[0, 6, 12, 18, 23].filter((h) => h < hours.length)}
          xLabel={(h) => hour(h)}
        />
      </div>
      <div className="min-w-0">
        <div className="mb-2 text-xs text-muted-foreground">{t('users.section.weekday')}</div>
        <Bars
          axis={false}
          height={84}
          data={weekday.map((v, i) => ({ key: String(i), value: v, title: wd(i, 'long') }))}
          color={color}
          label={label}
          format={num}
          xTicks={weekday.map((_, i) => i)}
          xLabel={(i) => wd(i, 'short').slice(0, 2)}
        />
      </div>
    </div>
  );
}

/** A small tile standing for an account. */
export function UserAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md bg-layer-3 font-medium text-muted-foreground',
        className,
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

