export interface Session {
  id: string;
  name: string;
  model: string;
  endpoint_url: string;
  created_at: number | string | null;
  updated_at: number | string | null;
  last_message_at?: number | string | null;
  message_count: number;
  archived: boolean;
  /** Starred/pinned — surfaced as "Pinned" in the sidebar. */
  is_important?: boolean;
  /** The project the chat belongs to, or null/empty when it has none. */
  project_id?: string | null;
  /** Sidebar section the chat is filed under, or null/empty when it has none. */
  section?: string | null;
  /** Marked unread by the user; cleared when the chat is opened. */
  unread?: boolean;
  /** The chat this one was forked from; it nests under that chat in the sidebar. */
  forked_from?: string | null;
}

/** How to draw a model's brand icon (src/model_icons.py): a one-colour SVG
 *  tinted with the text colour, a picture, or nothing chosen by the admin. */
export type ModelIconInfo =
  | { kind: 'mask'; key: string; url: string }
  | { kind: 'image'; url: string }
  | { kind: 'none' };

/** What the admin pinned for one model in the endpoint editor. Absent keys
 *  mean "measure it"; `efforts: []` turns the effort slider off. */
export interface PinnedModelCapabilities {
  vision?: boolean;
  efforts?: string[];
  effort_default?: string;
  icon?: string;
  /** 'qwen': Qwen's sampling profile; 'server': none, the server's defaults.
   *  Absent: Qwen profile when the model name contains "qwen". */
  sampling?: 'qwen' | 'server';
  /** Send earlier steps' reasoning back to the model. Absent: the global setting. */
  passback?: boolean;
}

/** The last measurement of one model (no probe runs to produce it). */
export interface MeasuredModelCapabilities {
  vision?: boolean | null;
  efforts?: string[];
  effort_default?: string | null;
  ambiguous_default?: boolean;
}

/** Whether a model server answers chats; the others only have a job of their own. */
export const answersChats = (e: { model_type?: string }) => e.model_type !== 'embedding' && e.model_type !== 'speech';

export interface ModelEndpoint {
  category?: string;
  id: string;
  name: string;
  base_url: string;
  models: string[];
  model_type: string;
  is_enabled: boolean;
  /** Brand icon per model; null/absent while unknown (neutral icon). */
  model_icons?: Record<string, ModelIconInfo | null>;
  /** Admin endpoint list only. */
  model_capabilities?: Record<string, PinnedModelCapabilities>;
  measured_capabilities?: Record<string, MeasuredModelCapabilities>;
}

/** A named, admin-managed AI endpoint exposed on the LAN (OpenAI-compatible). */
export interface AssistantEndpoint {
  id: string;
  name: string;
  slug: string;
  description: string;
  endpoint_id: string;
  endpoint_name?: string | null;
  model: string;
  system_prompt: string;
  temperature: number;
  max_tokens: number;
  use_rag: boolean;
  use_sql: boolean;
  reasoning: boolean;
  disabled_tools: string[];
  require_auth: boolean;
  is_enabled: boolean;
  created_at?: string | null;
}

export interface HistoryMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  /** Backend message metadata; `_db_id` keys edit/delete operations. */
  metadata?: { _db_id?: string; attachments?: Attachment[]; tool_events?: ToolCall[]; [key: string]: unknown };
}

/** A numbered source the answer can cite inline as "[n]" — a web result, a
 *  fetched page or a knowledge-base section (src/citations.py). */
export interface Citation {
  n: number;
  kind: 'web' | 'rag';
  title: string;
  snippet: string;
  url?: string;
  site?: string;
  published?: string;
  page?: number | string;
  image_url?: string;
  image_caption?: string;
  deeplink?: string;
  start?: number;
}

