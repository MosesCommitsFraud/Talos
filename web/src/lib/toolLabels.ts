import type { ToolCall } from '@/api/types';

/** Minimal shape of i18next's `t` — keeps this module free of react-i18next
 *  types so it stays plain and unit-testable. */
export type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** Tool families that share one phrasing. Anything not listed falls back to the
 *  generic "Using <tool>" / "Used <tool>" wording, so a new backend tool (or an
 *  MCP tool with an arbitrary name) still renders sensibly. */
const FAMILY: Record<string, string> = {
  bash: 'command',
  // Not 'command': a shell line reads as a label, a Python block does not —
  // "Ran import pandas as pd" is the first line of a 60-line script.
  python: 'code',
  run_cell: 'code',
  read_file: 'read',
  write_file: 'write',
  edit_file: 'edit',
  create_document: 'document',
  edit_document: 'document',
  update_document: 'document',
  suggest_document: 'document',
  grep: 'grep',
  glob: 'glob',
  ls: 'ls',
  query_sql: 'sql',
  db_memory: 'memory',
  memory: 'memory',
  search_knowledge: 'knowledge',
  list_knowledge: 'knowledgeList',
  read_knowledge: 'knowledgeRead',
  grep_knowledge: 'knowledgeGrep',
  delegate: 'delegate',
  continue_task: 'continueTask',
  web_search: 'web',
  web_fetch: 'fetch',
  get_weather: 'weather',
  get_news: 'news',
  render_ui: 'ui',
  render_widget: 'ui',
  generate_image: 'image',
  show_image: 'image',
  view_image: 'look',
  browse_skills: 'skills',
  read_skill: 'skills',
  manage_skills: 'skillManage',
  create_skill: 'skillNew',
  search_chats: 'chats',
  background_task: 'task',
  expand_output: 'expand',
  update_plan: 'plan',
  present_files: 'present',
  ask_user: 'ask',
  // The UI calls a session a "chat", so the labels must too.
  create_session: 'chatNew',
  list_sessions: 'chatsList',
  send_to_session: 'chatSend',
  manage_session: 'chatManage',
  manage_documents: 'docsManage',
  manage_settings: 'settings',
  list_models: 'models',
  api_call: 'api',
  // The three server-admin tools share one phrasing: they are rare, and their
  // `action` argument already says which knob was turned.
  manage_endpoints: 'admin',
  manage_mcp: 'admin',
  manage_tokens: 'admin',
};

/** Families whose subject is their `action` argument ("Changed settings: set").
 *  These tools are dispatchers — the action is the only part worth a label. */
const ACTION_SUBJECT = new Set(['chatManage', 'docsManage', 'settings', 'skillManage', 'admin']);

export function toolFamily(tool: string): string {
  return FAMILY[tool] ?? 'generic';
}

const MEMORY_RECALL_ACTIONS = new Set(['view', 'list', 'read', 'show']);

/** Recalling and writing a memory are one tool, but read as different things:
 *  "Recalled a memory" against "Updated memory: <the note>". */
function isMemoryRecall(call: ToolCall): boolean {
  try {
    const args: unknown = JSON.parse((call.command ?? '').trim() || '{}');
    const action = args && typeof args === 'object' ? (args as Record<string, unknown>).action : undefined;
    return typeof action !== 'string' || MEMORY_RECALL_ACTIONS.has(action.trim().toLowerCase());
  } catch {
    return false;
  }
}

/** The family of this very call, where the action decides. */
function callFamily(call: ToolCall): string {
  const family = toolFamily(call.tool);
  return family === 'memory' && isMemoryRecall(call) ? 'memoryRecall' : family;
}

/** First line only. `command` carries the raw tool block, and for write_file
 *  that is `path\n<entire file>` — never put the body in a label. */
function firstLine(text: string): string {
  return text.split('\n', 1)[0]?.trim() ?? '';
}

/** A row names what a call worked on, it does not quote it: about as much as
 *  one line of the chat column holds. The rest is in the call's details. */
const SUBJECT_MAX = 72;

