import { CheckIcon, ChevronDownIcon, CopyIcon, CornerDownLeftIcon, FoldVerticalIcon, PinIcon, RefreshCwIcon, RotateCcwIcon, ScanSearchIcon, Share2Icon, TriangleAlertIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { uploadDownloadUrl } from '@/api/client';
import { cn, copyTextToClipboard, formatDurationMs } from '@/lib/utils';
import { artifactSelectionLocator } from '@/lib/artifactSelection';
import { presentedOutputs, useSessionFiles, type SessionFile } from '@/lib/useSessionFiles';
import { describeStatus, partsToString, toolFamily, type LabelParts } from '@/lib/toolLabels';
import { isRunning, useBgTasks } from '@/lib/useBgTasks';
import { selectPendingQuestion, useChat, type UiMessage } from '@/state/chat';
import type { StopReason, UiDraft, Widget } from '@/api/types';
import { UiDraftView } from './interactive/UiDraftView';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { AttachmentTile, openUploadViewer } from './AttachmentTile';
import { CollapsibleText } from './CollapsibleText';
import { OutputCard } from './OutputCard';
import { CitationProvider, citationMap, citedNumbers } from './Citations';
import { Markdown } from './Markdown';
import { PlanCard } from './PlanCard';
import { TurnSources } from './RagSources';
import { widgetSources } from './interactive/InlineUi';
import { RollingNumber } from './RollingNumber';
import { TalosLogo } from './TalosLogo';
import { ToolGroup, type GroupEntry } from './ToolGroup';
import { WorkingAnimation } from './WorkingAnimation';
import { WorkingOrb, type OrbState } from './WorkingOrb';
import { ImageGallery, toolImages } from './ToolRow';
import { staysInFold, WidgetView } from './widgets/registry';
import { Button } from './ui/button';
import { Collapse } from './ui/collapse';
import { Tooltip } from './ui/misc';
import { toast } from './ui/toast';
import { ChapterRail } from './ChapterRail';
import { AskAnswers } from './AskUser';

/** Elapsed time with tenths of a second: "0.6s", "42.3s", "3m 30.6s". The
 *  running tenth is what makes the readout look alive; a clock that moves once
 *  a second reads as stalled next to an animation. */
function formatWorkingElapsed(startMs: number, nowMs: number): string {
  const total = Math.max(0, nowMs - startMs) / 1000;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  // Floored, not rounded: 59.96s must not read "60.0s" a moment before "1m 0.0s".
  const seconds = (Math.floor((total % 60) * 10) / 10).toFixed(1);
  return [hours > 0 ? `${hours}h` : '', hours > 0 || minutes > 0 ? `${minutes}m` : '', `${seconds}s`].filter(Boolean).join(' ');
}

/** Self-ticking "Working for X" readout, in monospace so the digits stand still
 *  while they count. It writes its own text node ten times a second, so the
 *  streaming message tree isn't re-committed on every tick (t3code style). */
function WorkingTimer({ startedAt }: { startedAt: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const tick = () => {
      if (ref.current) ref.current.textContent = formatWorkingElapsed(startedAt, Date.now());
    };
    tick();
    const id = setInterval(tick, 100);
    return () => clearInterval(id);
  }, [startedAt]);
  return <span ref={ref} className="font-mono text-[11.5px] tabular-nums">{formatWorkingElapsed(startedAt, Date.now())}</span>;
}

/** Relative timestamp shown under a bubble: "just now" under a minute, "{n} min
 *  ago" under an hour, "{n}h ago" under a day, else the wall-clock time it was
 *  sent (HH:mm, 24-hour). Re-renders every 30s so the label keeps pace. */
function MessageTime({ ts }: { ts?: number }) {
  const { t, i18n } = useTranslation();
  const [, force] = useState(0);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  if (!ts) return null;
  const diff = Date.now() - ts;
  let label: string;
  if (diff < 60_000) label = t('messages.timeJustNow');
  else if (diff < 3_600_000) label = t('messages.timeMinAgo', { count: Math.floor(diff / 60_000) });
  else if (diff < 86_400_000) label = t('messages.timeHourAgo', { count: Math.floor(diff / 3_600_000) });
  else label = new Date(ts).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', hour12: false });
  return <span className="text-xs text-muted-foreground/70 tabular-nums">{label}</span>;
}

/** How long each phrase in `thinking.phases` holds before the status moves on to
 *  the next one. The list is walked in order and then cycled, so this is also
 *  the beat a long turn keeps swapping on. Slow on purpose: the words are a
 *  caption, and a caption that rewrites itself every few seconds is a fidget. */
const THINKING_PHRASE_SECONDS = 18;

/** How long the reasoning text may sit unchanged before the status stops
 *  calling it thinking. Generous enough to ride out the gaps between deltas on
 *  a slow endpoint, short enough that the caption has moved on to the tool call
 *  by the time the first tool output lands. */
const THINKING_IDLE_MS = 2500;

/** True while reasoning tokens are actually arriving — not merely while the
 *  turn HAS reasoning. The distinction is the whole point of the caption: a
 *  turn that thought once and has spent the last two minutes running builds is
 *  not thinking, and saying so was the row's oldest lie. */
function useThinkingLive(text: string): boolean {
  const [live, setLive] = useState(false);
  const previous = useRef(text);
  useEffect(() => {
    // Mount with text already present (a cold-loaded turn, or a re-mount
    // mid-stream) is not a delta — only a change from here on counts.
    if (text === previous.current) return;
    previous.current = text;
    setLive(true);
    const id = setTimeout(() => setLive(false), THINKING_IDLE_MS);
    return () => clearTimeout(id);
  }, [text]);
  return live;
}

/** Phrase for a stretch of reasoning, picked by how long it has been going:
 *  straight down `thinking.phases`, then cycled from the second entry. The
 *  first is skipped on the way round because returning to a bare "thinking"
 *  after "almost done thinking" reads as the turn having started over. */
function thinkingPhrase(t: ReturnType<typeof useTranslation>['t'], since: number | null): string {
  const phases = t('thinking.phases', { returnObjects: true });
  const list = Array.isArray(phases) && phases.length > 0 ? (phases as string[]) : [t('thinking.thinking')];
  const seconds = since != null ? (Date.now() - since) / 1000 : 0;
  const step = Math.floor(Math.max(seconds, 0) / THINKING_PHRASE_SECONDS);
  const last = list.length - 1;
  return step <= last || last < 1 ? list[Math.min(step, last)] : list[1 + ((step - last - 1) % last)];
}

