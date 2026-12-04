/** Monitoring of the model servers (routes/monitoring_routes.py). Admin only. */

const BASE = '/api/admin/monitoring';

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

/** One scrape interval of one server: gauges, and rates since the scrape before. */
export interface Point {
  t: number;
  up: boolean;
  running?: number | null;
  waiting?: number | null;
  kv_usage?: number | null;
  gen_tps?: number | null;
  prompt_tps?: number | null;
  req_per_min?: number | null;
  cache_hit_rate?: number | null;
  ttft?: number | null;
  itl?: number | null;
  e2e?: number | null;
  queue?: number | null;
  spec_accept?: number | null;
  errors?: number | null;
  /** Further rates and percentiles (see components/monitoring/metrics.ts). */
  [key: string]: number | boolean | null | undefined;
}

export type Role = 'main' | 'utility' | 'task' | 'research' | 'subagent' | 'vlm' | 'embedding' | 'reranker' | 'asr';

export interface Server {
  id: string;
  root: string;
  labels: string[];
  roles: Partial<Record<Role, string[]>>;
  sources: string[];
  status: 'ok' | 'down' | 'no_metrics' | 'unknown';
  error: string | null;
  last_ok: number | null;
  model_name: string | null;
  sleep_state: string | null;
  kv_cache_tokens: number | null;
  kv_cache_bytes: number | null;
  gpu_memory_utilization: number | null;
  now: Point | null;
  totals: {
    requests: number | null;
    finished: Record<string, number>;
    gen_tokens: number | null;
    prompt_tokens: number | null;
    preemptions: number | null;
    cache_hit_rate: number | null;
    ttft_avg: number | null;
    spec_accept: number | null;
  } | null;
  aliases: string[];
  points: Point[];
}

export interface Call {
  id: number;
  owner: string | null;
  anonymous: boolean;
  session_id: string | null;
  purpose: string;
  turn: string | null;
  model: string;
  endpoint: string;
  kind: 'call' | 'stream';
  started: number;
  first_output: number | null;
  ended: number | null;
  elapsed: number;
  phase: 'waiting' | 'generating';
  ttft: number | null;
  gen_time: number | null;
  chars: number;
  chars_per_s: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  reasoning_tokens: number | null;
  tokens_per_s: number | null;
  status: 'running' | 'done' | 'error' | 'stopped';
  error: string | null;
}

export interface UserLoad {
  user: string;
  running: number;
  finished: number;
  errors: number;
  chars: number;
  input_tokens: number;
  output_tokens: number;
  models: string[];
}

export interface Live {
  now: number;
  interval: number;
  last_tick: number | null;
  /** Stream only: true for the first, complete state after (re)connecting. */
  full?: boolean;
  servers: Server[];
  calls: Call[];
  users: UserLoad[];
  recent: Call[];
  prometheus?: { url: string | null; source: 'setting' | 'detected' | null };
  docker: { enabled: boolean };
}

export type Range = '1h' | '6h' | '24h' | '7d';

export interface History {
  available: boolean;
  reason?: string;
  url?: string;
  source?: string;
  step?: number;
  start?: number;
  end?: number;
  series?: Record<string, Record<string, [number, number][]>>;
  errors?: Record<string, string>;
  targets?: { job: string; instance: string; url: string; health: string; last_error: string | null }[];
}

export interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  project: string;
  service: string;
  ports: number[];
  model_server: boolean;
}

export interface LogLine {
  ts: string;
  text: string;
}

export const fetchLive = (since?: number, callsSince?: number, interval?: number) => {
  const q = new URLSearchParams();
  if (since) q.set('since', String(since));
  if (callsSince) q.set('calls_since', String(callsSince));
  if (interval) q.set('interval', String(interval));
  return request<Live>(`${BASE}/live?${q}`);
};

/** Server-Sent Events: `state` events, the first one complete. */
export const streamUrl = (interval: number) => `${BASE}/stream?interval=${interval}`;

export const refreshServers = () => request<{ servers: number }>(`${BASE}/refresh`, { method: 'POST' });

export const fetchHistory = (span: { range: Range } | { start: number; end: number }) =>
  request<History>(
    'range' in span
      ? `${BASE}/history?range=${span.range}`
      : `${BASE}/history?start=${Math.floor(span.start)}&end=${Math.ceil(span.end)}`,
  );

export const fetchContainers = () =>
  request<{ enabled: boolean; containers: Container[]; error?: string }>(`${BASE}/containers`);

export const fetchLogs = (container: string, tail: number, since?: number) =>
  request<{ container: string; lines: LogLine[] }>(
    `${BASE}/logs/${encodeURIComponent(container)}?tail=${tail}${since ? `&since=${since}` : ''}`,
  );
