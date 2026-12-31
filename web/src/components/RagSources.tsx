import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DatabaseIcon, FileTextIcon, GlobeIcon, SparklesIcon } from '@/lib/icons';
import { dataHost, groundEntries, type Entry, type TurnGround } from '@/lib/turnSources';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { SiteAvatar, siteHost } from './Citations';
import { FileTypeIcon } from './FileTypeIcon';

export const DATA_ICONS: Record<string, typeof DatabaseIcon> = {
  sql: DatabaseIcon,
  knowledge: FileTextIcon,
  web: GlobeIcon,
};

/** One source's mark, the same round 16 px tile for all of them: a site's icon
 *  or a figure fills it, a glyph stands on it. */
export function SourceMark({ entry, className }: { entry: Entry; className?: string }) {
  const host = entry.type === 'web' ? siteHost(entry.c) : entry.type === 'data' ? dataHost(entry.s) : null;
  if (host) return <SiteAvatar site={host} className={cn('size-4 text-[9px]', className)} />;
  const figure = entry.type === 'file' && entry.g.kind === 'image' ? entry.g.passages[0].image_url : undefined;
  const Icon = entry.type === 'data' ? (DATA_ICONS[entry.s.kind] ?? SparklesIcon) : null;
  return (
    <span aria-hidden className={cn('relative flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-full bg-background text-icon', className)}>
      {figure ? <img src={figure} alt="" loading="lazy" className="size-full object-cover" />
        : Icon ? <Icon className="size-2.5" />
        : <FileTypeIcon path={entry.type === 'file' ? entry.g.label : ''} className="size-2.5" />}
      <span className="absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_0.5px_var(--border)]" />
    </span>
  );
}

/** What a mark shows, so that the chip does not show the same one twice. */
function markOf(entry: Entry): string {
  if (entry.type === 'web') return siteHost(entry.c);
  if (entry.type === 'data') return dataHost(entry.s) ?? entry.s.kind;
  return entry.g.kind === 'image' ? entry.key : (/\.\w+$/.exec(entry.g.label)?.[0].toLowerCase() ?? '');
}

/** "5 Quellen" under an answer: the marks of the first three that differ,
 *  tucked under each other, and how many there are. */
export function SourcesChip({ entries, open, onClick }: { entries: Entry[]; open: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  const marks = [...new Map([...entries].reverse().map((e) => [markOf(e), e])).values()].reverse().slice(0, 3);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className={cn('sources-chip flex h-5 shrink-0 cursor-default items-center gap-1.5 rounded-full ps-0.5 pe-2 text-xs', open && 'is-open')}
    >
      <span className="flex">
        {marks.map((entry, i) => (
          // The first lies on top; the ring is the chip's own colour.
          <span key={entry.key} className="relative flex rounded-full shadow-[0_0_0_1.5px_var(--ground)] not-first:-ms-[3px]" style={{ zIndex: marks.length - i }}>
            <SourceMark entry={entry} />
          </span>
        ))}
      </span>
      <span className="tabular-nums">{t('messages.sourcesCount', { count: entries.length })}</span>
    </button>
  );
}

/** The row under an answer: what it rests on and its actions. The sources open
 *  as a tab of the card beside the chat; a second click closes it again. */
export function TurnSources({ id, sources, web, data, lead, children }: TurnGround & {
  /** Stands right after the sources, always in sight. */
  lead?: ReactNode;
  children?: ReactNode;
}) {
  const open = useUi((s) => s.dock === 'sources' && s.turnSources?.id === id);
  const openSources = useUi((s) => s.openSources);
  const closeTab = useUi((s) => s.closeDockTab);
  const entries = useMemo(() => groundEntries({ sources, web, data }), [sources, web, data]);

  if (entries.length === 0 && !lead && !children) return null;
  return (
    <div data-seg="footer" className={cn('flex h-7 min-w-0 items-center gap-1', entries.length === 0 && '-ms-[3px]')}>
      {entries.length > 0 && (
        <SourcesChip
          entries={entries}
          open={open}
          onClick={() => (open ? closeTab('sources') : openSources({ id, sources, web, data }))}
        />
      )}
      {lead}
      {children}
    </div>
  );
}
