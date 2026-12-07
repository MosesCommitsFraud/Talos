import { Fragment, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon } from 'lucide-react';
import type { Call, Live, Point, Server } from '@/api/monitoring';
import { cn } from '@/lib/utils';
import { Segmented } from '../ui/segmented';
import { Badge, Empty, Section, StatGrid } from '../users/parts';
import { ChartBoard, type DataFn } from './ChartBoard';
import { Sparkline } from './LineChart';
import { ROLE_ORDER, hostOf, serverColor, serverName, useFmt } from './shared';


function num(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}

function sum(servers: Server[], key: keyof Point): number | null {
  let total: number | null = null;
  for (const s of servers) {
    const v = s.now?.[key];
    if (typeof v === 'number') total = (total ?? 0) + v;
  }
  return total;
}

function StatusDot({ status }: { status: Server['status'] }) {
  const { t } = useTranslation();
  return (
    <span
      title={t(`monitoring.status.${status}`)}
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        status === 'ok' ? 'bg-success' : status === 'down' ? 'bg-destructive' : 'bg-muted-foreground/40',
      )}
    />
  );
}

export function Roles({ server }: { server: Server }) {
  const { t } = useTranslation();
  const roles = ROLE_ORDER.filter((r) => server.roles[r]);
  if (!roles.length) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {roles.map((r) => (
        <Badge key={r} tone={r === 'main' ? 'primary' : 'muted'}>
          {t(`monitoring.roles.${r}`)}
        </Badge>
      ))}
    </span>
  );
}

