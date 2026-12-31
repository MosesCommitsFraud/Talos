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
import {
  BookOpenIcon, FileTextIcon, MessageSquareTextIcon, PlugIcon, SettingsIcon, SparklesIcon, TerminalIcon, WrenchIcon,
  type Icon,
} from '@/lib/icons';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { ContextRing } from './ContextMeter';
import { PaneEmpty } from './PaneEmpty';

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

const ICONS: Record<ContextCategory, Icon> = {
  messages: MessageSquareTextIcon, toolResults: TerminalIcon, documents: FileTextIcon, knowledge: BookOpenIcon,
  system: SettingsIcon, tools: WrenchIcon, mcpTools: PlugIcon, skills: SparklesIcon,
};
const hue = (key: ContextCategory) => `var(--cat-${key})`;

function Heading({ children, end }: { children: React.ReactNode; end?: React.ReactNode }) {
  return (
    <div className="flex h-5 items-center justify-between gap-2 text-xs text-muted-foreground">
      <h3 className="min-w-0 truncate">{children}</h3>
      {end}
    </div>
  );
}

const Dot = () => <span aria-hidden className="size-0.5 shrink-0 rounded-full bg-icon-muted" />;

/** The kind the pointer is on, wherever it is on: the bar, the map or the list
 *  all bring it out and let the others step back. */
interface Focus { on: ContextCategory | null; set: (key: ContextCategory | null) => void }

const dimmed = (focus: Focus, key: ContextCategory) => focus.on !== null && focus.on !== key;

