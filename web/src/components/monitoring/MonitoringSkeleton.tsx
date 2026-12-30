import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { CHARTS } from './metrics';

/* Loading placeholders shaped like the monitoring tabs themselves: the real
   labels, column heads and chart titles are there at once, and only the values
   that have not arrived yet are shimmering bars. A single grey block gave no
   idea what was coming and made the page jump when it did. */

function Bar({ className }: { className?: string }) {
  return <span aria-hidden className={cn('skeleton-bar block h-3', className)} />;
}

// Varying widths, so the rows read as text and not as a striped block.
const WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3', 'w-2/5', 'w-3/5'];
const w = (i: number) => WIDTHS[i % WIDTHS.length];

/** A chart frame: y labels, dashed grid lines, x labels, and a flat line where
 *  the data will be. Same height as the real chart, so nothing moves. */
export function ChartSkeleton({ height = 170 }: { height?: number }) {
  return (
    <div aria-hidden className="relative" style={{ height }}>
      <div className="absolute inset-y-0 left-0 flex w-[44px] flex-col justify-between pt-1 pb-[18px]">
        {[0, 1, 2, 3].map((i) => (
          <Bar key={i} className="ml-auto h-2 w-7" />
        ))}
      </div>
      <div className="absolute top-2 right-0 bottom-[18px] left-[52px] flex flex-col justify-between">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className="block border-t border-dashed border-border" />
        ))}
      </div>
      <div className="absolute right-0 bottom-0 left-[52px] flex h-3 justify-between">
        {[0, 1, 2, 3, 4].map((i) => (
          <Bar key={i} className="h-2 w-8" />
        ))}
      </div>
    </div>
  );
}

function ChartGrid() {
  const { t } = useTranslation();
  return (
    <div className="grid gap-x-8 gap-y-6 md:grid-cols-2">
      {CHARTS.map((def) => (
        <section key={def.id} className="min-w-0">
          <div className="mb-1 flex min-h-7 items-center">
            <h2 className="text-sm font-semibold text-foreground">{t(`monitoring.charts.${def.id}`)}</h2>
          </div>
          <ChartSkeleton />
        </section>
      ))}
    </div>
  );
}

function SectionHead({ title }: { title: string }) {
  return (
    <div className="mb-1.5 flex min-h-6 items-center">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
    </div>
  );
}

/** Rows of a table under real column heads. */
function Rows({ heads, rows, cols, tall }: { heads: string[]; rows: number; cols: string; tall?: boolean }) {
  return (
    <div className="overflow-x-auto text-xs">
      <div className="min-w-[560px]">
        <div className={cn('grid items-end gap-x-3 border-b border-border pb-1 text-2xs text-muted-foreground', cols)}>
          {heads.map((h, i) => (
            <span key={h} className={cn(i > 0 && 'text-right')}>
              {h}
            </span>
          ))}
        </div>
        {Array.from({ length: rows }, (_, r) => (
          <div key={r} className={cn('grid items-center gap-x-3 border-b border-border', tall ? 'py-2' : 'py-1.5', cols)}>
            {heads.map((h, i) =>
              i === 0 ? (
                <span key={h} className="flex flex-col gap-1.5">
                  <Bar className={w(r)} />
                  {tall && <Bar className="h-2 w-1/3" />}
                </span>
              ) : (
                <Bar key={h} className={cn('ml-auto', i % 2 ? 'w-8' : 'w-10')} />
              ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function LiveSkeleton() {
  const { t } = useTranslation();
  const stats = ['statRunning', 'statWaiting', 'statGen', 'statPrompt', 'statCalls', 'statUsers', 'statServers', 'statReq'];
  const serverHeads = ['server', 'running', 'waiting', 'kv', 'genTps', 'promptTps', 'ttft', 'last15'].map((k) => t(`monitoring.live.${k}`));
  const callHeads = ['user', 'model', 'phase', 'elapsed', 'ttft', 'speed'].map((k) => t(`monitoring.live.${k}`));
  return (
    <div role="status" aria-label={t('monitoring.transport.connecting')} className="flex flex-col gap-8">
      <div className="@container/stats overflow-hidden rounded-lg bg-card shadow-hairline-muted">
        <dl className="-mt-px -ml-px grid grid-cols-2 @lg/stats:grid-cols-4">
          {stats.map((k, i) => (
            <div key={k} className="min-w-0 border-t-[0.5px] border-l-[0.5px] border-border px-5 py-3">
              <dt className="truncate text-2xs text-muted-foreground">{t(`monitoring.live.${k}`)}</dt>
              {/* line box of the 15px value, so the tile keeps its height */}
              <dd className="flex h-[1.375em] items-center text-lg">
                <Bar className={cn('h-3.5', i % 3 === 2 ? 'w-20' : 'w-10')} />
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <section>
        <SectionHead title={t('monitoring.live.servers')} />
        <Rows heads={serverHeads} rows={2} tall cols="grid-cols-[minmax(10rem,1.6fr)_4.5rem_4.5rem_4.5rem_5rem_5rem_4.5rem_6.5rem]" />
      </section>

      <ChartGrid />

      <section>
        <SectionHead title={t('monitoring.live.calls')} />
        <Rows heads={callHeads} rows={2} cols="grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_6rem_5rem_5rem_5rem]" />
      </section>
    </div>
  );
}

/** For the requests and logs tabs: a list of rows. */
export function ListSkeleton({ rows = 8 }: { rows?: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t('monitoring.transport.connecting')} className="flex flex-col">
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="flex items-center gap-4 border-b border-border py-2">
          <Bar className="w-16 shrink-0" />
          <Bar className={cn('flex-1', r % 2 ? 'max-w-md' : 'max-w-sm')} />
          <Bar className="ml-auto w-12 shrink-0" />
        </div>
      ))}
    </div>
  );
}

export function HistorySkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t('monitoring.transport.connecting')}>
      <ChartGrid />
    </div>
  );
}
