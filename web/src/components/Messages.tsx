import { CheckIcon, CopyIcon, PinIcon, ScanSearchIcon, ForkIcon, Undo2Icon } from '@/lib/icons';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { uploadDownloadUrl } from '@/api/client';
import { cn, copyTextToClipboard, formatDurationMs } from '@/lib/utils';
import { artifactSelectionLocator } from '@/lib/artifactSelection';
import { presentedOutputs, useSessionFiles, type SessionFile } from '@/lib/useSessionFiles';
import { describeStatus, summarizeCalls, summaryToString, toolFamily } from '@/lib/toolLabels';
import { isRunning, useBgTasks } from '@/lib/useBgTasks';
import { selectPendingQuestion, useChat, type UiMessage } from '@/state/chat';
import type { StopReason, UiDraft, Widget } from '@/api/types';
import { UiDraftView } from './interactive/UiDraftView';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { ActivityRow, RollingLabel } from './ActivityRow';
import { ActivitySummary } from './ActivitySummary';
import { AttachmentTile, openUploadViewer } from './AttachmentTile';
import { CollapsibleText } from './CollapsibleText';
import { OutputCard } from './OutputCard';
import { CitationProvider, citationMap, citedNumbers } from './Citations';
import { Markdown } from './Markdown';
import { PlanRow } from './PlanCard';
import { TurnSources } from './RagSources';
import { widgetSources } from './interactive/InlineUi';
import { RollingNumber } from './RollingNumber';
import { ThinkingRow } from './Thinking';
import { GroupOutcome, ToolGroup, type GroupEntry } from './ToolGroup';
import { WorkingAnimation } from './WorkingAnimation';
import { WorkingOrb, type OrbState } from './WorkingOrb';
import { ImageGallery, toolImages } from './ToolRow';
import { staysInFold, WidgetView } from './widgets/registry';
import { Button } from './ui/button';
import { Tooltip } from './ui/misc';
import { toast } from './ui/toast';
import { ChapterRail } from './ChapterRail';
import { AskAnswers } from './AskUser';

/** Self-ticking "how long" readout. It writes its own text node, so the
 *  streaming message tree isn't re-committed on every tick. */
