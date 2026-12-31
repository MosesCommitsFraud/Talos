import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchHistory, type Live, type Range } from '@/api/monitoring';
import { HistorySkeleton } from './MonitoringSkeleton';
import { Segmented } from '../ui/segmented';
import { Empty, Panel, Section } from '../users/parts';
import { ChartBoard, type DataFn } from './ChartBoard';
import { serverColor, serverName, useFmt } from './shared';
import { Loader } from '../ui/spinner';
import { Dot } from '../ui/badge';

const SPANS: Record<Range, number> = { '1h': 3600, '6h': 6 * 3600, '24h': 86400, '7d': 7 * 86400 };

/** Hours to days from Prometheus. Model names are colored like the same
 *  server on the live tab. Dragging across a chart loads that span again at
 *  a finer step, so zooming in shows detail, not just bigger pixels. */
export function HistoryTab({ live }: { live: Live | null }) {
  const { t } = useTranslation();
  const f = useFmt();
  const [range, setRange] = useState<Range>('24h');
  const [zoom, setZoom] = useState<{ start: number; end: number } | null>(null);
  const q = useQuery({
    queryKey: ['monitoring-history', zoom ? `${Math.floor(zoom.start)}-${Math.ceil(zoom.end)}` : range],
    queryFn: () => fetchHistory(zoom ?? { range }),
    refetchInterval: zoom ? false : range === '1h' ? 30_000 : 120_000,
    placeholderData: keepPreviousData,
  });
  const data = q.data;

  const liveServers = useMemo(() => (live?.servers ?? []).filter((s) => s.status !== 'no_metrics'), [live?.servers]);
  const models = useMemo(() => {
    const set = new Set<string>();
    for (const per of Object.values(data?.series ?? {})) for (const m of Object.keys(per)) set.add(m);
    const rank = (m: string) => {
      const i = liveServers.findIndex((s) => s.model_name === m);
      return i < 0 ? 99 : i;
    };
    return [...set].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [data?.series, liveServers]);

  const sources = models.map((m, i) => {
    const idx = liveServers.findIndex((s) => s.model_name === m);
    const server = idx >= 0 ? liveServers[idx] : null;
    return { id: m, name: server ? serverName(server) : m, color: serverColor(idx >= 0 ? idx : liveServers.length + i) };
  });
  const dataFn: DataFn = useCallback(
    (metric, model) => (data?.series?.[metric]?.[model] ?? []).map(([ts, v]) => [ts, v] as [number, number | null]),
    [data],
  );

  const span = (data?.end ?? 0) - (data?.start ?? 0);
  const timeFmt = span > 2 * 86400 ? f.dayTime : span > 3 * 3600 ? f.clockShort : f.clock;

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Segmented<Range>
        size="sm"
        value={range}
        onChange={(v) => {
          setRange(v);
          setZoom(null);
        }}
        label={t('monitoring.history.range')}
        options={(Object.keys(SPANS) as Range[]).map((r) => ({ value: r, label: t(`monitoring.history.ranges.${r}`) }))}
      />
      {data?.available && (
        <span className={'flex items-center gap-2 text-xs text-muted-foreground tabular-nums'}>
          {q.isFetching && <Loader className="size-3 text-icon-muted" />}
          {t('monitoring.history.source', { url: data.url })}
          {data.source === 'detected' ? ` · ${t('monitoring.history.detected')}` : ''}
          {data.step ? ` · ${t('monitoring.history.step', { s: data.step })}` : ''}
        </span>
      )}
    </div>
  );

  if (q.isLoading) return <div className="flex flex-col gap-8">{header}<HistorySkeleton /></div>;
  if (q.error) return <div className="flex flex-col gap-8">{header}<Empty>{String((q.error as Error).message)}</Empty></div>;
  if (!data?.available) {
    return (
      <div className="flex flex-col gap-8">
        {header}
        <div className="rounded-lg bg-card px-5 py-5 text-sm leading-[1.125rem] text-muted-foreground shadow-hairline-muted">
          <p className="font-medium text-foreground">{t('monitoring.history.none')}</p>
          <p className="mt-1">{data?.reason}</p>
          <p className="mt-2">{t('monitoring.history.noneHint')}</p>
        </div>
      </div>
    );
  }

  // Models on the live tab that Prometheus does not scrape: worth a hint, the
  // fix is one job in prometheus.yml.
  const unscraped = liveServers.filter((s) => s.status === 'ok' && s.model_name && !models.includes(s.model_name));

  return (
    <div className="flex flex-col gap-8">
      {header}
      {unscraped.length > 0 && (
        <p className="rounded-lg bg-warning-soft px-5 py-3 text-sm leading-[1.125rem]">
          {t('monitoring.history.unscraped', { models: unscraped.map(serverName).join(', ') })}
        </p>
      )}
      <ChartBoard
        sources={sources}
        data={dataFn}
        domain={{ start: data.start ?? 0, end: data.end ?? 0 }}
        zoomed={!!zoom}
        timeFormat={timeFmt}
        onZoom={(a, b) => setZoom({ start: a, end: b })}
        onReset={() => setZoom(null)}
      />
      <Section title={t('monitoring.history.targets')}>
        <Panel>
          {(data.targets ?? []).map((tg) => (
            <div key={`${tg.job}-${tg.instance}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3.5">
              <Dot tone={tg.health === 'up' ? 'success' : 'danger'} title={tg.health} />
              <span className="w-40 truncate font-medium">{tg.job}</span>
              <span className="truncate text-muted-foreground">{tg.url}</span>
              {tg.last_error && <span className="truncate text-destructive-foreground">{tg.last_error}</span>}
            </div>
          ))}
        </Panel>
      </Section>
    </div>
  );
}
