import { Maximize2Icon, Minimize2Icon, ColumnsIcon, ZoomOutIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { InlineSelects, Select } from '../ui/select';
import { Plot } from '../ui/metrics';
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

/** Shared with the loading placeholder, so nothing moves when the data comes. */
export const CHART_HEIGHT = 112;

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
  big,
  onBig,
  wide,
}: {
  def: ChartDef;
  sources: Source[];
  data: DataFn;
  domain: Domain;
  timeFormat: (t: number) => string;
  onZoom: (a: number, b: number) => void;
  onReset: () => void;
  big: boolean;
  onBig: () => void;
  /** Takes the whole row because nothing stands beside it. */
  wide: boolean;
}) {
  const { t } = useTranslation();
  const fmtOf = useFormatter();
  const [metric, setMetric] = useState(def.metrics[0].key);
  const [breakdown, setBreakdown] = useState<string | null>(null);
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
    <section className={cn('min-w-0', (big || wide) && '@2xl:col-span-2')}>
    <Plot className="px-3 pt-2.5 pb-2">
      <InlineSelects.Provider value>
      <div className="mb-3 flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1">
        <h2 className="me-auto text-xs text-muted-foreground">{t(`monitoring.charts.${def.id}`)}</h2>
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
          onClick={onBig}
          title={big ? t('monitoring.board.smaller') : t('monitoring.board.bigger')}
        >
          {big ? <Minimize2Icon /> : <Maximize2Icon />}
        </Button>
      </div>
      </InlineSelects.Provider>
      <LineChart
        series={series}
        start={domain.start}
        end={domain.end}
        format={fmtOf(current.fmt)}
        timeFormat={timeFormat}
        yMax={current.yMax}
        height={big ? 260 : CHART_HEIGHT}
        empty={t('monitoring.board.noData')}
        onZoom={onZoom}
        onReset={onReset}
      />
      {focus && (
        <p className="mt-2 flex items-center gap-1.5 text-2xs text-muted-foreground">
          <ColumnsIcon className="size-3" />
          {t('monitoring.board.breakdownHint', { name: focus.name })}
        </p>
      )}
    </Plot>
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
  const [bigOnes, setBigOnes] = useState<Set<string>>(new Set());
  // A half row left over at the end goes to the last chart.
  const lastAlone = (CHARTS.length + bigOnes.size) % 2 === 1;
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
      <div className="flex flex-wrap items-center gap-1">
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
                'flex h-6 cursor-default items-center gap-2 rounded-sm px-2 text-xs hover:bg-hover',
                off ? 'text-faint' : 'text-foreground',
              )}
            >
              <span className="h-0.5 w-3 rounded-full" style={{ background: off ? 'var(--layer-4)' : s.color }} />
              {s.name}
            </button>
          );
        })}
        {hidden.size > 0 && (
          <button type="button" className="h-6 cursor-default rounded-sm px-2 text-xs text-muted-foreground hover:bg-hover hover:text-foreground" onClick={() => setHidden(new Set())}>
            {t('monitoring.board.showAll')}
          </button>
        )}
        <div className="ms-auto flex items-center gap-3">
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
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
        {CHARTS.map((def, i) => (
          <MetricChart
            key={def.id}
            def={def}
            sources={visible}
            data={data}
            domain={domain}
            timeFormat={timeFormat}
            onZoom={onZoom}
            onReset={onReset}
            big={bigOnes.has(def.id)}
            onBig={() => setBigOnes((all) => {
              const next = new Set(all);
              if (!next.delete(def.id)) next.add(def.id);
              return next;
            })}
            wide={lastAlone && i === CHARTS.length - 1}
          />
        ))}
      </div>
    </div>
  );
}