function WorkingTimer({ startedAt }: { startedAt: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const tick = () => {
      if (ref.current) ref.current.textContent = formatDurationMs(Date.now() - startedAt);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  return <span ref={ref}>{formatDurationMs(Date.now() - startedAt)}</span>;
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
  return <span className="ps-1 text-xs whitespace-nowrap text-faint tabular-nums">{label}</span>;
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

const capital = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** How long a status stands before the next one may replace it. Calls that take
 *  a tenth of a second would otherwise make the line flicker. */
const STATUS_HOLD_MS = 500;

function useHeld(value: string): string {
  const [held, setHeld] = useState(value);
  const since = useRef(0);
  useEffect(() => {
    if (value === held) return;
    const show = () => {
      since.current = Date.now();
      setHeld(value);
    };
    const id = setTimeout(show, Math.max(0, STATUS_HOLD_MS - (Date.now() - since.current)));
    return () => clearTimeout(id);
  }, [value, held]);
  return held;
}

/** What the agent is doing *right now*, beside its animation: a slow band of
 *  light over the words, which roll over when they change.
 *
 *  In priority order: a tool call in flight names itself, briefly and without
 *  its subject ("Running a command", never the query or path), reasoning gets
 *  the thinking phrases but only while its tokens are still arriving, and the
 *  quiet stretches say what they are: waiting for the model, or writing the
 *  answer.
 *
 *  Clicking it opens or closes the reasoning in the turn above — the same
 *  preference Settings exposes, put where a reader wants it. Only clickable
 *  once the turn has reasoning to reveal. */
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

  let status: string;
  if (running) status = describeStatus(running, t);
  else if (thinkingLive) status = thinkingPhrase(t, thinkingSince);
  // Text is landing in the bubble — the answer is being written, which is a
  // different wait from the one before the first token.
  else if (last?.streaming && last.content.trim()) status = t('thinking.writing');
  else status = t('thinking.waiting');
  const label = useHeld(capital(status));

  const words = <RollingLabel id={label} textClassName="shimmer-text">{label}</RollingLabel>;
  if (!hasThinking) return words;
  return (
    <button
      type="button"
      aria-pressed={showThinking}
      title={t(showThinking ? 'thinking.hide' : 'thinking.show')}
      onClick={() => setVisibility('showThinking', !showThinking)}
      className="min-w-0 cursor-default text-start"
    >
      {words}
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
  const setDock = useUi((s) => s.setDock);
  const open = useUi((s) => s.dock === 'tasks');
  const streaming = useChat((s) => s.streaming);
  const running = tasks.filter(isRunning).length;
  if (tasks.length === 0 || (running === 0 && !streaming)) return null;
  const label = running > 0 ? t('tasks.chipRunning', { count: running }) : t('tasks.chipDone', { count: tasks.length });
  return (
      <button
        type="button"
        aria-expanded={open}
        title={t('tasks.openPanel')}
        onClick={() => setDock(open ? null : 'tasks')}
        className="h-6 min-w-0 shrink-0 truncate rounded-sm px-1.5 text-xs text-muted-foreground hover:bg-hover hover:text-foreground"
      >
        {label}
      </button>
  );
}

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

/** The last line of a turn that is still going: the animation, what is being
 *  done, and in small print how long it has been and how much came out. When the
 *  turn ends its footer takes the same place at the same height, so nothing
 *  below or above it moves. */
function Working({
  startedAt,
  tokens,
  turn,
  thinking,
  thinkingLive,
  thinkingSince,
}: {
  startedAt?: number;
  tokens: number;
  turn: UiMessage[];
  thinking: boolean;
  thinkingLive: boolean;
  thinkingSince: number | null;
}) {
  const { t } = useTranslation();
  const legacyAnimation = usePrefs((s) => s.workingAnimation === 'legacy');
  return (
    <div data-seg="footer" className="flex h-7 min-w-0 items-center gap-2 text-sm text-muted-foreground" aria-label={t('messages.generating')}>
      <span aria-hidden className="inline-flex size-5 shrink-0">
        {legacyAnimation ? (
          <WorkingAnimation className="size-full" />
        ) : (
          <WorkingOrb className="size-full" state={activityOrbState(turn, thinkingLive)} />
        )}
      </span>
      <ActivityStatus turn={turn} thinkingLive={thinkingLive} thinkingSince={thinkingSince} hasThinking={thinking} />
      {/* The clock stands still while it counts; the words before it do the moving. */}
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-faint tabular-nums">
        {startedAt && <WorkingTimer startedAt={startedAt} />}
        {tokens > 0 && (
          <span className="flex items-center gap-1 whitespace-nowrap" aria-label={t('thinking.tokensLabel', { count: tokens })}>
            <span aria-hidden>·</span>
            <RollingNumber value={tokens} compact />
            <span aria-hidden>{t('thinking.tokensUnit', { count: tokens })}</span>
          </span>
        )}
      </span>
      <TasksChip />
    </div>
  );
}

type TurnSegment =
  | { kind: 'text'; msg: UiMessage }
  | { kind: 'thinking'; id: string; text: string; live: boolean }
  | { kind: 'activity'; id: string; entries: GroupEntry[] }
  | { kind: 'ui'; draft: UiDraft; widget?: Widget };

/** Split a turn into the sequence a reader should see: what the model said, and
 *  — bunched into one collapsible group between those — what it did.
 *
 *  Reasoning is one of those things it did: a step in the group, in the
 *  position it was produced. With `showThinking` it stands on its own instead,
 *  opened, before the remark it led to and the calls that followed.
 *
 *  Activity accumulates across rounds and only flushes when the model speaks
 *  again, so ten silent lookups collapse into a single "Ran 10 commands" line
 *  instead of ten stacked rows. Within a round the order mirrors what actually
 *  happened: the model thinks, says something, then calls its tools. */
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
    const thought = m.thinking?.trim();
    if (thought) {
      // Still being written: nothing has come after it yet.
      const live = !!m.streaming && !m.content.trim() && !m.tools?.length;
      if (showThinking) {
        flush();
        out.push({ kind: 'thinking', id: m.id, text: thought, live });
      } else {
        add(m.id, { kind: 'thought', id: m.id, text: thought, live });
      }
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

/** Settled-turn fold: what the turn did — tool groups and the commentary
 *  between them — behind one line, with only the final answer left standing
 *  outside it. The line counts the steps ("Ran 4 commands · Read 2 files") or,
 *  if the reader set it so, says how long they took. What unfolds is the same
 *  body the stream showed, in the same order.
 *
 *  A turn that did its work in one stretch has nothing to wrap: its single
 *  group already carries that count. */
function ActivityFold({ turn, showThinking, durationMs, shownOutside }: { turn: UiMessage[]; showThinking: boolean; durationMs: number | null; shownOutside: ReadonlySet<string> }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const counted = usePrefs((s) => s.turnSummary !== 'duration');
  const body = <TurnBody turn={turn} showThinking={showThinking} hideContentFor={shownOutside} settled />;
  const inside = buildSegments(turn, showThinking).filter(
    (seg) => seg.kind !== 'ui' && !(seg.kind === 'text' && shownOutside.has(seg.msg.id)),
  );
  if (inside.length === 0) return null;
  const calls = turn.flatMap((m) => m.tools ?? []);
  if (inside.length === 1 && inside[0].kind !== 'text' && (counted || calls.length === 0)) return body;
  const duration = durationMs != null ? t('messages.workedFor', { duration: formatDurationMs(durationMs) }) : t('messages.worked');
  const summary = counted ? summarizeCalls(calls, t) : [];
  const failed = calls.filter((c) => c.status === 'error').length;
  return (
    <div data-seg="activity">
      <ActivityRow
        label={summary.length > 0 ? <ActivitySummary parts={summary} /> : duration}
        labelId={summary.length > 0 ? undefined : duration}
        after={summary.length > 0 && <GroupOutcome calls={calls} failed={failed} />}
        ariaLabel={summary.length > 0 ? `${summaryToString(summary)}${failed ? `, ${t('toolGroup.failed')}` : ''}` : undefined}
        open={open}
        onOpenChange={setOpen}
        rail
      >
        {/* `settled`: the turn already re-surfaces the answer-like cards
            outside this fold; only result tables stay in here, compact. */}
        <div className="turn-flow py-1">{body}</div>
      </ActivityRow>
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
          return (
            <div key={`ui-${seg.draft.id}`} data-seg="block">
              <UiDraftView draft={seg.draft} widget={seg.widget} />
            </div>
          );
        }
        if (seg.kind === 'thinking') {
          return (
            <div key={`think-${seg.id}`} data-seg="activity">
              <ThinkingRow text={seg.text} live={seg.live} defaultOpen />
            </div>
          );
        }
        if (hideContentFor?.has(seg.msg.id)) return null;
        if (seg.msg.error) return <ErrorNotice key={seg.msg.id} text={seg.msg.content} />;
        return (
          <div key={seg.msg.id} data-seg="prose">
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
        className={cn(
          'flex size-5 shrink-0 cursor-default items-center justify-center rounded-sm text-icon-muted hover:bg-hover pointer-coarse:size-8 [&_svg]:size-3.5',
          destructive ? 'hover:text-destructive' : 'hover:text-icon',
        )}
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
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <ActionIcon
      label={copied ? t('messages.copied') : t('messages.copy')}
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon className="copied-tick" /> : <CopyIcon />}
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
    <div className="mb-1 flex max-w-full flex-wrap items-end justify-end gap-1.5">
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
              className="max-w-full cursor-default rounded-md"
            >
              <AttachmentTile url={url} name={name} mime={file.mime} size={88} dynamic />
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
        className="inline-flex h-6 max-w-full cursor-default items-center gap-1.5 rounded-md bg-layer-1 px-2 text-xs text-muted-foreground shadow-hairline hover:text-foreground"
      >
        <ScanSearchIcon className="size-3.5 shrink-0 text-icon-muted" />
        <span className="truncate">{label}</span>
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
      <ForkIcon />
    </ActionIcon>
  );
}

/** Someone else's chat in a shared project: only they write in it. */
const useReadOnlyChat = () => useChat((s) => !!s.sessionId && !!s.readOnlyChats[s.sessionId]);

function UserActions({ msg, newest }: { msg: UiMessage; newest: boolean }) {
  const { t } = useTranslation();
  const rewindTo = useChat((s) => s.rewindTo);
  const streaming = useChat((s) => s.streaming);
  const readOnly = useReadOnlyChat();
  // An answer to a question card has no text of its own to send again.
  const canBranch = !!msg.dbId && !msg.askAnswers && !readOnly;
  return (
    <>
      <CopyAction text={msg.content} />
      {canBranch && <ForkAction msg={msg} />}
      {canBranch && !streaming && (
        <ActionIcon label={t(newest ? 'messages.undo' : 'messages.rewind')} onClick={() => rewindTo(msg.id)}>
          <Undo2Icon />
        </ActionIcon>
      )}
    </>
  );
}

function TurnActions({ anchor }: { anchor?: UiMessage }) {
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
      {anchor && !readOnly && <ForkAction msg={anchor} />}
      {anchor && !readOnly && (
        <ActionIcon label={t(chapter ? 'messages.unpinChapter' : 'messages.pinChapter')} onClick={togglePin}>
          <PinIcon className={cn(chapter && 'fill-current text-foreground')} />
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
    <div data-seg="block" className="flex flex-col gap-1.5">
      {files.map((f) => <OutputCard key={f.path} sessionId={sessionId} file={f} />)}
    </div>
  );
}

/** Something that happened between two turns, as grey words on a hairline. */
function TurnMarker({ children }: { children: ReactNode }) {
  return (
    <div data-seg="block" className="flex items-center gap-3 text-xs text-faint" role="status">
      <span className="h-px min-w-6 flex-1 bg-border-muted" />
      <span className="min-w-0 text-center">{children}</span>
      <span className="h-px min-w-6 flex-1 bg-border-muted" />
    </div>
  );
}

/** Above a turn that ran on another model than the chat's saved one, because
 *  the endpoint no longer served that (its container was switched). Earlier
 *  answers keep the name of the model that wrote them. */
function ModelSwitchMarker({ from, to }: { from: string; to?: string }) {
  const { t } = useTranslation();
  return <TurnMarker>{t('messages.modelFollowed', { from, to: to ?? '?' })}</TurnMarker>;
}

/** Above a turn when auto-compaction ran before it: older messages were
 *  summarized to keep the chat in-context. */
function CompactionMarker() {
  const { t } = useTranslation();
  return <TurnMarker>{t('messages.compacted')}</TurnMarker>;
}

/** What went wrong, in the place the answer would have had: a red mark and the
 *  words in plain text, no box. */
function ErrorNotice({ text }: { text: string }) {
  return (
    <div data-seg="prose" role="alert" className="flex items-start gap-2 text-sm">
      <NoticeMark className="mt-0.5 text-destructive" />
      <span className="selectable min-w-0 break-words whitespace-pre-wrap text-foreground">{text}</span>
    </div>
  );
}

/** A hexagon with an exclamation mark. */
function NoticeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('size-4 shrink-0', className)} fill="none" stroke="currentColor" strokeLinejoin="round" strokeLinecap="round">
      <path d="M8 1.75 13.4 4.9v6.2L8 14.25 2.6 11.1V4.9z" />
      <path d="M8 5v3.5" />
      <circle cx="8" cy="10.75" r="0.65" fill="currentColor" stroke="none" />
    </svg>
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
    <div data-seg="prose" className="flex items-center gap-2 text-sm" role="status" data-stop-reason={reason}>
      <NoticeMark className={reason === 'model_error' ? 'text-destructive' : 'text-warning'} />
      <span className="min-w-0 text-foreground">{t(`messages.stopped.${reason}`)}</span>
      {showAction && (
        <Button size="sm" variant="outline" className="ms-1" disabled={streaming} onClick={() => void send(t('messages.stopped.continuePrompt'))}>
          {t(CONTINUABLE.has(reason) ? 'messages.stopped.continue' : 'messages.stopped.retry')}
        </Button>
      )}
    </div>
  );
}

/** "Model · 12s · 42.0 tok/s" */
function TurnMeta({ turn, durationMs }: { turn: UiMessage[]; durationMs: number | null }) {
  const { i18n } = useTranslation();
  const metrics = [...turn].reverse().find((m) => m.metrics)?.metrics;
  const speed = metrics?.tokens_per_second;
  const parts = [
    metrics?.model?.split('/').pop(),
    durationMs != null ? formatDurationMs(durationMs) : null,
    speed ? `${speed.toLocaleString(i18n.language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} tok/s` : null,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return <span className="min-w-0 truncate ps-1 text-xs text-faint tabular-nums">{parts.join(' · ')}</span>;
}

function AssistantTurn({ turn, containsLast, outputs, sessionId }: { turn: UiMessage[]; containsLast: boolean; outputs: SessionFile[]; sessionId: string | null }) {
  const { t } = useTranslation();
  const showThinking = usePrefs((s) => s.visibility.showThinking);
  const showMetrics = usePrefs((s) => s.visibility.messageMetrics);
  const turnStartedAt = useChat((s) => s.turnStartedAt);

  const streaming = turn.some((m) => m.streaming);
  // What the agent handed over this turn (present_files), as session files.
  const presented = presentedOutputs(turn, outputs);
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
      <div className="turn-flow">
        {switchMarker}
        {compacted && <CompactionMarker />}
        {/* The plan is not in here: while the turn runs it stands over the
            composer, where it stays in view (PlanPill). */}
        <TurnBody turn={turn} showThinking={showThinking} />
        <Working
          startedAt={turnStartedAt ?? undefined}
          tokens={tokens}
          turn={turn}
          thinking={hasThinking}
          thinkingLive={thinkingLive}
          thinkingSince={thinkingSince.current}
        />
      </div>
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
    hasFoldedCommentary || turn.some((m) => !!m.thinking?.trim() || (m.tools?.length ?? 0) > 0);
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
  const stopped = turn.some((m) => m.stopped);
  return (
    <div className="turn-flow">
      {switchMarker}
      {compacted && <CompactionMarker />}
      {hasActivity && (
        <ActivityFold turn={turn} showThinking={showThinking} durationMs={durationMs} shownOutside={shownOutside} />
      )}
      {/* The turn's plan, settled: every step where the work left it. */}
      {planMsg && <PlanRow msg={planMsg} />}
      {/* Above the answer, not below it: that is where the stream put them, and
          a turn must not visibly rearrange itself the moment it settles. */}
      {widgets.map((widget, i) => (
        <div key={`w-${i}`} data-seg="block">
          <WidgetView widget={widget} settled />
        </div>
      ))}
      {/* The answer itself stays outside the fold: the round that holds it,
          when the turn ended on a short closing line, and then that line. */}
      {body && (
        <div data-seg="prose" data-answer-body>
          <Markdown text={body.content} />
        </div>
      )}
      {terminal && (terminal.error ? (
        <ErrorNotice text={terminal.content} />
      ) : (
        <div data-seg="prose">
          <Markdown text={terminal.content} />
        </div>
      ))}
      {/* Images produced inside a collapsed tool group, re-surfaced between the
          answer and the files. No subtitles: this is a recap. */}
      {createdImages.length > 0 && (
        <div data-seg="block">
          <ImageGallery images={createdImages} showLabels={false} />
        </div>
      )}
      {/* Shown on the last turn, where the session's output files are known. */}
      {sessionId && presented.length > 0 && (
        <OutputCards sessionId={sessionId} files={presented} />
      )}
      {stopReason && <StopNotice reason={stopReason} actionable={containsLast} />}
      {stopped && !stopReason && <p data-seg="prose" className="text-xs text-faint">{t('messages.interrupted')}</p>}
      {/* One row under the answer, where the animation stood: copy, what the
          answer rests on, and for the pointer the rest. */}
      <TurnSources
        id={turn[0].id}
        sources={sources}
        web={webCited}
        data={dataSources}
        lead={copyText && <CopyAction text={copyText} />}
      >
        {copyText && (
          <span className="flex min-w-0 items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
            <TurnActions anchor={[...turn].reverse().find((m) => m.dbId)} />
            {showMetrics && <TurnMeta turn={turn} durationMs={durationMs} />}
            {showMetrics && <MessageTime ts={last.createdAt} />}
          </span>
        )}
        {containsLast && <TasksChip />}
      </TurnSources>
    </div>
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

/** Back to the end, over the composer: a small square with an arrow, there once
 *  the reader is more than a screen up. When the chat waits for an answer it
 *  says so instead, and shows as soon as the end is out of sight. It stays in
 *  the page while hidden, so that it can leave as softly as it comes. */
function JumpToEnd({ shown, needsInput, onJump }: { shown: boolean; needsInput: boolean; onJump: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-8 z-30 flex justify-center">
      <button
        type="button"
        inert={!shown}
        onClick={onJump}
        aria-label={needsInput ? t('messages.inputNeeded') : t('messages.scrollToBottom')}
        title={needsInput ? t('messages.inputNeededHint') : t('messages.scrollToBottom')}
        className={cn('jump-to-end pointer-coarse:h-11', shown && 'is-shown', needsInput ? 'gap-2 px-3' : 'w-8 pointer-coarse:w-11')}
      >
        {needsInput ? (
          <>
            <span aria-hidden className="size-[7px] rounded-full bg-warning" />
            {t('messages.inputNeeded')}
          </>
        ) : (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="square" aria-hidden="true" className="size-4">
            <path d="M12.3333 8.66665L8 13L3.66667 8.66665M8 12.6667V2.83332" />
          </svg>
        )}
      </button>
    </div>
  );
}

export function Messages() {
  // The turn ended on a request for input. The scroll pill says so, since that
  // is the reason to go back down. A question card needs no such hint: it stands
  // in the composer's place, in sight from anywhere.
  const needsInput = useChat((s) => !selectPendingQuestion(s) && !!(s.sessionId && s.runtimes[s.sessionId]?.awaitingInput));
  const sessionId = useChat((s) => s.sessionId);
  const messages = useChat((s) => s.messages);
  // Off the end at all, and more than a screen away from it.
  const [offEnd, setOffEnd] = useState(false);
  const [farUp, setFarUp] = useState(false);
  const previewFullscreen = useUi((s) => s.previewFullscreen);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastClick = useRef(0);
  const lastSize = useRef('');
  const { outputs } = useSessionFiles(sessionId);

  const syncScrollState = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const hasOverflow = el.scrollHeight > el.clientHeight + 1;
    const atBottom = !hasOverflow || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    // Only the reader lets go of the end. A scroll event that comes with a
    // change of size is the browser's own, from a column that got narrower or an
    // answer that got longer.
    const size = `${el.scrollHeight}/${el.clientHeight}`;
    if (atBottom) pinned.current = true;
    else if (size === lastSize.current || Date.now() - lastClick.current < 1000) pinned.current = false;
    lastSize.current = size;
    setOffEnd(hasOverflow && !pinned.current);
    setFarUp(!pinned.current && el.scrollHeight - el.scrollTop - el.clientHeight > Math.max(400, el.clientHeight));
  }, []);

  // Stick to the bottom while streaming unless the user scrolled up. Sending a
  // message goes back down from wherever that was.
  const lastSent = useRef<string | undefined>(undefined);
  useEffect(() => {
    const el = scroller.current;
    const sent = [...messages].reverse().find((m) => m.role === 'user')?.id;
    if (sent !== lastSent.current) pinned.current = true;
    lastSent.current = sent;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
    syncScrollState();
  }, [messages, syncScrollState]);

  // Content can become shorter without producing a scroll event (for example,
  // when an activity fold closes). Keep the pill in sync with layout changes.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      // Something grew by itself (a picture arrived, a question took the
      // composer's place): who was at the end stays there. A row the reader has
      // just opened holds its place instead.
      if (pinned.current && Date.now() - lastClick.current > 1000) el.scrollTop = el.scrollHeight;
      syncScrollState();
    });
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
    setOffEnd(false);
    setFarUp(false);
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
  const lastUser = blocks.map((b) => b.kind).lastIndexOf('user');

  return (
   <div className="relative flex min-h-0 flex-1 flex-col">
    <div ref={scroller} onScroll={onScroll} onClickCapture={() => { lastClick.current = Date.now(); }} className="scroll-view flex-1" role="log" aria-live="polite">
      <div
        className="mx-auto flex w-full max-w-[calc(744px-2*var(--lane))] flex-col px-[calc(1.5rem-var(--lane))] pt-3 pb-8 @max-lg/chat:px-[calc(1rem-var(--lane))]"
        // The chapter dashes need room beside the text. Whatever margin centering
        // already leaves counts towards it, so this only bites in a narrow column.
        style={
          messages.some((m) => m.chapter && m.dbId)
            ? { paddingInlineStart: 'calc(max(1.5rem, 3rem - max(0px, (100cqw - 744px) / 2)) - var(--lane))' }
            : undefined
        }
      >
        {blocks.map((block, index) =>
          block.kind === 'user' ? (
            // An answer to a question card reads as part of the assistant's flow
            // (full width, left), not as a user bubble.
            <div
              key={block.msg.id}
              className={cn(
                'group relative flex w-full flex-col',
                block.msg.askAnswers ? 'items-start' : 'ms-auto max-w-[min(82%,570px)] items-end',
                index > 0 && 'mt-8',
              )}
            >
              {/* Attachments sit above the text, the way they were staged
                  in the composer. */}
              <AttachmentList msg={block.msg} />
              {block.msg.askAnswers ? (
                <AskAnswers answers={block.msg.askAnswers} />
              ) : (
                block.msg.content && (
                  <div className="selectable max-w-full rounded-xl bg-bubble px-3 py-2 text-base leading-[1.3125rem] break-words whitespace-pre-wrap">
                    <CollapsibleText>{block.msg.content}</CollapsibleText>
                  </div>
                )
              )}
              <ArtifactSelectionChip msg={block.msg} />
              {/* In the gap to the next block, which is there anyway: nothing
                  moves when the pointer brings it up. */}
              <div className="absolute end-0 top-full flex h-7 items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                <UserActions msg={block.msg} newest={index === lastUser} />
                <MessageTime ts={block.msg.createdAt} />
              </div>
            </div>
          ) : (
            <div
              key={block.turn[0].id}
              data-chapter={block.turn.find((m) => m.chapter)?.dbId}
              className={cn('group w-full scroll-mt-3', index > 0 && 'mt-8')}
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
    {/* The words dissolve into the head and the composer instead of being cut
        off there. Clear of the scrollbar's lane. */}
    <div aria-hidden className="pointer-events-none absolute start-0 end-3 top-0 h-4 bg-linear-to-b from-background to-transparent" />
    <div aria-hidden className="chat-foot-fade pointer-events-none absolute start-0 end-3 bottom-0 h-5" />
    {!previewFullscreen && <ChapterRail messages={messages} scroller={scroller} />}
    {/* Hidden while the preview covers the chat: the panel sits over this
        column, and the pill must not float out from under it. */}
    {!previewFullscreen && <JumpToEnd shown={needsInput ? offEnd : farUp} needsInput={needsInput} onJump={scrollToBottom} />}
   </div>
  );
}