/** A knowledge-base chunk the RAG retriever fed into the answer (for citations). */
export interface RagSource {
  filename: string;
  snippet: string;
  similarity: number;
  /** Page the chunk came from, when the ingest recorded one (live stream
   *  sends the backend's internal `_page`; normalised by ragPage()). */
  page?: number | string;
  _page?: number | string;
  /** Set for image/video chunks so the citation can show a preview/timestamp. */
  modality?: 'image' | 'video';
  /** Path-confined endpoint that streams the indexed image (image modality). */
  image_url?: string;
  /** VLM/Docling caption for a figure crop (image modality). */
  image_caption?: string;
  /** External video URL, when one was provided at ingest (video modality). */
  video_url?: string;
  /** Deep-link into the source video at the segment start (video modality). */
  deeplink?: string;
  /** Segment start/end in seconds (video modality). */
  start?: number;
  end?: number;
}

export interface Attachment {
  id: string;
  name?: string;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  sandbox_path?: string;
  [key: string]: unknown;
}

export interface Artifact {
  path?: string;
  name?: string;
  size?: number;
  mime?: string;
  is_image?: boolean;
  source?: 'workspace' | 'document' | 'generated_image';
  version?: number;
  [key: string]: unknown;
}

/** An artifact as the library page sees it: the same row the per-session list
 *  returns, plus the chat it was created in (null once that chat is deleted —
 *  the document itself is owner-stamped and outlives it). */
export interface LibraryArtifact extends Artifact {
  session_id?: string | null;
  session_name?: string | null;
  mtime?: number;
  pinned?: boolean;
  pinned_at?: number;
  /** Opening text of a living document, for the tile preview. */
  snippet?: string;
}

export interface ArtifactSelectionTarget {
  type: 'text' | 'element';
  quote?: string;
  page?: number;
  pageEnd?: number;
  sheet?: string;
  cell?: string;
  slide?: number;
  element?: string;
}

export interface ArtifactSelection {
  sessionId: string;
  path: string;
  name: string;
  mime?: string;
  version?: number;
  kind: string;
  target: ArtifactSelectionTarget;
  targets?: ArtifactSelectionTarget[];
  visuals?: Array<{ page?: number; dataUrl: string }>;
}

export interface SessionDetail {
  id: string;
  name: string;
  history: HistoryMessage[];
  /** Someone else's chat in a shared project: it can be read, not written in. */
  readOnly: boolean;
  owner: string | null;
  projectId: string | null;
}

/** A structured UI payload a tool attached to its result — rendered as a real
 *  component (a weather card, a chart) instead of the monospace output block.
 *  See `src/widgets.py` for the emitting side and
 *  `components/widgets/registry.tsx` for the components.
 *
 *  `data` is deliberately `unknown`: it arrives from the backend and from old
 *  persisted turns, so each component narrows its own payload rather than
 *  trusting a type that was true when the turn was written. `version` is how a
 *  component keeps rendering payloads written before its shape changed. */
export interface Widget {
  type: string;
  version: number;
  data: unknown;
}

/** An interactive answer while the model is still writing it
 *  (`ui_stream_open` / `ui_stream_delta`, see src/interactive_ui.UiStream).
 *  `fields` holds what has arrived — the string fields as far as they go. */
export interface UiDraft {
  id: string;
  fields: Record<string, unknown>;
  complete: string[];
}

/** One tool invocation inside an assistant turn. */
export interface ToolCall {
  tool: string;
  command?: string;
  output?: string;
  exitCode?: number;
  status: 'running' | 'done' | 'error';
  /** Unified diff emitted by the file-editing tools (edit_file / write_file),
   *  rendered as a before/after view instead of raw output. */
  diff?: string;
  image_url?: string;
  image_prompt?: string;
  image_model?: string;
  image_size?: string;
  image_quality?: string;
  image_note?: string;
  screenshot?: string;
  created_images?: Array<{
    name?: string;
    caption?: string;
    data_url?: string;
    url?: string;
    [key: string]: unknown;
  }>;
  widget?: Widget;
  /** `render_ui`: the streamed draft (UiMessage.uiDrafts) this call finished.
   *  The draft's slot then shows the final UI, so the widget is not drawn a
   *  second time under the tool row. */
  uiDraftId?: string;
  /** `present_files`: the paths the agent handed over as this turn's
   *  deliverables — each becomes an output card under the answer. */
  presented_files?: string[];
}

