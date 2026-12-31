import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
} from '@/lib/icons';
import { useQueryClient } from '@tanstack/react-query';
import { stopBgTask } from '@/api/client';
import type { BgTask, ToolCall } from '@/api/types';
import { describeCall } from '@/lib/toolLabels';
import { cn, copyTextToClipboard, formatDurationMs } from '@/lib/utils';
import { useBgTasks } from '@/lib/useBgTasks';
import { useChat } from '@/state/chat';
import { Markdown } from './Markdown';
import { StatusDisc } from './TaskRow';
import { Collapse } from './ui/collapse';
import { PaneEmpty } from './PaneEmpty';
import { ToolLabel } from './ToolLabel';
import { Tooltip } from './ui/misc';
import { Spinner } from './ui/spinner';

/* Two sections, Running and Finished, of rows like those of the Sources tab:
 * the state as a small disc, the name, and under it in grey what the task is
 * doing or how it ended. A row unfolds in place into a plain log of what the
 * task did, with no headings or timeline of its own. */

type Outcome = 'running' | 'done' | 'failed' | 'stopped';

function outcomeOf(task: BgTask): Outcome {
  if (task.stopped) return 'stopped';
  if (task.status === 'running') return 'running';
  return task.status === 'failed' ? 'failed' : 'done';
}

/** Elapsed time — live while it runs, frozen once it has finished. The
 *  backend sends Unix seconds. */
function Elapsed({ task }: { task: BgTask }) {
  const [, force] = useState(0);
  const running = task.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  if (!task.started_at) return null;
  const end = running ? Date.now() : (task.ended_at ?? 0) * 1000 || Date.now();
  return <span className="tabular-nums">{formatDurationMs(end - task.started_at * 1000)}</span>;
}

