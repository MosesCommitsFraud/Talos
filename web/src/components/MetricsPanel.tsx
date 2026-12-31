import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { fetchSessionMetrics, type TurnMetricsRow } from '@/api/client';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { PaneEmpty } from './PaneEmpty';
import { BarPlot, INK, Ledger, LedgerRow, Plot, PlotFoot, TextTabs, usePeak } from './ui/metrics';
import { useNum } from './users/parts';
import { Loading } from './ui/spinner';

/* Admin pane in the right dock: the open chat's turn metrics. Same rows as the
 * CSV export (src/turn_metrics_export.py) plus their `detail` — output split
 * into thinking / answer / tool calls, prefix-cache hits, where the time went
 * and how full the context was.
 *
 * The key figures first, then one chart with a bar per turn that shows one of
 * them at a time. The rows under it name the colours and carry the numbers:
 * of the whole chat, or of the turn that is pointed at. Colours mean the same
 * in every chart (--viz-* in styles/tokens.css). */

type View = 'output' | 'time' | 'input' | 'first' | 'speed' | 'context';
interface Part { key: string; label: string; color: string }
interface ViewDef {
  id: View;
  parts: Part[];
  values: (r: TurnMetricsRow) => number[];
  format: (n: number) => string;
  /** Turns have no sum in this one: the rows then show the mean. */
  mean?: boolean;
  /** Top of the scale, for a share of a known whole. */
  max?: number;
  hint?: string;
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 flex h-5 items-center text-xs text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

const sum = (rows: TurnMetricsRow[], pick: (r: TurnMetricsRow) => number) => rows.reduce((a, r) => a + pick(r), 0);

/** The Metrics tab beside the chat (admins): the chat's turns in numbers. */
export function MetricsPane() {
  const { t } = useTranslation();
  const { num, compact } = useNum();
  const peak = usePeak();
  const [view, setView] = useState<View>('output');
  const [at, setAt] = useState<number | null>(null);
  const sessionId = useChat((s) => s.sessionId);
  const streaming = useChat((s) => s.streaming);
  const { data, isError, error, refetch } = useQuery({
    queryKey: ['session-metrics', sessionId],
    queryFn: () => fetchSessionMetrics(sessionId!),
    enabled: !!sessionId,
    retry: false,
  });

  // A finished turn changes the numbers: refetch once the stream ends.
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    if (wasStreaming.current && !streaming) void refetch();
    wasStreaming.current = streaming;
  }, [streaming, refetch]);

  const secs = (s: number) => `${s.toLocaleString(undefined, { maximumFractionDigits: s < 10 ? 1 : 0 })} s`;
  const turns = data?.turns ?? [];
  const total = data?.total ?? null;
  const td = total?.detail;

  const outSum = total?.['Ausgabe-Tokens'] ?? 0;
  const inSum = total?.['Input-Tokens (Summe)'] ?? 0;
  const thinkingShare = outSum ? Math.round(((td?.reasoning_tokens ?? 0) / outSum) * 100) : 0;
  const tpsRows = turns.filter((r) => r['Tokens/s'] != null);
  const avgTps = tpsRows.length ? sum(tpsRows, (r) => r['Tokens/s'] ?? 0) / tpsRows.length : null;
  const ttftRows = turns.filter((r) => r['TTFT [s]'] != null);
  const avgTtft = ttftRows.length ? sum(ttftRows, (r) => r['TTFT [s]'] ?? 0) / ttftRows.length : null;
  const ctxMax = td?.context_length ?? 0;
  const perSecond = (n: number) => `${num(n)} t/s`;
  const ofContext = (n: number) => (ctxMax ? `${compact(n)} (${Math.round((n / ctxMax) * 100)} %)` : compact(n));

  const views: ViewDef[] = [
    {
      id: 'output',
      parts: [
        { key: 'reasoning', label: t('metrics.thinking'), color: 'var(--viz-thinking)' },
        { key: 'answer', label: t('metrics.answer'), color: 'var(--viz-answer)' },
        { key: 'tools', label: t('metrics.toolCalls'), color: 'var(--viz-tools)' },
        ...(td?.unsplit_tokens ? [{ key: 'unsplit', label: t('metrics.unsplit'), color: 'var(--viz-unsplit)' }] : []),
      ],
      values: (r) => [r.detail.reasoning_tokens, r.detail.answer_tokens, r.detail.tool_call_tokens, ...(td?.unsplit_tokens ? [r.detail.unsplit_tokens] : [])],
      format: num,
      hint:
        td?.split_source === 'backend'
          ? t('metrics.splitBackend')
          : td?.split_source === 'none'
            ? t('metrics.splitNone')
            : t('metrics.splitEstimated'),
    },
    {
      id: 'time',
      parts: [
        { key: 'prep', label: t('metrics.time.prep'), color: 'var(--viz-prep)' },
        { key: 'wait', label: t('metrics.time.wait'), color: 'var(--viz-wait)' },
        { key: 'thinking', label: t('metrics.time.thinking'), color: 'var(--viz-thinking)' },
        { key: 'writing', label: t('metrics.time.writing'), color: 'var(--viz-answer)' },
        { key: 'tools', label: t('metrics.time.tools'), color: 'var(--viz-tools)' },
      ],
      values: ({ detail: { time: tm } }) => [tm.context_build + tm.prep, tm.wait, tm.thinking, tm.writing, tm.tools],
      format: secs,
      hint: t('metrics.timeHint'),
    },
    {
      id: 'input',
      parts: [
        { key: 'fresh', label: t('metrics.fresh'), color: 'var(--viz-answer)' },
        { key: 'cached', label: t('metrics.cached'), color: 'var(--viz-unsplit)' },
      ],
      values: (r) => {
        const cached = Math.min(r.detail.cached_tokens, r['Input-Tokens (Summe)']);
        return [r['Input-Tokens (Summe)'] - cached, cached];
      },
      format: num,
      hint: t('metrics.inputHint'),
    },
    // The whole wait before the first token, by stage. Servers that do not
    // report the stages still have the model's own share of it.
    turns.some((r) => r.detail.first_token)
      ? {
          id: 'first',
          parts: [
            { key: 'request', label: t('metrics.firstToken.request'), color: 'var(--viz-unsplit)' },
            { key: 'context', label: t('metrics.firstToken.context'), color: 'var(--viz-tools)' },
            { key: 'prep', label: t('metrics.firstToken.prep'), color: 'var(--viz-prep)' },
            { key: 'model', label: t('metrics.firstToken.model'), color: 'var(--viz-wait)' },
          ],
          values: (r) => {
            const f = r.detail.first_token;
            return f ? [f.request, f.context, f.prep, f.model] : [0, 0, 0, 0];
          },
          format: secs,
          mean: true,
          hint: t('metrics.firstTokenHint'),
        }
      : {
          id: 'first',
          parts: [{ key: 'ttft', label: t('metrics.kpi.ttft'), color: INK }],
          values: (r) => [r['TTFT [s]'] ?? 0],
          format: secs,
          mean: true,
          hint: t('metrics.ttftHint'),
        },
    {
      id: 'speed',
      parts: [{ key: 'tps', label: t('metrics.kpi.tps'), color: INK }],
      values: (r) => [r['Tokens/s'] ?? 0],
      format: perSecond,
      mean: true,
    },
    {
      id: 'context',
      parts: [{ key: 'context', label: t('metrics.contextTitle'), color: INK }],
      values: (r) => [r['Kontext-Tokens']],
      format: ofContext,
      max: ctxMax || undefined,
      hint: ctxMax ? t('metrics.contextHint', { max: compact(ctxMax) }) : undefined,
    },
  ];
  const shown = views.find((v) => v.id === view) ?? views[0];
  const values = turns.map(shown.values);
  const sums = values.map((v) => v.reduce((a, n) => a + n, 0));
  const on = at != null && at < turns.length ? at : null;
  // Turns a measure is missing for do not pull its mean down.
  const counted = values.filter((_, i) => sums[i] > 0);
  const whole = shown.parts.map((_, k) => counted.reduce((a, v) => a + v[k], 0) / (shown.mean ? Math.max(1, counted.length) : 1));
  const figures = on != null ? values[on] : shown.id === 'context' ? values[values.length - 1] ?? [0] : whole;
  const figureSum = figures.reduce((a, n) => a + n, 0);
  const caption =
    on != null
      ? `${t('metrics.turn')} ${turns[on].Turn}`
      : shown.id === 'context'
        ? t('metrics.lastTurn')
        : shown.mean
          ? t('metrics.mean')
          : t('metrics.total');

  const toolRows = Object.entries(td?.tools ?? {}).sort((a, b) => b[1].calls - a[1].calls);
  const mostCalls = Math.max(1, ...toolRows.map(([, s]) => s.calls));
  const ctxRows = Object.entries(td?.context_breakdown ?? {}).sort((a, b) => b[1] - a[1]);
  const ctxSum = ctxRows.reduce((a, [, n]) => a + n, 0) || 1;

  return (
    <section className="space-y-4 px-3.5 pt-4 pb-8" aria-label={t('metrics.title')}>
        {isError ? (
          <p className="py-8 text-center text-sm text-destructive-foreground">{(error as Error).message}</p>
        ) : !data ? (
          <Loading />
        ) : !total ? (
          <PaneEmpty>{t('metrics.empty')}</PaneEmpty>
        ) : (
          <>
            <Ledger>
              <LedgerRow label={t('metrics.kpi.output')} note={t('metrics.kpi.thinkingShare', { pct: thinkingShare })} value={compact(outSum)} />
              <LedgerRow
                label={t('metrics.kpi.input')}
                note={td?.cached_tokens ? t('metrics.kpi.cachedShare', { pct: Math.round((td.cached_tokens / Math.max(inSum, 1)) * 100) }) : undefined}
                value={compact(inSum)}
              />
              <LedgerRow
                label={t('metrics.kpi.tps')}
                note={td?.prefill_tps ? t('metrics.kpi.prefill', { tps: num(td.prefill_tps) }) : undefined}
                value={avgTps != null ? num(avgTps) : '–'}
              />
              <LedgerRow
                label={t('metrics.kpi.ttft')}
                note={td?.first_token ? t('metrics.kpi.fromRequest', { secs: secs(td.first_token.total) }) : undefined}
                value={avgTtft != null ? secs(avgTtft) : '–'}
              />
              <LedgerRow label={t('metrics.kpi.time')} note={t('metrics.kpi.rounds', { count: total.Runden })} value={secs(total['Antwortzeit [s]'])} />
              <LedgerRow
                label={t('metrics.kpi.toolCalls')}
                note={total['Fehlerhafte Tool-Calls'] ? <span className="text-destructive">{t('metrics.errors', { count: total['Fehlerhafte Tool-Calls'] })}</span> : undefined}
                value={num(total['Tool-Calls'])}
              />
            </Ledger>

            <Block title={t('metrics.perTurn')}>
              <Plot>
                <TextTabs<View>
                  className="mb-2.5"
                  label={t('metrics.perTurn')}
                  value={shown.id}
                  onChange={setView}
                  options={views.map((v) => ({ value: v.id, label: t(`metrics.views.${v.id}`) }))}
                />
                <BarPlot
                  bars={turns.map((r, i) => ({ key: String(r.Turn), values: values[i] }))}
                  colors={shown.parts.map((p) => p.color)}
                  height={72}
                  max={shown.max}
                  at={on}
                  onAt={setAt}
                  label={`${t('metrics.perTurn')}: ${t(`metrics.views.${shown.id}`)}`}
                />
                <PlotFoot
                  start={`${t('metrics.turn')} ${turns[0]?.Turn ?? 1}`}
                  peak={sums.some((n) => n > 0) && peak(shown.format(Math.max(...sums)))}
                  end={turns.length > 1 ? `${t('metrics.turn')} ${turns[turns.length - 1].Turn}` : ''}
                />
              </Plot>
              <Ledger className="mt-2">
                {shown.parts.length > 1 && shown.parts.map((p, k) => (
                  <LedgerRow
                    key={p.key}
                    label={p.label}
                    color={p.color}
                    share={figureSum ? figures[k] / figureSum : 0}
                    value={shown.format(figures[k])}
                    percent={`${figureSum ? Math.round((figures[k] / figureSum) * 100) : 0} %`}
                  />
                ))}
                <LedgerRow
                  label={shown.parts.length > 1 ? caption : shown.parts[0].label}
                  note={shown.parts.length > 1 ? undefined : caption}
                  value={shown.format(figureSum)}
                  percent={shown.parts.length > 1 ? '' : undefined}
                />
              </Ledger>
              {shown.hint && <p className="mt-1.5 text-2xs text-faint">{shown.hint}</p>}
            </Block>

            {shown.id === 'context' && ctxRows.length > 0 && (
              <Block title={t('metrics.contextLast')}>
                <Ledger>
                  {ctxRows.map(([k, n]) => (
                    <LedgerRow key={k} label={t(`contextMeter.categories.${k}`, { defaultValue: k })} share={n / ctxSum} value={compact(n)} percent={`${Math.round((n / ctxSum) * 100)} %`} />
                  ))}
                </Ledger>
              </Block>
            )}

            {toolRows.length > 0 && (
              <Block title={t('metrics.toolsTitle')}>
                <Ledger>
                  {toolRows.map(([name, s]) => (
                    <LedgerRow
                      key={name}
                      label={name}
                      title={name}
                      note={s.errors ? <span className="text-destructive">{t('metrics.errors', { count: s.errors })}</span> : undefined}
                      share={s.calls / mostCalls}
                      value={num(s.calls)}
                    />
                  ))}
                </Ledger>
              </Block>
            )}

            {/* The same numbers as a table — the readable fallback for every
                chart above (and what the CSV export holds). */}
            <section>
              <h3 className="flex h-5 items-center text-xs text-muted-foreground">{t('metrics.tableTitle')}</h3>
              <div className="table-tray scroll-x mt-1">
                <table className="w-full">
                  <thead>
                    <tr className="[&>th]:px-2! [&>th]:text-end [&>th]:text-2xs">
                      <th className="text-start!">#</th>
                      <th>{t('metrics.thinking')}</th>
                      <th>{t('metrics.answer')}</th>
                      <th>{t('metrics.toolCalls')}</th>
                      <th>t/s</th>
                      <th>TTFT</th>
                      <th>{t('metrics.kpi.time')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...turns, total].map((r) => (
                      <tr
                        key={String(r.Turn)}
                        title={r.Frage}
                        className={cn('text-2xs [&>td]:px-2! [&>td]:py-1.5! [&>td]:text-end', r === total && 'font-medium')}
                      >
                        <td className="text-start!">{r === total ? t('metrics.total') : r.Turn}</td>
                        <td>{num(r.detail.reasoning_tokens)}</td>
                        <td>{num(r.detail.answer_tokens)}</td>
                        <td>{num(r.detail.tool_call_tokens)}</td>
                        <td>{r['Tokens/s'] != null ? num(r['Tokens/s']) : '—'}</td>
                        <td>{r['TTFT [s]'] != null ? secs(r['TTFT [s]']) : '—'}</td>
                        <td>{secs(r['Antwortzeit [s]'])}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
    </section>
  );
}
