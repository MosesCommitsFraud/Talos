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
  model: string;
  endpoint: string;
  kind: 'call' | 'stream';
  started: number;
  elapsed: number;
  phase: 'waiting' | 'generating';
  ttft: number | null;
  chars: number;
  chars_per_s: number | null;
  status: string;
  ended?: number;
}

export interface UserLoad {
  user: string;
  running: number;
  finished: number;
  errors: number;
  chars: number;
  models: string[];
}

export interface Live {
  now: number;
  interval: number;
  servers: Server[];
  calls: Call[];
  users: UserLoad[];
  recent: Call[];
  prometheus: { url: string | null; source: 'setting' | 'detected' | null };
  docker: { enabled: boolean };
}

export type Range = '1h' | '6h' | '24h' | '7d';
export type SeriesKey = 'gen_tps' | 'prompt_tps' | 'running' | 'waiting' | 'kv_usage' | 'req_per_min' | 'ttft';

export interface History {
  available: boolean;
  reason?: string;
  url?: string;
  source?: string;
  range?: Range;
  step?: number;
  start?: number;
  end?: number;
  series?: Partial<Record<SeriesKey, Record<string, [number, number][]>>>;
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

export const fetchLive = (since?: number) =>
  request<Live>(`${BASE}/live${since ? `?since=${since}` : ''}`);

export const refreshServers = () => request<{ servers: number }>(`${BASE}/refresh`, { method: 'POST' });

export const fetchHistory = (range: Range) => request<History>(`${BASE}/history?range=${range}`);

export const fetchContainers = () =>
  request<{ enabled: boolean; containers: Container[]; error?: string }>(`${BASE}/containers`);

export const fetchLogs = (container: string, tail: number, since?: number) =>
  request<{ container: string; lines: LogLine[] }>(
    `${BASE}/logs/${encodeURIComponent(container)}?tail=${tail}${since ? `&since=${since}` : ''}`,
  );
