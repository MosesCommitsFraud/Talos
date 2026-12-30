import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchCapabilities } from '@/api/client';
import type { ContextCategory } from '@/api/types';
import {
  CONTEXT_GROUPS,
  contextTurns,
  contextUsage,
  formatPercent,
  formatTokens,
  type ContextTurn,
} from '@/lib/contextUsage';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { ContextRing, usageColor } from './ContextMeter';
import { Segmented } from './ui/segmented';

interface Part { key: ContextCategory; value: number }
interface Tile extends Part { x: number; y: number; w: number; h: number }

/** Lays the parts out as tiles whose area is their share. Each step fills one
 *  strip along the shorter side, adding tiles as long as that makes them more
 *  square. `parts` come largest first; the result is in percent of the box. */
function tiles(parts: Part[], ratio: number): Tile[] {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  const placed: Tile[] = [];
  let [x, y, w, h] = [0, 0, ratio, 1];
  let rest = parts.map((p) => ({ ...p, area: (p.value / total) * ratio }));
  while (rest.length > 0) {
    const side = Math.min(w, h);
    const worst = (n: number) => {
      const strip = rest.slice(0, n);
      const depth = strip.reduce((sum, p) => sum + p.area, 0) / side;
      return Math.max(...strip.map((p) => Math.max(depth / (p.area / depth), p.area / depth / depth)));
    };
    let n = 1;
    while (n < rest.length && worst(n + 1) <= worst(n)) n += 1;
    const strip = rest.slice(0, n);
    const depth = strip.reduce((sum, p) => sum + p.area, 0) / side;
    let at = 0;
    for (const { key, value, area } of strip) {
      const length = area / depth;
      const box = w >= h ? { x, y: y + at, w: depth, h: length } : { x: x + at, y, w: length, h: depth };
      placed.push({ key, value, x: (box.x / ratio) * 100, y: box.y * 100, w: (box.w / ratio) * 100, h: box.h * 100 });
      at += length;
    }
    if (w >= h) { x += depth; w -= depth; } else { y += depth; h -= depth; }
    rest = rest.slice(n);
  }
  return placed;
}

/** One hue for one quantity: the larger the share, the stronger the tint. */
const tint = (rank: number) => `color-mix(in oklab, var(--primary) ${Math.max(10, 58 - rank * 9)}%, var(--layer-2))`;

function Heading({ children }: { children: React.ReactNode }) {
  return <h3 className="flex h-7 items-center text-xs font-medium text-faint">{children}</h3>;
}

