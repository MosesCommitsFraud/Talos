/** Model test suite: catalog, test runs, grading by Claude (routes/modeltest_routes.py).
 *  Admin only. Kept apart from client.ts so the feature stays in one place. */

const BASE = '/api/admin/model-tests';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  if (!res.ok) {
    let detail = `${res.status}`;
    try {
      const body = await res.json();
      detail = body.detail || body.error || detail;
    } catch {
      /* not JSON */
    }
    throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
  return res.json() as Promise<T>;
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export type Flags = { rag: boolean; db: boolean; web: boolean; deep_research: boolean };

export interface Question {
  id: string;
  category: string;
  size: string;
  subcategory: string;
  prompt: string;
  follow_ups: string[];
  flags: Flags;
  attachments: { name: string }[];
  setup_note: string;
  expected_tools: string;
  expected_result: string;
  grading_type: string;
  author: string;
  extra: Record<string, string>;
  enabled: boolean;
  sort: number;
}

export interface Grade {
  loop?: string;
  expected_tools_used?: string;
  solved?: string;
  rule_violations?: number;
  rag_source_found?: string;
  rag_citations_correct?: string;
  rag_coverage?: string;
  completeness?: number;
  hallucination?: string;
  skill_followed?: string;
  maf_correct?: string;
  score?: number;
  note?: string;
}

export type RunStatus = 'queued' | 'running' | 'grading' | 'done' | 'failed' | 'stopped' | 'interrupted';
export type ResultStatus = 'pending' | 'running' | 'answered' | 'graded' | 'failed' | 'skipped';

export interface RunSummary {
  id: string;
  label: string;
  note: string | null;
  endpoint_id: string;
  model: string;
  runs: number;
  questions: number;
  status: RunStatus;
  status_note: string | null;
  current_question: string | null;
  current_run: number | null;
  grader_model: string | null;
  grader_paused_until: string | null;
  started_by: string | null;
  created_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  progress: { total: number; asked: number; graded: number; failed: number; skipped: number };
  has_assessment: boolean;
}

export interface ResultRow {
  id: number;
  question_id: string;
  run_no: number;
  status: ResultStatus;
  session_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_s: number | null;
  metrics: Record<string, number | string | null>;
  notes: string[];
  grade: Grade | null;
  grade_error: string | null;
}

export interface RunDetail extends RunSummary {
  options: Record<string, unknown>;
  setup_snapshot: Record<string, unknown>;
  setup_changes: string[];
  assessment: string | null;
  results: ResultRow[];
}

export interface ToolEvent {
  turn: number;
  round: number | null;
  tool: string;
  command: string;
  output: string;
  exit_code: number | null;
  has_image: boolean;
  widget: string | null;
}

export interface ResultDetail extends ResultRow {
  turns: { user: string; answer: string; stop_reason: string | null }[];
  tool_events: ToolEvent[];
  grade_reason: string | null;
  question: Question | null;
}

export interface Figures {
  answered: number;
  graded: number;
  success: number | null;
  score: number | null;
  hallucinations: number;
  violations: number;
  loops: number;
  time_mean_s: number | null;
  time_median_s: number | null;
  tps_median: number | null;
  tool_errors: number;
}

export interface CompareRun extends RunSummary {
  stats: { total: Figures; by_category: Record<string, Figures> };
  score_per_question: Record<string, number>;
}

export interface ConfigSchema {
  numbers: Record<string, { default: number; min: number; max: number }>;
  choices: Record<string, { default: string; options: string[] }>;
  flags: Record<string, boolean>;
}

export type Config = Record<string, number | string | boolean>;

export interface ClaudeStatus {
  cli: boolean;
  token: { present: boolean; source?: string; saved_at?: number; expires_at?: number | null };
  saved_login: boolean;
  /** From `claude auth status --json`; account fields only with a claude.ai sign-in. */
  status?: {
    loggedIn?: boolean;
    authMethod?: string;
    email?: string;
    orgName?: string;
    subscriptionType?: string;
    planTier?: string;
    loginExpiresAt?: string | null;
  };
  status_error?: string;
  cli_info?: { version: string | null; source: 'installed' | 'bundled' | 'system' | null };
  releases?: { latest?: string; stable?: string; checked_at?: number; error?: string };
  update?: ClaudeUpdate;
  login: { state: 'idle' | 'starting' | 'waiting_code' | 'checking' | 'done' | 'failed' | 'cancelled'; url?: string; error?: string };
}

export interface ClaudeUpdate {
  state: 'idle' | 'downloading' | 'done' | 'failed';
  version?: string;
  done?: number;
  total?: number;
  error?: string;
}

// Catalog
export const fetchCatalog = () => request<{ questions: Question[]; categories: string[] }>(`${BASE}/catalog`);
export const createQuestion = (q: Partial<Question>) => request<Question>(`${BASE}/catalog`, json('POST', q));
export const updateQuestion = (id: string, q: Partial<Question>) =>
  request<Question>(`${BASE}/catalog/${encodeURIComponent(id)}`, json('PUT', q));
export const deleteQuestion = (id: string) =>
  request<{ ok: boolean }>(`${BASE}/catalog/${encodeURIComponent(id)}`, { method: 'DELETE' });
export async function importCatalog(file: File, replace: boolean) {
  const fd = new FormData();
  fd.append('file', file);
  return request<{ created: number; updated: number; removed: number; warnings: string[] }>(
    `${BASE}/catalog/import?replace=${replace ? 'true' : 'false'}`,
    { method: 'POST', body: fd },
  );
}
export async function addAttachment(id: string, file: File) {
  const fd = new FormData();
  fd.append('file', file);
  return request<Question>(`${BASE}/catalog/${encodeURIComponent(id)}/attachments`, { method: 'POST', body: fd });
}
export const removeAttachment = (id: string, name: string) =>
  request<Question>(`${BASE}/catalog/${encodeURIComponent(id)}/attachments/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });

// Settings
export const fetchConfig = () => request<{ values: Config; schema: ConfigSchema }>(`${BASE}/config`);
export const saveConfig = (values: Config) =>
  request<{ values: Config; schema: ConfigSchema }>(`${BASE}/config`, json('PUT', values));

// Runs
export const fetchRuns = () => request<{ runs: RunSummary[]; active: string | null }>(`${BASE}/runs`);
export const fetchRun = (id: string) => request<RunDetail>(`${BASE}/runs/${id}`);
export const fetchResult = (runId: string, resultId: number) =>
  request<ResultDetail>(`${BASE}/runs/${runId}/results/${resultId}`);
export const startRun = (body: {
  label: string;
  note?: string;
  endpoint_id: string;
  model: string;
  question_ids?: string[];
  options?: Config;
}) => request<{ id: string }>(`${BASE}/runs`, json('POST', body));
export const stopRun = (id: string) => request<{ ok: boolean }>(`${BASE}/runs/${id}/stop`, json('POST'));
export const resumeRun = (id: string) => request<{ ok: boolean }>(`${BASE}/runs/${id}/resume`, json('POST'));
export const deleteRun = (id: string) => request<{ ok: boolean }>(`${BASE}/runs/${id}`, { method: 'DELETE' });
export const gradeRun = (id: string, all = false) =>
  request<{ queued: number }>(`${BASE}/runs/${id}/grade`, json('POST', { all }));
export const rewriteAssessment = (id: string) =>
  request<{ assessment: string }>(`${BASE}/runs/${id}/assessment`, json('POST'));
export const compareRuns = (ids: string[]) =>
  request<{ runs: CompareRun[] }>(`${BASE}/compare?ids=${ids.map(encodeURIComponent).join(',')}`);

// Claude sign-in
export const fetchClaudeStatus = () => request<ClaudeStatus>(`${BASE}/claude/status`);
export const startClaudeLogin = () => request<ClaudeStatus['login']>(`${BASE}/claude/login`, json('POST'));
export const sendClaudeCode = (code: string) =>
  request<ClaudeStatus['login']>(`${BASE}/claude/login/code`, json('POST', { code }));
export const cancelClaudeLogin = () => request<{ ok: boolean }>(`${BASE}/claude/login/cancel`, json('POST'));
export const saveClaudeToken = (token: string) => request<{ ok: boolean }>(`${BASE}/claude/token`, json('PUT', { token }));
export const removeClaudeToken = () => request<{ removed: boolean }>(`${BASE}/claude/token`, { method: 'DELETE' });
export const checkClaudeReleases = () => request<NonNullable<ClaudeStatus['releases']>>(`${BASE}/claude/cli/check`, json('POST'));
export const updateClaudeCli = (version = 'latest') =>
  request<ClaudeUpdate>(`${BASE}/claude/cli/update`, json('POST', { version }));
export const switchToBundledCli = () => request<{ source: string; version: string }>(`${BASE}/claude/cli/bundled`, json('POST'));
export const testClaude = (model?: string) =>
  request<{ reply: string; model: string }>(`${BASE}/claude/test`, json('POST', { model }));

/** Downloads go through a plain link: the browser keeps the server's filename. */
export function downloadExport(id: string, format: 'xlsx' | 'csv') {
  const a = document.createElement('a');
  a.href = `${BASE}/runs/${id}/export?format=${format}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function downloadCatalog() {
  const a = document.createElement('a');
  a.href = `${BASE}/catalog/export`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
