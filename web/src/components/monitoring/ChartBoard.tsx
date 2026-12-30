import { Maximize2Icon, Minimize2Icon, SplitIcon, ZoomOutIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { LineChart, type Series } from './LineChart';
import { CHARTS, METRIC_COLORS, type ChartDef, type Fmt } from './metrics';
import { useFmt } from './shared';

export interface Source {
  id: string;
  name: string;
  color: string;
}

/** Values of one metric of one source over time. */
export type DataFn = (metric: string, source: string) => Array<[number, number | null]>;

export interface Domain {
  start: number;
  end: number;
}

function useFormatter() {
  const f = useFmt();
  return (fmt: Fmt) => ({ tps: f.tps, int: f.int, pct: f.pct, secs: f.secs, tokens: f.tokens, rate: f.rate })[fmt];
}

/** One chart. "Per server" shows one metric for every visible server;
 *  "breakdown" shows all metrics of the chart for one server, so e.g. p50,
 *  p95 and average TTFT of the main model sit on one axis. */
function MetricChart({
  def,
  sources,
  data,
  domain,
  timeFormat,
  onZoom,
  onReset,
}: {
  def: ChartDef;
  sources: Source[];
  data: DataFn;
  domain: Domain;
  timeFormat: (t: number) => string;
  onZoom: (a: number, b: number) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const fmtOf = useFormatter();
  const [metric, setMetric] = useState(def.metrics[0].key);
  const [breakdown, setBreakdown] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  const focus = sources.find((s) => s.id === breakdown) ?? null;
  const current = def.metrics.find((m) => m.key === metric) ?? def.metrics[0];

  // In the breakdown all metrics share one axis, so they must share a unit.
  const breakdownMetrics = def.metrics.filter((m) => m.fmt === current.fmt);
  const series: Series[] = focus
    ? breakdownMetrics.map((m, i) => ({
        key: m.key,
        label: t(`monitoring.metrics.${m.key}`),
        color: METRIC_COLORS[i % METRIC_COLORS.length],
        dashed: m.key.endsWith('_p50'),
        points: data(m.key, focus.id),
      }))
    : sources.map((s) => ({ key: s.id, label: s.name, color: s.color, points: data(current.key, s.id) }));

  return (
    <section className={cn('min-w-0', big && '@2xl:col-span-2')}>
      <div className="mb-1 flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="mr-auto text-sm font-semibold text-foreground">{t(`monitoring.charts.${def.id}`)}</h2>
        {!focus && def.metrics.length > 1 && (
          <Select
            size="sm"
            value={current.key}
            onChange={setMetric}
            options={def.metrics.map((m) => ({ value: m.key, label: t(`monitoring.metrics.${m.key}`) }))}
          />
        )}
        <Select
          size="sm"
          value={focus?.id ?? ''}
          onChange={(v) => setBreakdown(v || null)}
          options={[
            { value: '', label: t('monitoring.board.perServer') },
            ...sources.map((s) => ({ value: s.id, label: t('monitoring.board.breakdownOf', { name: s.name }) })),
          ]}
        />
        <Button
          size="icon-sm"
          variant="ghost-muted"
          onClick={() => setBig((v) => !v)}
          title={big ? t('monitoring.board.smaller') : t('monitoring.board.bigger')}
        >
          {big ? <Minimize2Icon /> : <Maximize2Icon />}
        </Button>
      </div>
      <LineChart
        series={series}
        start={domain.start}
        end={domain.end}
        format={fmtOf(current.fmt)}
        timeFormat={timeFormat}
        yMax={current.yMax}
        height={big ? 300 : 170}
        empty={t('monitoring.board.noData')}
        onZoom={onZoom}
        onReset={onReset}
      />
      {focus && (
        <p className="mt-1 flex items-center gap-1 text-2xs text-muted-foreground">
          <SplitIcon className="size-3" />
          {t('monitoring.board.breakdownHint', { name: focus.name })}
        </p>
      )}
    </section>
  );
}

/** Legend, zoom state and the grid of charts. The legend hides or shows a
 *  server in every chart at once (Alt-click: only this one); dragging across
 *  any chart zooms all of them to that span. */
export function ChartBoard({
  sources,
  data,
  domain,
  zoomed,
  timeFormat,
  onZoom,
  onReset,
  toolbar,
}: {
  sources: Source[];
  data: DataFn;
  domain: Domain;
  zoomed: boolean;
  timeFormat: (t: number) => string;
  onZoom: (a: number, b: number) => void;
  onReset: () => void;
  toolbar?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const visible = sources.filter((s) => !hidden.has(s.id));
  const toggle = (id: string, only: boolean) =>
    setHidden((h) => {
      if (only) return new Set(sources.filter((s) => s.id !== id).map((s) => s.id));
      const next = new Set(h);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {sources.map((s) => {
          const off = hidden.has(s.id);
          return (
            <button
              key={s.id}
              type="button"
              onClick={(e) => toggle(s.id, e.altKey)}
              onDoubleClick={() => toggle(s.id, true)}
              title={t('monitoring.board.legendHint')}
              className={cn(
                'flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs transition-colors hover:bg-accent',
                off && 'opacity-45',
              )}
            >
              <span className="size-2 rounded-full" style={{ background: off ? 'var(--muted-foreground)' : s.color }} />
              <span className={cn(off && 'line-through')}>{s.name}</span>
            </button>
          );
        })}
        {hidden.size > 0 && (
          <button type="button" className="cursor-pointer text-xs text-muted-foreground hover:text-foreground" onClick={() => setHidden(new Set())}>
            {t('monitoring.board.showAll')}
          </button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {toolbar}
          {zoomed ? (
            <Button size="sm" variant="outline" onClick={onReset}>
              <ZoomOutIcon />
              {t('monitoring.board.resetZoom')}
            </Button>
          ) : (
            <span className="text-2xs text-muted-foreground">{t('monitoring.board.zoomHint')}</span>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-x-8 gap-y-6 @2xl:grid-cols-2">
        {CHARTS.map((def) => (
          <MetricChart
            key={def.id}
            def={def}
            sources={visible}
            data={data}
            domain={domain}
            timeFormat={timeFormat}
            onZoom={onZoom}
            onReset={onReset}
          />
        ))}
      </div>
    </div>
  );
}