function TurnBars({ turns }: { turns: ContextTurn[] }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'total' | 'added'>('total');
  const [hovered, setHovered] = useState<ContextTurn | null>(null);
  const values = turns.map((turn) => Math.max(0, turn[mode]));
  const top = Math.max(1, ...values);
  const shown = hovered ?? turns.at(-1)!;
  return (
    <section>
      <div className="flex items-center justify-between gap-2 pb-2">
        <Heading>{t('contextPane.perTurn')}</Heading>
        <Segmented<'total' | 'added'>
          size="sm"
          label={t('contextPane.perTurn')}
          value={mode}
          onChange={setMode}
          options={[
            { value: 'total', label: t('contextPane.total') },
            { value: 'added', label: t('contextPane.added') },
          ]}
        />
      </div>
      <div className="flex h-20 items-end gap-0.5" onPointerLeave={() => setHovered(null)}>
        {turns.map((turn, i) => (
          <div
            key={turn.id}
            className="group/bar flex h-full min-w-px max-w-6 flex-1 items-end"
            onPointerEnter={() => setHovered(turn)}
          >
            <div
              className={cn('w-full rounded-t-xs bg-layer-4 group-hover/bar:bg-icon', turn === shown && 'bg-icon')}
              style={{ height: `max(2px, ${(values[i] / top) * 100}%)` }}
            />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-3 border-t border-border-muted pt-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {turns.indexOf(shown) + 1}. {shown.question}
        </span>
        <span className="shrink-0 text-foreground tabular-nums">
          {mode === 'added' && shown.added > 0 && '+'}{formatTokens(shown[mode])}
        </span>
      </div>
    </section>
  );
}

/** The Context tab: what fills the model's window, how close it is to being
 *  compacted, and which turn brought how much. */
export function ContextPane() {
  const { t } = useTranslation();
  const messages = useChat((s) => s.messages);
  const { data: caps } = useQuery({ queryKey: ['capabilities'], queryFn: fetchCapabilities, staleTime: 60_000 });
  const { used, max, percent, exact, parts } = useMemo(() => contextUsage(messages), [messages]);
  const turns = useMemo(() => contextTurns(messages), [messages]);
  const map = useMemo(() => (parts.length > 0 ? tiles(parts, 2.1) : []), [parts]);
  const compactAt = caps?.compact_threshold ? caps.compact_threshold * 100 : null;
  const name = (key: ContextCategory) => t(`contextMeter.categories.${key}`);
  const whole = Math.max(max ?? 0, 1);

  if (used == null) {
    return <p className="px-6 py-16 text-center text-sm text-faint">{t('contextPane.empty')}</p>;
  }
  return (
    <div className="flex flex-col gap-6 px-5 pt-5 pb-8">
      <section>
        <div className="flex items-center gap-2.5">
          <ContextRing percent={percent} className="size-5" />
          <span className="text-xl font-medium tabular-nums">{formatPercent(percent)}</span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground tabular-nums">
            {formatTokens(used)} / {formatTokens(max)}
          </span>
          <span
            className="text-xs text-faint"
            title={t(exact ? 'contextMeter.exactHint' : 'contextMeter.estimatedHint')}
          >
            {t(exact ? 'contextMeter.exact' : 'contextMeter.estimated')}
          </span>
        </div>
        <div
          className="relative mt-3 h-1 rounded-full bg-layer-3"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-label={t('contextMeter.usage')}
        >
          <div
            className="h-full rounded-full transition-[width] duration-350 ease-out motion-reduce:transition-none"
            style={{ width: `${percent}%`, background: usageColor(percent) }}
          />
          {compactAt && (
            <span aria-hidden className="absolute -inset-y-1 w-[1.5px] bg-faint" style={{ left: `${compactAt}%` }} />
          )}
        </div>
        <p className="mt-3 text-xs text-faint">
          {compactAt ? t('contextPane.compactsAt', { percent: formatPercent(compactAt) }) : t('contextMeter.hint')}
        </p>
      </section>

      {map.length > 0 && (
        <section className="relative h-44 overflow-hidden rounded-lg bg-layer-1 shadow-field">
          {map.map((tile, rank) => (
            <div
              key={tile.key}
              className="absolute p-[1.5px]"
              style={{ left: `${tile.x}%`, top: `${tile.y}%`, width: `${tile.w}%`, height: `${tile.h}%` }}
              title={`${name(tile.key)}: ${formatTokens(tile.value)}`}
            >
              <div className="@container size-full overflow-hidden rounded-sm" style={{ background: tint(rank) }}>
                <div className="hidden p-2 text-xs leading-4 @[4.5rem]:block">
                  <div className="truncate font-medium">{name(tile.key)}</div>
                  <div className="text-foreground/65 tabular-nums">{formatTokens(tile.value)}</div>
                </div>
              </div>
            </div>
          ))}
        </section>
      )}

      {turns.length > 1 && <TurnBars turns={turns} />}

      {parts.length > 0 && (['chat', 'setup'] as const).map((group) => {
        const rows = parts.filter((part) => CONTEXT_GROUPS[group].includes(part.key));
        if (rows.length === 0) return null;
        return (
          <section key={group}>
            <Heading>{t(`contextPane.${group}`)}</Heading>
            {rows.map((part) => (
              <div key={part.key} className="flex h-8 items-center gap-2.5 border-t border-border-muted text-sm">
                <span aria-hidden className="size-2 shrink-0 rounded-xs" style={{ background: tint(parts.indexOf(part)) }} />
                <span className="min-w-0 flex-1 truncate">{name(part.key)}</span>
                <span className="text-faint tabular-nums">{formatPercent((part.value / whole) * 100)}</span>
                <span className="w-12 text-end text-muted-foreground tabular-nums">{formatTokens(part.value)}</span>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
