import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UsageDetail } from '@/api/client';
import { cn } from '@/lib/utils';
import { BarPlot, Ledger, LedgerRow, Plot, PlotFoot, Sparkline, usePeak } from '../ui/metrics';

/** What the usage pages share (Settings → Usage, the admin Users page, the
 *  monitoring tabs): number formats, sections, and the blocks built from
 *  ui/metrics. */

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
  /** A short line after the name (a comparison, a share). */
  sub?: React.ReactNode;
  /** Daily values, aligned with KpiChart's `dates`. A figure with a series
   *  can be put into the chart. */
  series?: number[];
  /** Formats the series. */
  format?: (v: number) => string;
}

/** The headline figures of a usage page under their daily chart. The figures
 *  choose what the chart shows; pointing at a day puts that day's value over
 *  the chart, in the place of the total. */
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
  const { t } = useTranslation();
  const { day, date } = useNum();
  const peak = usePeak();
  const [at, setAt] = useState<number | null>(null);
  const charted = dates && dates.length > 0 ? kpis.filter((k) => k.series) : [];
  const [activeKey, setActiveKey] = useState<string | null>(initial ?? null);
  const active = charted.find((k) => k.key === activeKey) ?? charted[0];

  const total = dates?.length ?? 0;
  const from = total - (days > 0 ? Math.min(days, total) : total);
  const shownDates = (dates ?? []).slice(from);
  const values = (active?.series ?? []).slice(from);
  const format = active?.format ?? String;
  const on = at != null && at < values.length ? at : null;

  return (
    <div className="flex flex-col gap-2">
      {active && (
        <Plot className="px-4 pt-3.5 pb-2.5">
          <div className="mb-3 flex h-5 items-baseline gap-2">
            <span className="text-[1rem] leading-5 font-medium tabular-nums">{on != null ? format(values[on]) : active.value}</span>
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{active.label}</span>
            <span className="shrink-0 text-xs text-faint tabular-nums">{on != null ? date(shownDates[on]) : t('charts.perDay')}</span>
          </div>
          <BarPlot
            bars={shownDates.map((d, i) => ({ key: d, values: [values[i] ?? 0] }))}
            height={96}
            at={on}
            onAt={setAt}
            label={`${active.label}, ${t('charts.perDay')}`}
            empty={empty}
          />
          <PlotFoot
            start={shownDates[0] ? day(shownDates[0]) : ''}
            peak={values.some((v) => v > 0) && peak(format(Math.max(...values)))}
            end={shownDates.length ? day(shownDates[shownDates.length - 1]) : ''}
          />
        </Plot>
      )}
      <Ledger roomy>
        {kpis.map((k) => {
          const selectable = !!k.series && charted.length > 1;
          return (
            <LedgerRow
              key={k.key}
              label={k.label}
              note={k.sub}
              mark={charted.length > 0 && k.series && <Sparkline values={k.series.slice(from)} color={active?.key === k.key ? undefined : 'var(--icon-muted)'} />}
              value={<span className="inline-block min-w-16">{k.value}</span>}
              active={selectable && active?.key === k.key}
              onClick={selectable ? () => setActiveKey(k.key) : undefined}
            />
          );
        })}
      </Ledger>
    </div>
  );
}

export interface DetailItem {
  label: string;
  value: React.ReactNode;
  note?: React.ReactNode;
  /** Explains the figure on hover. */
  hint?: string;
  tone?: 'warn';
}

/** Figures as rows of name and value, in two columns once there is room. */
export function DetailList({ items }: { items: DetailItem[] }) {
  return (
    <Ledger roomy columns={2}>
      {items.map((it) => (
        <LedgerRow key={it.label} label={it.label} note={it.note} value={it.value} title={it.hint} warn={it.tone === 'warn'} />
      ))}
    </Ledger>
  );
}

/** The secondary figures of a usage detail. `withLimit` adds the daily limit
 *  (pages that do not show it elsewhere). */
export function UsageDetailList({ data, withLimit = true }: { data: UsageDetail; withLimit?: boolean }) {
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
      value: num(tiles.tool_errors),
      note: tiles.tool_errors > 0 && tiles.tool_calls ? pct(tiles.tool_errors / tiles.tool_calls) : undefined,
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
      value: tiles.busiest_day ? compact(tiles.busiest_day_tokens) : '—',
      note: tiles.busiest_day ? date(tiles.busiest_day) : undefined,
    },
  ];
  if (withLimit && limit.max_messages_per_day > 0) {
    items.push({
      label: t('users.detail.limit'),
      value: t('users.detail.limitValue', { limit: num(limit.max_messages_per_day), days: limit.hit_days }),
    });
  }
  return <DetailList items={items} />;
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
  /** How many of them failed, in words. */
  errorLabel?: string;
}

/** Top-N breakdown (tools, skills): the name, a thin bar, the count. Bars are
 *  proportional to the largest entry, not the total, so a long tail stays
 *  visible; with `shares` they are parts of the whole, named in percent. */
export function RankedRows({ rows, empty, shares = false }: { rows: RankedRow[]; empty: string; shares?: boolean }) {
  const { num } = useNum();
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const whole = (shares ? rows.reduce((sum, r) => sum + r.value, 0) : Math.max(...rows.map((r) => r.value))) || 1;
  return (
    <Ledger roomy>
      {rows.map((r) => (
        <LedgerRow
          key={r.key}
          label={r.label}
          title={r.label}
          note={r.errorLabel && <span className="text-destructive">{r.errorLabel}</span>}
          share={r.value / whole}
          value={num(r.value)}
          percent={shares ? `${Math.round((r.value / whole) * 100)} %` : undefined}
        />
      ))}
    </Ledger>
  );
}

/** One small chart of the rhythm: the busiest hour or day is named until
 *  another one is pointed at. */
function RhythmPlot({ title, values, name, first, last }: {
  title: string;
  values: number[];
  name: (i: number) => string;
  first: string;
  last: string;
}) {
  const { num } = useNum();
  const { t } = useTranslation();
  const [at, setAt] = useState<number | null>(null);
  return (
    <Plot className="px-3">
      <div className="mb-2 flex h-5 items-center justify-between gap-2 text-xs">
        <span className="truncate text-muted-foreground">{title}</span>
        {at != null && <span className="shrink-0 text-muted-foreground tabular-nums">{name(at)} <span className="ms-1.5 font-medium text-foreground">{num(values[at])}</span></span>}
      </div>
      <BarPlot bars={values.map((v, i) => ({ key: String(i), values: [v] }))} at={at} onAt={setAt} label={title} />
      <PlotFoot start={first} peak={t('charts.busiest', { value: name(values.indexOf(Math.max(...values))) })} end={last} />
    </Plot>
  );
}

/** When someone works: turns by hour of day and by weekday (Monday first). */
export function Rhythm({ hours, weekday }: { hours: number[]; weekday: number[] }) {
  const { t, i18n } = useTranslation();
  const { hour } = useNum();
  // Monday first (2024-01-01 was a Monday).
  const wd = (i: number) => new Date(2024, 0, 1 + i).toLocaleDateString(i18n.language, { weekday: 'long' });
  return (
    <div className="grid grid-cols-1 gap-2 @xl/settings:grid-cols-[minmax(0,2.4fr)_minmax(0,1fr)]">
      <RhythmPlot title={t('users.section.hours')} values={hours} name={hour} first={hour(0)} last={hour(hours.length - 1)} />
      <RhythmPlot title={t('users.section.weekday')} values={weekday} name={wd} first={wd(0)} last={wd(weekday.length - 1)} />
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

