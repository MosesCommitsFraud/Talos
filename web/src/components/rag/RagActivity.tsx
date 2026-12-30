import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangleIcon, FolderOpenIcon, RefreshCwIcon, UploadCloudIcon } from '@/lib/icons';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  cancelRagJob,
  clearRagJobs,
  deleteRagJob,
  fetchRagJobs,
  fetchRagWorkerDiag,
  fetchRerankHealth,
  personalUpload,
  ragRebuildIndex,
  reindexRagBase,
  type RagJob,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { filesFromDrop } from '@/lib/uploadItems';
import { ragIdParam, useRagBase } from '@/state/ragBase';
import { useRagConsole } from '@/state/ragConsole';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { RagBaseSelect, useActiveRagBase } from './RagBases';
import { RagExplorer } from './RagExplorer';

const TERMINAL = ['completed', 'failed', 'cancelled'];
// Register outcomes worth surfacing on a job row ("indexed" is already the
// chunk count; failures have their own counter).
const OUTCOME_KEYS = ['indexed', 'container', 'updated', 'replaced', 'reindexed', 'unchanged', 'duplicate', 'deleted'];

/** Progress for one job: a real % bar when an upload total is known, an
 *  indeterminate shimmer while a directory ingest runs, full when terminal. */
function JobProgress({ j }: { j: RagJob }) {
  const total = j.total_count ?? 0;
  const done = j.processed_count ?? 0;
  const subTotal = j.sub_total ?? 0;
  const subFrac = subTotal > 0 ? Math.min(1, (j.sub_done ?? 0) / subTotal) : 0;
  const terminal = TERMINAL.includes(j.status);
  // Blend the current file's page/image fraction into the file-level bar so a
  // single multi-page VLM ingest visibly advances instead of sitting at 0%.
  const pct = terminal
    ? 100
    : total > 0
      ? Math.min(100, Math.round(((done + subFrac) / total) * 100))
      : subTotal > 0
        ? Math.round(subFrac * 100)
        : null;
  const tone =
    j.status === 'failed'
      ? 'bg-destructive'
      : j.status === 'cancelled'
        ? 'bg-muted-foreground'
        : j.failed_count > 0
          ? 'bg-amber-500'
          : 'bg-primary';
  return (
    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
      <div
        className={cn('h-full rounded-full transition-[width] duration-500', tone, pct == null && 'w-1/3 animate-pulse')}
        style={pct == null ? undefined : { width: `${pct}%` }}
      />
    </div>
  );
}

/** Activity of the /rag workspace: the drop zone, an index rebuild, live
 *  worker/queue status with per-item progress, and an error console. A rail
 *  pinned beside the page on wide windows; `inline` puts it below the content
 *  as a section of the page where there is no room for a column. */
