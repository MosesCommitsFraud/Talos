import { XIcon, ZoomOutIcon } from 'lucide-react';
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Call, Live } from '@/api/monitoring';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Select } from '../ui/select';
import { Segmented } from '../ui/segmented';
import { Badge, Empty, Section } from '../users/parts';
import { serverColor, useFmt } from './shared';

type Window = '5' | '15' | '60';
type StatusFilter = 'all' | 'running' | 'error';

const ROW_H = 8;
const ROW_GAP = 3;
const GROUP_GAP = 14;
const LABEL_W = 130;
// The timeline keeps this height whatever runs: more lanes scroll inside it,
// so a burst of parallel requests never pushes the rest of the page down.
const LANES_H = 200;
const AXIS_H = 16;

function who(c: Call, t: (k: string) => string): string {
  if (c.anonymous) return t('monitoring.live.incognito');
  return c.owner ?? t('monitoring.live.system');
}

/** Color per model: the color its server has on the live tab. */
function useModelColors(live: Live) {
  return useMemo(() => {
    const map = new Map<string, string>();
    live.servers
      .filter((s) => s.status !== 'no_metrics')
      .forEach((s, i) => {
        if (s.model_name) map.set(s.model_name, serverColor(i));
        for (const models of Object.values(s.roles)) for (const m of models ?? []) if (m && !map.has(m)) map.set(m, serverColor(i));
      });
    let next = live.servers.length;
    return (model: string) => {
      if (!map.has(model)) map.set(model, serverColor(next++));
      return map.get(model)!;
    };
  }, [live.servers]);
}

/** Every request as a bar on a time axis, one lane group per model. The
 *  light part is the wait for the first token (queue + prefill), the solid
 *  part the generation. Requests that overlap stack, so the height of a group
 *  shows how many ran at once. Drag to zoom, double click to zoom out. */
