import { answersChats } from '@/api/types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DownloadIcon, PlayIcon, PlusIcon, RefreshCwIcon, SquareIcon, Trash2Icon } from '@/lib/icons';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchModels } from '@/api/client';
import {
  deleteRun,
  downloadExport,
  fetchCatalog,
  fetchConfig,
  fetchResult,
  fetchRun,
  fetchRuns,
  gradeRun,
  resumeRun,
  rewriteAssessment,
  startRun,
  stopRun,
  type Config,
  type ResultRow,
  type RunStatus,
  type RunSummary,
} from '@/api/modeltest';
import { cn } from '@/lib/utils';
import { askConfirm } from '../ui/ask';
import { Markdown } from '../Markdown';
import { StatusBadge, type TaskState } from '../TaskRow';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogSection } from '../ui/dialog';
import { Field, FormGrid, Input, OnOff } from '../ui/misc';
import { Select } from '../ui/select';
import { toastText } from '../ui/toast';
import { GRADE_KEYS, LimitFields } from './SettingsTab';

const LIVE: RunStatus[] = ['queued', 'running', 'grading'];

function badgeState(status: string): Exclude<TaskState, 'ahead'> {
  if (status === 'running' || status === 'grading' || status === 'queued') return 'running';
  if (status === 'done' || status === 'graded' || status === 'answered') return 'done';
  if (status === 'failed') return 'failed';
  return 'stopped';
}

function fmtTime(iso: string | null) {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '–';
}

