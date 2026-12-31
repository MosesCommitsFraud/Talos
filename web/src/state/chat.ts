import { create } from 'zustand';
import { changeGoal, clearGoal, compactSession, createGoal, createSession, deleteMessages, fetchActiveRuns, fetchArtifacts, fetchGoal, fetchSession, forkSession, queueChatMessage, removeChapter, resumeChat, setChapter, setSessionProject, setSessionSection, stopChatRun, streamChat, unqueueChatMessage, type Goal } from '@/api/client';
import type { Artifact, ArtifactSelection, Attachment, ChatEvent, Citation, Metrics, RagSource, ToolCall, UiDraft, SessionDetail } from '@/api/types';
import { documentFileName, isPreviewable, samePath } from '@/lib/files';
import { timestampMs } from '@/lib/utils';
import { queryClient } from '@/lib/queryClient';
import i18n from '@/i18n';
import { toastAction } from '@/components/ui/toast';
import { StreamSmoother } from '@/lib/streamSmoother';
import { usePrefs } from './prefs';
import { switchDockLayout, useUi } from './ui';

export interface UiMessage {
  id: string;
  /** Backend row id (metadata._db_id / message_saved) — needed for edit/delete. */
  dbId?: string;
  role: 'user' | 'assistant';
  content: string;
  /** Typed during a running turn and taken in by it at a round boundary. */
  queuedMidTurn?: boolean;
  /** Wall-clock (ms) the message was created — drives the relative timestamp
   *  shown under the bubble. Stamped live on send; cold-loaded turns read it
   *  from the backend's metadata.timestamp. */
  createdAt?: number;
  thinking?: string;
  tools?: ToolCall[];
  attachments?: Attachment[];
  artifactSelection?: ArtifactSelection;
  metrics?: Metrics;
  /** RAG knowledge-base chunks cited for this answer. */
  sources?: RagSource[];
  /** Numbered sources behind the answer's inline "[n]" markers. */
  citations?: Citation[];
  streaming?: boolean;
  error?: boolean;
  /** The user stopped this turn before it was done. */
  stopped?: boolean;
  /** Wall-clock the whole turn took, stamped on the terminal assistant bubble
   *  when streaming ends. Drives the settled "Worked for Xs" fold (t3code style);
   *  turns loaded cold from history fall back to summed metrics.response_time. */
  turnElapsedMs?: number;
  /** An `ask_user` tool call ended the turn with 1-4 questions — rendered as
   *  an interactive card docked above the composer. */
  pendingQuestion?: { questions: AskQuestion[] };
  /** This user message answered an `ask_user` card — rendered as the
   *  question/answer summary instead of a plain bubble. */
  askAnswers?: AskAnswer[];
  /** The user marked this message as a chapter of the chat. The title is null
   *  while the utility model is still writing it. */
  chapter?: { title: string | null };
  /** Latest `update_plan` checklist (markdown) emitted during this turn. */
  plan?: string;
  /** Set once the user answers a pendingQuestion, so the card goes inert (a
   *  new turn has started from it). */
  answered?: boolean;
  /** Auto-compaction ran before this turn — earlier messages were summarized
   *  to fit the context window. Renders a marker above the bubble. */
  compacted?: { contextLength?: number };
  /** Interactive answers this round is writing (render_ui), in order. Drawn at
   *  their place in the stream; the matching tool call links back via
   *  `uiDraftId` once it has run. */
  uiDrafts?: UiDraft[];
}

/** One question of an `ask_user` card. Free-text when `options` is empty,
 *  else single- or multiple-choice (both with an "Other" free-text row). */
export interface AskQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multi: boolean;
}

export interface AskAnswer {
  question: string;
  /** Empty when the user skipped the question. */
  answer: string;
}

/** Normalise an `ask_user` payload (live SSE frame or persisted tool event).
 *  Accepts both the `questions` list and the older single-question shape. */
export function asAskQuestions(raw: unknown): AskQuestion[] {
  if (!raw || typeof raw !== 'object') return [];
  const r = raw as Record<string, unknown>;
  const list = Array.isArray(r.questions) && r.questions.length ? r.questions : [r];
  const out: AskQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) continue;
    const options = (Array.isArray(q.options) ? q.options : [])
      .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && typeof (o as { label?: unknown }).label === 'string')
      .map((o) => ({ label: String(o.label), description: typeof o.description === 'string' && o.description ? o.description : undefined }));
    out.push({ question, header: typeof q.header === 'string' && q.header ? q.header : undefined, options, multi: !!q.multi });
  }
  return out;
}

function askAnswersFromMetadata(metadata: Record<string, unknown> | undefined): AskAnswer[] | undefined {
  const raw = metadata?.ask_answers;
  if (!Array.isArray(raw)) return undefined;
  const pairs = raw
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && typeof (p as { question?: unknown }).question === 'string')
    .map((p) => ({ question: String(p.question), answer: typeof p.answer === 'string' ? p.answer : '' }));
  return pairs.length ? pairs : undefined;
}

/** The backend also writes the asked questions into the turn's text, so the
 *  model sees them on replay. The card shows them now, so drop that trailing
 *  copy from what the bubble displays. */
function withoutAskedText(content: string, questions: AskQuestion[]): string {
  const tail = questions.map((q) => q.question).join('\n\n');
  const body = content.trimEnd();
  return tail && body.endsWith(tail) ? body.slice(0, -tail.length).trimEnd() : content;
}

/** The question card a persisted turn ended on, from its ask_user tool event. */
function pendingQuestionFromMetadata(metadata: Record<string, unknown> | undefined): UiMessage['pendingQuestion'] {
  const raw = metadata?.tool_events;
  if (!Array.isArray(raw)) return undefined;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const ev = raw[i] as Record<string, unknown> | null;
    if (ev && typeof ev === 'object' && ev.ask_user) {
      const questions = asAskQuestions(ev.ask_user);
      if (questions.length) return { questions };
    }
  }
  return undefined;
}

/** The last `update_plan` checklist of a persisted turn, from its tool events. */
function planFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  const raw = metadata?.tool_events;
  if (!Array.isArray(raw)) return undefined;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const ev = raw[i] as Record<string, unknown> | null;
    const plan = (ev?.plan_update as { plan?: unknown } | undefined)?.plan;
    if (typeof plan === 'string' && plan.trim()) return plan;
  }
  return undefined;
}

/** Live runtime for one session, kept in the store keyed by session id so it
 *  survives switching chats. A turn that is mid-flight keeps streaming into its
 *  own runtime even while a different session (or a fresh draft) is on screen —
 *  the top-level mirror fields below only ever reflect the *active* session. */
interface SessionRuntime {
  messages: UiMessage[];
  streaming: boolean;
  turnStartedAt: number | null;
  abort: AbortController | null;
  /** True between an `ask_user` turn ending and the user's answer — drives the
   *  sidebar "Needs you" status and suppresses the "Done" badge. */
  awaitingInput: boolean;
  goal: GoalRun | null;
  /** Messages typed during a turn, oldest first, until the turn takes them in
   *  or they get a turn of their own. */
  queued: QueuedMessage[];
}

export interface QueuedMessage {
  id: string;
  text: string;
  attachments: Attachment[];
  artifactSelection?: ArtifactSelection;
}

/** A stop in flight per session: resolves once the server has saved the
 *  interrupted turn, so what is sent next finds it in the history. */
const stopsInFlight = new Map<string, Promise<void>>();

/** A chat's goal as the page shows it. The record is the server's
 *  (src/goals.py), and so are the rounds: the server starts each next one
 *  itself (src/goal_driver.py), whether or not a page is open. */
export interface GoalRun {
  objective: string;
  /** running: the server is continuing it. paused also covers a goal the
   *  server has as running but is not continuing (after a restart), which
   *  waits until the user resumes it. */
  status: 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  /** Rounds started so far. */
  iteration: number;
  /** 0 = no limit. */
  maxRounds: number;
  /** Why it is blocked, in the server's words. */
  reason?: string;
}

/** `continued`: whether rounds keep coming. The server says so (`armed`);
 *  the page only assumes it for the moment between asking for a round and the
 *  server's first word about it. */
function goalFromServer(goal: Goal, continued: boolean = !!goal.armed): GoalRun {
  const status: GoalRun['status'] =
    goal.status === 'complete' ? 'completed'
      : goal.status === 'blocked' ? 'blocked'
        : goal.status === 'active' && continued ? 'running'
          : 'paused';
  return { objective: goal.objective, status, iteration: goal.round, maxRounds: goal.max_rounds, reason: goal.reason || undefined };
}

/** What a goal round looks like in the transcript. The message the model gets
 *  is written by the server (`<goal_round>…`); the user sees this instead, live
 *  and after a reload. */
function goalRoundLabel(objective: string, round: number): string {
  return i18n.t('composer.goal.roundLabel', { round, objective });
}

const emptyRuntime = (): SessionRuntime => ({ messages: [], streaming: false, turnStartedAt: null, abort: null, awaitingInput: false, goal: null, queued: [] });