function Timeline({
  calls,
  now,
  start,
  end,
  colorOf,
  selected,
  onSelect,
  onZoom,
  onReset,
}: {
  calls: Call[];
  now: number;
  start: number;
  end: number;
  colorOf: (model: string) => string;
  selected: number | null;
  onSelect: (id: number) => void;
  onZoom: (a: number, b: number) => void;
  onReset: () => void;
}) {
  const { t } = useTranslation();
  const f = useFmt();
  const ref = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<{ call: Call; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(300, el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const w = width - LABEL_W - 8;
  const span = Math.max(1, end - start);
  const x = (ts: number) => LABEL_W + ((Math.min(Math.max(ts, start), end) - start) / span) * w;
  const tAt = (px: number) => start + ((Math.min(Math.max(px, LABEL_W), LABEL_W + w) - LABEL_W) / w) * span;

  // Pack the bars: per model, each request takes the first lane free at its start.
  const layout = useMemo(() => {
    const byModel = new Map<string, Call[]>();
    for (const c of calls) {
      if ((c.ended ?? now) < start || c.started > end) continue;
      const list = byModel.get(c.model) ?? [];
      list.push(c);
      byModel.set(c.model, list);
    }
    const groups: Array<{ model: string; top: number; lanes: number; bars: Array<{ call: Call; lane: number }> }> = [];
    let top = 4;
    for (const [model, list] of [...byModel.entries()].sort((a, b) => b[1].length - a[1].length)) {
      list.sort((a, b) => a.started - b.started);
      const laneEnd: number[] = [];
      const bars = list.map((call) => {
        const stop = call.ended ?? now;
        let lane = laneEnd.findIndex((e) => e + span * 0.002 < call.started);
        if (lane < 0) {
          lane = laneEnd.length;
          laneEnd.push(stop);
        } else laneEnd[lane] = stop;
        return { call, lane };
      });
      groups.push({ model, top, lanes: laneEnd.length, bars });
      top += laneEnd.length * (ROW_H + ROW_GAP) + GROUP_GAP;
    }
    return { groups, height: Math.max(LANES_H, top + 4) };
  }, [calls, now, start, end, span]);

  const tickCount = width > 600 ? 6 : 3;
  const ticks = Array.from({ length: tickCount }, (_, i) => start + (span * i) / (tickCount - 1));
  const pxOf = (e: React.MouseEvent) => e.clientX - e.currentTarget.getBoundingClientRect().left;

  return (
    <div ref={ref} className="relative w-full select-none">
      {layout.groups.length === 0 && (
        <p className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-center text-sm text-muted-foreground" style={{ height: LANES_H }}>
          {t('monitoring.requests.none')}
        </p>
      )}
      <div ref={scroller} className="overflow-x-hidden overflow-y-auto" style={{ height: LANES_H }} onScroll={() => setHover(null)}>
      <svg
        width={width}
        height={layout.height}
        className="block cursor-crosshair"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const px = pxOf(e);
          if (px >= LABEL_W) setDrag({ from: tAt(px), to: tAt(px) });
        }}
        onMouseMove={(e) => drag && setDrag({ ...drag, to: tAt(pxOf(e)) })}
        onMouseUp={() => {
          if (drag) {
            const a = Math.min(drag.from, drag.to);
            const b = Math.max(drag.from, drag.to);
            if (((b - a) / span) * w > 6) onZoom(a, b);
          }
          setDrag(null);
        }}
        onMouseLeave={() => {
          setDrag(null);
          setHover(null);
        }}
        onDoubleClick={onReset}
      >
        {ticks.map((tk) => (
          <line key={tk} x1={x(tk)} x2={x(tk)} y1={0} y2={layout.height} stroke="var(--border)" strokeDasharray="2 4" />
        ))}
        {now <= end && <line x1={x(now)} x2={x(now)} y1={0} y2={layout.height} stroke="var(--primary)" strokeOpacity={0.5} />}
        {layout.groups.map((g) => (
          <g key={g.model}>
            <text x={0} y={g.top + ROW_H} className="fill-foreground text-[11px]">
              {g.model.length > 20 ? `${g.model.slice(0, 19)}…` : g.model}
            </text>
            <text x={0} y={g.top + ROW_H + 12} className="fill-muted-foreground text-[10px]">
              {t('monitoring.requests.maxParallel', { count: g.lanes })}
            </text>
            {g.bars.map(({ call, lane }) => {
              const y = g.top + lane * (ROW_H + ROW_GAP);
              const stop = call.ended ?? now;
              const first = call.first_output ?? (call.kind === 'call' ? null : stop);
              const color = call.status === 'error' ? 'var(--destructive)' : colorOf(call.model);
              const x0 = x(call.started);
              const x1 = Math.max(x(stop), x0 + 2);
              const xf = first ? Math.min(Math.max(x(first), x0), x1) : x1;
              const isSel = selected === call.id;
              return (
                <g
                  key={call.id}
                  className="cursor-pointer"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => onSelect(call.id)}
                  onMouseMove={(e) => {
                    const box = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                    setHover({ call, x: e.clientX - box.left, y: y - (scroller.current?.scrollTop ?? 0) });
                  }}
                  onMouseLeave={() => setHover(null)}
                >
                  {call.kind === 'call' ? (
                    <rect x={x0} y={y} width={x1 - x0} height={ROW_H} rx={2} fill={color} fillOpacity={0.55} />
                  ) : (
                    <>
                      <rect x={x0} y={y} width={Math.max(xf - x0, 0)} height={ROW_H} rx={2} fill={color} fillOpacity={0.28} />
                      <rect x={xf} y={y} width={Math.max(x1 - xf, 0)} height={ROW_H} rx={2} fill={color} />
                    </>
                  )}
                  {call.status === 'running' && <circle cx={x1} cy={y + ROW_H / 2} r={2.5} fill={color} className="animate-pulse" />}
                  {isSel && <rect x={x0 - 1.5} y={y - 1.5} width={x1 - x0 + 3} height={ROW_H + 3} rx={3} fill="none" stroke="var(--foreground)" />}
                </g>
              );
            })}
          </g>
        ))}
        {drag && (
          <rect
            x={x(Math.min(drag.from, drag.to))}
            y={0}
            width={Math.abs(x(drag.to) - x(drag.from))}
            height={layout.height}
            fill="var(--primary)"
            fillOpacity={0.12}
          />
        )}
      </svg>
      </div>
      <svg width={width} height={AXIS_H} className="block">
        {ticks.map((tk, i) => (
          <text
            key={tk}
            x={x(tk)}
            y={12}
            textAnchor={i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle'}
            className="fill-muted-foreground text-[10px] tabular-nums"
          >
            {f.clock(tk)}
          </text>
        ))}
      </svg>
      {hover && (
        <div
          className="pointer-events-none absolute z-10 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md"
          style={{ top: hover.y + 14, ...(hover.x > width / 2 ? { right: width - hover.x + 8 } : { left: hover.x + 8 }) }}
        >
          <div className="font-medium">
            {who(hover.call, t)} · {hover.call.model}
          </div>
          <div className="text-muted-foreground tabular-nums">
            {f.clock(hover.call.started)} · {t('monitoring.requests.wait')} {f.secs(hover.call.ttft)} ·{' '}
            {t('monitoring.requests.duration')} {f.secs((hover.call.ended ?? now) - hover.call.started)}
            {hover.call.output_tokens != null && ` · ${f.int(hover.call.output_tokens)} tok`}
          </div>
        </div>
      )}
    </div>
  );
}