/** Stops one subagent; the delegating turn carries on with the others. */
function useStop(task: BgTask) {
  const sessionId = useChat((s) => s.sessionId);
  const queryClient = useQueryClient();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canStop = task.kind === 'subagent' && task.status === 'running' && !!sessionId;
  const stop = async () => {
    if (!sessionId) return;
    setStopping(true);
    setError(null);
    try {
      await stopBgTask(sessionId, task.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
      void queryClient.invalidateQueries({ queryKey: ['bg-tasks', sessionId] });
    }
  };
  return { canStop, stop, stopping, error };
}

/** What identifies a running task on its second line: its newest step, in the
 *  chat's own wording, or else what kind of job it is. */
function RunningDetail({ task }: { task: BgTask }) {
  const { t } = useTranslation();
  const steps = task.steps ?? [];
  const step = [...steps].reverse().find((s) => s.status === 'running') ?? steps[steps.length - 1];
  if (!step) {
    const kind =
      task.kind === 'subagent' ? (task.agent_type === 'worker' ? 'tasks.typeWorker' : 'tasks.typeResearch')
      : task.kind === 'agent' ? 'tasks.kindAgent'
      : 'tasks.kindShell';
    return <span className="block truncate text-xs text-faint">{t(kind)}</span>;
  }
  const call: ToolCall = { tool: step.tool, command: step.command, status: step.status };
  const running = step.status === 'running';
  return (
    <span className={cn('block truncate text-xs text-faint', running && 'shimmer-text')}>
      <ToolLabel parts={describeCall(call, t, running ? 'running' : 'past')} failed={step.status === 'error'} running={running} />
    </span>
  );
}

function TaskCard({ task, open, onToggle }: { task: BgTask; open: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const running = task.status === 'running';
  const { canStop, stop, stopping, error } = useStop(task);
  const title = task.label || t('tasks.untitled');
  // The body is mounted on first open and stays, so closing can animate and a
  // long finished list doesn't render every result up front.
  const [everOpen, setEverOpen] = useState(open);
  useEffect(() => {
    if (open) setEverOpen(true);
  }, [open]);
  const outcome = outcomeOf(task);
  // The settled disc pops in only on a card that was seen running: a pane
  // opened on finished work has nothing to announce.
  const sawRunning = useRef(running);
  if (running) sawRunning.current = true;
  return (
    <article>
      <div className="flex items-center gap-1 rounded-lg pe-2 hover:bg-hover">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          title={title}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 ps-2 text-start text-sm leading-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <StatusDisc state={outcome} animate={sawRunning.current} className="size-4" />
          <span className="min-w-0 flex-1">
            <span className="fade-end block">{title}</span>
            {running ? <RunningDetail task={task} /> : (
              <span className={cn('block text-xs', outcome === 'failed' || task.timed_out ? 'text-destructive' : 'text-faint')}>
                {task.timed_out ? t('tasks.timedOut') : t(`tasks.state.${outcome}`)}
              </span>
            )}
          </span>
          <span className="shrink-0 text-xs text-faint"><Elapsed task={task} /></span>
          <ChevronDownIcon
            aria-hidden
            className={cn('size-4 shrink-0 text-icon-muted transition-transform duration-200', !open && '-rotate-90')}
          />
        </button>
        {canStop && (
          <Tooltip label={t('tasks.stop')}>
            <button
              type="button"
              onClick={() => void stop()}
              disabled={stopping}
              aria-label={t('tasks.stopNamed', { name: title })}
              className="flex size-6 shrink-0 items-center justify-center rounded-sm text-icon hover:bg-hover disabled:opacity-50"
            >
              {stopping ? (
                <Spinner className="size-3.5" />
              ) : (
                <svg viewBox="0 0 12 12" aria-hidden="true" className="size-2.5">
                  <rect width="12" height="12" rx="3" fill="currentColor" />
                </svg>
              )}
            </button>
          </Tooltip>
        )}
      </div>
      {error && <p className="ms-6.5 px-2 pb-2 text-xs text-destructive">{error}</p>}
      <Collapse open={open}>{everOpen && <TaskDetail task={task} />}</Collapse>
    </article>
  );
}

/** A card's unfolded body, read top to bottom like a terminal: a shell job is
 *  its command and output; a subagent its assignment, the calls it made and
 *  what it came back with. */
function TaskDetail({ task }: { task: BgTask }) {
  const { t } = useTranslation();
  const [promptOpen, setPromptOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const running = task.status === 'running';
  const isShell = task.kind === 'shell';
  const steps = task.steps ?? [];
  // Follow the live end while it runs, like a log tail; leave the reader's
  // scroll position alone once it has settled.
  useEffect(() => {
    if (running && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [steps.length, task.output, running]);

  const copy = async () => {
    await copyTextToClipboard(task.output);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const output = task.output.replace(/\s+$/, '');
  const log = 'font-mono text-2xs leading-relaxed break-words text-muted-foreground';

  return (
    <div ref={box} className="group/detail scroll-fade relative ms-6.5 max-h-96 space-y-2.5 overflow-y-auto px-2 pt-0.5 pb-3">
      {output && (
        <Tooltip label={copied ? t('messages.copied') : t('tasks.copyOutput')}>
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={t('tasks.copyOutput')}
            className="absolute end-2 top-0 flex size-6 cursor-pointer items-center justify-center rounded-md bg-background/70 text-muted-foreground opacity-0 transition-opacity group-hover/detail:opacity-100 hover:text-foreground focus-visible:opacity-100"
          >
            {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          </button>
        </Tooltip>
      )}
      {isShell ? (
        <pre className={cn(log, 'whitespace-pre-wrap')}>
          <span className="text-foreground/80">$ {task.label}</span>
          {output ? `\n${output}` : running ? `\n${t('tasks.noOutputYet')}` : ''}
          {!running && task.exit_code != null && `\n\n[${t('tasks.exitCode', { code: task.exit_code })}]`}
        </pre>
      ) : (
        <>
          {task.prompt && (
            <button
              type="button"
              onClick={() => setPromptOpen((v) => !v)}
              className={cn(log, 'block w-full cursor-pointer text-left whitespace-pre-wrap', !promptOpen && 'line-clamp-3')}
            >
              {task.prompt}
            </button>
          )}
          {steps.length > 0 && (
            // The calls it made, hung on a rail under the card's status disc.
            <div className="-mx-0.5 grid grid-cols-[24px_1fr] gap-2.5">
              <span aria-hidden className="mx-auto h-full w-px bg-foreground/12" />
              <ol className="flex min-w-0 flex-col gap-1.5 py-0.5 text-xs text-muted-foreground">
                {steps.map((step, i) => {
                  const call: ToolCall = { tool: step.tool, command: step.command, status: step.status };
                  const live = step.status === 'running';
                  return (
                    <li key={i} className={cn('fade-up min-w-0 break-words', live && 'shimmer-text')}>
                      <ToolLabel parts={describeCall(call, t, live ? 'running' : 'past')} failed={step.status === 'error'} running={running} />
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
          {output ? (
            <div className="text-sm">
              <Markdown text={task.output} streaming={running} />
            </div>
          ) : (
            !running && <p className={log}>{t('tasks.noOutput')}</p>
          )}
        </>
      )}
    </div>
  );
}

const newestFirst = (at: (task: BgTask) => number | null | undefined) => (a: BgTask, b: BgTask) => (at(b) ?? 0) - (at(a) ?? 0);

/** The Tasks tab beside the chat: delegated subagents, nested agent tasks and
 *  detached shell jobs. */
export function TasksPane() {
  const { t } = useTranslation();
  const tasks = useBgTasks();
  const sessionId = useChat((s) => s.sessionId);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [finishedOpen, setFinishedOpen] = useState(true);
  // A different chat has different tasks.
  useEffect(() => setExpanded(new Set()), [sessionId]);

  const toggle = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const running = tasks.filter((task) => task.status === 'running').sort(newestFirst((task) => task.started_at));
  const finished = tasks.filter((task) => task.status !== 'running').sort(newestFirst((task) => task.ended_at ?? task.started_at));
  const card = (task: BgTask) => (
    <TaskCard key={task.id} task={task} open={expanded.has(task.id)} onToggle={() => toggle(task.id)} />
  );

  if (tasks.length === 0) return <PaneEmpty>{t('tasks.empty')}</PaneEmpty>;
  return (
    <section className="space-y-4 p-2 pb-8" aria-label={t('tasks.panelLabel')}>
        {running.length > 0 && (
          <section>
            <h3 className="flex h-7 items-center gap-1.5 px-2 text-xs text-faint">
              {t('tasks.sectionRunning')} <span className="tabular-nums">{running.length}</span>
            </h3>
            <div className="space-y-0.5">{running.map(card)}</div>
          </section>
        )}
        {finished.length > 0 && (
          <section>
            <button
              type="button"
              onClick={() => setFinishedOpen((v) => !v)}
              aria-expanded={finishedOpen}
              className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-faint outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            >
              {t('tasks.sectionFinished')} <span className="tabular-nums">{finished.length}</span>
              <ChevronDownIcon className={cn('size-4 text-icon-muted transition-transform duration-200', !finishedOpen && '-rotate-90')} />
            </button>
            {finishedOpen && <div className="space-y-0.5">{finished.map(card)}</div>}
          </section>
        )}
    </section>
  );
}
