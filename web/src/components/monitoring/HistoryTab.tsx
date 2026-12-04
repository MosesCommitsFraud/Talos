import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchHistory, type Live, type Range, type SeriesKey } from '@/api/monitoring';
import { cn } from '@/lib/utils';
import { Skeleton } from '../ui/misc';
import { Segmented } from '../ui/segmented';
import { Empty, Section } from '../users/parts';
import { LineChart, type Series } from './LineChart';
import { serverColor, serverName, useFmt } from './shared';

const CHARTS: Array<{ key: SeriesKey; yMax?: number; fmt: 'tps' | 'int' | 'pct' | 'secs' }> = [
  { key: 'gen_tps', fmt: 'tps' },
  { key: 'running', fmt: 'int' },
  { key: 'kv_usage', fmt: 'pct', yMax: 1 },
  { key: 'waiting', fmt: 'int' },
  { key: 'req_per_min', fmt: 'tps' },
  { key: 'ttft', fmt: 'secs' },
  { key: 'prompt_tps', fmt: 'tps' },
];

/** Hours to days from Prometheus. Model names are colored like the same
 *  server on the live tab, so the two views read alike. */
export function HistoryTab({ live }: { live: Live | null }) {
  const { t } = useTranslation();
  const f = useFmt();
  const [range, setRange] = useState<Range>('24h');
  const q = useQuery({
    queryKey: ['monitoring-history', range],
    queryFn: () => fetchHistory(range),
    refetchInterval: range === '1h' ? 30_000 : 120_000,
  });

  const colorOf = (model: string, i: number): string => {
    const idx = (live?.servers ?? []).filter((s) => s.status !== 'no_metrics').findIndex((s) => s.model_name === model);
    return serverColor(idx >= 0 ? idx : (live?.servers.length ?? 0) + i);
  };
  const labelOf = (model: string) => {
    const s = live?.servers.find((x) => x.model_name === model);
    return s ? serverName(s) : model;
  };
  const timeFmt = range === '7d' ? f.dayTime : f.clockShort;

  const data = q.data;
  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Segmented<Range>
        size="sm"
        value={range}
        onChange={setRange}
        label={t('monitoring.history.range')}
        options={(['1h', '6h', '24h', '7d'] as Range[]).map((r) => ({ value: r, label: t(`monitoring.history.ranges.${r}`) }))}
      />
      {data?.available && (
        <span className="text-[11px] text-muted-foreground">
          {t('monitoring.history.source', { url: data.url })}
          {data.source === 'detected' ? ` · ${t('monitoring.history.detected')}` : ''}
        </span>
      )}
    </div>
  );

  if (q.isLoading) return <div className="flex flex-col gap-6">{header}<Skeleton className="h-64" /></div>;
  if (q.error) return <div className="flex flex-col gap-6">{header}<Empty>{String((q.error as Error).message)}</Empty></div>;
  if (!data?.available) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        <div className="rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">{t('monitoring.history.none')}</p>
          <p className="mt-1">{data?.reason}</p>
          <p className="mt-2">{t('monitoring.history.noneHint')}</p>
        </div>
      </div>
    );
  }

  const fmt = { tps: f.tps, int: f.int, pct: f.pct, secs: f.secs } as const;
  const models = new Set<string>();
  for (const s of Object.values(data.series ?? {})) for (const m of Object.keys(s ?? {})) models.add(m);
  const order = [...models].sort((a, b) => {
    const ia = live?.servers.findIndex((s) => s.model_name === a) ?? -1;
    const ib = live?.servers.findIndex((s) => s.model_name === b) ?? -1;
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });

  // Models on the live tab that Prometheus does not scrape: worth a hint, the
  // fix is one job in prometheus.yml.
  const unscraped = (live?.servers ?? []).filter(
    (s) => s.status === 'ok' && s.model_name && !models.has(s.model_name),
  );

  return (
    <div className="flex flex-col gap-8">
      {header}
      {unscraped.length > 0 && (
        <p className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
          {t('monitoring.history.unscraped', { models: unscraped.map(serverName).join(', ') })}
        </p>
      )}
      <div className="grid gap-x-8 gap-y-6 md:grid-cols-2">
        {CHARTS.map((c) => {
          const per = data.series?.[c.key] ?? {};
          const series: Series[] = order
            .filter((m) => per[m])
            .map((m, i) => ({
              key: m,
              label: labelOf(m),
              color: colorOf(m, i),
              points: per[m].map(([ts, v]) => [ts, v] as [number, number]),
            }));
          return (
            <Section key={c.key} title={t(`monitoring.charts.${c.key}`)}>
              <LineChart
                series={series}
                start={data.start ?? 0}
                end={data.end ?? 0}
                format={fmt[c.fmt]}
                timeFormat={timeFmt}
                yMax={c.yMax}
                empty={data.errors?.[c.key] ?? t('monitoring.history.noData')}
              />
            </Section>
          );
        })}
        <Section title={t('monitoring.history.legend')}>
          <ul className="flex flex-col gap-1 text-xs">
            {order.map((m, i) => (
              <li key={m} className="flex items-center gap-2">
                <span className="size-2.5 rounded-sm" style={{ background: colorOf(m, i) }} />
                {labelOf(m)}
              </li>
            ))}
          </ul>
        </Section>
      </div>
      <Section title={t('monitoring.history.targets')}>
        <div className="text-xs">
          {(data.targets ?? []).map((tg) => (
            <div key={`${tg.job}-${tg.instance}`} className="flex items-center gap-3 border-b border-border py-1">
              <span
                className={cn('size-2 rounded-full', tg.health === 'up' ? 'bg-success' : 'bg-destructive')}
                title={tg.health}
              />
              <span className="w-40 truncate font-medium">{tg.job}</span>
              <span className="truncate text-muted-foreground">{tg.url}</span>
              {tg.last_error && <span className="truncate text-destructive-foreground">{tg.last_error}</span>}
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}