export function RagActivity({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [rebuildConfirmOpen, setRebuildConfirmOpen] = useState(false);

  // Drops and rebuilds act on the base selected in the workspace, not always
  // the default one.
  const { baseId, base } = useActiveRagBase();
  const setBaseId = useRagBase((s) => s.setBaseId);
  const ragId = ragIdParam(baseId);
  const targetName = base?.name;

  const jobs = useQuery({ queryKey: ['rag-jobs'], queryFn: fetchRagJobs, refetchInterval: 1500 });
  const diag = useQuery({ queryKey: ['rag-worker-diag'], queryFn: fetchRagWorkerDiag, refetchInterval: 5000 });
  const rerank = useQuery({ queryKey: ['rag-rerank-health'], queryFn: fetchRerankHealth, refetchInterval: 15000 });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['rag-jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['rag-documents'] });
    void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
  };

  const upload = useMutation({
    mutationFn: (files: File[]) => personalUpload(files, { ragId }),
    onSuccess: (r, files) => {
      const failed = Number((r as { failed_count?: number })?.failed_count ?? 0);
      const errs = (r as { errors?: string[] })?.errors;
      if (failed > 0) {
        setMsg({ text: Array.isArray(errs) && errs.length ? errs.join('; ') : t('rag.uploadFailed', { count: failed }), ok: false });
      } else {
        setMsg({ text: t('rag.uploadQueued', { count: files.length }), ok: true });
      }
      refresh();
    },
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });
  const rebuild = useMutation({
    mutationFn: () => ragRebuildIndex(ragId),
    onSuccess: (r) => { setMsg({ text: r.message || t('rag.rebuildDone'), ok: true }); refresh(); },
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });
  const reindex = useMutation({
    mutationFn: () => reindexRagBase(baseId),
    onSuccess: (r) => {
      setMsg({
        text:
          r.skipped.length > 0
            ? t('rag.reindexPartial', { n: r.queued, names: r.skipped.join(', ') })
            : t('rag.reindexQueued', { n: r.queued }),
        ok: r.skipped.length === 0,
      });
      refresh();
    },
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    // Folders are walked (with their paths); must start synchronously here.
    void filesFromDrop(e.dataTransfer).then((files) => {
      if (files.length) upload.mutate(files);
    });
  };

  const list = jobs.data?.jobs ?? [];
  const workerCount = diag.data?.active_worker_count ?? 0;
  const testLines = useRagConsole((s) => s.lines);
  // Console = a no-worker banner, endpoint-test results (newest first, green
  // when OK), then every job error, newest first.
  const consoleLines: { key: string; text: string; warn?: boolean; ok?: boolean }[] = [];
  if (diag.data && workerCount === 0) consoleLines.push({ key: 'no-worker', text: t('settings.rag.noWorker'), warn: true });
  if (rerank.data?.failures_last_hour && rerank.data.last_failed_at) {
    consoleLines.push({
      key: 'rerank-failing',
      warn: true,
      text: t('settings.rag.rerankFailing', {
        count: rerank.data.failures_last_hour,
        time: new Date(rerank.data.last_failed_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        error: rerank.data.last_error,
      }),
    });
  }
  for (const l of testLines) {
    consoleLines.push({ key: `test-${l.id}`, text: l.text, ok: l.tone === 'ok' });
  }
  for (const j of list) {
    for (const [i, e] of (j.errors ?? []).entries()) {
      consoleLines.push({ key: `${j.id}-${i}`, text: `${e.file}: ${e.error}` });
    }
  }

  const heading = 'px-0.5 pb-1.5 text-xs font-medium text-muted-foreground';
  const body = (
    <>
      {/* Drop zone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        onClick={() => fileInput.current?.click()}
        role="button"
        title={t('rag.dropHint')}
        tabIndex={0}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileInput.current?.click(); }}
        className={cn(
          'flex shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed px-4 py-5 text-center transition-colors',
          dragging ? 'border-primary bg-primary/5' : 'border-border hover:border-ring/60 hover:bg-accent/30',
        )}
      >
        <UploadCloudIcon className="size-5 text-muted-foreground" />
        <div className="text-sm font-medium text-strong">{t('rag.dropTitle')}</div>
        <div className="text-xs text-muted-foreground">{t('rag.dropHintShort', { defaultValue: 'or click to choose' })}</div>
        {/* Name the target base explicitly — dropping into the wrong index is
            expensive to undo (re-ingest). */}
        {targetName && <div className="max-w-full text-xs font-medium [overflow-wrap:anywhere] text-foreground/70">{t('rag.dropTarget', { name: targetName })}</div>}
        <input ref={fileInput} type="file" multiple hidden
          onChange={(e) => { if (e.target.files?.length) upload.mutate(Array.from(e.target.files)); e.target.value = ''; }} />
      </div>

      {/* The rail is visible from every space, including the overview where no
          base is open — so the target is switchable here rather than only by
          navigating into a base. Hidden while only one base exists. */}
      <div className="shrink-0 empty:hidden" onClick={(e) => e.stopPropagation()}>
        <RagBaseSelect className="w-full max-w-none" value={baseId} onChange={setBaseId} />
      </div>

      <div className={cn('grid shrink-0 gap-2', inline ? 'grid-cols-1 @md/settings:grid-cols-3' : 'grid-cols-1')}>
        <Button className="w-full min-w-0" size="sm" variant="outline" onClick={() => setExplorerOpen(true)}>
          <FolderOpenIcon /> <span className="truncate">{t('rag.explorer.open')}</span>
        </Button>
        <Button className="w-full min-w-0" size="sm" variant="outline" disabled={reindex.isPending} onClick={() => reindex.mutate()}>
          <RefreshCwIcon className={cn(reindex.isPending && 'animate-spin')} /> <span className="truncate">{t('rag.reindexAll')}</span>
        </Button>
        <Button className="w-full min-w-0" size="sm" variant="outline" disabled={rebuild.isPending} onClick={() => setRebuildConfirmOpen(true)}>
          <RefreshCwIcon className={cn(rebuild.isPending && 'animate-spin')} /> <span className="truncate">{t('rag.rebuildIndex')}</span>
        </Button>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 px-0.5 text-xs">
        <span className="text-muted-foreground">{t('rag.workerStatus')}</span>
        <span className={cn('inline-flex shrink-0 items-center gap-1.5 font-medium', workerCount === 0 ? 'text-destructive-foreground' : 'text-foreground')}>
          <span className={cn('size-2 rounded-full', workerCount === 0 ? 'bg-destructive' : 'bg-success')} />
          {t('rag.workersActive', { n: workerCount })}
        </span>
      </div>
      {msg && <p className={cn('shrink-0 px-0.5 text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</p>}

      {/* Queue */}
      <div className={cn('flex flex-col', inline ? '' : 'min-h-0 flex-[2]')}>
        <div className="flex items-center justify-between">
          <span className={heading}>{t('rag.queue')}</span>
          {list.some((j) => TERMINAL.includes(j.status)) && (
            <button className="pb-1.5 text-xs text-muted-foreground hover:text-foreground" onClick={() => void clearRagJobs().then(refresh)}>
              {t('settings.rag.clearJobs')}
            </button>
          )}
        </div>
        <div className={cn('overflow-y-auto rounded-lg bg-card shadow-hairline-muted px-3', inline ? 'max-h-72' : 'min-h-0 flex-1')}>
          {list.length === 0 ? (
            <p className="py-2.5 text-xs text-muted-foreground">{t('settings.rag.queueEmpty')}</p>
          ) : (
            list.map((j) => {
              const terminal = TERMINAL.includes(j.status);
              const name = j.current_file ? j.current_file.split('/').pop() : (j.directory || j.message);
              const total = j.total_count ?? 0;
              return (
                <div key={j.id} className="border-t-[0.5px] border-border py-2 text-xs first:border-t-0">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 font-medium">{t(`settings.rag.status.${j.status}`, j.status)}</span>
                    <span className={cn('line-clamp-3 min-w-0 flex-1', j.status === 'failed' ? 'text-destructive-foreground' : 'text-muted-foreground')} title={j.message}>
                      {name}
                    </span>
                    <button
                      className="shrink-0 text-muted-foreground hover:text-destructive-foreground"
                      onClick={() => void (terminal ? deleteRagJob(j.id) : cancelRagJob(j.id)).then(refresh)}
                    >
                      {t(terminal ? 'common.delete' : 'common.cancel')}
                    </button>
                  </div>
                  <JobProgress j={j} />
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground tabular-nums">
                    {total > 0 && <span>{t('rag.filesProgress', { done: j.processed_count ?? 0, total })}</span>}
                    {(j.sub_total ?? 0) > 0 && !TERMINAL.includes(j.status) && (
                      <span>
                        {j.stage
                          ? t(`rag.stage.${j.stage}`, { done: j.sub_done ?? 0, total: j.sub_total })
                          : t('rag.subProgress', { done: j.sub_done ?? 0, total: j.sub_total })}
                      </span>
                    )}
                    {j.indexed_count > 0 && <span>{t('settings.rag.chunksIndexed', { n: j.indexed_count })}</span>}
                    {j.failed_count > 0 && <span className="text-destructive-foreground">{t('settings.rag.failedN', { n: j.failed_count })}</span>}
                  </div>
                  {/* What the document register decided per file: a re-upload
                      that was skipped as unchanged must not look like a no-op. */}
                  {OUTCOME_KEYS.some((k) => (j.outcomes?.[k] ?? 0) > 0) && (
                    <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
                      {OUTCOME_KEYS.filter((k) => (j.outcomes?.[k] ?? 0) > 0).map((k) => (
                        <span key={k}>{t(`rag.outcome.${k}`, { n: j.outcomes?.[k] ?? 0 })}</span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Error console */}
      <div className={cn('flex flex-col', inline ? '' : 'min-h-0 flex-1')}>
        <span className={heading}>{t('rag.console')}</span>
        <div className={cn('overflow-y-auto rounded-lg bg-card shadow-hairline-muted p-2.5 font-mono text-2xs leading-relaxed', inline ? 'max-h-48' : 'min-h-0 flex-1')}>
          {consoleLines.length === 0 ? (
            <span className="text-muted-foreground">{t('rag.consoleEmpty')}</span>
          ) : (
            consoleLines.map((l) => (
              <div key={l.key} className={cn('whitespace-pre-wrap break-words', l.ok ? 'text-success' : l.warn ? 'text-amber-600 dark:text-amber-400' : 'text-destructive-foreground')}>
                {l.text}
              </div>
            ))
          )}
        </div>
      </div>
    </>
  );

  const title = t('rag.activity', { defaultValue: 'Activity' });
  const dialogs = (
    <>
      <RagExplorer open={explorerOpen} onOpenChange={setExplorerOpen} />
      <Dialog open={rebuildConfirmOpen} onOpenChange={setRebuildConfirmOpen}>
        <DialogContent title={t('rag.rebuildConfirmTitle')} className="w-[min(480px,92vw)]">
          <div className="space-y-5 px-5 py-4">
            <div className="flex gap-3 rounded-lg border-[0.5px] border-destructive/25 bg-destructive/5 p-3.5">
              <AlertTriangleIcon className="mt-0.5 size-5 shrink-0 text-destructive-foreground" />
              <p className="text-sm leading-relaxed text-muted-foreground">{t('rag.rebuildConfirm')}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setRebuildConfirmOpen(false)}>{t('common.cancel')}</Button>
              <Button variant="destructive" onClick={() => { setRebuildConfirmOpen(false); rebuild.mutate(); }}>
                {t('rag.rebuildConfirmAction')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );

  // Narrow windows: a section below the page content instead of a column.
  if (inline) {
    return (
      <section className="mt-8">
        <h2 className="pb-2 text-lg font-semibold tracking-[-0.01em] text-foreground">{title}</h2>
        <div className="flex flex-col gap-3">{body}</div>
        {dialogs}
      </section>
    );
  }
  return (
    <aside aria-label={title} className="flex w-72 shrink-0 flex-col border-l-[0.5px] border-border bg-background">
      <div className="shrink-0 px-4 pt-6 pb-2">
        <h2 className="text-lg leading-tight font-semibold tracking-[-0.01em] text-strong">{title}</h2>
      </div>
      <div className="scroll-fade flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-2 pb-4">{body}</div>
      {dialogs}
    </aside>
  );
}