/** Cut at a word where there is one near the end. */
function clip(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= SUBJECT_MAX) return line;
  const cut = line.slice(0, SUBJECT_MAX);
  const space = cut.lastIndexOf(' ');
  return `${cut.slice(0, space > SUBJECT_MAX * 0.6 ? space : SUBJECT_MAX).trimEnd()}…`;
}

/** The command itself, without the `cd … &&` in front of it. */
function commandLine(raw: string): string {
  const line = raw.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '';
  return line.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/, '') || line;
}

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, '');
  const cut = clean.split(/[\\/]/).pop() ?? clean;
  return cut || path;
}

/** The object of the sentence: a filename, a search pattern, a URL host. Tools
 *  send either a JSON argument blob or a bare first line (see
 *  `_parse_sandbox_file_payload` on the backend), so try JSON first. */
export function callSubject(call: ToolCall): string {
  const raw = (call.command ?? '').trim();
  if (!raw) return '';
  let args: Record<string, unknown> = {};
  if (raw.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
    } catch {
      /* not JSON after all — fall through to the first-line reading */
    }
  }
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };

  // An argument object without the expected key names nothing.
  const line = raw.startsWith('{') ? '' : firstLine(raw);

  switch (callFamily(call)) {
    case 'command':
      return clip(commandLine(raw));
    // Nothing worth naming: the family wording says it all, and the block
    // itself is one click away in the row. `ask` and `chatSend` carry their
    // text in a card of their own, so repeating it here would be noise.
    case 'code':
    case 'plan':
    case 'ask':
    case 'models':
    case 'chatsList':
    case 'chatSend':
    case 'skillNew':
    case 'memoryRecall':
      return '';
    case 'skills':
    case 'chats':
      return clip(pick('query', 'name', 'skill') || line);
    case 'task':
      return clip(pick('description', 'prompt', 'task'));
    case 'chatNew':
      return clip(pick('title', 'name'));
    case 'api':
      return clip(pick('url', 'endpoint', 'name'));
    case 'present': {
      const files = Array.isArray(args.files) ? args.files.filter((f): f is string => typeof f === 'string') : [];
      return clip(files.map(basename).join(', '));
    }
    case 'look':
    case 'read':
    case 'write':
    case 'edit':
    case 'ls':
      return basename(pick('path', 'file', 'filename') || line);
    case 'grep':
    case 'glob':
      return clip(pick('pattern', 'query') || line);
    case 'web':
    case 'knowledge':
    case 'news':
      return clip(pick('query', 'q', 'topic') || line);
    case 'knowledgeList':
      return clip(pick('query'));
    case 'continueTask':
      return clip(pick('prompt'));
    case 'delegate': {
      const tasks = Array.isArray(args.tasks) ? args.tasks : [];
      const titles = tasks
        .map((task) => (task && typeof task === 'object' ? (task as Record<string, unknown>).title : undefined))
        .filter((title): title is string => typeof title === 'string' && !!title.trim());
      return clip(titles.join(' · '));
    }
    case 'knowledgeGrep':
      return clip(pick('pattern', 'query') || line);
    case 'memory':
      return clip(pick('title', 'text'));
    case 'knowledgeRead': {
      const doc = pick('document', 'name');
      // Models send section/pages as numbers as often as strings.
      const val = (key: string): string => {
        const v = args[key];
        return typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
      };
      const part = val('section') ? `§${val('section')}` : val('pages') ? `p. ${val('pages')}` : val('time');
      return clip([doc, part].filter(Boolean).join(' · '));
    }
    case 'fetch':
      return clip((pick('url') || line).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''));
    case 'ui':
      return clip(pick('title') || line);
    case 'weather':
      return clip(pick('location', 'place', 'city') || line);
    case 'sql': {
      const action = pick('action');
      if (action && action !== 'query') return action.replace(/_/g, ' ');
      const sql = pick('sql', 'query');
      return sql ? clip(sql) : '';
    }
    case 'image':
      return clip(pick('prompt', 'description', 'caption'));
    case 'document':
      return clip(pick('title', 'name', 'path'));
    default: {
      if (ACTION_SUBJECT.has(toolFamily(call.tool))) {
        return clip(pick('action', 'key', 'name').replace(/_/g, ' '));
      }
      // MCP tools and anything else the FAMILY map doesn't know: show the first
      // meaningful string argument so a live row says what it is working on
      // rather than just naming the tool.
      const first = Object.entries(args).find(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      );
      if (first) return clip(first[1] as string);
      return clip(line);
    }
  }
}