function StatusBadge({ call }: { call: Call }) {
  const { t } = useTranslation();
  if (call.status === 'running')
    return <Badge tone="primary">{t(`monitoring.live.phases.${call.phase}`)}</Badge>;
  if (call.status === 'error')
    return <span className="rounded-full bg-destructive/12 px-1.5 py-px text-[10px] font-medium text-destructive-foreground">{t('monitoring.requests.status.error')}</span>;
  return <Badge>{t(`monitoring.requests.status.${call.status}`)}</Badge>;
}

function Detail({ call, all, now, onSelect, onClose }: { call: Call; all: Call[]; now: number; onSelect: (id: number) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const f = useFmt();
  const stop = call.ended ?? now;
  const total = stop - call.started;
  const wait = call.ttft ?? (call.kind === 'call' ? null : total);
  const sameTurn = call.turn ? all.filter((c) => c.turn === call.turn).sort((a, b) => a.started - b.started) : [];
  const rows: Array<[string, React.ReactNode]> = [
    [t('monitoring.live.user'), who(call, t)],
    [t('monitoring.live.model'), `${call.model} · ${call.endpoint}`],
    [t('monitoring.requests.kind'), t(`monitoring.requests.kinds.${call.kind}`)],
    [t('monitoring.requests.started'), f.clock(call.started)],
    [t('monitoring.requests.wait'), call.kind === 'call' ? t('monitoring.requests.noStream') : f.secs(call.ttft)],
    [t('monitoring.requests.generation'), f.secs(call.gen_time)],
    [t('monitoring.requests.duration'), f.secs(total)],
    [
      t('monitoring.requests.promptTokens'),
      call.input_tokens == null
        ? '–'
        : `${f.int(call.input_tokens)}${call.cached_tokens != null ? ` (${t('monitoring.requests.cached', { n: f.int(call.cached_tokens), pct: f.pct(call.input_tokens ? call.cached_tokens / call.input_tokens : null) })})` : ''}`,
    ],
    [
      t('monitoring.requests.outputTokens'),
      call.output_tokens == null
        ? '–'
        : `${f.int(call.output_tokens)}${call.reasoning_tokens ? ` (${t('monitoring.requests.reasoning', { n: f.int(call.reasoning_tokens) })})` : ''}`,
    ],
    [t('monitoring.requests.speed'), call.tokens_per_s != null ? `${f.tps(call.tokens_per_s)} tok/s` : call.chars_per_s != null ? t('monitoring.live.charsPerSec', { v: f.tps(call.chars_per_s) }) : '–'],
    [t('monitoring.requests.chars'), f.int(call.chars)],
  ];
  if (call.session_id) rows.push([t('monitoring.requests.session'), <code key="s" className="text-[11px]">{call.session_id}</code>]);
  if (call.error) rows.push([t('monitoring.requests.error'), <span key="e" className="text-destructive-foreground">{call.error}</span>]);

  return (
    <section className="rounded-lg border border-border p-3">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-[13px] font-semibold">{t('monitoring.requests.detail', { id: call.id })}</h3>
        <StatusBadge call={call} />
        <Button size="icon-sm" variant="ghost-muted" className="ml-auto" onClick={onClose} title={t('common.close')}>
          <XIcon />
        </Button>
      </div>
      {wait != null && total > 0 && (
        <div className="mb-3">
          <div className="flex h-2.5 overflow-hidden rounded-full bg-muted">
            <span className="h-full bg-primary/30" style={{ width: `${(Math.min(wait, total) / total) * 100}%` }} />
            <span className="h-full bg-primary" style={{ width: `${(Math.max(total - wait, 0) / total) * 100}%` }} />
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-muted-foreground tabular-nums">
            <span>{t('monitoring.requests.waitShare', { v: f.secs(wait) })}</span>
            <span>{t('monitoring.requests.genShare', { v: f.secs(Math.max(total - wait, 0)) })}</span>
          </div>
        </div>
      )}
      <dl className="grid grid-cols-[11rem_1fr] gap-x-4 gap-y-1 text-xs">
        {rows.map(([k, v]) => (
          <Fragment key={k}>
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="min-w-0 break-words tabular-nums">{v}</dd>
          </Fragment>
        ))}
      </dl>
      {sameTurn.length > 1 && (
        <div className="mt-3">
          <div className="mb-1 text-[11px] font-medium text-muted-foreground uppercase">{t('monitoring.requests.turn', { count: sameTurn.length })}</div>
          {sameTurn.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => onSelect(c.id)}
              className={cn(
                'grid w-full cursor-pointer grid-cols-[5rem_1fr_5rem_5rem] gap-2 rounded px-1 py-0.5 text-left text-xs tabular-nums hover:bg-accent',
                c.id === call.id && 'bg-accent',
              )}
            >
              <span>{f.clock(c.started)}</span>
              <span className="truncate">{c.model} · {t(`monitoring.requests.kinds.${c.kind}`)}</span>
              <span className="text-right">{f.secs((c.ended ?? now) - c.started)}</span>
              <span className="text-right">{c.output_tokens != null ? `${f.int(c.output_tokens)} tok` : '–'}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** Every model call Talos made in the last hour, one by one. */
export function RequestsTab({ live }: { live: Live }) {
  const { t } = useTranslation();
  const f = useFmt();
  const colorOf = useModelColors(live);
  const [win, setWin] = useState<Window>('15');
  const [zoom, setZoom] = useState<{ start: number; end: number } | null>(null);
  const [user, setUser] = useState('');
  const [model, setModel] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [selected, setSelected] = useState<number | null>(null);
  const [limit, setLimit] = useState(100);

  const all = useMemo(() => [...live.calls, ...live.recent], [live.calls, live.recent]);
  const users = useMemo(() => [...new Set(all.map((c) => who(c, t)))].sort(), [all, t]);
  const models = useMemo(() => [...new Set(all.map((c) => c.model))].sort(), [all]);
  const filtered = all.filter(
    (c) =>
      (!user || who(c, t) === user) &&
      (!model || c.model === model) &&
      (status === 'all' || (status === 'running' ? c.status === 'running' : c.status === 'error')),
  );
  const end = zoom?.end ?? live.now;
  const start = zoom?.start ?? live.now - Number(win) * 60;
  const inRange = filtered.filter((c) => (c.ended ?? live.now) >= start && c.started <= end);
  const listed = [...inRange].sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || b.started - a.started);
  const sel = all.find((c) => c.id === selected) ?? null;

  const done = inRange.filter((c) => c.status !== 'running');
  const streams = done.filter((c) => c.ttft != null).map((c) => c.ttft as number).sort((a, b) => a - b);
  const pct = (arr: number[], q: number) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(q * arr.length))] : null);
  const outTok = done.reduce((s, c) => s + (c.output_tokens ?? 0), 0);
  const inTok = done.reduce((s, c) => s + (c.input_tokens ?? 0), 0);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<Window>
          size="sm"
          value={win}
          onChange={(v) => {
            setWin(v);
            setZoom(null);
          }}
          label={t('monitoring.history.range')}
          options={(['5', '15', '60'] as Window[]).map((v) => ({ value: v, label: t('monitoring.requests.minutes', { n: v }) }))}
        />
        <Select size="sm" value={user} onChange={setUser} options={[{ value: '', label: t('monitoring.requests.allUsers') }, ...users.map((u) => ({ value: u }))]} />
        <Select size="sm" value={model} onChange={setModel} options={[{ value: '', label: t('monitoring.requests.allModels') }, ...models.map((m) => ({ value: m }))]} />
        <Segmented<StatusFilter>
          size="sm"
          value={status}
          onChange={setStatus}
          label={t('monitoring.live.phase')}
          options={[
            { value: 'all', label: t('monitoring.requests.filter.all') },
            { value: 'running', label: t('monitoring.requests.filter.running') },
            { value: 'error', label: t('monitoring.requests.filter.error') },
          ]}
        />
        {zoom && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => setZoom(null)}>
            <ZoomOutIcon />
            {t('monitoring.board.resetZoom')}
          </Button>
        )}
      </div>

      <p className="-mt-3 truncate text-xs text-muted-foreground tabular-nums">
        {t('monitoring.requests.summary', {
          n: inRange.length,
          running: inRange.filter((c) => c.status === 'running').length,
          errors: inRange.filter((c) => c.status === 'error').length,
          p50: f.secs(pct(streams, 0.5)),
          p95: f.secs(pct(streams, 0.95)),
          inTok: f.tokens(inTok),
          outTok: f.tokens(outTok),
        })}
      </p>

      <Section title={t('monitoring.requests.timeline')} action={<span className="text-[11px] text-muted-foreground">{t('monitoring.requests.timelineHint')}</span>}>
        <Timeline
          calls={filtered}
          now={live.now}
          start={start}
          end={end}
          colorOf={colorOf}
          selected={selected}
          onSelect={setSelected}
          onZoom={(a, b) => setZoom({ start: a, end: b })}
          onReset={() => setZoom(null)}
        />
      </Section>

      {sel && <Detail call={sel} all={all} now={live.now} onSelect={setSelected} onClose={() => setSelected(null)} />}

      <Section title={t('monitoring.requests.list')}>
        {listed.length === 0 ? (
          <Empty>{t('monitoring.requests.none')}</Empty>
        ) : (
          <div className="overflow-x-auto text-xs">
            <div className="min-w-[860px]">
              <div className="grid grid-cols-[5.5rem_minmax(7rem,1fr)_minmax(7rem,1fr)_4rem_5rem_5rem_6rem_5rem_5rem_6rem] gap-x-3 border-b border-border pb-1 text-[11px] text-muted-foreground">
                <span>{t('monitoring.requests.started')}</span>
                <span>{t('monitoring.live.user')}</span>
                <span>{t('monitoring.live.model')}</span>
                <span>{t('monitoring.requests.kind')}</span>
                <span className="text-right">{t('monitoring.requests.wait')}</span>
                <span className="text-right">{t('monitoring.requests.duration')}</span>
                <span className="text-right">{t('monitoring.requests.promptTokens')}</span>
                <span className="text-right">{t('monitoring.requests.outputTokensShort')}</span>
                <span className="text-right">tok/s</span>
                <span>{t('monitoring.requests.state')}</span>
              </div>
              {listed.slice(0, limit).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelected(c.id === selected ? null : c.id)}
                  className={cn(
                    'grid w-full cursor-pointer grid-cols-[5.5rem_minmax(7rem,1fr)_minmax(7rem,1fr)_4rem_5rem_5rem_6rem_5rem_5rem_6rem] items-center gap-x-3 border-b border-border py-1 text-left tabular-nums hover:bg-accent/40',
                    c.id === selected && 'bg-accent/60',
                  )}
                >
                  <span>{f.clock(c.started)}</span>
                  <span className={cn('truncate', c.anonymous && 'italic text-muted-foreground')}>{who(c, t)}</span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: colorOf(c.model) }} />
                    <span className="truncate">{c.model}</span>
                  </span>
                  <span className="text-muted-foreground">{t(`monitoring.requests.kinds.${c.kind}`)}</span>
                  <span className="text-right">{c.kind === 'call' ? '–' : f.secs(c.ttft ?? (c.status === 'running' ? live.now - c.started : null))}</span>
                  <span className="text-right">{f.secs((c.ended ?? live.now) - c.started)}</span>
                  <span className="text-right">{f.tokens(c.input_tokens)}</span>
                  <span className="text-right">{f.tokens(c.output_tokens)}</span>
                  <span className="text-right">{f.tps(c.tokens_per_s)}</span>
                  <span>
                    <StatusBadge call={c} />
                  </span>
                </button>
              ))}
              {listed.length > limit && (
                <button type="button" className="mt-2 cursor-pointer text-xs text-primary" onClick={() => setLimit((l) => l + 200)}>
                  {t('monitoring.requests.more', { n: listed.length - limit })}
                </button>
              )}
            </div>
          </div>
        )}
      </Section>
    </div>
  );
}