interface ChatState {
  /** Per-session live state. Outlives chat switches so background turns keep
   *  accumulating thinking/tool/delta events into the right session. */
  runtimes: Record<string, SessionRuntime>;

  /** Sessions whose last turn finished while the user was looking elsewhere and
   *  that haven't been opened since — surfaced as "Done" in the sidebar. Cleared
   *  when the chat is opened. */
  completed: Record<string, true>;

  sessionId: string | null;
  // ── Mirror of runtimes[sessionId] for the active session ──────────────────
  // These exist so every view selector (s.messages, s.streaming, …) keeps
  // working unchanged; they are recomputed on every runtime write.
  messages: UiMessage[];
  streaming: boolean;
  /** ms epoch when the current turn began (set on send, cleared when it ends).
   *  Drives the "Working for Xs" timer so it counts from send through every
   *  agent round, t3code-style, instead of resetting per assistant bubble. */
  turnStartedAt: number | null;
  goal: GoalRun | null;
  /** Chats opened that are someone else's, in a shared project: readable only.
   *  By chat id. A chat runs as its owner, and only they write in it. */
  readOnlyChats: Record<string, { name: string; owner: string | null; projectId: string | null }>;
  /** Model used when the next send has to create a session first. */
  pendingModel: { endpointId: string; model: string } | null;

  setPendingModel: (m: ChatState['pendingModel']) => void;
  newChat: () => void;
  /** A fresh draft that lands in this section (and project) once it is sent. */
  newChatIn: (placement: DraftPlacement) => void;
  /** The draft stays a draft but no longer goes anywhere in particular. */
  clearDraftPlacement: () => void;
  /** The project a fresh draft will land in. */
  draftProject: string | null;
  openSession: (id: string) => Promise<void>;
  send: (text: string, opts?: { attachments?: Attachment[]; artifactSelection?: ArtifactSelection; askAnswers?: AskAnswer[]; onSessionCreated?: (id: string) => void; goalIteration?: boolean; goalObjective?: string; targetSessionId?: string; resume?: boolean; resumeElapsedMs?: number | null }) => Promise<void>;
  /** Reattach to a turn that is still running server-side for `id` (after a
   *  page reload). Loads the session's history first when we have none.
   *  `elapsedMs` (how long the turn has already run) backdates the working
   *  timer so it continues instead of restarting at 0. */
  attachRun: (id: string, elapsedMs?: number | null) => Promise<void>;
  /** Reopen the chat that was on screen before the last reload. No-op when a
   *  session is already active or the remembered chat no longer exists. */
  restoreLastSession: () => Promise<void>;
  /** Page-load bootstrap: reattach to every run still in flight so a refresh
   *  mid-turn keeps streaming instead of silently dropping the turn. */
  hydrateActiveRuns: () => Promise<void>;
  stop: () => void;
  /** Queue a message typed during a turn. `later` keeps it for after this turn;
   *  otherwise the turn takes it in at its next round boundary. */
  enqueue: (text: string, opts?: { attachments?: Attachment[]; artifactSelection?: ArtifactSelection; later?: boolean }) => void;
  /** Interrupt the turn and send this queued message right away. */
  sendQueuedNow: (id: string) => void;
  removeQueued: (id: string) => void;
  startGoal: (objective: string) => Promise<void>;
  pauseGoal: () => void;
  resumeGoal: (sessionId?: string) => Promise<void>;
  continueGoal: (sessionId: string) => Promise<void>;
  followGoal: (sessionId: string) => Promise<void>;
  cancelGoal: () => void;
  compact: () => Promise<void>;
  /** A message on its way back into the composer, for the composer to pick up. */
  composerPrefill: ComposerPrefill | null;
  /** Go back to a user message: it and everything after it leave the chat, and it
   *  returns to the composer to be changed and sent again. */
  rewindTo: (msgId: string) => void;
  /** A new chat from this message on. Forking at a user message stops ahead of it
   *  and puts it in the new chat's composer, since it has no answer there yet. */
  forkFrom: (msgId: string) => Promise<{ files_forked: boolean } | undefined>;
  pinChapter: (msgId: string, lang: string) => Promise<void>;
  unpinChapter: (msgId: string) => Promise<void>;
  /** Drop a generated image (by its URL) from every loaded chat — it was
   *  deleted on the Artifacts page. A reload gets the same from the server. */
  forgetImage: (url: string) => void;
}

/** True iff a turn is currently streaming for `id`. Used by the sidebar to
 *  render a running indicator on chats other than the one on screen. */
export const selectIsStreaming = (id: string | null | undefined) => (s: ChatState) =>
  !!id && !!s.runtimes[id]?.streaming;

/** The active session's unanswered `ask_user` question, or null — rendered as a
 *  card docked above the composer rather than inline in the transcript. */
export const selectPendingQuestion = (s: ChatState): UiMessage | null => {
  for (let i = s.messages.length - 1; i >= 0; i -= 1) {
    const m = s.messages[i];
    // A later user message answered (or moved past) any earlier question —
    // that's also how a reopened chat knows its old cards are settled.
    if (m.role === 'user') return null;
    if (m.role === 'assistant' && m.pendingQuestion && !m.answered) return m;
  }
  return null;
};

/** Sidebar status for a chat row: 'working' while a turn streams, 'awaiting'
 *  when a turn ended on a question and needs the user, 'completed' once it
 *  finishes in the background until the chat is opened, else null. */
export interface DraftPlacement { section?: string | null; projectId?: string | null }

/** Keep track of whether a chat just loaded is someone else's. */
function noteReadOnly(detail: SessionDetail) {
  useChat.setState((s) => {
    const { [detail.id]: known, ...rest } = s.readOnlyChats;
    if (!detail.readOnly) return known ? { readOnlyChats: rest } : s;
    return {
      readOnlyChats: {
        ...rest,
        [detail.id]: { name: detail.name, owner: detail.owner, projectId: detail.projectId },
      },
    };
  });
}

/** Where the current draft goes once its first message creates the session. */
let draftPlacement: DraftPlacement | null = null;

export interface ComposerPrefill {
  text: string;
  attachments: Attachment[];
  artifactSelection?: ArtifactSelection;
}

const prefillFrom = (msg: UiMessage): ComposerPrefill => ({
  text: msg.content,
  attachments: msg.attachments ?? [],
  artifactSelection: msg.artifactSelection,
});

/** Rows a rewind took off the screen, per chat. They stay on the server until the
 *  next message is sent, so a rewind nobody follows up costs nothing: a reload
 *  brings the chat back whole. */
const pendingRewinds = new Map<string, string[]>();

export type ChatStatus = 'working' | 'awaiting' | 'completed' | null;
export const selectChatStatus = (id: string | null | undefined) => (s: ChatState): ChatStatus => {
  if (!id) return null;
  const rt = s.runtimes[id];
  if (rt?.streaming) return 'working';
  if (rt?.awaitingInput) return 'awaiting';
  return s.completed[id] ? 'completed' : null;
};

/** The most urgent status among a folder's chats, so a collapsed folder still
 *  shows that something inside it is running / waiting / just finished.
 *  Returns a primitive, so it's safe to pass a fresh id array every render. */
export const selectFolderStatus = (ids: string[]) => (s: ChatState): ChatStatus => {
  let best: ChatStatus = null;
  for (const id of ids) {
    const status = selectChatStatus(id)(s);
    if (status === 'working') return 'working';
    if (status === 'awaiting') best = 'awaiting';
    else if (status === 'completed' && best !== 'awaiting') best = 'completed';
  }
  return best;
};

let nextId = 0;
const uid = () => `m${Date.now()}-${nextId++}`;

/** The chat that was on screen, remembered across reloads so a refresh returns
 *  to the conversation (and to its running turn) instead of a blank draft. */
const LAST_SESSION_KEY = 'talos.lastSession';
const rememberLastSession = (id: string | null) => {
  try {
    if (id) localStorage.setItem(LAST_SESSION_KEY, id);
    else localStorage.removeItem(LAST_SESSION_KEY);
  } catch { /* storage disabled — restoring is a nicety, not a requirement */ }
};
/** Trailing assistant bubbles that were never persisted — the partial output of
 *  a stream connection that dropped mid-turn. The run kept going server-side and
 *  replays from the start on reconnect, so these get rebuilt. */
const dropUnsavedTail = (messages: UiMessage[]): UiMessage[] => {
  let end = messages.length;
  // A message delivered mid-turn is replayed with the turn, like its bubbles.
  while (end > 0 && !messages[end - 1].dbId && (messages[end - 1].role === 'assistant' || messages[end - 1].queuedMidTurn)) end -= 1;
  return end === messages.length ? messages : messages.slice(0, end);
};

export const lastSessionId = (): string | null => {
  try { return localStorage.getItem(LAST_SESSION_KEY); } catch { return null; }
};