export interface Metrics {
  model?: string;
  response_time?: number;
  tokens_per_second?: number;
  output_tokens?: number;
  input_tokens?: number;
  context_percent?: number;
  context_length?: number;
  /** Actual context-window occupancy (last round's prompt). The meter shows
   *  this so its token number and percentage stay in sync; input_tokens by
   *  contrast sums every agent round. */
  context_tokens?: number;
  /** "real" when the count came from the provider's usage/tokenizer,
   *  "estimated" when it's the chars*0.3 fallback. Drives the meter's badge. */
  usage_source?: 'real' | 'estimated';
  /** Per-category split of context_tokens for the meter's detail panel.
   *  Categories always sum to context_tokens: the total is authoritative
   *  (real when usage_source is "real"); the split between categories is
   *  proportional-to-estimate. */
  context_breakdown?: Partial<Record<ContextCategory, number>>;
  /** Why the turn ended when it was not the model finishing (agent loop
   *  STOP_REASONS). Shown under the answer, with a way to continue. */
  stop_reason?: StopReason;
  /** The chat's saved model was no longer served by its endpoint (the
   *  container was switched to another model), so this turn ran on `model`
   *  instead. Shown as a divider above the turn. */
  model_followed_from?: string;
}

export type StopReason =
  | 'rounds_exhausted'
  | 'budget_exceeded'
  | 'output_truncated'
  | 'context_overflow'
  | 'agent_stalled'
  | 'model_error';

/** Context-meter breakdown categories, in display order. */
export type ContextCategory =
  | 'system'
  | 'tools'
  | 'mcpTools'
  | 'skills'
  | 'knowledge'
  | 'documents'
  | 'toolResults'
  | 'messages';

/** Server-sent event emitted by POST /api/chat_stream. The stream mixes
 *  text deltas ({delta, thinking?}) with typed control events
 *  (tool_start/tool_output/metrics/…), so this is one loose shape rather
 *  than a discriminated union — the wire format has no single discriminant. */
export interface ChatEvent {
  delta?: string;
  thinking?: boolean;
  type?: string;
  tool?: string;
  command?: string;
  tail?: string;
  output?: string;
  exit_code?: number;
  data?: Metrics;
  [key: string]: unknown;
}

/** One detached job from `src/bg_jobs.py` — a shell command launched with the
 *  chat's `bash` tool in background mode (`kind: 'shell'`), or a whole nested
 *  agent turn spawned by `background_task` (`kind: 'agent'`). Both outlive the
 *  turn that started them, which is why the UI polls for them separately from
 *  the message stream. */
/** One tool call a subagent made, as its live step list records it. */
export interface SubagentStep {
  tool: string;
  command?: string;
  status: 'running' | 'done' | 'error';
  /** Unix seconds. */
  at?: number;
}

export interface BgTask {
  id: string;
  /** `subagent`: a parallel helper the agent delegated within its turn. */
  kind: 'shell' | 'agent' | 'subagent';
  /** Subagents only: the assignment, the delegate call it belongs to, and
   *  its tool calls so far. */
  prompt?: string;
  group?: string;
  steps?: SubagentStep[];
  /** Subagents only: stopped by the user from the task tray. */
  stopped?: boolean;
  /** Subagents only: `research` (lookups) or `worker` (files + code), and the
   *  subagent this one continues, if any. */
  agent_type?: 'research' | 'worker';
  /** Which model it ran on: the small subagent model or the chat model. */
  model_size?: 'small' | 'large' | '';
  model?: string;
  continues?: string;
  /** The command line, or the agent task's label / first line. */
  label: string;
  status: 'running' | 'done' | 'failed';
  /** Unix seconds (the backend's `time.time()`), not JS milliseconds. */
  started_at?: number;
  ended_at?: number | null;
  exit_code?: number | null;
  timed_out?: boolean;
  /** Tail of the captured log — stdout+stderr for a shell job, the written
   *  report for an agent job. */
  output: string;
}