/** A label cut into styled pieces: what was done, in grey, and what it was done
 *  to, in the text colour. */
export type LabelSegment = { text: string; kind: 'plain' | 'verb' };
export type LabelParts = LabelSegment[];

export function partsToString(parts: LabelParts): string {
  return parts.map((s) => s.text).join('').trim();
}

/** A tool's own name, readable: `mcp__crm__find_contact` → "find contact". */
const toolTitle = (tool: string) => (tool.startsWith('mcp__') ? tool.split('__').slice(2).join('__') || tool : tool).replace(/_/g, ' ');

/** Label for ONE call, what was done first and what it was done to after it:
 *  "Reading TODO.md" while it runs, "Read TODO.md" once it is over. In this
 *  order a line that is too long loses the end of a name, never what happened. */
export function describeCall(call: ToolCall, t: Translate, tense: 'running' | 'past'): LabelParts {
  const family = callFamily(call);
  const found = callSubject(call);
  const subject = family === 'generic' ? [toolTitle(call.tool), found].filter(Boolean).join(' · ') : found;
  const lead = subject && t(`toolGroup.${family}.${tense === 'past' ? 'done' : 'doing'}`, { defaultValue: '' });
  if (!lead) return [{ text: t(`toolGroup.${family}.${tense}`), kind: 'plain' }];
  return [{ text: lead, kind: 'verb' }, { text: ` ${subject}`, kind: 'plain' }];
}

/** Short live caption for the activity status beside the working timer. Never
 *  names the subject — a search query or a file path turns the caption into a
 *  sentence ("Searching the knowledge base for 3 …"). */
export function describeStatus(call: ToolCall, t: Translate): string {
  const family = callFamily(call);
  return family === 'generic' ? `${t('toolGroup.generic.doing')} ${toolTitle(call.tool)}` : t(`toolGroup.${family}.running`);
}

/* ── The line above a batch ──
   What a batch did is counted, never quoted: "Edited a.md, b.md · Ran 16
   commands · Read 29 files, 3 searches". Each kind of work is a part with a
   verb of its own; the parts keep their order, so one that grows or joins in
   while the batch is running does not rearrange the others. */

/** One fact of a part. `count` is the number its text starts with. */
export interface Fact {
  id: string;
  text: string;
  count?: number;
}
export interface ActivityPart {
  id: 'edit' | 'run' | 'use' | 'explore';
  verb: string;
  facts: Fact[];
  /** The same in fewer words, for a line that is short of room. */
  short?: Fact[];
}

/** What a family counts as in the summary. Everything else is named by its
 *  noun, or by the tool's own name. */
const EXPLORES: Record<string, string> = {
  read: 'files',
  look: 'images',
  knowledgeRead: 'documents',
  fetch: 'pages',
  grep: 'searches',
  glob: 'searches',
  ls: 'searches',
  knowledge: 'searches',
  knowledgeList: 'searches',
  knowledgeGrep: 'searches',
  chats: 'searches',
  web: 'webSearches',
  news: 'webSearches',
};
const RUNS: Record<string, string> = {
  command: 'commands',
  code: 'scripts',
  sql: 'queries',
  delegate: 'tasks',
  continueTask: 'tasks',
  task: 'tasks',
};
const EDITS = new Set(['write', 'edit', 'document']);
/** Reading comes before searching, whatever happened first. */
const EXPLORE_ORDER = ['files', 'documents', 'images', 'searches', 'webSearches', 'pages'];
const READ = new Set(['files', 'documents', 'images', 'pages']);
const RUN_ORDER = ['commands', 'scripts', 'queries', 'tasks'];