function Tray({ tile, focus, name, share }: { tile: Tile; focus: Focus; name: string; share: string }) {
  const Mark = ICONS[tile.key];
  const size = formatTokens(tile.value);
  return (
    <div
      className="absolute p-px"
      style={{ left: `${tile.x}%`, top: `${tile.y}%`, width: `${tile.w}%`, height: `${tile.h}%` }}
      title={`${name} · ${size} (${share})`}
      onPointerEnter={() => focus.set(tile.key)}
    >
      <div className={cn('ctx-tile size-full overflow-hidden rounded-sm', dimmed(focus, tile.key) && 'is-dim', focus.on === tile.key && 'is-on')} style={{ '--cat': hue(tile.key) } as React.CSSProperties}>
        <div className="ctx-tile-mark size-full items-center justify-center"><Mark className="size-3.5 text-(--cat)" /></div>
        <div className="ctx-tile-words size-full flex-col justify-between px-1.5 py-1">
          <div className="flex min-w-0 items-center gap-1.5 text-2xs leading-3.5 font-medium">
            <Mark className="size-3 shrink-0 text-(--cat)" /><span className="truncate">{name}</span>
          </div>
          <div className="ctx-tile-figures min-w-0 items-end gap-1.5 leading-4">
            <span className="text-base leading-4 font-medium tabular-nums">{share}</span>
            <span className="truncate text-[0.625rem] leading-3.5 text-faint tabular-nums">{size}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function TurnBars({ turns }: { turns: ContextTurn[] }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'added' | 'total'>('added');
  const [hovered, setHovered] = useState<number | null>(null);
  const values = turns.map((turn) => Math.max(0, turn[mode]));
  const top = Math.max(1, ...values);
  const at = hovered ?? turns.length - 1;
  const shown = turns[at];
  return (
    <section className="flex flex-col gap-1">
      <Heading
        end={(
          <div role="radiogroup" aria-label={t('contextPane.perTurn')} className="flex gap-0.5">
            {(['added', 'total'] as const).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={m === mode} onClick={() => setMode(m)} className={cn('h-4.5 rounded-xs px-1 text-2xs outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring', m === mode ? 'font-medium text-muted-foreground' : 'text-faint')}>
                {t(`contextPane.${m}`)}
              </button>
            ))}
          </div>
        )}
      >
        {t('contextPane.perTurn')}
      </Heading>
      <div className="rounded-md bg-layer-1 px-2.5 pt-2 pb-1.5 shadow-hairline-muted">
        <div className="flex h-11 items-end gap-0.5" onPointerLeave={() => setHovered(null)}>
          {turns.map((turn, i) => (
            <div key={turn.id} className="flex h-full min-w-px max-w-7 flex-1 items-end" onPointerEnter={() => setHovered(i)}>
              <div className={cn('w-full rounded-[1px]', i === at ? 'bg-foreground' : 'bg-icon-muted/60')} style={{ height: `max(2px, ${(values[i] / top) * 100}%)` }} />
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex items-center gap-3 text-2xs text-faint">
          <span className="fade-end min-w-0 flex-1">#{at + 1} · {shown.question}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{mode === 'added' && shown.added > 0 && '+'}{formatTokens(shown[mode])}</span>
        </div>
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
  const map = useMemo(() => (parts.length > 0 ? tiles(parts, 4) : []), [parts]);
  const [on, set] = useState<ContextCategory | null>(null);
  const focus: Focus = { on, set };
  const compactAt = caps?.compact_threshold ? caps.compact_threshold * 100 : null;
  const name = (key: ContextCategory) => t(`contextMeter.categories.${key}`);
  const filled = parts.reduce((sum, p) => sum + p.value, 0) || 1;
  const share = (value: number) => formatPercent((value / filled) * 100);

  if (used == null) return <PaneEmpty>{t('contextPane.empty')}</PaneEmpty>;
  return (
    <div className="@container flex flex-col gap-3.5 px-3.5 pt-4 pb-8 @sm:px-5" onPointerLeave={() => set(null)}>
      <section>
        <div className="flex h-6 items-center gap-1.75">
          <ContextRing percent={percent} />
          <span className="text-[1rem] leading-5 font-medium tabular-nums">{formatPercent(percent)}</span>
          <Dot />
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground tabular-nums">
            {formatTokens(used)} / {formatTokens(max)}
          </span>
          <span className="text-2xs text-faint" title={t(exact ? 'contextMeter.exactHint' : 'contextMeter.estimatedHint')}>
            {t(exact ? 'contextMeter.exact' : 'contextMeter.estimated')}
          </span>
        </div>
        <div
          className="relative mt-2 h-2"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-label={t('contextMeter.usage')}
          onPointerLeave={() => set(null)}
        >
          <div className="absolute inset-x-0 top-0.5 h-1 rounded-[1.5px] bg-layer-2" />
          <div className="absolute start-0 top-0.5 flex h-1 gap-px transition-[width] duration-350 ease-out motion-reduce:transition-none" style={{ width: `${percent}%` }}>
            {parts.map((part) => (
              <span key={part.key} title={name(part.key)} onPointerEnter={() => set(part.key)} className={cn('min-w-0 rounded-[1px]', dimmed(focus, part.key) && 'opacity-35')} style={{ flex: `${part.value} 1 0`, background: hue(part.key) }} />
            ))}
            {parts.length === 0 && <span className="flex-1 rounded-[1px] bg-icon" />}
          </div>
          {compactAt && <span aria-hidden className="absolute inset-y-0 w-[1.5px] rounded-full bg-faint" style={{ left: `${compactAt}%` }} />}
        </div>
        <p className="mt-2 text-xs text-balance text-faint">
          {compactAt ? t('contextPane.compactsAt', { percent: formatPercent(compactAt) }) : t('contextMeter.hint')}
        </p>
      </section>

      {map.length > 0 && (
        <section className="flex flex-col gap-1" onPointerLeave={() => set(null)}>
          <Heading>{t('contextPane.filledWith')}</Heading>
          <div className="rounded-[7px] bg-layer-1 p-[3px] shadow-hairline-muted">
            <div className="relative h-24">
              {map.map((tile) => <Tray key={tile.key} tile={tile} focus={focus} name={name(tile.key)} share={share(tile.value)} />)}
            </div>
          </div>
        </section>
      )}

      {turns.length > 1 && <TurnBars turns={turns} />}

      {parts.length > 0 && (['chat', 'setup'] as const).map((group) => {
        const rows = parts.filter((part) => CONTEXT_GROUPS[group].includes(part.key));
        if (rows.length === 0) return null;
        return (
          <section key={group} className="flex flex-col gap-1">
            <Heading end={<span className="text-2xs text-faint tabular-nums">{formatTokens(rows.reduce((sum, p) => sum + p.value, 0))}</span>}>
              {t(`contextPane.${group}`)}
            </Heading>
            <div className="overflow-hidden rounded-md bg-background shadow-hairline" onPointerLeave={() => set(null)}>
              {rows.map((part) => {
                const Mark = ICONS[part.key];
                return (
                  <div
                    key={part.key}
                    onPointerEnter={() => set(part.key)}
                    className={cn('flex h-7 items-center gap-2 px-3 text-sm leading-4 not-first:border-t-[0.5px] not-first:border-border-muted', dimmed(focus, part.key) && '*:opacity-60', on === part.key && 'bg-hover')}
                  >
                    <Mark className="size-3.5 shrink-0" style={{ color: hue(part.key) }} />
                    <span className="min-w-0 flex-1 truncate">{name(part.key)}</span>
                    <span aria-hidden className="h-[3px] w-[18%] min-w-11 shrink-0 overflow-hidden rounded-full bg-layer-3">
                      <span className="block h-full min-w-0.5 rounded-full" style={{ width: `${(part.value / filled) * 100}%`, background: hue(part.key) }} />
                    </span>
                    <span className="w-11 shrink-0 text-end font-medium tabular-nums">{formatTokens(part.value)}</span>
                    <span className="w-9 shrink-0 text-end text-2xs text-faint tabular-nums">{share(part.value)}</span>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