/** Test runs: start one, watch it, read every answer and Claude's verdict. */
export function RunsTab({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const { data } = useQuery({
    queryKey: ['modeltest-runs'],
    queryFn: fetchRuns,
    refetchInterval: (q) => (q.state.data?.runs.some((r) => LIVE.includes(r.status)) ? 3000 : 15000),
  });
  const runs = data?.runs ?? [];
  const current = selected ?? runs[0]?.id ?? null;
  return (
    <div className="grid gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
      <div className="space-y-2">
        <Button size="sm" className="w-full" onClick={() => setStarting(true)} disabled={!!data?.active}>
          <PlusIcon className="size-4" /> {t('modelTest.runs.new')}
        </Button>
        {runs.length === 0 && <p className="text-sm text-muted-foreground">{t('modelTest.runs.empty')}</p>}
        <ul className="space-y-1">
          {runs.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => setSelected(r.id)}
                className={cn(
                  'w-full rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-accent/60',
                  current === r.id && 'bg-accent',
                )}
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium text-strong">{r.label}</span>
                  <StatusBadge state={badgeState(r.status)} className="ml-auto">
                    {t(`modelTest.status.${r.status}`)}
                  </StatusBadge>
                </div>
                <div className="truncate text-xs text-muted-foreground">{r.model}</div>
                <div className="text-xs text-muted-foreground">
                  {fmtTime(r.started_at || r.created_at)} · {r.progress.asked}/{r.progress.total}
                </div>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0">
        {current ? <RunDetailView key={current} runId={current} onOpenSettings={onOpenSettings} /> : null}
      </div>
      {starting && (
        <StartRunDialog
          onClose={() => setStarting(false)}
          onStarted={(id) => {
            setSelected(id);
            setStarting(false);
          }}
        />
      )}
    </div>
  );
}

function RunDetailView({ runId, onOpenSettings }: { runId: string; onOpenSettings: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [openResult, setOpenResult] = useState<number | null>(null);
  const { data: run } = useQuery({
    queryKey: ['modeltest-run', runId],
    queryFn: () => fetchRun(runId),
    refetchInterval: (q) => (q.state.data && LIVE.includes(q.state.data.status) ? 2000 : false),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['modeltest-run', runId] });
    qc.invalidateQueries({ queryKey: ['modeltest-runs'] });
  };
  const act = useMutation({
    mutationFn: async (what: 'stop' | 'resume' | 'grade' | 'gradeAll' | 'assessment' | 'delete') => {
      if (what === 'stop') return stopRun(runId);
      if (what === 'resume') return resumeRun(runId);
      if (what === 'grade') return gradeRun(runId);
      if (what === 'gradeAll') return gradeRun(runId, true);
      if (what === 'assessment') return rewriteAssessment(runId);
      return deleteRun(runId);
    },
    onSuccess: (_, what) => {
      refresh();
      if (what === 'grade' || what === 'gradeAll') toastText(t('modelTest.runs.gradeQueued'));
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  if (!run) return null;
  const live = LIVE.includes(run.status);
  const p = run.progress;
  const pct = p.total ? Math.round((p.asked / p.total) * 100) : 0;
  const ungraded = run.results.filter((r) => r.status === 'answered').length;
  const graderErrors = run.results.filter((r) => r.grade_error).length;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold text-strong">
            {run.label} <span className="font-normal text-muted-foreground">· {run.model}</span>
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('modelTest.runs.meta', {
              runs: run.runs,
              questions: run.questions,
              grader: run.grader_model || t('modelTest.runs.noGrader'),
              started: fmtTime(run.started_at),
            })}
          </p>
          {run.note && <p className="mt-1 text-sm">{run.note}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {live && run.status !== 'grading' && (
            <Button variant="destructive-outline" size="sm" onClick={() => act.mutate('stop')}>
              <SquareIcon className="size-4" /> {t('modelTest.runs.stop')}
            </Button>
          )}
          {['stopped', 'failed', 'interrupted'].includes(run.status) && (
            <Button variant="outline" size="sm" onClick={() => act.mutate('resume')}>
              <PlayIcon className="size-4" /> {t('modelTest.runs.resume')}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => downloadExport(runId, 'xlsx')}>
            <DownloadIcon className="size-4" /> Excel
          </Button>
          <Button variant="outline" size="sm" onClick={() => downloadExport(runId, 'csv')}>
            <DownloadIcon className="size-4" /> CSV
          </Button>
          {!live && (
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                if (await askConfirm(t('modelTest.runs.deleteConfirm', { label: run.label }), { danger: true })) act.mutate('delete');
              }}
            >
              <Trash2Icon className="size-4" />
            </Button>
          )}
        </div>
      </div>

      <div className="rounded-lg bg-card shadow-hairline-muted p-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <StatusBadge state={badgeState(run.status)}>{t(`modelTest.status.${run.status}`)}</StatusBadge>
          <span>{t('modelTest.runs.progress', { asked: p.asked, total: p.total, graded: p.graded })}</span>
          {run.current_question && (
            <span className="text-muted-foreground">
              {t('modelTest.runs.current', { question: run.current_question, run: run.current_run })}
            </span>
          )}
        </div>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-foreground/10">
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
        </div>
        {run.grader_paused_until && (
          <p className="mt-2 text-sm text-amber-600 dark:text-amber-400">
            {t('modelTest.runs.graderPaused', { time: fmtTime(run.grader_paused_until) })}
          </p>
        )}
        {run.status_note && <p className="mt-2 text-sm text-muted-foreground">{run.status_note}</p>}
        {graderErrors > 0 && (
          <p className="mt-2 text-sm text-destructive-foreground">
            {t('modelTest.runs.graderErrors', { count: graderErrors })}{' '}
            <button type="button" className="underline" onClick={onOpenSettings}>
              {t('modelTest.runs.toSettings')}
            </button>
          </p>
        )}
        {!live && (
          <div className="mt-3 flex flex-wrap gap-2">
            {ungraded > 0 && (
              <Button variant="outline" size="sm" onClick={() => act.mutate('grade')}>
                <RefreshCwIcon className="size-4" /> {t('modelTest.runs.gradeMissing', { count: ungraded })}
              </Button>
            )}
            <Button variant="ghost-muted" size="sm" onClick={() => act.mutate('gradeAll')}>
              {t('modelTest.runs.gradeAll')}
            </Button>
            <Button variant="ghost-muted" size="sm" onClick={() => act.mutate('assessment')} disabled={act.isPending}>
              {t('modelTest.runs.rewrite')}
            </Button>
          </div>
        )}
      </div>

      <section>
        <h3 className="mb-2 text-sm font-semibold text-strong">{t('modelTest.runs.assessment')}</h3>
        {run.assessment ? (
          <div className="rounded-lg bg-card shadow-hairline-muted p-4 text-sm">
            <Markdown text={run.assessment} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('modelTest.runs.noAssessment')}</p>
        )}
      </section>

      {run.setup_changes.length > 0 && (
        <p className="text-sm text-muted-foreground">{run.setup_changes.join(' · ')}</p>
      )}

      <section>
        <h3 className="mb-2 text-sm font-semibold text-strong">{t('modelTest.runs.results')}</h3>
        <ResultsTable rows={run.results} onOpen={setOpenResult} />
      </section>

      {openResult !== null && <ResultDialog runId={runId} resultId={openResult} onClose={() => setOpenResult(null)} />}
    </div>
  );
}

function ResultsTable({ rows, onOpen }: { rows: ResultRow[]; onOpen: (id: number) => void }) {
  const { t } = useTranslation();
  const num = (v: unknown, digits = 0) =>
    typeof v === 'number' ? v.toLocaleString(undefined, { maximumFractionDigits: digits }) : '–';
  return (
    <div className="overflow-x-auto rounded-lg bg-card shadow-hairline-muted">
      <table className="w-full text-sm">
        <thead className="bg-foreground/[0.03] text-left text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2">{t('modelTest.cols.question')}</th>
            <th className="px-2 py-2">{t('modelTest.cols.run')}</th>
            <th className="px-2 py-2">{t('modelTest.cols.status')}</th>
            <th className="px-2 py-2 text-right">{t('modelTest.cols.time')}</th>
            <th className="px-2 py-2 text-right">{t('modelTest.cols.tps')}</th>
            <th className="px-2 py-2 text-right">{t('modelTest.cols.tools')}</th>
            <th className="px-2 py-2">{t('modelTest.cols.solved')}</th>
            <th className="px-2 py-2 text-right">{t('modelTest.cols.score')}</th>
            <th className="px-3 py-2">{t('modelTest.cols.note')}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((r) => (
            <tr key={r.id} onClick={() => onOpen(r.id)} className="cursor-pointer align-top hover:bg-accent/50">
              <td className="px-3 py-2 font-mono text-xs">{r.question_id}</td>
              <td className="px-2 py-2">{r.run_no}</td>
              <td className="px-2 py-2">
                <StatusBadge state={badgeState(r.status)}>{t(`modelTest.status.${r.status}`)}</StatusBadge>
              </td>
              <td className="px-2 py-2 text-right tabular-nums">{num(r.metrics['Antwortzeit [s]'])}</td>
              <td className="px-2 py-2 text-right tabular-nums">{num(r.metrics['Tokens/s'])}</td>
              <td className="px-2 py-2 text-right tabular-nums">
                {num(r.metrics['Tool-Calls'])}
                {typeof r.metrics['Fehlerhafte Tool-Calls'] === 'number' && (r.metrics['Fehlerhafte Tool-Calls'] as number) > 0 && (
                  <span className="text-destructive-foreground"> ({r.metrics['Fehlerhafte Tool-Calls']}✗)</span>
                )}
              </td>
              <td className="px-2 py-2">{r.grade?.solved ?? '–'}</td>
              <td className="px-2 py-2 text-right tabular-nums">{r.grade?.score ?? '–'}</td>
              <td className="max-w-[360px] px-3 py-2 text-xs text-muted-foreground">
                <span className="line-clamp-2">{r.grade?.note || r.grade_error || r.notes.join(' · ')}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ResultDialog({ runId, resultId, onClose }: { runId: string; resultId: number; onClose: () => void }) {
  const { t } = useTranslation();
  const { data: r } = useQuery({
    queryKey: ['modeltest-result', runId, resultId],
    queryFn: () => fetchResult(runId, resultId),
    refetchInterval: (q) => (q.state.data && ['running', 'answered'].includes(q.state.data.status) ? 3000 : false),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        title={r ? `${r.question_id} · ${t('modelTest.cols.run')} ${r.run_no}` : '…'}
        className="w-[min(900px,95vw)]"
      >
        {r && (
          <DialogSection className="space-y-5 text-sm">
            {r.question && <p className="text-muted-foreground">{r.question.expected_result || r.question.prompt}</p>}
            {r.grade && (
              <section>
                <h4 className="mb-2 font-semibold text-strong">{t('modelTest.result.grade')}</h4>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3">
                  {GRADE_KEYS.filter((k) => k !== 'note').map((k) => (
                    <div key={k} className="flex justify-between gap-2 border-b border-dashed py-0.5">
                      <dt className="text-muted-foreground">{t(`modelTest.grade.${k}`)}</dt>
                      <dd className="font-medium">{String(r.grade?.[k] ?? '–')}</dd>
                    </div>
                  ))}
                </dl>
                {r.grade.note && <p className="mt-2">{r.grade.note}</p>}
                {r.grade_reason && (
                  <p className="mt-2 text-muted-foreground">
                    <span className="font-medium">{t('modelTest.result.reason')}:</span> {r.grade_reason}
                  </p>
                )}
              </section>
            )}
            {r.grade_error && <p className="text-destructive-foreground">{r.grade_error}</p>}
            {r.notes.length > 0 && (
              <section>
                <h4 className="mb-1 font-semibold text-strong">{t('modelTest.result.notes')}</h4>
                <ul className="list-disc pl-5 text-muted-foreground">
                  {r.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </section>
            )}
            <section className="space-y-3">
              <h4 className="font-semibold text-strong">{t('modelTest.result.turns')}</h4>
              {r.turns.map((turn, i) => (
                <div key={i} className="rounded-lg bg-card shadow-hairline-muted">
                  <div className="border-b bg-foreground/[0.03] px-3 py-2 font-medium">{turn.user}</div>
                  <div className="px-3 py-2">
                    <Markdown text={turn.answer || '–'} />
                    {turn.stop_reason && (
                      <p className="mt-2 text-xs text-muted-foreground">
                        {t('modelTest.result.endedWith')}: {turn.stop_reason}
                      </p>
                    )}
                  </div>
                  <ToolList events={r.tool_events.filter((e) => e.turn === i + 1)} />
                </div>
              ))}
            </section>
            {r.session_id && (
              <p className="text-xs text-muted-foreground">
                {t('modelTest.result.chatId')}: <span className="font-mono">{r.session_id}</span>
              </p>
            )}
          </DialogSection>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ToolList({ events }: { events: { tool: string; command: string; output: string; exit_code: number | null; widget: string | null; has_image: boolean }[] }) {
  const { t } = useTranslation();
  if (!events.length) return null;
  return (
    <details className="border-t px-3 py-2">
      <summary className="cursor-pointer text-xs text-muted-foreground">
        {t('modelTest.result.tools', { count: events.length })}
      </summary>
      <ul className="mt-2 space-y-2">
        {events.map((e, i) => (
          <li key={i} className="text-xs">
            <div className="flex items-center gap-2">
              <span className={cn('font-mono font-medium', e.exit_code && e.exit_code !== 0 && 'text-destructive-foreground')}>
                {e.tool}
              </span>
              {e.widget && <span className="text-muted-foreground">[{e.widget}]</span>}
              {e.has_image && <span className="text-muted-foreground">[Bild]</span>}
            </div>
            {e.command && <pre className="mt-1 max-h-32 overflow-auto rounded bg-foreground/5 p-2 whitespace-pre-wrap">{e.command}</pre>}
            {e.output && <pre className="mt-1 max-h-40 overflow-auto rounded bg-foreground/[0.03] p-2 whitespace-pre-wrap text-muted-foreground">{e.output}</pre>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function StartRunDialog({ onClose, onStarted }: { onClose: () => void; onStarted: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: endpoints } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const { data: catalog } = useQuery({ queryKey: ['modeltest-catalog'], queryFn: fetchCatalog });
  const { data: config } = useQuery({ queryKey: ['modeltest-config'], queryFn: fetchConfig });
  const llms = useMemo(
    () => (endpoints ?? []).filter((e) => e.is_enabled !== false && answersChats(e) && e.models?.length),
    [endpoints],
  );
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [endpointId, setEndpointId] = useState('');
  const [model, setModel] = useState('');
  const [cats, setCats] = useState<Record<string, boolean>>({});
  const [overrides, setOverrides] = useState<Config>({});
  const endpoint = llms.find((e) => e.id === endpointId);
  const questions = (catalog?.questions ?? []).filter((q) => q.enabled);
  const categories = [...new Set(questions.map((q) => q.category))];
  const picked = questions.filter((q) => cats[q.category] !== false);
  const options = { ...(config?.values ?? {}), ...overrides };

  const start = useMutation({
    mutationFn: () =>
      startRun({
        label,
        note,
        endpoint_id: endpointId,
        model,
        question_ids: picked.map((q) => q.id),
        options: overrides,
      }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['modeltest-runs'] });
      onStarted(r.id);
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent title={t('modelTest.runs.new')} className="w-[min(720px,94vw)]">
        <DialogSection className="space-y-4">
          <FormGrid>
            <Field label={t('modelTest.runs.label')} hint={t('modelTest.runs.labelHint')}>
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="K5" />
            </Field>
            <Field label={t('modelTest.runs.note')}>
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="1× H100, FP8" />
            </Field>
            <Field label={t('modelTest.runs.endpoint')}>
              <Select
                value={endpointId}
                onChange={(v) => {
                  setEndpointId(v);
                  setModel(llms.find((e) => e.id === v)?.models[0] ?? '');
                }}
                options={[{ value: '', label: '—' }, ...llms.map((e) => ({ value: e.id, label: e.name }))]}
              />
            </Field>
            <Field label={t('modelTest.runs.model')}>
              <Select
                value={model}
                onChange={setModel}
                options={(endpoint?.models ?? []).map((m) => ({ value: m, label: m }))}
              />
            </Field>
          </FormGrid>
          <Field label={t('modelTest.runs.questions', { count: picked.length })}>
            <div className="flex flex-wrap gap-4">
              {categories.map((c) => (
                <label key={c} className="flex items-center gap-2 text-sm">
                  <OnOff checked={cats[c] !== false} onCheckedChange={(v) => setCats((prev) => ({ ...prev, [c]: v }))} />
                  {c} ({questions.filter((q) => q.category === c).length})
                </label>
              ))}
            </div>
          </Field>
          <details>
            <summary className="cursor-pointer text-sm font-medium">{t('modelTest.runs.limits')}</summary>
            <div className="mt-3">
              {config && (
                <LimitFields
                  schema={config.schema}
                  values={options}
                  onChange={(k, v) => setOverrides((prev) => ({ ...prev, [k]: v }))}
                />
              )}
            </div>
          </details>
          <p className="text-xs text-muted-foreground">
            {t('modelTest.runs.estimate', { count: picked.length * Number(options.runs ?? 3) })}
          </p>
        </DialogSection>
        <div className="flex justify-end gap-2 border-t px-5 py-3">
          <Button variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            onClick={() => start.mutate()}
            disabled={start.isPending || !endpointId || !model || !label.trim() || picked.length === 0}
          >
            <PlayIcon className="size-4" /> {t('modelTest.runs.start')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type { RunSummary };