/** The ledger of model servers: one row each, details on click. */
function ServerTable({ servers }: { servers: Server[] }) {
  const { t } = useTranslation();
  const f = useFmt();
  const [open, setOpen] = useState<string | null>(null);
  const cols = 'grid-cols-[minmax(10rem,1.6fr)_4.5rem_4.5rem_4.5rem_5rem_5rem_4.5rem_6.5rem]';
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[760px] text-xs">
        <div className={cn('grid items-end gap-x-3 border-b border-border pb-1 text-[11px] text-muted-foreground', cols)}>
          <span>{t('monitoring.live.server')}</span>
          <span className="text-right">{t('monitoring.live.running')}</span>
          <span className="text-right">{t('monitoring.live.waiting')}</span>
          <span className="text-right">{t('monitoring.live.kv')}</span>
          <span className="text-right">{t('monitoring.live.genTps')}</span>
          <span className="text-right">{t('monitoring.live.promptTps')}</span>
          <span className="text-right">{t('monitoring.live.ttft')}</span>
          <span className="text-right">{t('monitoring.live.last15')}</span>
        </div>
        {servers.map((s, i) => {
          const now = s.now;
          const isOpen = open === s.id;
          const ok = s.status === 'ok';
          return (
            <Fragment key={s.id}>
              <button
                type="button"
                onClick={() => setOpen(isOpen ? null : s.id)}
                className={cn(
                  'grid w-full cursor-pointer items-center gap-x-3 border-b border-border py-1.5 text-left hover:bg-accent/40',
                  cols,
                )}
                aria-expanded={isOpen}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ChevronRightIcon className={cn('size-3 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
                  <span className="size-2.5 shrink-0 rounded-sm" style={{ background: serverColor(i) }} />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{serverName(s)}</span>
                      <StatusDot status={s.status} />
                      {s.sleep_state && s.sleep_state !== 'awake' && <Badge>{t('monitoring.live.sleeping')}</Badge>}
                    </span>
                    <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="truncate">{hostOf(s)}</span>
                      <Roles server={s} />
                    </span>
                  </span>
                </span>
                {ok ? (
                  <>
                    <span className={cn('text-right tabular-nums', (now?.running ?? 0) > 0 && 'font-semibold text-foreground')}>
                      {f.int(now?.running)}
                    </span>
                    <span className={cn('text-right tabular-nums', (now?.waiting ?? 0) > 0 && 'font-semibold text-warning')}>
                      {f.int(now?.waiting)}
                    </span>
                    <span className={cn('text-right tabular-nums', (now?.kv_usage ?? 0) > 0.85 && 'font-semibold text-warning')}>
                      {f.pct(now?.kv_usage)}
                    </span>
                    <span className="text-right tabular-nums">{f.tps(now?.gen_tps)}</span>
                    <span className="text-right tabular-nums">{f.tps(now?.prompt_tps)}</span>
                    <span className="text-right tabular-nums" title={t('monitoring.live.ttftHint')}>
                      {f.secs(now?.ttft_p95 as number | null | undefined)}
                    </span>
                    <span className="flex justify-end">
                      <Sparkline
                        values={s.points.slice(-120).map((p) => (p.up ? (p.gen_tps ?? null) : null))}
                        color={serverColor(i)}
                      />
                    </span>
                  </>
                ) : (
                  <span className="col-span-7 truncate text-right text-muted-foreground" title={s.error ?? undefined}>
                    {t(`monitoring.status.${s.status}`)}
                    {s.error ? ` · ${s.error}` : ''}
                  </span>
                )}
              </button>
              {isOpen && <ServerDetails server={s} />}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function ServerDetails({ server: s }: { server: Server }) {
  const { t } = useTranslation();
  const f = useFmt();
  const tot = s.totals;
  const now = s.now;
  const finished = Object.entries(tot?.finished ?? {})
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k} ${f.int(v)}`)
    .join(' · ');
  const rows: Array<[string, string]> = [
    [t('monitoring.details.address'), [s.root, ...s.aliases].join(', ')],
    [t('monitoring.details.endpoints'), s.labels.join(', ') || '–'],
    [t('monitoring.details.requests'), `${f.int(tot?.requests)}${finished ? ` (${finished})` : ''}`],
    [t('monitoring.details.tokens'), `${f.compact(tot?.prompt_tokens)} / ${f.compact(tot?.gen_tokens)}`],
    [t('monitoring.details.cacheHits'), `${f.pct(now?.cache_hit_rate)} · ${t('monitoring.details.sinceStart')} ${f.pct(tot?.cache_hit_rate)}`],
    [t('monitoring.details.reqPerMin'), f.tps(now?.req_per_min)],
    [
      t('monitoring.details.latency'),
      `TTFT p50 ${f.secs(num(now?.ttft_p50))} / p95 ${f.secs(num(now?.ttft_p95))} · E2E p50 ${f.secs(num(now?.e2e_p50))} / p95 ${f.secs(num(now?.e2e_p95))} · ${t('monitoring.details.queue')} p95 ${f.secs(num(now?.queue_p95))} · ITL p95 ${f.secs(num(now?.itl_p95))}`,
    ],
    [t('monitoring.details.window'), f.int(num(now?.window_requests))],
    [t('monitoring.details.kvSize'), s.kv_cache_tokens ? `${f.compact(s.kv_cache_tokens)} Token` : '–'],
    [t('monitoring.details.preemptions'), f.int(tot?.preemptions)],
  ];
  if (tot?.spec_accept != null) {
    rows.push([t('monitoring.details.specAccept'), `${f.pct(now?.spec_accept)} · ${t('monitoring.details.sinceStart')} ${f.pct(tot.spec_accept)}`]);
  }
  return (
    <dl className="grid grid-cols-[12rem_1fr] gap-x-4 gap-y-1 border-b border-border bg-muted/30 px-7 py-2 text-xs">
      {rows.map(([k, v]) => (
        <Fragment key={k}>
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words tabular-nums">{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

function CallsTable({ calls, now }: { calls: Call[]; now: number }) {
  const { t } = useTranslation();
  const f = useFmt();
  if (!calls.length) return <Empty>{t('monitoring.live.noCalls')}</Empty>;
  const cols = 'grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_6rem_5rem_5rem_5rem]';
  return (
    <div className="overflow-x-auto text-xs">
      <div className="min-w-[560px]">
        <div className={cn('grid gap-x-3 border-b border-border pb-1 text-[11px] text-muted-foreground', cols)}>
          <span>{t('monitoring.live.user')}</span>
          <span>{t('monitoring.live.model')}</span>
          <span>{t('monitoring.live.phase')}</span>
          <span className="text-right">{t('monitoring.live.elapsed')}</span>
          <span className="text-right">{t('monitoring.live.ttft')}</span>
          <span className="text-right">{t('monitoring.live.speed')}</span>
        </div>
        {calls.map((c) => (
          <div key={c.id} className={cn('grid items-center gap-x-3 border-b border-border py-1.5', cols)}>
            <span className="truncate">
              {c.anonymous ? (
                <span className="text-muted-foreground italic">{t('monitoring.live.incognito')}</span>
              ) : (
                c.owner ?? <span className="text-muted-foreground">{t('monitoring.live.system')}</span>
              )}
            </span>
            <span className="truncate" title={c.endpoint}>
              {c.model}
            </span>
            <span>
              <Badge tone={c.phase === 'generating' ? 'primary' : 'muted'}>{t(`monitoring.live.phases.${c.phase}`)}</Badge>
            </span>
            <span className="text-right tabular-nums">{f.secs(Math.max(c.elapsed, now - c.started))}</span>
            <span className="text-right tabular-nums">{f.secs(c.ttft)}</span>
            <span className="text-right tabular-nums" title={t('monitoring.live.speedHint')}>
              {c.chars_per_s == null ? '–' : t('monitoring.live.charsPerSec', { v: f.tps(c.chars_per_s) })}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function UsersTable({ live }: { live: Live }) {
  const { t } = useTranslation();
  const f = useFmt();
  if (!live.users.length) return <Empty>{t('monitoring.live.noUsers')}</Empty>;
  const max = Math.max(1, ...live.users.map((u) => u.running + u.finished));
  return (
    <div className="grid grid-cols-[minmax(0,auto)_minmax(3rem,1fr)_auto_auto] items-center gap-x-3 text-xs">
      {live.users.map((u) => (
        <div key={u.user} className="col-span-4 grid h-7 grid-cols-subgrid items-center">
          <span className="max-w-48 truncate" title={u.models.join(', ')}>
            {u.user === '(inkognito)' ? (
              <span className="italic text-muted-foreground">{t('monitoring.live.incognito')}</span>
            ) : u.user === '(system)' ? (
              <span className="text-muted-foreground">{t('monitoring.live.system')}</span>
            ) : (
              u.user
            )}
          </span>
          <span className="flex h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <span className="block h-full bg-primary" style={{ width: `${(u.running / max) * 100}%` }} />
            <span
              className="block h-full"
              style={{ width: `${(u.finished / max) * 100}%`, background: 'color-mix(in srgb, var(--primary) 35%, transparent)' }}
            />
          </span>
          <span className="text-right tabular-nums text-muted-foreground">
            {u.running > 0 && <span className="mr-2 font-semibold text-foreground">{t('monitoring.live.nRunning', { count: u.running })}</span>}
            {t('monitoring.live.nFinished', { count: u.finished })}
            {u.errors > 0 && <span className="ml-2 text-destructive-foreground">{t('monitoring.live.nErrors', { count: u.errors })}</span>}
          </span>
          <span className="text-right tabular-nums text-muted-foreground">{t('monitoring.live.chars', { v: f.compact(u.chars) })}</span>
        </div>
      ))}
    </div>
  );
}

export function LiveTab({ live }: { live: Live }) {
  const { t } = useTranslation();
  const f = useFmt();
  const servers = live.servers.filter((s) => s.status !== 'no_metrics');
  const ok = servers.filter((s) => s.status === 'ok');
  const [win, setWin] = useState<'5' | '15'>('15');
  const [zoom, setZoom] = useState<{ start: number; end: number } | null>(null);
  const end = zoom?.end ?? live.now;
  const start = zoom?.start ?? live.now - Number(win) * 60;
  // A server that never answered has nothing to chart; keep it off the legend.
  const sources = servers
    .map((s, i) => ({ id: s.id, name: serverName(s), color: serverColor(i), charted: s.points.some((p) => p.up) }))
    .filter((s) => s.charted);
  const byId = new Map(servers.map((s) => [s.id, s]));
  const data: DataFn = useCallback(
    (metric, id) =>
      (byId.get(id)?.points ?? []).map((p) => {
        const v = p[metric];
        return [p.t, p.up && typeof v === 'number' ? v : null] as [number, number | null];
      }),
    // byId is rebuilt from live on every update
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [live],
  );

  const activeUsers = live.users.filter((u) => u.running > 0 && u.user !== '(system)').length;
  const stats = [
    { label: t('monitoring.live.statRunning'), value: f.int(sum(ok, 'running') ?? 0) },
    {
      label: t('monitoring.live.statWaiting'),
      value: f.int(sum(ok, 'waiting') ?? 0),
      tone: (sum(ok, 'waiting') ?? 0) > 0 ? ('warn' as const) : undefined,
    },
    { label: t('monitoring.live.statGen'), value: `${f.tps(sum(ok, 'gen_tps'))} tok/s` },
    { label: t('monitoring.live.statPrompt'), value: `${f.tps(sum(ok, 'prompt_tps'))} tok/s` },
    { label: t('monitoring.live.statCalls'), value: f.int(live.calls.length), hint: t('monitoring.live.statCallsHint') },
    { label: t('monitoring.live.statUsers'), value: f.int(activeUsers) },
    {
      label: t('monitoring.live.statServers'),
      value: `${ok.length} / ${servers.length}`,
      tone: ok.length < servers.length ? ('warn' as const) : undefined,
    },
    { label: t('monitoring.live.statReq'), value: `${f.tps(sum(ok, 'req_per_min'))} /min` },
  ];

  return (
    <div className="flex flex-col gap-8">
      <StatGrid stats={stats} />

      <Section title={t('monitoring.live.servers')}>
        {servers.length ? <ServerTable servers={servers} /> : <Empty>{t('monitoring.live.noServers')}</Empty>}
      </Section>

      <ChartBoard
        sources={sources}
        data={data}
        domain={{ start, end }}
        zoomed={!!zoom}
        timeFormat={f.clock}
        onZoom={(a, b) => setZoom({ start: a, end: b })}
        onReset={() => setZoom(null)}
        toolbar={
          !zoom && (
            <Segmented<'5' | '15'>
              size="sm"
              value={win}
              onChange={setWin}
              label={t('monitoring.history.range')}
              options={[
                { value: '5', label: t('monitoring.requests.minutes', { n: 5 }) },
                { value: '15', label: t('monitoring.requests.minutes', { n: 15 }) },
              ]}
            />
          )
        }
      />

      <Section title={t('monitoring.live.users')} action={<span className="text-[11px] text-muted-foreground">{t('monitoring.live.usersHint')}</span>}>
        <UsersTable live={live} />
      </Section>

      <Section title={t('monitoring.live.calls')} action={<span className="text-[11px] text-muted-foreground">{t('monitoring.live.callsHint')}</span>}>
        <CallsTable calls={live.calls} now={live.now} />
      </Section>
    </div>
  );
}