function metricsFromMetadata(metadata: Record<string, unknown> | undefined): Metrics | undefined {
  if (!metadata) return undefined;
  const keys: Array<keyof Metrics> = [
    'model',
    'response_time',
    'tokens_per_second',
    'output_tokens',
    'input_tokens',
    'context_percent',
    'context_length',
    'context_tokens',
    'usage_source',
    'context_breakdown',
    'stop_reason',
    'model_followed_from',
  ];
  const metrics: Metrics = {};
  for (const key of keys) {
    const value = metadata[key];
    if (value != null) (metrics as Record<string, unknown>)[key] = value;
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function thinkingFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  const thinking = metadata?.thinking;
  return typeof thinking === 'string' && thinking.trim() ? thinking : undefined;
}

function ragSourcesFromMetadata(metadata: Record<string, unknown> | undefined): RagSource[] | undefined {
  const raw = metadata?.rag_sources;
  if (!Array.isArray(raw)) return undefined;
  const sources = raw
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => ({
      filename: String(item.filename ?? item.source ?? 'unknown'),
      snippet: typeof item.snippet === 'string' ? item.snippet : '',
      similarity: typeof item.similarity === 'number' ? item.similarity : 0,
      page:
        typeof item.page === 'number' || typeof item.page === 'string'
          ? item.page
          : typeof item._page === 'number' || typeof item._page === 'string'
            ? item._page
            : undefined,
      // Media fields must survive a cold load, or reopened chats lose their
      // image previews / video deeplinks that the live stream showed.
      modality: item.modality === 'image' || item.modality === 'video' ? (item.modality as 'image' | 'video') : undefined,
      image_url: typeof item.image_url === 'string' ? item.image_url : undefined,
      image_caption: typeof item.image_caption === 'string' ? item.image_caption : undefined,
      video_url: typeof item.video_url === 'string' ? item.video_url : undefined,
      deeplink: typeof item.deeplink === 'string' ? item.deeplink : undefined,
      start: typeof item.start === 'number' ? item.start : undefined,
      end: typeof item.end === 'number' ? item.end : undefined,
    }));
  return sources.length > 0 ? sources : undefined;
}

function citationsFromMetadata(metadata: Record<string, unknown> | undefined): Citation[] | undefined {
  const raw = metadata?.citations;
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter(
    (c): c is Citation => !!c && typeof c === 'object' && typeof (c as Citation).n === 'number',
  );
  return out.length > 0 ? out : undefined;
}

function attachmentsFromMetadata(metadata: Record<string, unknown> | undefined): Attachment[] | undefined {
  const raw = metadata?.attachments;
  if (!Array.isArray(raw)) return undefined;
  const attachments = raw
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map((item) => ({
      ...item,
      id: String(item.id ?? item.file_id ?? ''),
      name: item.name != null ? String(item.name) : item.original_name != null ? String(item.original_name) : undefined,
      mime: item.mime != null ? String(item.mime) : undefined,
      size: typeof item.size === 'number' ? item.size : undefined,
      sandbox_path: item.sandbox_path != null ? String(item.sandbox_path) : undefined,
    }))
    .filter((item) => item.id);
  return attachments.length > 0 ? attachments : undefined;
}

function artifactSelectionFromMetadata(metadata: Record<string, unknown> | undefined, sessionId: string): ArtifactSelection | undefined {
  const raw = metadata?.artifact_selection;
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const target = item.target;
  if (!target || typeof target !== 'object' || typeof item.path !== 'string') return undefined;
  return {
    sessionId,
    path: item.path,
    name: typeof item.name === 'string' ? item.name : item.path,
    mime: typeof item.mime === 'string' ? item.mime : undefined,
    version: typeof item.version === 'number' ? item.version : undefined,
    kind: typeof item.kind === 'string' ? item.kind : 'text',
    target: target as ArtifactSelection['target'],
    targets: Array.isArray(item.targets)
      ? item.targets.filter((entry): entry is ArtifactSelection['target'] => !!entry && typeof entry === 'object')
      : undefined,
  };
}

/** A persisted tool event keeps its 1-based agent `round` so cold-loaded turns
 *  can be split back into the per-round bubbles the live stream produced. */
type RoundedToolCall = ToolCall & { round?: number };

const asText = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : value == null ? undefined : String(value);

/** Coerce a tool result's `widget` into the envelope the registry dispatches on.
 *  Only the envelope is checked here — `data` stays `unknown` and is narrowed by
 *  whichever component claims the type, which is the only place that knows what
 *  the payload should look like. An envelope missing its `type` is dropped: the
 *  registry has nothing to look up, and a widget that renders nothing is the
 *  designed outcome anyway (the tool row still shows the text result). */
const asWidget = (value: unknown): ToolCall['widget'] => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.type !== 'string' || !raw.type) return undefined;
  return {
    type: raw.type,
    version: typeof raw.version === 'number' ? raw.version : 1,
    data: raw.data,
  };
};

/** Every field is coerced to the type the renderer expects — this is the ONE
 *  boundary where arbitrary JSON out of the database becomes a typed ToolCall.
 *  Spreading the raw row instead would let a field of the wrong shape reach a
 *  component that assumes otherwise, and a `diff` that isn't a string crashes
 *  the whole message list the moment its tool group renders (diff.split). Old
 *  rows predate current writers, so nothing here may be taken on trust. */
function asPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const paths = value.filter((v): v is string => typeof v === 'string' && !!v.trim());
  return paths.length ? paths : undefined;
}

function mapToolEvent(item: Record<string, unknown>): RoundedToolCall {
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : typeof item.exitCode === 'number' ? item.exitCode : undefined;
  return {
    tool: String(item.tool ?? 'tool'),
    command: asText(item.command),
    output: asText(item.output),
    exitCode,
    round: typeof item.round === 'number' ? item.round : undefined,
    status: exitCode == null || exitCode === 0 ? 'done' as const : 'error' as const,
    diff: typeof item.diff === 'string' ? item.diff : undefined,
    image_url: asText(item.image_url),
    image_prompt: asText(item.image_prompt),
    image_model: asText(item.image_model),
    image_size: asText(item.image_size),
    image_quality: asText(item.image_quality),
    image_note: asText(item.image_note),
    screenshot: asText(item.screenshot),
    // `toolImages` iterates this with for..of, which throws on a non-array.
    created_images: Array.isArray(item.created_images)
      ? (item.created_images as ToolCall['created_images'])
      : undefined,
    widget: asWidget(item.widget),
    presented_files: asPaths(item.presented_files),
  };
}

function toolCallsFromMetadata(metadata: Record<string, unknown> | undefined): RoundedToolCall[] | undefined {
  const raw = metadata?.tool_events;
  if (!Array.isArray(raw)) return undefined;
  const tools = raw
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
    .map(mapToolEvent);
  return tools.length > 0 ? tools : undefined;
}

const THINK_RE = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi;

/** Pull inline `<think>` blocks (persisted in round_texts) out of a round's text
 *  into a separate thinking string, matching how the live stream routes thinking
 *  deltas into their own field rather than the message body. */
function splitThinking(text: string): { thinking?: string; content: string } {
  const thinks: string[] = [];
  const content = text.replace(THINK_RE, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thinks.push(trimmed);
    return '';
  }).trim();
  return { thinking: thinks.join('\n\n') || undefined, content };
}

