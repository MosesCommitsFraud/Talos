import type { ContextCategory } from '@/api/types';
import { useChat, type UiMessage } from '@/state/chat';

/** What a category belongs to: the conversation, or what Talos brings along
 *  before the first word. The order only breaks ties between equal sizes. */
export const CONTEXT_GROUPS: Record<'chat' | 'setup', readonly ContextCategory[]> = {
  chat: ['messages', 'toolResults', 'documents', 'knowledge'],
  setup: ['system', 'tools', 'mcpTools', 'skills'],
};
const CATEGORY_ORDER: readonly ContextCategory[] = [...CONTEXT_GROUPS.setup, ...CONTEXT_GROUPS.chat];

export interface ContextUsage {
  /** Tokens in the window after the latest turn; null before any was counted. */
  used: number | null;
  max: number | null;
  /** 0 to 100. */
  percent: number;
  /** Counted by the model's tokenizer rather than estimated. */
  exact: boolean;
  /** What fills the window, largest first. Empty while a turn is running. */
  parts: Array<{ key: ContextCategory; value: number }>;
}

type Metrics = NonNullable<UiMessage['metrics']>;

/** The window's fill for one turn. `context_tokens` is the last round's full
 *  prompt. `input_tokens` is deliberately not a fallback: it sums every agent
 *  round, so a turn with tools would show many times the real window. Turns
 *  without the count are derived from the backend's percentage. */
function usedTokens(m: Metrics): number | null {
  if (m.context_tokens != null) return m.context_tokens;
  return m.context_length != null && m.context_percent != null
    ? Math.round((m.context_percent / 100) * m.context_length)
    : null;
}

export function contextUsage(messages: UiMessage[]): ContextUsage {
  // From the end, so a long chat costs nothing: this runs on every token.
  let metrics: Metrics | undefined;
  for (let i = messages.length - 1; i >= 0 && !metrics; i -= 1) {
    if (messages[i].metrics?.context_percent != null) metrics = messages[i].metrics;
  }
  if (!metrics) return { used: null, max: null, percent: 0, exact: false, parts: [] };
  const used = usedTokens(metrics);
  const max = metrics.context_length ?? null;
  const raw = used != null && max ? (used / max) * 100 : metrics.context_percent ?? 0;
  const breakdown = metrics.context_breakdown ?? {};
  return {
    used,
    max,
    percent: Math.max(0, Math.min(100, raw)),
    exact: metrics.usage_source === 'real',
    parts: CATEGORY_ORDER
      .map((key) => ({ key, value: breakdown[key] ?? 0 }))
      .filter((part) => part.value > 0)
      .sort((a, b) => b.value - a.value),
  };
}

export interface ContextTurn {
  id: string;
  /** The question that started the turn. */
  question: string;
  total: number;
  /** Against the turn before; negative after the chat was compacted. */
  added: number;
}

/** The window after each answered turn, oldest first. */
export function contextTurns(messages: UiMessage[]): ContextTurn[] {
  const turns: ContextTurn[] = [];
  let question = '';
  for (const message of messages) {
    if (message.role === 'user') question = message.content;
    const total = message.metrics ? usedTokens(message.metrics) : null;
    if (total == null) continue;
    const last = turns.at(-1);
    turns.push({ id: message.id, question, total, added: total - (last?.total ?? 0) });
  }
  return turns;
}

/** Read as text so the header does not re-render with every streamed token. */
export function useContextUsage(): ContextUsage {
  const packed = useChat((s) => JSON.stringify(contextUsage(s.messages)));
  return JSON.parse(packed) as ContextUsage;
}

export function formatTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '0';
  const digits = (n: number, max: number) => n.toLocaleString(undefined, { maximumFractionDigits: max });
  const size = Math.abs(value);
  if (size < 1_000) return digits(value, 0);
  if (size < 10_000) return `${digits(value / 1_000, 1)}k`;
  if (size < 1_000_000) return `${digits(value / 1_000, 0)}k`;
  return `${digits(value / 1_000_000, 1)}m`;
}

export const formatPercent = (value: number) =>
  `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 })} %`;
