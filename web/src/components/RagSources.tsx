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

/** One source's mark. The tile is the same for all of them, and so is what
 *  stands on it: a site's icon, a figure or a glyph, 12 px each. */
export function SourceMark({ entry, className }: { entry: Entry; className?: string }) {
  const host = entry.type === 'web' ? siteHost(entry.c) : entry.type === 'data' ? dataHost(entry.s) : null;
  const figure = entry.type === 'file' && entry.g.kind === 'image' ? entry.g.passages[0].image_url : undefined;
  const Icon = entry.type === 'data' ? (DATA_ICONS[entry.s.kind] ?? SparklesIcon) : null;
  return (
    <span aria-hidden className={cn('flex size-4 shrink-0 items-center justify-center rounded-sm bg-background text-icon', className)}>
      {host ? <SiteAvatar site={host} className="size-3 rounded-[2px] text-[8px]" />
        : figure ? <img src={figure} alt="" loading="lazy" className="size-3 rounded-[2px] object-cover" />
        : Icon ? <Icon className="size-3" />
        : <FileTypeIcon path={entry.type === 'file' ? entry.g.label : ''} className="size-3" />}
    </span>
  );
}

/** "5 Quellen" under an answer: up to three marks side by side, and how
 *  many there are. */
export function SourcesChip({ entries, open, onClick }: { entries: Entry[]; open: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className={cn('sources-chip group/chip flex h-5 shrink-0 cursor-default items-center gap-1.5 rounded-md ps-0.5 pe-1.5 text-xs', open && 'is-open')}
    >
      <span className="flex gap-0.5">
        {entries.slice(0, 3).map((entry) => <SourceMark key={entry.key} entry={entry} />)}
      </span>
      <span className="tabular-nums">{t('messages.sourcesCount', { count: entries.length })}</span>
    </button>
  );
}

/** The row under an answer: its actions and what it rests on. The sources open
 *  as a tab of the card beside the chat; a second click closes it again. */
export function TurnSources({ id, sources, web, data, lead, children }: TurnGround & {
  /** Stands before the sources, always in sight. */
  lead?: ReactNode;
  children?: ReactNode;
}) {
  const open = useUi((s) => s.dock === 'sources' && s.turnSources?.id === id);
  const openSources = useUi((s) => s.openSources);
  const closeTab = useUi((s) => s.closeDockTab);
  const entries = useMemo(() => groundEntries({ sources, web, data }), [sources, web, data]);

  if (entries.length === 0 && !lead && !children) return null;
  return (
    <div data-seg="footer" className="-ms-[3px] flex h-7 min-w-0 items-center gap-1">
      {lead}
      {entries.length > 0 && (
        <SourcesChip
          entries={entries}
          open={open}
          onClick={() => (open ? closeTab('sources') : openSources({ id, sources, web, data }))}
        />
      )}
      {children}
    </div>
  );
}