function displayUserContent(content: string): string {
  if (content.startsWith('<goal_round>')) {
    const round = /Round: (\d+)/.exec(content)?.[1] ?? '?';
    let objective = '';
    try { objective = JSON.parse(/Objective: (".*")/.exec(content)?.[1] ?? '""'); } catch { /* keep empty */ }
    return goalRoundLabel(objective, Number(round) || 0);
  }
  return content
    .split(/\n\s*\[Attachment file available to tools:/)[0]
    .split(/\n\s*\[Attached document:/)[0]
    .trimEnd();
}

/** A cold-loaded history message. The backend persists a whole multi-round
 *  agent turn as one assistant row, but keeps `round_texts` (cleaned text per
 *  round, with inline `<think>`) and tags each tool event with its `round`. We
 *  use those to rebuild the per-round bubbles the live stream produced, so a
 *  reopened chat folds the same way it did right after finishing — one thinking
 *  block + tool rows per round, the final round's text as the answer — instead
 *  of collapsing into a single bubble with all thinking and tools merged. */
export interface HistoryMessage {
  role: string;
  content: string;
  metadata?: Record<string, unknown>;
}

/** Exported for the ticket transcript viewer: an admin triaging a report must
 *  see the attached chat exactly as the reporter's own window rendered it, and
 *  the only way to guarantee that is to build the messages with this same
 *  function rather than a second, drifting copy of its rules. */
export function coldLoadMessage(m: HistoryMessage, sessionId: string): UiMessage[] {
  const createdAt = timestampMs(m.metadata?.timestamp as string | undefined) || undefined;
  if (m.role !== 'assistant') {
    return [{
      id: uid(),
      dbId: m.metadata?._db_id as string | undefined,
      role: 'user',
      createdAt,
      content: displayUserContent(m.content),
      attachments: attachmentsFromMetadata(m.metadata),
      artifactSelection: artifactSelectionFromMetadata(m.metadata, sessionId),
      askAnswers: askAnswersFromMetadata(m.metadata),
    }];
  }

  const dbId = m.metadata?._db_id as string | undefined;
  const chapter = m.metadata?.chapter as UiMessage['chapter'];
  const metrics = metricsFromMetadata(m.metadata);
  const sources = ragSourcesFromMetadata(m.metadata);
  const citations = citationsFromMetadata(m.metadata);
  const tools = toolCallsFromMetadata(m.metadata);
  const pendingQuestion = pendingQuestionFromMetadata(m.metadata);
  const plan = planFromMetadata(m.metadata);
  const roundTexts = m.metadata?.round_texts;
  // Messages this turn took in while it ran.
  const rawQueued = m.metadata?.queued_messages;
  const queuedMessages = (Array.isArray(rawQueued) ? rawQueued as Array<{ text?: unknown; round?: unknown }> : []).map((q) => ({
    round: q.round,
    message: { id: uid(), role: 'user' as const, content: String(q.text ?? ''), createdAt, queuedMidTurn: true },
  }));
  // Ahead of the round that first saw them, where they stood when it streamed.
  const queuedBefore = (round: number): UiMessage[] =>
    queuedMessages.filter((q) => q.round === round).map((q) => q.message);

  // Single-round / no-tool replies don't persist round_texts — keep the flat
  // one-bubble shape the live stream also produced for them. A stopped turn has
  // no rounds either, so what it took in stands ahead of its one bubble.
  if (!Array.isArray(roundTexts) || roundTexts.length <= 1) {
    return [...queuedMessages.map((q) => q.message), {
      id: uid(),
      dbId,
      role: 'assistant',
      chapter,
      createdAt,
      content: pendingQuestion ? withoutAskedText(m.content, pendingQuestion.questions) : m.content,
      thinking: thinkingFromMetadata(m.metadata),
      stopped: m.metadata?.stopped === true || undefined,
      metrics,
      tools,
      sources,
      citations,
      pendingQuestion,
      plan,
    }];
  }

  // Multi-round turn: one bubble per round, mirroring the live agent loop. Each
  // round carries its own thinking + interim text and the tools it ran; the
  // terminal fields (db id, metrics, RAG sources) land on the last bubble, which
  // AssistantTurn treats as the turn's answer.
  const rounds = roundTexts.map((rt) => splitThinking(String(rt ?? '')));
  const lastIdx = rounds.length - 1;
  return rounds.flatMap((round, i) => {
    const roundNum = i + 1;
    const roundTools = tools?.filter((t) => t.round === roundNum);
    const terminal = i === lastIdx;
    return [...queuedBefore(roundNum), {
      id: uid(),
      dbId: terminal ? dbId : undefined,
      chapter: terminal ? chapter : undefined,
      role: 'assistant' as const,
      createdAt,
      content: terminal && pendingQuestion ? withoutAskedText(round.content, pendingQuestion.questions) : round.content,
      thinking: round.thinking,
      tools: roundTools?.length ? roundTools : undefined,
      metrics: terminal ? metrics : undefined,
      sources: terminal ? sources : undefined,
      citations: terminal ? citations : undefined,
      pendingQuestion: terminal ? pendingQuestion : undefined,
      plan: terminal ? plan : undefined,
    }];
  });
}

/** Gives the user's messages the row ids the server stored them under, newest
 *  first. Only those: a turn with tools is several bubbles here and one row
 *  there, so the two lists do not line up as a whole. */
export function withUserIds(messages: UiMessage[], ids: Array<string | undefined>): UiMessage[] {
  let at = ids.length;
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0 && at > 0; i -= 1) {
    if (out[i].role !== 'user' || out[i].queuedMidTurn) continue;
    at -= 1;
    const dbId = ids[at];
    if (dbId && dbId !== out[i].dbId) out[i] = { ...out[i], dbId };
  }
  return out;
}

declare global {
  interface Window { __talosChat?: typeof useChat }
}

export const useChat = create<ChatState>((set, get) => {
  /** Write into one session's runtime, keyed by id rather than "the active
   *  session", and mirror to the top-level fields when that session is the one
   *  on screen. This is the single mutation path so a background turn and the
   *  visible view never fight over the same `messages` array. */
  const writeRuntime = (id: string, updater: (rt: SessionRuntime) => Partial<SessionRuntime>) => {
    set((s) => {
      const prev = s.runtimes[id] ?? emptyRuntime();
      const next: SessionRuntime = { ...prev, ...updater(prev) };
      const runtimes = { ...s.runtimes, [id]: next };
      return s.sessionId === id
        ? { runtimes, messages: next.messages, streaming: next.streaming, turnStartedAt: next.turnStartedAt, goal: next.goal }
        : { runtimes };
    });
  };

  /** Show the goal of a chat that was just loaded from the server. Shown, not
   *  continued: opening a chat is looking at it, and the user resumes the goal
   *  when they want it to go on. */
  const loadGoal = (id: string) => {
    void fetchGoal(id)
      .then((g) => {
        if (!g || get().runtimes[id]?.goal) return;
        writeRuntime(id, () => ({ goal: goalFromServer(g) }));
        // The server is between two rounds of it: be there when the next starts.
        if (g.armed && !get().runtimes[id]?.streaming) void get().followGoal(id);
      })
      .catch(() => { /* no goal chip then */ });
  };

  /** Point the view at a session and mirror its runtime (or a blank draft for
   *  the null/new-chat case). Never tears down a runtime, so the previous
   *  session keeps streaming in the background. */
  const activate = (id: string | null) => {
    const rt = (id && get().runtimes[id]) || emptyRuntime();
    const previous = get().sessionId;
    // A draft that turns into a chat with its first message (send seeds an
    // empty runtime just before this) keeps the dock it was written beside.
    const adopted = previous === null && !!id && !!get().runtimes[id] && rt.messages.length === 0;
    rememberLastSession(id);
    set((s) => {
      // Opening a chat clears its "Done" badge.
      const completed = id && s.completed[id] ? { ...s.completed } : s.completed;
      if (id && completed !== s.completed) delete completed[id];
      return { sessionId: id, messages: rt.messages, streaming: rt.streaming, turnStartedAt: rt.turnStartedAt, goal: rt.goal, completed };
    });
    const artifactSelection = useUi.getState().artifactSelection;
    if (artifactSelection && artifactSelection.sessionId !== id) {
      useUi.getState().setArtifactSelection(null);
    }
    // Every chat has its own dock: the one being left is filed away as it
    // stands, and the one being opened comes back the way it was left (or
    // empty, the first time). This replaces closing a foreign preview here.
    if (previous !== id) switchDockLayout(previous, id, adopted);
  };

  return {
  runtimes: {},
  completed: {},
  composerPrefill: null,
  sessionId: null,
  messages: [],
  streaming: false,
  turnStartedAt: null,
  goal: null,
  readOnlyChats: {},
  draftProject: null,
  pendingModel: null,

  setPendingModel: (pendingModel) => set({ pendingModel }),

  newChat: () => {
    // Switch to a fresh draft without aborting any in-flight turn — that turn
    // keeps streaming into its own runtime and can be returned to.
    draftPlacement = null;
    set({ draftProject: null });
    activate(null);
  },

  newChatIn: (placement) => {
    draftPlacement = placement;
    set({ draftProject: placement.projectId ?? null });
    activate(null);
  },

  clearDraftPlacement: () => { draftPlacement = null; set({ draftProject: null }); },

  openSession: async (id) => {
    // Opening a chat means going to the chat. A workspace that was on screen
    // (Artifacts, Projects, Customize, RAG…) covers the whole column, so
    // without this the click would look like it did nothing. Deep links on
    // load are unaffected: restoreLastSession activates directly.
    useUi.getState().setView('chat');
    // Instant switch to whatever we already have in memory (no blank flash).
    activate(id);
    // A runtime we built this page session — whether mid-stream or finished —
    // is authoritative and richer than a refetch (it holds the live-streamed
    // thinking/tool detail). Only cold-load from the server when we have none;
    // a full reload (runtimes empty) is what re-syncs from the backend.
    // Someone else's chat is the exception: nothing here keeps it current.
    if (get().runtimes[id] && !get().readOnlyChats[id]) return;

    const detail = await fetchSession(id);
    // A later click may have switched sessions while we were fetching.
    if (get().sessionId !== id) return;
    // Guard against a turn that started streaming into this id meanwhile.
    if (get().runtimes[id]?.streaming) return;
    noteReadOnly(detail);

    const messages = (detail.history ?? [])
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .flatMap((m) => coldLoadMessage(m as HistoryMessage, id));
    writeRuntime(id, () => ({ ...emptyRuntime(), messages }));
    loadGoal(id);
  },

  attachRun: async (id, elapsedMs) => {
    if (get().runtimes[id]?.streaming) return;
    // A freshly loaded page has no runtime for this chat: pull the history the
    // running turn is appending to first, so everything before the answer is on
    // screen while the replayed deltas stream into a new assistant bubble.
    if (!get().runtimes[id]) {
      try {
        const detail = await fetchSession(id);
        const rt = get().runtimes[id];
        if (rt?.streaming) return; // a real send claimed this session meanwhile
        if (!rt) {
          const messages = (detail.history ?? [])
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .flatMap((m) => coldLoadMessage(m as HistoryMessage, id));
          writeRuntime(id, () => ({ ...emptyRuntime(), messages }));
          loadGoal(id);
        }
      } catch {
        return; // session gone or not ours — nothing to reattach to
      }
    }
    const before = get().runtimes[id]?.messages.length ?? 0;
    await get().send('', { targetSessionId: id, resume: true, resumeElapsedMs: elapsedMs });
    // Nothing replayed: the run finished (or was evicted) between discovery and
    // reconnect. Pull the saved history so the finished answer is on screen.
    if ((get().runtimes[id]?.messages.length ?? 0) <= before && !get().runtimes[id]?.streaming) {
      try {
        const detail = await fetchSession(id);
        if (get().runtimes[id]?.streaming) return;
        const messages = (detail.history ?? [])
          .filter((m) => m.role === 'user' || m.role === 'assistant')
          .flatMap((m) => coldLoadMessage(m as HistoryMessage, id));
        if (messages.length) writeRuntime(id, () => ({ messages }));
      } catch { /* best-effort */ }
    }
  },

  restoreLastSession: async () => {
    const id = lastSessionId();
    // A draft that belongs somewhere (a project's page is open) stays that draft.
    if (!id || get().sessionId || draftPlacement) return;
    // Already have live state for it (a background run was reattached first) —
    // just point the view at it rather than clobbering it with cold history.
    if (get().runtimes[id]) { activate(id); return; }
    try {
      const detail = await fetchSession(id);
      if (get().sessionId || get().runtimes[id] || draftPlacement) return;
      noteReadOnly(detail);
      const messages = (detail.history ?? [])
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .flatMap((m) => coldLoadMessage(m as HistoryMessage, id));
      writeRuntime(id, () => ({ ...emptyRuntime(), messages }));
      activate(id);
      loadGoal(id);
    } catch {
      rememberLastSession(null); // deleted or no longer ours
    }
  },

  hydrateActiveRuns: async () => {
    const runs = await fetchActiveRuns();
    await Promise.all(
      runs.map((r) => get().attachRun(r.sessionId, r.elapsedMs).catch(() => { /* best-effort */ })),
    );
  },

  send: async (text, opts) => {
    const state = get();
    // Block re-entry only for the session we'd send into, not globally — a
    // different chat may legitimately be streaming.
    const requestedSessionId = opts?.targetSessionId ?? state.sessionId;
    const activeRt = requestedSessionId ? state.runtimes[requestedSessionId] : undefined;
    if (activeRt?.streaming) return;
    // A resume carries no new user text — it reattaches to a turn already
    // running on the server, so the empty-message guard doesn't apply.
    if (!opts?.resume && !text.trim() && !opts?.attachments?.length) return;

    let sessionId = requestedSessionId;
    if (!sessionId) {
      const pm = state.pendingModel;
      if (!pm) throw new Error('No model selected');
      const session = await createSession({ endpointId: pm.endpointId, model: pm.model });
      sessionId = session.id;
      const placement = draftPlacement;
      draftPlacement = null;
      if (placement) {
        // Before the chat shows up in the sidebar, so it never appears elsewhere first.
        await Promise.all([
          placement.section ? setSessionSection(session.id, placement.section) : undefined,
          placement.projectId ? setSessionProject(session.id, placement.projectId) : undefined,
        ]).catch((err) => console.error('Talos: placing new chat failed', err));
        // Sent from the project's page, which makes way for the chat.
        if (placement.projectId) useUi.getState().setView('chat');
      }
      // Seed an empty runtime and activate it before the user message lands.
      writeRuntime(sessionId, () => emptyRuntime());
      activate(sessionId);
      opts?.onSessionCreated?.(sessionId);
    }
    const sid = sessionId;

    // What a rewind took off the screen goes for good now that the chat moves on.
    const rewound = pendingRewinds.get(sid);
    if (rewound) {
      pendingRewinds.delete(sid);
      if (rewound.length) await deleteMessages(sid, rewound);
    }

    // A new goal is set on the server before its first round is asked for:
    // the round's message comes from that record.
    if (opts?.goalObjective) {
      const created = await createGoal(sid, opts.goalObjective);
      // Round 1 is the turn this very call sends.
      writeRuntime(sid, () => ({ goal: { ...goalFromServer(created, true), iteration: 1 } }));
    }

    const attachments = opts?.attachments ?? [];
    // Only a real selection travels with the message. Having the preview panel
    // open is not one: it silently attached whatever file happened to be on
    // screen to every turn, and the composer showed a selection chip for a
    // selection the user never made.
    const artifactSelection = opts?.artifactSelection;
    const askAnswers = opts?.askAnswers;
    const userMsg: UiMessage = { id: uid(), role: 'user', content: text, attachments, artifactSelection, askAnswers, createdAt: Date.now() };
    const aiMsg: UiMessage = { id: uid(), role: 'assistant', content: '', streaming: true, createdAt: Date.now() };
    const abort = new AbortController();
    // The connection ended without the run's end marker — the server-side run
    // carries on (a long silent stretch, e.g. waiting on subagents, can drop it).
    let dropped = false;
    // A new turn supersedes any open question/plan card: mark them answered so
    // they go inert, and clear the "needs you" flag.
    writeRuntime(sid, (rt) => ({
      messages: [
        // A resume replays the run's whole event log, so any assistant bubbles
        // left behind by the connection it replaces (never persisted, hence no
        // dbId) would be duplicated — drop them and let the replay rebuild.
        ...(opts?.resume ? dropUnsavedTail(rt.messages) : rt.messages).map((m) =>
          m.pendingQuestion ? { ...m, answered: true } : m,
        ),
        // On a resume the user message is already in the loaded history — only
        // the assistant bubble the replayed events stream into is new.
        ...(opts?.resume ? [] : [userMsg]),
        aiMsg,
      ],
      streaming: true,
      // A resume rejoins a turn that started before this page did — backdate the
      // start so the working timer picks up where it was instead of at 0.
      turnStartedAt: Date.now() - (opts?.resume ? Math.max(0, opts.resumeElapsedMs ?? 0) : 0),
      awaitingInput: false,
      abort,
    }));

    // The agent loop emits multiple assistant rounds per turn, delimited by
    // agent_step events. Each round gets its own message bubble (with its own
    // thinking block and tool rows), so this tracks the bubble currently
    // receiving deltas rather than closing over aiMsg.
    let aiId = aiMsg.id;
    const patchAi = (patch: Partial<UiMessage> | ((m: UiMessage) => Partial<UiMessage>)) => {
      writeRuntime(sid, (rt) => ({
        messages: rt.messages.map((m) =>
          m.id === aiId ? { ...m, ...(typeof patch === 'function' ? patch(m) : patch) } : m,
        ),
      }));
    };
    // Deltas arrive in clumps (a dense model emits a few tokens at a time); the
    // smoother releases them per frame so letters appear one after another.
    const smoother = new StreamSmoother((chunk, thinking) => {
      if (thinking) patchAi((m) => ({ thinking: (m.thinking ?? '') + chunk }));
      else patchAi((m) => ({ content: m.content + chunk }));
    });
    const startNewRound = () => {
      const current = get().runtimes[sid]?.messages.find((m) => m.id === aiId);
      // Nothing rendered yet — reuse the empty bubble instead of stacking one.
      if (current && !current.content && !current.thinking && !current.tools?.length) return;
      patchAi({ streaming: false });
      const next: UiMessage = { id: uid(), role: 'assistant', content: '', streaming: true, createdAt: Date.now() };
      aiId = next.id;
      writeRuntime(sid, (rt) => ({ messages: [...rt.messages, next] }));
    };
    const revealArtifacts = (preferredPaths: string[] = []) => {
      void queryClient.invalidateQueries({ queryKey: ['artifacts', sid] });
      if (get().sessionId !== sid) return;
      void queryClient.fetchQuery({
        queryKey: ['artifacts', sid],
        queryFn: () => fetchArtifacts(sid),
        staleTime: 0,
      }).then((artifacts: Artifact[]) => {
        if (get().sessionId !== sid) return;
        const normalized = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '');
        const preferred = preferredPaths
          .map((path) => artifacts.find((artifact) => (
            samePath(path, String(artifact.path ?? ''), String(artifact.name ?? ''))
          )))
          .find((artifact): artifact is Artifact => !!artifact);
        // Refresh the file on screen — but a panel the user closed stays closed.
        const currentPreview = useUi.getState().dock === 'preview' ? useUi.getState().preview : null;
        const currentArtifact = currentPreview?.sessionId === sid
          ? artifacts.find((artifact) => normalized(String(artifact.path ?? '')) === normalized(currentPreview.path))
          : undefined;
        const toPreview = preferred ?? currentArtifact;
        if (!toPreview) return;
        const path = String(toPreview.path ?? toPreview.name ?? '');
        const name = String(toPreview.name ?? path);
        const mime = typeof toPreview.mime === 'string' ? toPreview.mime : undefined;
        if (path && isPreviewable(name, mime)) {
          useUi.getState().openPreview({ sessionId: sid, path, name, mime, version: typeof toPreview.version === 'number' ? toPreview.version : undefined });
        }
      }).catch(() => { /* The header's file menu still lists it if the preview lookup fails. */ });
    };

    const prefs = usePrefs.getState();
    // An open document is still the turn's edit target — that is about which
    // file the agent writes to, not about what the user selected.
    const activePreview = useUi.getState().preview;
    const activeDocId = activePreview?.sessionId === sid && activePreview.path.startsWith('document:')
      ? activePreview.path.slice('document:'.length)
      : undefined;
    try {
      // The bubble is up already; the request waits for a stop still being
      // saved, or it would overtake the turn it interrupted.
      await stopsInFlight.get(sid);
      // Two transports, one event handler: a new turn POSTs and reads the
      // response stream, a resume subscribes to the detached server-side run
      // (which replays everything it has emitted so far, then goes live).
      const consume = (onEvent: (ev: ChatEvent) => void) =>
        opts?.resume
          ? resumeChat({ sessionId: sid, signal: abort.signal, onEvent })
          : streamChat({
              message: text,
              sessionId: sid,
              flags: {
                useRag: prefs.useRag,
                useDb: prefs.useDb,
                useWeb: prefs.useWeb,
                reasoning: prefs.reasoning,
                reasoningEffort: prefs.reasoningEffort,
                deepResearch: prefs.deepResearch,
                incognito: prefs.incognito,
                lang: prefs.lang,
                llmLanguage: prefs.llmLang,
                activeDocId,
                artifactSelection,
                askAnswers,
                attachments: attachments.map((file) => file.id),
                goalRound: !!opts?.goalIteration,
              },
              signal: abort.signal,
              onEvent,
            });
      // The document being written right now, pieced together from its updates.
      let docStreamText = '';
      const finished = await consume((ev) => {
          if ('delta' in ev && typeof ev.delta === 'string') {
            smoother.push(ev.delta, !!ev.thinking);
            return;
          }
          // Everything else either starts a new bubble, appends a row after the
          // text, or replaces the text outright — so the queued characters have
          // to be on screen first. Document/metric events don't touch the
          // message body and can stream past without interrupting the reveal.
          if (ev.type !== 'doc_stream_delta' && ev.type !== 'doc_stream_open' && ev.type !== 'metrics' && ev.type !== 'ui_stream_delta') {
            smoother.flush();
          }
          switch (ev.type) {
            case 'agent_step':
              startNewRound();
              break;
            case 'queued_message': {
              // The turn took it in: from here on it is part of the transcript,
              // ahead of the round that answers it. Replayed on a resume, hence
              // the check.
              const id = String(ev.id);
              startNewRound();
              writeRuntime(sid, (rt) => {
                const queued = rt.queued.filter((item) => item.id !== id);
                if (rt.messages.some((m) => m.id === id)) return { queued };
                const at = rt.messages.findIndex((m) => m.id === aiId);
                const message: UiMessage = { id, role: 'user', content: String(ev.text ?? ''), createdAt: Date.now(), queuedMidTurn: true };
                return { queued, messages: [...rt.messages.slice(0, at), message, ...rt.messages.slice(at)] };
              });
              break;
            }
            case 'tool_start':
              patchAi((m) => ({
                tools: [...(m.tools ?? []), { tool: String(ev.tool), command: ev.command as string | undefined, status: 'running' }],
              }));
              break;
            case 'tool_output':
              patchAi((m) => {
                // A finished render_ui takes over the oldest draft of this
                // round that no call has claimed yet; a failed one drops it,
                // so a broken attempt does not linger as a half-drawn preview.
                const last = (m.tools ?? []).at(-1);
                const isUi = last?.tool === 'render_ui' && last.status === 'running';
                const claimed = new Set((m.tools ?? []).map((t) => t.uiDraftId).filter(Boolean));
                const draft = isUi ? (m.uiDrafts ?? []).find((d) => !claimed.has(d.id)) : undefined;
                const failed = (ev.exit_code ?? 0) !== 0;
                return {
                ...(draft && failed ? { uiDrafts: (m.uiDrafts ?? []).filter((d) => d.id !== draft.id) } : {}),
                tools: (m.tools ?? []).map((t, i, arr) =>
                  i === arr.length - 1 && t.status === 'running'
                    ? {
                        ...(draft && !failed ? { uiDraftId: draft.id } : {}),
                        ...t,
                        output: ev.output as string | undefined,
                        exitCode: ev.exit_code as number | undefined,
                        status: (ev.exit_code ?? 0) === 0 ? 'done' : 'error',
                        image_url: ev.image_url as string | undefined,
                        image_prompt: ev.image_prompt as string | undefined,
                        image_model: ev.image_model as string | undefined,
                        image_size: ev.image_size as string | undefined,
                        image_quality: ev.image_quality as string | undefined,
                        image_note: ev.image_note as string | undefined,
                        screenshot: ev.screenshot as string | undefined,
                        // File edits ship a unified diff; ToolRow renders it as a
                        // before/after view rather than dumping the raw output.
                        // Checked, not cast: a non-string here crashes the render.
                        diff: typeof ev.diff === 'string' ? ev.diff : undefined,
                        created_images: Array.isArray(ev.created_images) ? ev.created_images as ToolCall['created_images'] : undefined,
                        widget: asWidget(ev.widget),
                        presented_files: asPaths(ev.presented_files),
                      }
                    : t,
                ),
                };
              });
              // Only what the agent handed over with present_files takes over
              // the panel; any other write just refreshes the list (and the
              // preview, when it is the file on screen).
              {
                const presented = asPaths(ev.presented_files);
                if (ev.artifacts_changed || presented) revealArtifacts(presented ?? []);
              }
              break;
            case 'ui_stream_open': {
              const id = typeof ev.id === 'string' ? ev.id : '';
              if (!id) break;
              patchAi((m) => (m.uiDrafts ?? []).some((d) => d.id === id)
                ? {}
                : { uiDrafts: [...(m.uiDrafts ?? []), { id, fields: {}, complete: [] }] });
              break;
            }
            case 'ui_stream_delta': {
              const id = typeof ev.id === 'string' ? ev.id : '';
              const field = typeof ev.field === 'string' ? ev.field : '';
              if (!id || !field) break;
              patchAi((m) => ({
                uiDrafts: (m.uiDrafts ?? []).map((d) => {
                  if (d.id !== id) return d;
                  const value = typeof ev.append === 'string'
                    ? String(d.fields[field] ?? '') + ev.append
                    : ev.value;
                  return {
                    ...d,
                    fields: { ...d.fields, [field]: value },
                    complete: ev.complete && !d.complete.includes(field) ? [...d.complete, field] : d.complete,
                  };
                }),
              }));
              break;
            }
            case 'doc_stream_open': {
              docStreamText = '';
              if (get().sessionId !== sid) break;
              const current = useUi.getState().preview;
              const title = typeof ev.title === 'string' ? ev.title : '';
              const language = typeof ev.language === 'string' ? ev.language : '';
              const keepCurrent = current?.sessionId === sid && current.path.startsWith('document:');
              useUi.getState().openPreview({
                sessionId: sid,
                path: keepCurrent ? current.path : `streaming-document:${sid}`,
                name: title ? documentFileName(title, language) : (current?.name ?? 'Document.md'),
                mime: language === 'markdown' ? 'text/markdown' : 'text/plain',
                content: keepCurrent ? current.content : '',
                language: language || current?.language,
                version: current?.version,
                streaming: true,
              });
              break;
            }
            case 'doc_stream_delta':
              // `append` carries only what is new; kept up while another chat is
              // open, so coming back shows the whole text.
              docStreamText = typeof ev.append === 'string' ? docStreamText + ev.append : String(ev.content ?? '');
              if (get().sessionId === sid) {
                const current = useUi.getState().preview;
                const language = current?.language || (/^#{1,6}\s|\*\*[^*]+\*\*|^[-*]\s/m.test(docStreamText) ? 'markdown' : undefined);
                useUi.getState().updatePreview({
                  content: docStreamText,
                  name: current ? documentFileName(current.name, language, docStreamText) : undefined,
                  language,
                  mime: language === 'markdown' ? 'text/markdown' : current?.mime,
                  streaming: true,
                });
              }
              break;
            case 'doc_update': {
              if (typeof ev.doc_id !== 'string') break;
              const language = typeof ev.language === 'string' ? ev.language : '';
              const title = typeof ev.title === 'string' ? ev.title : '';
              if (get().sessionId === sid) {
                useUi.getState().openPreview({
                  sessionId: sid,
                  path: `document:${ev.doc_id}`,
                  name: documentFileName(title, language, typeof ev.content === 'string' ? ev.content : ''),
                  mime: language === 'markdown' ? 'text/markdown' : 'text/plain',
                  content: typeof ev.content === 'string' ? ev.content : '',
                  language,
                  version: typeof ev.version === 'number' ? ev.version : undefined,
                  streaming: false,
                });
              }
              const docContent = typeof ev.content === 'string' ? ev.content : '';
              const docArtifact: Artifact = {
                path: `document:${ev.doc_id}`,
                name: documentFileName(title, language, docContent),
                size: new TextEncoder().encode(docContent).byteLength,
                mime: language === 'markdown' ? 'text/markdown' : 'text/plain',
                source: 'document',
                version: typeof ev.version === 'number' ? ev.version : 1,
                mtime: Date.now() / 1000,
              };
              queryClient.setQueryData<Artifact[]>(['artifacts', sid], (current = []) => [
                docArtifact,
                ...current.filter((artifact) => artifact.path !== docArtifact.path),
              ]);
              void queryClient.invalidateQueries({ queryKey: ['artifacts', sid] });
              break;
            }
            case 'metrics':
              // Merge rather than replace: per-round events carry only the live
              // context fields, while the final event fills in the rest.
              patchAi((m) => ({ metrics: { ...m.metrics, ...(ev.data as Metrics) } }));
              break;
            case 'goal': {
              // The goal after this turn, or the moment the model ended it.
              // Whether this page keeps driving it does not change here.
              const serverGoal = ev.data as Goal | null;
              writeRuntime(sid, () => ({ goal: serverGoal ? goalFromServer(serverGoal) : null }));
              break;
            }
            case 'model_followed':
              // The endpoint no longer serves the chat's model; the server
              // continued with the one it serves now.
              patchAi((m) => ({
                metrics: { ...m.metrics, model: ev.model as string, model_followed_from: ev.from as string },
              }));
              break;
            case 'compacted':
              // Auto-compaction ran before this turn streamed — surface it so
              // the user knows older messages were summarized to fit context.
              patchAi({ compacted: { contextLength: ev.context_length as number | undefined } });
              break;
            case 'content_final':
              // The server-side anti-hallucination guard can strip fabricated
              // figure URLs that already streamed as deltas — replace the
              // accumulated content with the authoritative text that gets
              // persisted.
              if (typeof ev.content === 'string') patchAi({ content: ev.content });
              break;
            case 'content_patch':
              // Server-side citation backstop: whole-line replacements that add
              // "[n]" markers the model left out. Last occurrence wins, matching
              // how the server applies them to the saved text.
              if (Array.isArray(ev.patches)) {
                const patches = ev.patches as [string, string][];
                patchAi((m) => {
                  let content = m.content;
                  for (const [from, to] of patches) {
                    const at = content.lastIndexOf(from);
                    if (at >= 0) content = content.slice(0, at) + to + content.slice(at + from.length);
                  }
                  return { content };
                });
              }
              break;
            case 'citations':
              if (Array.isArray(ev.data)) patchAi({ citations: ev.data as Citation[] });
              break;
            case 'rag_sources':
              if (Array.isArray(ev.data)) patchAi({ sources: ev.data as RagSource[] });
              break;
            case 'message_saved':
              if (typeof ev.id === 'string') patchAi({ dbId: ev.id });
              break;
            case 'ask_user': {
              // The agent posed a question and ended the turn — render the card
              // and flag the session as needing the user.
              const questions = asAskQuestions(ev.data);
              if (questions.length) {
                patchAi((m) => ({ pendingQuestion: { questions }, content: withoutAskedText(m.content, questions) }));
                writeRuntime(sid, () => ({ awaitingInput: true }));
              }
              break;
            }
            case 'plan_update': {
              const plan = (ev.data as { plan?: string } | undefined)?.plan;
              if (typeof plan === 'string' && plan.trim()) {
                patchAi({ plan });
              }
              break;
            }
          }
      });
      dropped = !finished && !abort.signal.aborted;
      // The stream is over — show whatever is still queued instead of animating
      // into a bubble the UI already considers settled.
      smoother.flush();
      // Catch workspace outputs from older servers/tools that do not emit an
      // explicit artifact event. Active queries refetch immediately; closed
      // sessions are marked stale for their next open.
      void queryClient.invalidateQueries({ queryKey: ['artifacts', sid] });
      // Quiet re-sync: the stream only reports the assistant row id; pull
      // history once so the user message gets its db id too, which rewinding
      // and forking at it need.
      try {
        const detail = await fetchSession(sid);
        const ids = (detail.history ?? []).filter((m) => m.role === 'user').map((m) => m.metadata?._db_id as string | undefined);
        writeRuntime(sid, (rt) => ({ messages: withUserIds(rt.messages, ids) }));
      } catch { /* best-effort */ }
    } catch (err) {
      // Aborted or failed mid-reveal: keep the text that actually arrived.
      smoother.flush();
      const answered = !!get().runtimes[sid]?.messages.find((m) => m.id === aiMsg.id)?.content;
      if (opts?.goalIteration && !answered && !abort.signal.aborted) {
        // No round was started: the goal reached its limit or is no longer
        // running. That is the goal's state, not a failed answer — drop the
        // empty round and show the goal as the server has it.
        writeRuntime(sid, (rt) => ({ messages: rt.messages.filter((m) => m.id !== userMsg.id && m.id !== aiMsg.id) }));
        void fetchGoal(sid)
          .then((g) => writeRuntime(sid, () => ({ goal: g ? goalFromServer(g) : null })))
          .catch(() => { /* the chip keeps its last state */ });
      } else if (!abort.signal.aborted) {
        patchAi((m) => ({
          content: m.content || (err instanceof Error ? err.message : 'Request failed'),
          error: true,
        }));
      }
    } finally {
      smoother.flush();
      // Stamp the turn's wall-clock onto the terminal bubble before the start
      // time is cleared, so the settled "Worked for Xs" fold has a duration.
      const startedAt = get().runtimes[sid]?.turnStartedAt;
      patchAi((m) => ({
        streaming: false,
        stopped: abort.signal.aborted || undefined,
        turnElapsedMs: startedAt != null ? Date.now() - startedAt : m.turnElapsedMs,
      }));
      // Clear only this session's turn flags — a different chat may be active.
      writeRuntime(sid, () => ({ streaming: false, turnStartedAt: null, abort: null }));
      // A resume that reconnected to an already-finished run replays nothing —
      // drop the bubble it would have streamed into instead of leaving a blank
      // one in the transcript (attachRun reloads the history in that case).
      if (opts?.resume) {
        writeRuntime(sid, (rt) => {
          const last = rt.messages[rt.messages.length - 1];
          const empty = last && last.id === aiId && !last.content && !last.thinking && !last.tools?.length;
          return empty ? { messages: rt.messages.slice(0, -1) } : {};
        });
      }
      // Only the connection ended, not the turn: rejoin the run. The resume
      // replays it from the start with the server's own elapsed time, so the
      // timer and the final "Worked for" cover the whole turn; a run that
      // finished meanwhile is picked up from the saved history instead.
      if (dropped) {
        setTimeout(() => {
          void fetchActiveRuns()
            .then((runs) => get().attachRun(sid, runs.find((r) => r.sessionId === sid)?.elapsedMs ?? null))
            .catch(() => { /* best-effort */ });
        }, 1000);
      } else {
        // Badge it "Done" if it finished in the background (user is elsewhere) — but
        // not when it ended on a question; that's surfaced as "Needs you" instead.
        const awaiting = get().runtimes[sid]?.awaitingInput;
        if (!awaiting && get().sessionId !== sid) set((s) => ({ completed: { ...s.completed, [sid]: true } }));

        // A goal keeps the chat working: when a turn ends and the goal is
        // still running, the server starts the next round. The page does not
        // ask for it; it waits for that round and shows it. Whether the goal
        // is still running is the server's call (the `goal` event of the turn
        // that just ended): the model ends it with update_goal, a failed turn
        // blocks it, the round limit blocks it.
        const rt = get().runtimes[sid];
        const goal = rt?.goal;
        // What the turn didn't take in gets a turn of its own, ahead of the goal
        // runner, which picks up again once that one ends.
        const next = rt?.queued[0];
        if (next) {
          writeRuntime(sid, (current) => ({ queued: current.queued.filter((item) => item.id !== next.id) }));
          setTimeout(() => {
            void get().send(next.text, { attachments: next.attachments, artifactSelection: next.artifactSelection, targetSessionId: sid });
          }, 0);
        } else if (goal?.status === 'running' && !rt.awaitingInput) {
          setTimeout(() => { void get().followGoal(sid); }, 0);
        }
      }
    }
  },

  startGoal: async (objective) => {
    const clean = objective.trim();
    if (!clean) return;
    await get().send(goalRoundLabel(clean, 1), { goalIteration: true, goalObjective: clean });
  },

  /** The server is about to start the goal's next round (or has). Wait for
   *  that turn and attach to it, so an open page shows the round live. */
  followGoal: async (sessionId) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const rt = get().runtimes[sessionId];
      // Paused, ended, or the user sent something of their own meanwhile:
      // that turn's end brings us back here.
      if (!rt?.goal || rt.goal.status !== 'running' || rt.streaming) return;
      const run = (await fetchActiveRuns()).find((r) => r.sessionId === sessionId);
      if (!run) continue;
      const goal = rt.goal;
      const round = goal.iteration + 1;
      const label: UiMessage = { id: uid(), role: 'user', content: goalRoundLabel(goal.objective, round), createdAt: Date.now() };
      writeRuntime(sessionId, (current) => ({ goal: { ...goal, iteration: round }, messages: [...current.messages, label] }));
      await get().attachRun(sessionId, run.elapsedMs);
      return;
    }
    // No round came. The server knows why (limit reached, round refused).
    void fetchGoal(sessionId)
      .then((g) => writeRuntime(sessionId, () => ({ goal: g ? goalFromServer(g) : null })))
      .catch(() => { /* the chip keeps its last state */ });
  },

  /** Ask for a goal round from the page: the first one, and the one after a
   *  resume. That request is what lets the server continue the goal as this
   *  user; every later round is the server's. */
  continueGoal: async (sessionId) => {
    const rt = get().runtimes[sessionId];
    const goal = rt?.goal;
    if (!goal || goal.status !== 'running' || rt.streaming) return;
    const round = goal.iteration + 1;
    writeRuntime(sessionId, () => ({ goal: { ...goal, iteration: round } }));
    await get().send(goalRoundLabel(goal.objective, round), { goalIteration: true, targetSessionId: sessionId });
  },

  pauseGoal: () => {
    const { sessionId } = get();
    if (!sessionId) return;
    // The round in flight finishes; no further one starts.
    writeRuntime(sessionId, (rt) => rt.goal ? ({ goal: { ...rt.goal, status: 'paused' } }) : ({}));
    void changeGoal(sessionId, 'pause').catch(() => { /* already paused or ended */ });
  },

  resumeGoal: async (requestedSessionId) => {
    const sessionId = requestedSessionId ?? get().sessionId;
    if (!sessionId) return;
    const rt = get().runtimes[sessionId];
    if (!rt?.goal || rt.streaming || ['completed', 'cancelled'].includes(rt.goal.status)) return;
    // The server decides whether there is something to resume: a goal it has
    // as running but is not continuing (after a restart) needs no change there.
    let server = await fetchGoal(sessionId);
    if (!server) { writeRuntime(sessionId, () => ({ goal: null })); return; }
    if (server.status === 'paused' || server.status === 'blocked') server = await changeGoal(sessionId, 'resume');
    writeRuntime(sessionId, () => ({ goal: goalFromServer(server, true) }));
    if (server.status === 'active') await get().continueGoal(sessionId);
  },

  cancelGoal: () => {
    const { sessionId, runtimes } = get();
    if (!sessionId) return;
    const goal = runtimes[sessionId]?.goal;
    if (goal) writeRuntime(sessionId, () => ({ goal: { ...goal, status: 'cancelled' } }));
    void clearGoal(sessionId).catch(() => { /* nothing to clear */ });
    runtimes[sessionId]?.abort?.abort();
    fetch(`/api/chat/stop/${sessionId}`, { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  },

  compact: async () => {
    const { sessionId, streaming } = get();
    if (!sessionId || streaming) return;
    await compactSession(sessionId);
    // The refetch below brings a rewound chat back whole.
    pendingRewinds.delete(sessionId);
    const detail = await fetchSession(sessionId);
    const messages = (detail.history ?? [])
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .flatMap((m) => coldLoadMessage(m as HistoryMessage, sessionId));
    writeRuntime(sessionId, (rt) => ({ messages, goal: rt.goal }));
  },

  stop: () => {
    const { sessionId, runtimes } = get();
    if (!sessionId) return;
    const sid = sessionId;
    const stopping = stopChatRun(sid)
      .catch(() => {})
      .finally(() => {
        if (stopsInFlight.get(sid) === stopping) stopsInFlight.delete(sid);
      });
    stopsInFlight.set(sid, stopping);
    runtimes[sid]?.abort?.abort();
  },

  enqueue: (text, opts) => {
    const { sessionId } = get();
    if (!sessionId) return;
    const item: QueuedMessage = {
      id: uid(),
      text,
      attachments: opts?.attachments ?? [],
      artifactSelection: opts?.artifactSelection,
    };
    writeRuntime(sessionId, (rt) => ({ queued: [...rt.queued, item] }));
    // Plain text can join the running turn. Attachments and selections need the
    // full preprocessing of a turn, so those wait for one of their own.
    if (!opts?.later && !item.attachments.length && !item.artifactSelection && text.trim()) {
      void queueChatMessage(sessionId, item.id, text).catch(() => {});
    }
  },

  sendQueuedNow: (id) => {
    const { sessionId } = get();
    if (!sessionId) return;
    // First in line: the end of the interrupted turn sends it.
    writeRuntime(sessionId, (rt) => {
      const item = rt.queued.find((queued) => queued.id === id);
      return item ? { queued: [item, ...rt.queued.filter((queued) => queued.id !== id)] } : {};
    });
    get().stop();
  },

  removeQueued: (id) => {
    const { sessionId } = get();
    if (!sessionId) return;
    writeRuntime(sessionId, (rt) => ({ queued: rt.queued.filter((item) => item.id !== id) }));
    void unqueueChatMessage(sessionId, id).catch(() => {});
  },

  rewindTo: (msgId) => {
    const { sessionId, messages, streaming } = get();
    if (!sessionId || streaming) return;
    const idx = messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const dropped = messages.slice(idx).map((m) => m.dbId).filter((id): id is string => !!id);
    const before = pendingRewinds.get(sessionId) ?? [];
    const rewound = [...before, ...dropped];
    pendingRewinds.set(sessionId, rewound);
    writeRuntime(sessionId, () => ({ messages: messages.slice(0, idx) }));
    set({ composerPrefill: prefillFrom(messages[idx]) });
    toastAction('messages.rewound', {
      labelKey: 'messages.redo',
      run: () => {
        // Only while nothing followed it: the next message makes it final.
        if (pendingRewinds.get(sessionId) !== rewound) return;
        if (before.length) pendingRewinds.set(sessionId, before);
        else pendingRewinds.delete(sessionId);
        writeRuntime(sessionId, () => ({ messages }));
        if (get().sessionId === sessionId) set({ composerPrefill: { text: '', attachments: [] } });
      },
    });
  },

  forkFrom: async (msgId) => {
    const { sessionId, messages } = get();
    const msg = messages.find((m) => m.id === msgId);
    if (!sessionId || !msg?.dbId) return undefined;
    const atUser = msg.role === 'user';
    const forked = await forkSession(sessionId, { messageId: msg.dbId, before: atUser });
    // The new chat nests under this one, which has to be unfolded to show it.
    const prefs = usePrefs.getState();
    if (prefs.collapsedForks.includes(sessionId)) prefs.toggleForksCollapsed(sessionId);
    await queryClient.invalidateQueries({ queryKey: ['sessions'] });
    await get().openSession(forked.id);
    if (atUser) set({ composerPrefill: prefillFrom(msg) });
    return forked;
  },

  pinChapter: async (msgId, lang) => {
    const { sessionId, messages } = get();
    const msg = messages.find((m) => m.id === msgId);
    if (!sessionId || !msg?.dbId) return;
    const patch = (chapter: UiMessage['chapter']) =>
      writeRuntime(sessionId, (rt) => ({
        messages: rt.messages.map((m) => (m.id === msgId ? { ...m, chapter } : m)),
      }));
    patch({ title: null });
    try {
      const { title } = await setChapter(sessionId, msg.dbId, lang);
      patch({ title });
    } catch (err) {
      patch(undefined);
      throw err;
    }
  },

  unpinChapter: async (msgId) => {
    const { sessionId, messages } = get();
    const msg = messages.find((m) => m.id === msgId);
    if (!sessionId || !msg?.dbId) return;
    await removeChapter(sessionId, msg.dbId);
    writeRuntime(sessionId, (rt) => ({
      messages: rt.messages.map((m) => (m.id === msgId ? { ...m, chapter: undefined } : m)),
    }));
  },

  forgetImage: (url) => {
    for (const [id, rt] of Object.entries(get().runtimes)) {
      if (!rt.messages.some((m) => m.tools?.some((call) => call.image_url === url))) continue;
      writeRuntime(id, (prev) => ({
        messages: prev.messages.map((m) =>
          m.tools?.some((call) => call.image_url === url)
            ? { ...m, tools: m.tools.map((call) => (call.image_url === url ? { ...call, image_url: undefined } : call)) }
            : m,
        ),
      }));
    }
  },

  };
});

// A reload is also a way of leaving a chat: file its dock layout away so the
// chat reopens with it.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    const id = useChat.getState().sessionId;
    if (id) switchDockLayout(id, id, true);
  });
}

// Dev-only handle so the store can be driven from the console / preview evals
// (dynamic import() in DevTools resolves a second module instance under HMR).
if (import.meta.env.DEV) window.__talosChat = useChat;