/** Lower-cases a tool label's leading glyph so it reads as a caption in the
 *  row rather than as the start of a sentence — "running a command", to match
 *  the reasoning phrases it alternates with. Never touches a filename segment:
 *  "Test.py" is not the same file as "test.py". */
function asCaption(parts: LabelParts): string {
  const at = parts.findIndex((s) => s.kind !== 'name');
  if (at < 0) return partsToString(parts);
  return partsToString(
    parts.map((s, i) => (i === at ? { ...s, text: s.text.charAt(0).toLocaleLowerCase() + s.text.slice(1) } : s)),
  );
}

/** Live status beside the working timer: what the agent is doing *right now*.
 *
 *  It used to say "thinking" for the whole turn, which was only true for the
 *  first few seconds of it — the rest was spent running commands and waiting
 *  on the endpoint. So the caption follows the work instead, in priority
 *  order: a tool call in flight names itself, briefly and without its subject
 *  ("running a command", "reading a file" — never the query or path), reasoning gets the thinking phrases but ONLY while its
 *  tokens are still arriving, and the quiet stretches say what they are —
 *  waiting for the model, or writing the answer.
 *
 *  Deliberately still: no shimmer, no roll on the change. The words change
 *  often enough to show the turn is alive, and the animation next to them is
 *  already doing that job.
 *
 *  Clicking it shows or hides the reasoning text in the turn body — the same
 *  preference Settings exposes, put where a reader wants it. Only clickable
 *  once the turn has reasoning to reveal; before that there is nothing behind
 *  the switch and it renders as plain text. */
