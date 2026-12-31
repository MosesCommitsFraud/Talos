import { useTranslation } from 'react-i18next';
import type { Role, Server } from '@/api/monitoring';

/** One color per server, from the validated categorical set the metrics panel
 *  uses (styles/tokens.css --viz-*). The order follows the server list, which
 *  the backend sorts main model first, so the main model is always blue. */
const PALETTE = ['var(--viz-answer)', 'var(--viz-thinking)', 'var(--viz-tools)', 'var(--viz-prep)', 'var(--viz-wait)'];

export function serverColor(index: number): string {
  return PALETTE[index % PALETTE.length];
}

export const ROLE_ORDER: Role[] = ['main', 'utility', 'task', 'research', 'subagent', 'vlm', 'embedding', 'reranker', 'asr'];

export function serverName(s: Server): string {
  if (s.model_name) return s.model_name;
  if (s.labels.length) return s.labels[0];
  try {
    return new URL(s.root).host;
  } catch {
    return s.root;
  }
}

export function hostOf(s: Server): string {
  try {
    return new URL(s.root).host;
  } catch {
    return s.root;
  }
}

/** Number formatting for the page, in the UI language. */
export function useFmt() {
  const { i18n } = useTranslation();
  const lang = i18n.language;
  const n = (v: number, digits = 0) =>
    v.toLocaleString(lang, { maximumFractionDigits: digits, minimumFractionDigits: 0 });
  return {
    n,
    int: (v: number | null | undefined) => (v == null ? '–' : n(Math.round(v))),
    tps: (v: number | null | undefined) => (v == null ? '–' : n(v, v < 10 ? 1 : 0)),
    pct: (v: number | null | undefined) => (v == null ? '–' : `${n(v * 100, v < 0.1 ? 1 : 0)} %`),
    secs: (v: number | null | undefined) => {
      if (v == null) return '–';
      if (v < 1) return `${n(v * 1000)} ms`;
      if (v < 60) return `${n(v, 1)} s`;
      const m = Math.floor(v / 60);
      return `${m} min ${Math.round(v % 60)} s`;
    },
    // German compact notation does not shorten thousands ("636.388,7"), so
    // below a million plain whole numbers read better in every language.
    compact: (v: number | null | undefined) =>
      v == null
        ? '–'
        : Math.abs(v) < 1e6
          ? n(Math.round(v))
          : new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(v),
    tokens: (v: number | null | undefined) =>
      v == null
        ? '–'
        : Math.abs(v) < 10_000
          ? n(Math.round(v))
          : new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(v),
    rate: (v: number | null | undefined) => (v == null ? '–' : n(v, v < 10 ? 1 : 0)),
    clock: (t: number) => new Date(t * 1000).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    clockShort: (t: number) => new Date(t * 1000).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }),
    dayTime: (t: number) =>
      new Date(t * 1000).toLocaleString(lang, { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
  };
}

/* The columns of the live tables, shared with their loading state. */
export const SERVER_HEADS = ['server', 'running', 'waiting', 'kv', 'genTps', 'promptTps', 'ttft', 'last15'];
export const SERVER_COLS = '@3xl/table:grid-cols-[minmax(10rem,1.6fr)_4.5rem_4.5rem_4.5rem_5rem_5rem_4.5rem_6.5rem]';
export const CALL_HEADS = ['user', 'model', 'phase', 'elapsed', 'ttft', 'speed'];
export const CALL_COLS = '@xl/table:grid-cols-[minmax(6.5rem,1fr)_minmax(6.5rem,1fr)_5.5rem_4rem_4rem_4.5rem]';
