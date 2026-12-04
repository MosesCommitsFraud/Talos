/** Every number the monitoring charts can show, keyed like the backend's live
 *  points (src/monitoring/vllm_stats.py) and Prometheus queries
 *  (src/monitoring/prometheus.py), so live and history share one list. */

export type Fmt = 'tps' | 'int' | 'pct' | 'secs' | 'tokens' | 'rate';

export interface MetricDef {
  key: string;
  fmt: Fmt;
  /** Charts of this metric start at 0 and end here (percentages). */
  yMax?: number;
}

export interface ChartDef {
  id: string;
  /** Metrics this chart can show; the first is the default. */
  metrics: MetricDef[];
}

const m = (key: string, fmt: Fmt, yMax?: number): MetricDef => ({ key, fmt, yMax });

/** The charts of the live and history tabs, in page order. */
export const CHARTS: ChartDef[] = [
  {
    id: 'throughput',
    metrics: [m('gen_tps', 'tps'), m('prompt_tps', 'tps'), m('cached_tps', 'tps')],
  },
  {
    id: 'requests',
    metrics: [m('running', 'int'), m('waiting', 'int'), m('req_per_min', 'rate')],
  },
  {
    id: 'ttft',
    metrics: [m('ttft_p95', 'secs'), m('ttft_p50', 'secs'), m('ttft', 'secs'), m('queue', 'secs'), m('queue_p95', 'secs'), m('prefill', 'secs')],
  },
  {
    id: 'latency',
    metrics: [m('e2e_p95', 'secs'), m('e2e_p50', 'secs'), m('e2e', 'secs'), m('decode', 'secs'), m('itl_p95', 'secs'), m('itl', 'secs')],
  },
  {
    id: 'memory',
    metrics: [m('kv_usage', 'pct', 1), m('cache_hit_rate', 'pct', 1), m('spec_accept', 'pct', 1)],
  },
  {
    id: 'finish',
    metrics: [m('fin_stop', 'rate'), m('fin_length', 'rate'), m('fin_error', 'rate'), m('preempt_per_min', 'rate')],
  },
  {
    id: 'sizes',
    metrics: [m('prompt_len_p50', 'tokens'), m('prompt_len_p95', 'tokens'), m('gen_len_p50', 'tokens'), m('gen_len_p95', 'tokens')],
  },
];

/** Colors for the "one server, several metrics" view: distinct from each
 *  other, in metric order. Same validated set as the server colors. */
export const METRIC_COLORS = ['var(--viz-answer)', 'var(--viz-thinking)', 'var(--viz-tools)', 'var(--viz-prep)', 'var(--viz-wait)', 'var(--viz-unsplit)'];