function ActivityStatus({
  turn,
  thinkingLive,
  thinkingSince,
  hasThinking,
}: {
  turn: UiMessage[];
  thinkingLive: boolean;
  thinkingSince: number | null;
  hasThinking: boolean;
}) {
  const { t } = useTranslation();
  const showThinking = usePrefs((s) => s.visibility.showThinking);
  const setVisibility = usePrefs((s) => s.setVisibility);
  const [, force] = useState(0);
  useEffect(() => {
    const id = setInterval(() => force((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);

  // The newest call still in flight. Newest rather than first: a round that
  // fires three calls resolves them in order, and the caption should track the
  // one the reader is still waiting on.
  const running = [...turn].reverse().flatMap((m) => [...(m.tools ?? [])].reverse()).find((c) => c.status === 'running');
  const last = turn[turn.length - 1];

  let label: string;
  if (running) label = asCaption([{ text: describeStatus(running, t), kind: 'plain' }]);
  else if (thinkingLive) label = thinkingPhrase(t, thinkingSince);
  // Text is landing in the bubble — the answer is being written, which is a
  // different wait from the one before the first token.
  else if (last?.streaming && last.content.trim()) label = t('thinking.writing');
  else label = t('thinking.waiting');

  if (!hasThinking) {
    return <span className="block min-w-0 truncate">{label}</span>;
  }
  return (
    <button
      type="button"
      aria-pressed={showThinking}
      title={t(showThinking ? 'thinking.hide' : 'thinking.show')}
      onClick={() => setVisibility('showThinking', !showThinking)}
      // Brightening on hover is the whole affordance: no underline, nothing that
      // moves.
      className="block min-w-0 truncate text-left transition-colors hover:text-foreground"
    >
      {label}
    </button>
  );
}

/** Background-job chip, sitting beside the status caption: how many detached
 *  jobs are still running, and a way into their output.
 *
 *  It is shown whenever there are jobs, streaming or not — that is the point of
 *  a background job. A ten-minute build launched by a turn that ended two
 *  minutes ago was previously invisible until its follow-up landed. */
function TasksChip() {
  const { t } = useTranslation();
  const tasks = useBgTasks();
  const setOpen = useUi((s) => s.setTasksPanelOpen);
  const open = useUi((s) => s.tasksPanelOpen);
  const streaming = useChat((s) => s.streaming);
  const running = tasks.filter(isRunning).length;
  if (tasks.length === 0 || (running === 0 && !streaming)) return null;
  const label = running > 0 ? t('tasks.chipRunning', { count: running }) : t('tasks.chipDone', { count: tasks.length });
  return (
    <>
      <span aria-hidden>·</span>
      <button
        type="button"
        aria-expanded={open}
        title={t('tasks.openPanel')}
        onClick={() => setOpen(!open)}
        // A link, not a control: blue, underlined on hover, no icon.
        className="min-w-0 truncate text-left text-primary underline-offset-2 hover:underline"
      >
        {label}
      </button>
    </>
  );
}

/** How long the animation takes to dissolve into the resting logo. Matches the
 *  `duration-500` on both layers; the player is torn down once it has run. */
/** Which orb animation fits a tool family: finding things sweeps a globe,
 *  running code orbits, reaching other systems wires up, writing shapes. */
const FAMILY_ORB: Record<string, OrbState> = {
  grep: 'searching', glob: 'searching', ls: 'searching', knowledge: 'searching', web: 'searching',
  chats: 'searching', skills: 'searching', news: 'searching',
  command: 'working', code: 'working', task: 'working', expand: 'working',
  sql: 'connecting', api: 'connecting', fetch: 'connecting', weather: 'connecting', models: 'connecting',
  chatNew: 'connecting', chatsList: 'connecting', chatSend: 'connecting', chatManage: 'connecting',
  read: 'weaving', look: 'weaving',
  write: 'shaping', edit: 'shaping', document: 'shaping', image: 'shaping', skillNew: 'shaping', ui: 'shaping',
  skillManage: 'shaping', docsManage: 'shaping', settings: 'shaping', admin: 'shaping',
  plan: 'solving', ask: 'listening',
  knowledgeList: 'searching', knowledgeGrep: 'searching', knowledgeRead: 'weaving', delegate: 'working',
};

/** The orb state for what the turn is doing right now — the same reading of
 *  the turn that ActivityStatus turns into its caption. */
function activityOrbState(turn: UiMessage[], thinkingLive: boolean): OrbState {
  const call = [...turn].reverse().flatMap((m) => [...(m.tools ?? [])].reverse()).find((c) => c.status === 'running');
  if (call) return FAMILY_ORB[toolFamily(call.tool)] ?? 'working';
  if (thinkingLive) return 'solving';
  const last = turn[turn.length - 1];
  if (last?.streaming && last.content.trim()) return 'composing';
  return 'breathing';
}

const SETTLE_FADE_MS = 500;

/** Persistent "still running" indicator shown for the whole assistant turn —
 *  the looping Talos mark, an elapsed timer, the running output-token count,
 *  the activity status and the background-task chip, in that order.
 *
 *  It has three states, and never simply vanishes. `running` goes false the
 *  moment the stream ends: the row strips back to the mark alone (the settled
 *  turn states its own duration) while the loop plays out to its end frame
 *  rather than being yanked mid-swing. There it cross-fades into the static
 *  Talos logo, which stays as the quiet marker that the chat is idle — until
 *  the next message starts a new turn and a new animation with it.
 *
 *  The task chip is the one part that outlives the stream: a detached job runs
 *  precisely so the turn can end without it. */
function Working({
  startedAt,
  phase,
  onFinished,
  tokens,
  turn,
  thinking,
  thinkingLive,
  thinkingSince,
}: {
  startedAt?: number;
  /** running: the turn is streaming. settling: it ended, the loop is playing
   *  out. rest: nothing is happening — the logo alone, and no player at all,
   *  which is what a chat looks like when it is first opened. */
  phase: 'running' | 'settling' | 'rest';
  onFinished?: () => void;
  tokens: number;
  turn: UiMessage[];
  thinking: boolean;
  thinkingLive: boolean;
  thinkingSince: number | null;
}) {
  const { t } = useTranslation();
  const running = phase === 'running';
  // `faded` is this row's own view of the hand-off, so the dissolve can start
  // the instant the loop ends rather than waiting on the parent. The player is
  // dropped once it is over: nothing is looking at it, and it is by far the
  // heaviest thing in the row.
  const [faded, setFaded] = useState(false);
  const [playerGone, setPlayerGone] = useState(false);
  useEffect(() => {
    if (running) {
      setFaded(false);
      setPlayerGone(false);
    }
  }, [running]);
  useEffect(() => {
    if (!faded) return;
    const id = setTimeout(() => setPlayerGone(true), SETTLE_FADE_MS);
    return () => clearTimeout(id);
  }, [faded]);

  // Latched during render, not in an effect: the parent drops to 'rest' in the
  // same commit that starts the fade, and reading `phase` directly would tear
  // the player out on that frame instead of dissolving it. Once a player has
  // been mounted, only its own fade timer removes it.
  const everPlayed = useRef(false);
  if (phase !== 'rest') everPlayed.current = true;

  const showLogo = phase === 'rest' || faded;
  const legacyAnimation = usePrefs((s) => s.workingAnimation === 'legacy');
  const orbState = activityOrbState(turn, thinkingLive);
  const handleFinished = () => {
    setFaded(true);
    onFinished?.();
  };
  const showPlayer = everPlayed.current && !playerGone;

  return (
    <div
      // Sits low, with room above it: the row is a footer to the turn, not part
      // of it. One box for all three states, so the resting logo occupies the
      // exact spot the animation and its readouts had.
      className="mt-3 flex min-w-0 items-center gap-2 pb-1 text-[11px] text-muted-foreground/70 tabular-nums"
      aria-label={running ? t('messages.generating') : undefined}
    >
      {/* Both marks share one box and cross-fade inside it, so the hand-off is
          a dissolve in place rather than one element replacing another.
          `aria-hidden` sits here rather than on the row: at rest the row holds
          nothing but this mark, but it may still hold the task chip, which is
          the one thing in it a screen reader must not lose. */}
      <span aria-hidden className="relative inline-block size-5 shrink-0">
        {showPlayer && (legacyAnimation ? (
          <WorkingAnimation
            className={cn(
              'absolute inset-0 size-full transition-opacity duration-500',
              faded ? 'opacity-0' : 'opacity-100',
            )}
            playing={running}
            onFinished={handleFinished}
          />
        ) : (
          <WorkingOrb
            className={cn(
              'absolute inset-0 size-full transition-opacity duration-500',
              faded ? 'opacity-0' : 'opacity-100',
            )}
            state={orbState}
            playing={running}
            onFinished={handleFinished}
          />
        ))}
        <TalosLogo
          mono
          className={cn(
            'absolute inset-0 size-full transition-opacity duration-500',
            showLogo ? 'opacity-100' : 'opacity-0',
          )}
        />
      </span>
      {/* The animation already says "still going" — the label only needs to
          say how long, so the clock stands alone. */}
      {running && <span className="shrink-0 whitespace-nowrap">{startedAt ? <WorkingTimer startedAt={startedAt} /> : t('messages.working')}</span>}
      {running && tokens > 0 && (
        <>
          <span aria-hidden>·</span>
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap" aria-label={t('thinking.tokensLabel', { count: tokens })}>
            <RollingNumber value={tokens} compact />
            <span aria-hidden>{t('thinking.tokensUnit', { count: tokens })}</span>
          </span>
        </>
      )}
      {/* No longer gated on the turn having reasoning: the caption now covers
          every kind of wait, and "thinking" is only one of them. */}
      {running && (
        <>
          <span aria-hidden>·</span>
          <ActivityStatus
            turn={turn}
            thinkingLive={thinkingLive}
            thinkingSince={thinkingSince}
            hasThinking={thinking}
          />
        </>
      )}
      <TasksChip />
    </div>
  );
}

type TurnSegment =
  | { kind: 'text'; msg: UiMessage }
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'activity'; id: string; entries: GroupEntry[] }
  | { kind: 'ui'; draft: UiDraft; widget?: Widget };

/** Split a turn into the sequence a reader should see: what the model said, and
 *  — bunched into one collapsible group between those — what it did.
 *
 *  Reasoning is a segment of its own, in the position it was produced: before
 *  the remark it led to and before the calls that followed. It reads as prose
 *  rather than as a disclosure — the live status beside the timer already says
 *  that the model is thinking, so the text needs no lid of its own.
 *
 *  Activity accumulates across rounds and only flushes when the model speaks
 *  again, so ten silent lookups collapse into a single "Ran 10 commands" line
 *  instead of ten stacked rows. Within a round the order mirrors what actually
 *  happened: the model thinks, says something, then calls its tools.
 *
 *  `showThinking` is taken here rather than at render time because reasoning
 *  interrupts a run of tool calls: it flushes the group so the calls before it
 *  and after it stay on the right sides. Dropping the block later but keeping
 *  the split left two adjacent groups with nothing between them — visibly
 *  further apart than the calls inside a single group, for a reason the reader
 *  could not see. With the reasoning hidden it does not divide anything. */
function buildSegments(turn: UiMessage[], showThinking: boolean): TurnSegment[] {
  const out: TurnSegment[] = [];
  let pending: GroupEntry[] = [];
  let pendingId = '';
  // One bubble can open a group per batch of calls, so the message id alone is
  // not a unique React key. The counter makes it one; duplicate keys let React
  // drop siblings silently.
  let seq = 0;
  const add = (id: string, entry: GroupEntry) => {
    if (pending.length === 0) pendingId = `${id}-${seq++}`;
    pending.push(entry);
  };
  const flush = () => {
    if (pending.length === 0) return;
    out.push({ kind: 'activity', id: pendingId, entries: pending });
    pending = [];
  };
  for (const m of turn) {
    // Flushed first: the previous round's calls happened before this round's
    // reasoning, and a group that swallowed the boundary would print them the
    // other way round.
    if (showThinking && m.thinking?.trim()) {
      flush();
      out.push({ kind: 'thinking', id: m.id, text: m.thinking.trim() });
    }
    if (m.content.trim()) {
      flush();
      out.push({ kind: 'text', msg: m });
    }
    // An interactive answer sits right after the text that introduced it — it
    // is part of the answer, never folded into a tool group.
    for (const draft of m.uiDrafts ?? []) {
      flush();
      out.push({ kind: 'ui', draft, widget: m.tools?.find((c) => c.uiDraftId === draft.id)?.widget });
    }
    for (const call of m.tools ?? []) add(m.id, { kind: 'call', call });
  }
  flush();
  return out;
}

/** Output tokens produced so far, estimated from what has streamed in.
 *
 *  Everything the model wrote counts: the answer, the reasoning, and the tool
 *  calls it issued (their name and arguments). What comes BACK from a tool is
 *  left out — a file read can run to tens of thousands of tokens, and none of
 *  them were generated here; they arrive as input to the next round.
 *
 *  The wire has no live count — `metrics.output_tokens` only lands in the final
 *  event, once the turn is over and this row is already going away — so the
 *  running number is chars/4, the usual rough ratio. */
const estimateOutputTokens = (turn: UiMessage[]): number => {
  const chars = turn.reduce((acc, m) => {
    const calls = (m.tools ?? []).reduce((n, c) => n + c.tool.length + (c.command?.length ?? 0), 0);
    return acc + m.content.length + (m.thinking?.length ?? 0) + calls;
  }, 0);
  return Math.round(chars / 4);
};

/** The tick the token count is sampled on. Recomputing per delta made the digits
 *  churn constantly, so the number only moves when the turn reaches a checkpoint
 *  the reader can actually point at: the turn opening, each tool call coming
 *  back, and each new round of the agent loop. */
const tokenCheckpoint = (turn: UiMessage[]): number =>
  turn.length + turn.reduce((acc, m) => acc + (m.tools ?? []).filter((c) => c.status !== 'running').length, 0);

/** Token count as the row should show it: the live estimate, resampled only when
 *  `checkpoint` changes. */
function useSampledTokens(estimate: number, checkpoint: number): number {
  const [shown, setShown] = useState(estimate);
  const lastCheckpoint = useRef(checkpoint);
  useEffect(() => {
    if (lastCheckpoint.current === checkpoint) return;
    lastCheckpoint.current = checkpoint;
    setShown(estimate);
    // `estimate` is deliberately not a dependency — it changes on every delta,
    // and reacting to it is exactly the churn this hook exists to prevent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkpoint]);
  return shown;
}

/** Settled-turn fold: collapses everything the turn did — reasoning, tool groups
 *  and the commentary between them — behind a quiet "Worked for Xs" line, with
 *  only the final answer left standing outside it.
 *
 *  The fold is just the outer lid; what unfolds is the same interleaved body the
 *  stream showed, in the same order and the same styling, so reopening a turn
 *  shows what watching it showed. Styled like the tool groups (trailing chevron,
 *  medium 13px, muted) so the whole stack reads as one family. */
function ActivityFold({ turn, showThinking, durationMs, shownOutside }: { turn: UiMessage[]; showThinking: boolean; durationMs: number | null; shownOutside: ReadonlySet<string> }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = durationMs != null ? t('messages.workedFor', { duration: formatDurationMs(durationMs) }) : t('messages.worked');
  return (
    <div className="my-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex max-w-full select-none items-center gap-1.5 text-[15px] font-medium text-muted-foreground tabular-nums transition-colors hover:text-foreground"
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronDownIcon className={`size-3.5 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <Collapse open={open}>
        <div className="mt-1.5">
          {/* `settled`: the turn already re-surfaces the answer-like cards
              outside this fold; only result tables stay in here, compact. */}
          <TurnBody turn={turn} showThinking={showThinking} hideContentFor={shownOutside} settled />
        </div>
      </Collapse>
    </div>
  );
}

/** Renders a turn's segments. Shared by the streaming and settled branches so a
 *  turn doesn't visibly rearrange itself the moment it finishes — the tool
 *  groups just switch from live labels to their past-tense recap.
 *  `hideContentFor` suppresses the text of some bubbles (the answer, which stays
 *  outside the fold; or a proposed plan, which renders as a chip). */
export function TurnBody({ turn, showThinking, hideContentFor, settled }: { turn: UiMessage[]; showThinking: boolean; hideContentFor?: ReadonlySet<string>; settled?: boolean }) {
  const segments = buildSegments(turn, showThinking);
  // The caret marks where words are landing, so it only stands after text that
  // is the turn's newest segment — not after a remark the model has already
  // moved on from to run a tool.
  const lastSegment = segments[segments.length - 1];
  return (
    <>
      {segments.map((seg) => {
        if (seg.kind === 'activity') {
          return <ToolGroup key={`act-${seg.id}`} entries={seg.entries} settled={settled} />;
        }
        if (seg.kind === 'ui') {
          // Settled turns re-surface the finished UI above the answer, so the
          // fold does not repeat it.
          if (settled) return null;
          return <UiDraftView key={`ui-${seg.draft.id}`} draft={seg.draft} widget={seg.widget} />;
        }
        if (seg.kind === 'thinking') {
          // Italic and muted at message size: an aside in the same voice as the
          // answer, not a separate kind of object — which is why it carries no
          // border, header or chevron. Reasoning is opt-out, but the opting out
          // happens in buildSegments, which leaves no gap behind.
          return (
            <div
              key={`think-${seg.id}`}
              className="my-1 text-[15px] leading-relaxed whitespace-pre-wrap text-muted-foreground italic"
            >
              {seg.text}
            </div>
          );
        }
        if (hideContentFor?.has(seg.msg.id)) return null;
        return (
          <div key={seg.msg.id} className={seg.msg.error ? 'text-destructive-foreground' : 'text-strong'}>
            <Markdown text={seg.msg.content} streaming={!!seg.msg.streaming} caret={seg === lastSegment} />
          </div>
        );
      })}
    </>
  );
}

export function ActionIcon({
  label,
  onClick,
  children,
  destructive,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
  destructive?: boolean;
}) {
  return (
    <Tooltip label={label} side="top">
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        className={`flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent ${
          destructive ? 'hover:text-destructive-foreground' : 'hover:text-foreground'
        }`}
      >
        {children}
      </button>
    </Tooltip>
  );
}

export function CopyAction({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyTextToClipboard(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <ActionIcon
      label={copied ? t('messages.copied') : t('messages.copy')}
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </ActionIcon>
  );
}

function formatSize(bytes?: number): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** What was sent with the message, as preview tiles above the bubble: rows of
 *  one height that wrap from the right, an image as wide as its shape asks for
 *  (up to 2:1), a PDF its first page, a document its name and type. Each tile
 *  downloads the file; the size lives in the tooltip. */
function AttachmentList({ msg }: { msg: UiMessage }) {
  const sessionId = useChat((s) => s.sessionId);
  if (!msg.attachments?.length) return null;
  return (
    <div className="mb-1.5 flex max-w-full flex-wrap justify-end gap-2">
      {msg.attachments.map((file) => {
        const name = file.name || file.id;
        const url = uploadDownloadUrl(file.id);
        const label = file.size != null ? `${name} · ${formatSize(file.size)}` : name;
        return (
          <Tooltip key={file.id} label={label} side="top">
            {/* An anchor, so a file with no viewer still downloads (and the
                middle-click / "save as" affordances survive); the click handler
                takes over for images and PDFs. */}
            <a
              href={url}
              download
              aria-label={label}
              onClick={(e) => { if (openUploadViewer({ url, name, mime: file.mime, sessionId })) e.preventDefault(); }}
              className="max-w-full cursor-pointer rounded-xl transition-opacity hover:opacity-85"
            >
              <AttachmentTile url={url} name={name} mime={file.mime} dynamic />
            </a>
          </Tooltip>
        );
      })}
    </div>
  );
}

function ArtifactSelectionChip({ msg }: { msg: UiMessage }) {
  const { t } = useTranslation();
  const openPreview = useUi((state) => state.openPreview);
  const selection = msg.artifactSelection;
  if (!selection) return null;
  const locator = artifactSelectionLocator(selection);
  const label = t('composer.selectionChip', { locator: locator ? ` ${locator}` : '' });
  return (
    <div className="mt-1 flex max-w-full justify-end">
      <button
        type="button"
        onClick={() => openPreview({ sessionId: selection.sessionId, path: selection.path, name: selection.name, mime: selection.mime, version: selection.version })}
        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/5 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-primary/10 hover:text-foreground"
      >
        <ScanSearchIcon className="size-3.5 shrink-0 text-primary" />
        <span>{label}</span>
      </button>
    </div>
  );
}

/** New chat from this message on, opened right away. */
function ForkAction({ msg }: { msg: UiMessage }) {
  const { t } = useTranslation();
  const forkFrom = useChat((s) => s.forkFrom);
  const fork = async () => {
    try {
      const forked = await forkFrom(msg.id);
      if (forked && !forked.files_forked) toast('sidebar.forkFilesMissing');
    } catch (err) {
      console.error('Talos: forking chat failed', err);
      toast('sidebar.forkFailed');
    }
  };
  return (
    <ActionIcon label={t('messages.forkHere')} onClick={() => void fork()}>
      <Share2Icon className="size-3" />
    </ActionIcon>
  );
}

/** Someone else's chat in a shared project: only they write in it. */
const useReadOnlyChat = () => useChat((s) => !!s.sessionId && !!s.readOnlyChats[s.sessionId]);

function UserActions({ msg }: { msg: UiMessage }) {
  const { t } = useTranslation();
  const rewindTo = useChat((s) => s.rewindTo);
  const streaming = useChat((s) => s.streaming);
  const readOnly = useReadOnlyChat();
  // An answer to a question card has no text of its own to send again.
  const canBranch = !!msg.dbId && !msg.askAnswers && !readOnly;
  return (
    <>
      <CopyAction text={msg.content} />
      {canBranch && !streaming && (
        <ActionIcon label={t('messages.rewind')} onClick={() => rewindTo(msg.id)}>
          <RotateCcwIcon className="size-3" />
        </ActionIcon>
      )}
      {canBranch && <ForkAction msg={msg} />}
    </>
  );
}

function TurnActions({ anchor, copyText }: { anchor?: UiMessage; copyText: string }) {
  const { t, i18n } = useTranslation();
  const pinChapter = useChat((s) => s.pinChapter);
  const unpinChapter = useChat((s) => s.unpinChapter);
  const chapter = anchor?.chapter;
  const readOnly = useReadOnlyChat();
  // Nothing to take back while the title is still being written.
  const togglePin = () => {
    if (!anchor || (chapter && chapter.title === null)) return;
    const done = chapter ? unpinChapter(anchor.id) : pinChapter(anchor.id, i18n.language);
    done.catch((err) => {
      console.error('Talos: updating chapter failed', err);
      toast('messages.chapterFailed');
    });
  };
  return (
    <>
      <CopyAction text={copyText} />
      {anchor && !readOnly && <ForkAction msg={anchor} />}
      {anchor && !readOnly && (
        <ActionIcon label={t(chapter ? 'messages.unpinChapter' : 'messages.pinChapter')} onClick={togglePin}>
          <PinIcon className={cn('size-3', chapter && 'fill-current text-foreground')} />
        </ActionIcon>
      )}
    </>
  );
}

/** Banner(s) for the files the agent handed over with `present_files` — the
 *  model decides what the deliverable is; build scripts and data dumps it wrote
 *  on the way stay in the header's file menu. */
function OutputCards({ sessionId, files }: { sessionId: string; files: SessionFile[] }) {
  if (files.length === 0) return null;
  return (
    <div className="mt-3 flex flex-col gap-2">
      {files.map((f) => <OutputCard key={f.path} sessionId={sessionId} file={f} />)}
    </div>
  );
}

/** Centered divider above a turn that ran on another model than the chat's
 *  saved one, because the endpoint no longer served that (its container was
 *  switched). Earlier answers keep the name of the model that wrote them. */
function ModelSwitchMarker({ from, to }: { from: string; to?: string }) {
  const { t } = useTranslation();
  return (
    <div className="my-2 flex items-center gap-2.5 text-muted-foreground/70" role="status">
      <span className="h-px flex-1 bg-border" />
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium">
        <RefreshCwIcon className="size-3.5" />
        {t('messages.modelFollowed', { from, to: to ?? '?' })}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** Centered divider shown above a turn when auto-compaction ran before it —
 *  tells the user older messages were summarized to keep the chat in-context. */
function CompactionMarker() {
  const { t } = useTranslation();
  return (
    <div className="my-2 flex items-center gap-2.5 text-muted-foreground/70" role="status">
      <span className="h-px flex-1 bg-border" />
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium">
        <FoldVerticalIcon className="size-3.5" />
        {t('messages.compacted')}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** One assistant turn = the run of consecutive assistant bubbles after a user
 *  message. Streaming and settled render the same shape — commentary interleaved
 *  with one collapsible group per batch of tool calls — so the turn doesn't
 *  rearrange itself when it finishes. The live "Working for Xs" indicator is
 *  swapped for the final elapsed time. */
/** An answer shorter than this is never treated as "the answer" of a turn. */
const ANSWER_MIN_CHARS = 600;

/** The round that holds the turn's real answer, when the last round does not.
 *
 *  A model often writes its answer, then hands over what it describes — the
 *  document, the chart, the file — and closes with a line ("Das Dokument ist
 *  angelegt."). The fold shows only the last round's text, so that line would
 *  be all the user gets. The server used to make the model write the whole
 *  answer a second time for this; now the answer it already wrote is shown
 *  above its closing line.
 *
 *  Returns the longest earlier text when it is a real answer and the last one
 *  is less than half as long; otherwise nothing, and the last text stands alone
 *  as before. */
function answerBody(turn: UiMessage[], terminal: UiMessage | undefined): UiMessage | undefined {
  if (!terminal) return undefined;
  const earlier = turn.filter((m) => m.id !== terminal.id && m.content.trim().length > 0);
  const longest = earlier.reduce<UiMessage | undefined>(
    (best, m) => (!best || m.content.trim().length > best.content.trim().length ? m : best),
    undefined,
  );
  if (!longest) return undefined;
  const size = longest.content.trim().length;
  return size >= ANSWER_MIN_CHARS && terminal.content.trim().length < size / 2 ? longest : undefined;
}

/** Reasons after which saying "continue" picks the work up where it stopped.
 *  The others need something else first (a new chat, a working model), so they
 *  offer a retry of the same step instead. */
const CONTINUABLE: ReadonlySet<StopReason> = new Set(['rounds_exhausted', 'budget_exceeded', 'output_truncated']);

/** Shown under a turn that ended for a reason other than the model being done:
 *  says which, and on the chat's last turn offers the way on. Without it such a
 *  turn looks finished, or simply dead. */
function StopNotice({ reason, actionable }: { reason: StopReason; actionable: boolean }) {
  const { t } = useTranslation();
  const send = useChat((s) => s.send);
  const streaming = useChat((s) => s.streaming);
  const readOnly = useReadOnlyChat();
  const showAction = actionable && !readOnly && reason !== 'context_overflow';
  return (
    <div
      className="mt-3 flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-[13px] text-muted-foreground"
      role="status"
      data-stop-reason={reason}
    >
      <TriangleAlertIcon className="size-4 shrink-0" />
      <span className="flex-1">{t(`messages.stopped.${reason}`)}</span>
      {showAction && (
        <Button size="sm" variant="secondary" disabled={streaming} onClick={() => void send(t('messages.stopped.continuePrompt'))}>
          {t(CONTINUABLE.has(reason) ? 'messages.stopped.continue' : 'messages.stopped.retry')}
        </Button>
      )}
    </div>
  );
}

function AssistantTurn({ turn, containsLast, outputs, sessionId }: { turn: UiMessage[]; containsLast: boolean; outputs: SessionFile[]; sessionId: string | null }) {
  const showThinking = usePrefs((s) => s.visibility.showThinking);
  const showMetrics = usePrefs((s) => s.visibility.messageMetrics);
  const turnStartedAt = useChat((s) => s.turnStartedAt);

  const streaming = turn.some((m) => m.streaming);
  // What the agent handed over this turn (present_files), as session files.
  const presented = presentedOutputs(turn, outputs);
  // The indicator outlives the stream: when the turn settles the mark keeps its
  // place until it has played the cycle it was in out to the end frame, then
  // dissolves into the resting logo. Only turns that were actually seen
  // streaming wind down — reopening a session must not replay one per turn.
  const [windingDown, setWindingDown] = useState(false);
  const wasStreaming = useRef(false);
  useEffect(() => {
    if (wasStreaming.current && !streaming) setWindingDown(true);
    if (streaming) setWindingDown(false);
    wasStreaming.current = streaming;
  }, [streaming]);
  // Any reasoning at all in this turn keeps the caption clickable (there is
  // something behind the switch), whether or not deltas are landing right now.
  const hasThinking = turn.some((m) => !!m.thinking?.trim());
  // Whether reasoning is arriving *at this instant* — what decides between the
  // thinking phrases and the plainer waits. Joined across the turn's bubbles
  // because a round boundary is not a pause in the thinking.
  const thinkingText = turn.map((m) => m.thinking ?? '').join('');
  const thinkingLive = useThinkingLive(thinkingText);
  // When the turn's reasoning first appeared. Anchored once and left alone: the
  // phrases describe one continuous stretch of thinking, so a second round
  // should carry on down the ladder rather than reopen at "thinking".
  const thinkingSince = useRef<number | null>(null);
  if (hasThinking) thinkingSince.current ??= Date.now();

  const tokens = useSampledTokens(estimateOutputTokens(turn), tokenCheckpoint(turn));
  // At rest the row is kept only under the newest turn, so the conversation
  // ends in exactly one logo instead of stacking a spent one under every answer.
  const indicator = (streaming || windingDown || containsLast) && (
    <Working
      startedAt={turnStartedAt ?? undefined}
      phase={streaming ? 'running' : windingDown ? 'settling' : 'rest'}
      onFinished={() => setWindingDown(false)}
      tokens={tokens}
      turn={turn}
      thinking={hasThinking}
      thinkingLive={thinkingLive}
      thinkingSince={thinkingSince.current}
    />
  );

  const last = turn[turn.length - 1];
  const copyText = turn.map((m) => m.content.trim()).filter(Boolean).join('\n\n');
  // Live/updated plan checklist (update_plan), stamped onto the bubble that
  // received the turn's deltas.
  const planMsg = [...turn].reverse().find((m) => m.plan);
  const compacted = turn.some((m) => m.compacted);
  const followed = turn.find((m) => m.metrics?.model_followed_from)?.metrics;
  const switchMarker = followed?.model_followed_from ? (
    <ModelSwitchMarker from={followed.model_followed_from} to={followed.model} />
  ) : null;
  const stopReason = [...turn].reverse().find((m) => m.metrics?.stop_reason)?.metrics?.stop_reason;

  if (streaming) {
    return (
      <>
        {switchMarker}
        {compacted && <CompactionMarker />}
        <TurnBody turn={turn} showThinking={showThinking} />
        {/* Live plan checklist as the agent ticks steps off via update_plan. */}
        {planMsg && <PlanCard msg={planMsg} live />}
        {/* Persistent "still running" indicator: shown for the whole streaming
            turn — through thinking, tool calls, and text deltas. */}
        {indicator}
      </>
    );
  }

  // Settled turn: the work folds behind "Worked for Xs" and only the final
  // answer stays out. The terminal message is the last bubble that produced
  // text; everything before it — reasoning, tool groups, interim commentary —
  // goes inside the fold. The agent loop guarantees the last round restates the
  // complete answer (final-answer completeness nudge), so folding the earlier
  // text loses nothing.
  const terminal = [...turn].reverse().find((m) => m.content.trim().length > 0);
  const body = answerBody(turn, terminal);
  const shownOutside = new Set([terminal?.id, body?.id].filter((id): id is string => !!id));
  const hasFoldedCommentary = turn.some((m) => !shownOutside.has(m.id) && m.content.trim().length > 0);
  const hasActivity =
    hasFoldedCommentary || turn.some((m) => (m.thinking && showThinking) || (m.tools?.length ?? 0) > 0);
  const durationMs =
    last.turnElapsedMs ??
    (() => {
      const seconds = turn.reduce((acc, m) => acc + (m.metrics?.response_time ?? 0), 0);
      return seconds > 0 ? seconds * 1000 : null;
    })();

  // Images a tool produced live inside a collapsed group, so re-surface them
  // under the answer where they stay visible without opening anything.
  const createdImages = turn.flatMap((m) => (m.tools ?? []).flatMap(toolImages));
  // Same reasoning as the images, one step further: a widget is the answer in
  // visual form, so it belongs beside the answer rather than inside the fold
  // that hides how the answer was produced. ActivityFold suppresses its copy.
  // Result tables are the exception: they are part of the work, not the
  // answer, so they stay in the fold at the point they were produced, folded
  // to their title line (see staysInFold).
  const widgets = turn.flatMap((m) => (m.tools ?? []).map((call) => call.widget)).filter((w) => w && !staysInFold(w));
  const sources = turn.flatMap((m) => m.sources ?? []);
  // Data behind the turn's views and answer tables, shown with the other
  // sources instead of inside each card.
  const dataSources = widgetSources(turn.flatMap((m) => (m.tools ?? []).map((call) => call.widget)));
  // Web pages the answer cites inline join the knowledge sources in the row
  // under the answer; knowledge sections already arrive via `sources`.
  const citeLookup = citationMap(turn.map((m) => m.citations));
  const webCited = citedNumbers(copyText)
    .map((n) => citeLookup.get(n))
    .filter((c): c is NonNullable<typeof c> => c?.kind === 'web');
  const hasSources = sources.length > 0 || webCited.length > 0 || dataSources.length > 0;
  const actions = copyText ? (
    <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
      <TurnActions anchor={[...turn].reverse().find((m) => m.dbId)} copyText={copyText} />
      {showMetrics && <MessageTime ts={last.createdAt} />}
    </div>
  ) : null;
  return (
    <>
      {switchMarker}
      {compacted && <CompactionMarker />}
      {hasActivity && (
        <ActivityFold turn={turn} showThinking={showThinking} durationMs={durationMs} shownOutside={shownOutside} />
      )}
      {/* The turn's plan, settled: every step where the work left it. */}
      {planMsg && <PlanCard msg={planMsg} live={false} />}
      {/* Above the answer, not below it: that is where the stream put them, and
          a turn must not visibly rearrange itself the moment it settles. */}
      {widgets.map((widget, i) => (
        <WidgetView key={`w-${i}`} widget={widget} settled />
      ))}
      {/* The answer itself stays outside the fold: the round that holds it,
          when the turn ended on a short closing line, and then that line. */}
      {body && (
        <div className="text-strong" data-answer-body>
          <Markdown text={body.content} />
        </div>
      )}
      {terminal && (
        <div className={terminal.error ? 'text-destructive-foreground' : 'text-strong'}>
          <Markdown text={terminal.content} />
        </div>
      )}
      {/* Images produced inside a collapsed tool group, re-surfaced between the
          answer and the artifacts button. No subtitles: this is a recap. */}
      {createdImages.length > 0 && (
        <div className="mt-3">
          <ImageGallery images={createdImages} showLabels={false} />
        </div>
      )}
      {/* Banner for the headline output (Claude-style) — opens the preview
          panel or downloads. Shown on the last turn, where the session's
          output files are known. */}
      {sessionId && presented.length > 0 && (
        <OutputCards sessionId={sessionId} files={presented} />
      )}
      {stopReason && <StopNotice reason={stopReason} actionable={containsLast} />}
      {/* One row under the answer: what it rests on (always there, when there is
          anything — knowledge only when the backend confirmed it was used), then
          the turn's actions, which wait for the pointer. */}
      {hasSources ? (
        <TurnSources sources={sources} web={webCited} data={dataSources}>{actions}</TurnSources>
      ) : (
        actions && <div className="mt-2 flex items-center">{actions}</div>
      )}
      {/* Same spot it held while streaming — last in the turn — so the mark
          stays put while it plays its final cycle out instead of jumping. */}
      {indicator}
    </>
  );
}

/** One assistant turn with its citation table. Memoised on the identity of the
 *  messages it holds: while an answer streams, every token replaces the store's
 *  message list, and without this each earlier turn (markdown, source pills,
 *  widgets) would be rendered again for a change that is not its own. */
const TurnBlock = memo(
  function TurnBlock({ turn, containsLast, outputs, sessionId }: { turn: UiMessage[]; containsLast: boolean; outputs: SessionFile[]; sessionId: string | null }) {
    const citations = useMemo(() => citationMap(turn.map((m) => m.citations)), [turn]);
    return (
      <CitationProvider citations={citations}>
        <AssistantTurn turn={turn} containsLast={containsLast} outputs={outputs} sessionId={sessionId} />
      </CitationProvider>
    );
  },
  (a, b) =>
    a.containsLast === b.containsLast &&
    a.sessionId === b.sessionId &&
    a.outputs === b.outputs &&
    a.turn.length === b.turn.length &&
    a.turn.every((m, i) => m === b.turn[i]),
);

export function Messages() {
  const { t } = useTranslation();
  // The chat is waiting for the user: a question card is up, or the turn ended
  // on a request for input. The scroll pill says so, since that is the reason
  // to go back down.
  const needsInput = useChat((s) => !!selectPendingQuestion(s) || !!(s.sessionId && s.runtimes[s.sessionId]?.awaitingInput));
  const sessionId = useChat((s) => s.sessionId);
  const messages = useChat((s) => s.messages);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const previewFullscreen = useUi((s) => s.previewFullscreen);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const { outputs } = useSessionFiles(sessionId);

  const syncScrollState = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 1;
    const atBottom = !hasOverflow || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    pinned.current = atBottom;
    setShowScrollToBottom(hasOverflow && !atBottom);
  }, []);

  // Stick to the bottom while streaming unless the user scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
    syncScrollState();
  }, [messages, syncScrollState]);

  // Content can become shorter without producing a scroll event (for example,
  // when an activity fold closes). Keep the pill in sync with layout changes.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncScrollState);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    syncScrollState();
    return () => observer.disconnect();
  }, [syncScrollState]);

  const onScroll = () => {
    syncScrollState();
  };

  const scrollToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    pinned.current = true;
    setShowScrollToBottom(false);
  };

  // Empty chat: the greeting + composer are centered together by App; this just
  // holds the space above so the composer can animate down on the first message.
  if (messages.length === 0) return <div className="min-h-0 flex-1" />;

  const lastAssistantId = [...messages].reverse().find((m) => m.role === 'assistant')?.id;

  // Group the flat message list into render blocks: a user bubble, or an
  // assistant turn (the run of consecutive assistant bubbles after it).
  type Block = { kind: 'user'; msg: UiMessage } | { kind: 'turn'; turn: UiMessage[] };
  const blocks: Block[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role === 'user') {
      blocks.push({ kind: 'user', msg: m });
    } else {
      const turn: UiMessage[] = [];
      while (i < messages.length && messages[i].role === 'assistant') {
        turn.push(messages[i]);
        i += 1;
      }
      i -= 1;
      blocks.push({ kind: 'turn', turn });
    }
  }

  return (
   // A container, so the scroll pill can fold to its round arrow-only form
    // when the chat column (not the viewport) gets narrow.
   <div className="@container/chat relative flex min-h-0 flex-1 flex-col">
    <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto [scrollbar-gutter:stable]" role="log" aria-live="polite">
      <div
        className="mx-auto flex w-full max-w-[800px] flex-col px-4 pb-6 pt-14"
        // The chapter dashes need room beside the text. Whatever margin centering
        // already leaves counts towards it, so this only bites in a narrow column.
        style={
          messages.some((m) => m.chapter && m.dbId)
            ? { paddingInlineStart: 'max(1rem, calc(3rem - max(0px, (100cqw - 800px) / 2)))' }
            : undefined
        }
      >
        {blocks.map((block, index) =>
          block.kind === 'user' ? (
            // An answer to a question card reads as part of the assistant's flow
            // (full width, left), not as a user bubble — as in Claude Code.
            <div
              key={block.msg.id}
              className={`group flex w-full flex-col gap-0.5 ${block.msg.askAnswers ? 'items-start' : 'ml-auto max-w-[75%] items-end'} ${index === 0 ? '' : 'mt-3'}`}
            >
              {/* Attachments sit above the text, the way they were staged
                  in the composer. */}
              <AttachmentList msg={block.msg} />
              {block.msg.askAnswers ? (
                <AskAnswers answers={block.msg.askAnswers} />
              ) : (
                <div className="selectable rounded-lg rounded-br-sm bg-bubble px-3 py-1 text-[15px] leading-relaxed whitespace-pre-wrap text-strong">
                  <CollapsibleText>{block.msg.content}</CollapsibleText>
                </div>
              )}
              <ArtifactSelectionChip msg={block.msg} />
              <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                {/* Time trails the icons, matching the assistant row. */}
                <UserActions msg={block.msg} />
                <MessageTime ts={block.msg.createdAt} />
              </div>
            </div>
          ) : (
            <div
              key={block.turn[0].id}
              data-chapter={block.turn.find((m) => m.chapter)?.dbId}
              className={`group w-full scroll-mt-14 ${index === 0 ? '' : 'mt-3'}`}
            >
              <TurnBlock
                turn={block.turn}
                containsLast={block.turn.some((m) => m.id === lastAssistantId)}
                outputs={outputs}
                sessionId={sessionId}
              />
            </div>
          ),
        )}
      </div>
    </div>
    {!previewFullscreen && <ChapterRail messages={messages} scroller={scroller} />}
    {/* Scroll-to-bottom pill — shown when scrolled away from the bottom (t3code style). */}
    {/* Hidden while the preview covers the chat: the panel sits over this
        column, and the pill must not float out from under it. */}
    {showScrollToBottom && !previewFullscreen && (
      <div className="pointer-events-none absolute bottom-2 left-1/2 z-30 flex -translate-x-1/2 justify-center">
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label={needsInput ? t('messages.inputNeeded') : t('messages.scrollToBottom')}
          title={needsInput ? t('messages.inputNeededHint') : t('messages.scrollToBottom')}
          // Compact below @md: a round button with just the arrow, so a narrow
          // column (preview open beside it) doesn't wrap the label. When the
          // chat waits for an answer the pill keeps its label at every width
          // and takes the accent colour: it is a call, not a convenience.
          className={cn(
            'pointer-events-auto flex items-center justify-center rounded-full border shadow-sm transition-colors hover:cursor-pointer',
            needsInput
              ? 'h-7 gap-1.5 border-primary bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90'
              : 'size-8 border-foreground/15 bg-card text-muted-foreground hover:border-foreground/25 hover:text-foreground dark:border-border/60 dark:hover:border-border @md/chat:h-7 @md/chat:w-auto @md/chat:gap-1.5 @md/chat:px-3 @md/chat:text-xs',
          )}
        >
          {needsInput ? (
            <>
              <CornerDownLeftIcon className="size-3.5" />
              <span className="whitespace-nowrap">{t('messages.inputNeeded')}</span>
            </>
          ) : (
            <>
              <ChevronDownIcon className="size-4 @md/chat:size-3.5" />
              <span className="hidden whitespace-nowrap @md/chat:inline">{t('messages.scrollToBottom')}</span>
            </>
          )}
        </button>
      </div>
    )}
   </div>
  );
}