export function summarizeCalls(calls: ToolCall[], t: Translate): ActivityPart[] {
  const explored = new Map<string, Set<string>>();
  const ran = new Map<string, number>();
  const edited = new Set<string>();
  const used = new Set<string>();
  const skills = new Set<string>();
  calls.forEach((call, i) => {
    const family = callFamily(call);
    if (EDITS.has(family)) {
      edited.add(callSubject(call) || t(`toolGroup.${family}.past`));
    } else if (RUNS[family]) {
      ran.set(RUNS[family], (ran.get(RUNS[family]) ?? 0) + 1);
    } else if (family === 'skills' && call.tool === 'read_skill') {
      skills.add((call.command ?? '').split('\n', 1)[0]);
    } else if (EXPLORES[family] || family === 'skills') {
      const kind = EXPLORES[family] ?? 'searches';
      // The same file read twice is one file; two searches are two searches.
      const key = READ.has(kind) ? (call.command ?? '').split('\n', 1)[0] || `${i}` : `${i}`;
      explored.set(kind, (explored.get(kind) ?? new Set()).add(key));
    } else {
      used.add(t(`toolGroup.${family}.noun`, { defaultValue: '' }) || toolTitle(call.tool));
    }
  });

  const counted = (kind: string, count: number): Fact => ({ id: kind, count, text: t(`activity.${kind}`, { count }) });
  const parts: ActivityPart[] = [
    {
      id: 'edit',
      verb: t('activity.edited'),
      facts: edited.size > 2 ? [counted('files', edited.size)] : [...edited].map((name) => ({ id: name, text: name })),
      short: [counted('files', edited.size)],
    },
    { id: 'run', verb: t('activity.ran'), facts: RUN_ORDER.flatMap((kind) => (ran.has(kind) ? [counted(kind, ran.get(kind)!)] : [])) },
    {
      id: 'use',
      verb: t('activity.used'),
      facts: [...(skills.size ? [counted('skills', skills.size)] : []), ...[...used].map((name) => ({ id: name, text: name }))],
    },
    {
      id: 'explore',
      verb: t([...explored.keys()].some((kind) => READ.has(kind)) ? 'activity.read' : 'activity.explored'),
      facts: EXPLORE_ORDER.flatMap((kind) => (explored.has(kind) ? [counted(kind, explored.get(kind)!.size)] : [])),
    },
  ];
  return parts.filter((part) => part.facts.length > 0);
}

export const summaryToString = (parts: ActivityPart[]) =>
  parts.map((part) => `${part.verb} ${part.facts.map((f) => f.text).join(', ')}`).join(' · ');

export interface ActivityLine {
  parts: ActivityPart[];
  /** Facts this wording leaves out. */
  more: number;
}

/** The summary in ever fewer words, for the line to take the first that fits:
 *  file names become a number, then each part is cut down to its main fact, the
 *  last part first, and only then do parts go. */
export function shorterSummaries(parts: ActivityPart[]): ActivityLine[] {
  const size = (list: ActivityPart[]) => list.reduce((n, part) => n + part.facts.length, 0);
  const lines: ActivityLine[] = [{ parts, more: 0 }];
  // The one thing a batch did is worth its name, even a long one.
  if (size(parts) < 2) return lines;
  let left = parts.map((part) => ({ ...part, facts: part.short ?? part.facts }));
  const total = size(left);
  const push = () => lines.push({ parts: left, more: total - size(left) });
  push();
  for (let i = left.length - 1; i >= 0; i--) {
    while (left[i].facts.length > 1) {
      left = left.map((part, j) => (j === i ? { ...part, facts: part.facts.slice(0, -1) } : part));
      push();
    }
  }
  while (left.length > 1) {
    left = left.slice(0, -1);
    push();
  }
  return lines;
}

export interface DiffStat {
  added: number;
  removed: number;
}

/** Count changed lines in a unified diff (the format `_unified_diff` emits).
 *  `+++`/`---` file headers are not changes and must not be counted. */
export function diffStat(diff: string | undefined): DiffStat | null {
  // Belt and braces: callers normalise persisted rows, but this is the function
  // a bad `diff` would take the whole message list down through.
  if (!diff || typeof diff !== 'string') return null;
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return added || removed ? { added, removed } : null;
}

/** Combined +/- across every diff in a group, for the collapsed header. */
export function groupDiffStat(calls: ToolCall[]): DiffStat | null {
  let added = 0;
  let removed = 0;
  for (const call of calls) {
    const stat = diffStat(call.diff);
    if (stat) {
      added += stat.added;
      removed += stat.removed;
    }
  }
  return added || removed ? { added, removed } : null;
}
