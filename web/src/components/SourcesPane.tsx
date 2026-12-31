import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RagSource } from '@/api/types';
import { ArrowUpRightIcon, ChevronDownIcon } from '@/lib/icons';
import { fmtRange, groundEntries, ragPage, type Entry, type SourceGroup, type TurnGround } from '@/lib/turnSources';
import { safeExternalUrl } from '@/lib/uiFrame';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { siteHost } from './Citations';
import { SourceMark, SourcesChip } from './RagSources';
import { Collapse } from './ui/collapse';

const ROW =
  'group/source flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-start text-sm leading-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

/** What a row says: the name over where it is from. */
function Words({ name, from }: { name: string; from: React.ReactNode }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="fade-end block text-foreground">{name}</span>
      <span className="fade-end block text-xs text-faint">{from}</span>
    </span>
  );
}

/** One passage the model was given: where in the file it stands and its first
 *  lines. A click shows all of it. */
function Passage({ group, s, index }: { group: SourceGroup; s: RagSource; index: number }) {
  const { t, i18n } = useTranslation();
  const openLightbox = useUi((st) => st.openLightbox);
  const [expanded, setExpanded] = useState(false);
  const page = ragPage(s);
  const text = s.snippet.trim();
  const title =
    s.modality === 'video'
      ? (fmtRange(s.start, s.end) ?? t('messages.chunkN', { n: index + 1 }))
      : page != null
        ? t('messages.chunkPage', { page })
        : t('messages.chunkN', { n: index + 1 });
  const link = s.deeplink || s.video_url;
  return (
    <article className="ms-6.5 min-w-0 rounded-lg px-2 py-1.5 hover:bg-hover">
      <header className="flex items-center gap-2 text-sm leading-4">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className="fade-end min-w-0 flex-1 text-start text-foreground outline-none focus-visible:underline">
          {title}
        </button>
        {link && (
          <a href={link} target="_blank" rel="noreferrer" aria-label={t('messages.openVideoAt')} title={t('messages.openVideoAt')} className="text-icon-muted hover:text-icon">
            <ArrowUpRightIcon className="size-4" />
          </a>
        )}
        <span className="shrink-0 text-xs text-faint tabular-nums">
          {t('messages.chunkChars', { count: text.length, n: text.length.toLocaleString(i18n.language) })}
        </span>
      </header>
      {s.modality === 'image' && s.image_url && (
        <button type="button" onClick={() => openLightbox({ src: s.image_url!, label: group.label })} aria-label={t('messages.viewImage')} className="mt-1.5 block w-full overflow-hidden rounded-md bg-layer-1">
          <img src={s.image_url} alt="" loading="lazy" className="max-h-40 w-full object-contain" />
        </button>
      )}
      {text && (
        <p
          onClick={() => { if (!window.getSelection()?.toString()) setExpanded((v) => !v); }}
          className={cn('selectable mt-1 text-xs leading-4.5 break-words whitespace-pre-line text-muted-foreground', !expanded && 'line-clamp-3')}
        >
          {text}
        </p>
      )}
    </article>
  );
}

/** A file of the knowledge base; it opens to the passages read from it. */
function FileSource({ entry, group, startsOpen }: { entry: Entry; group: SourceGroup; startsOpen: boolean }) {
  const { t } = useTranslation();
  const openLightbox = useUi((s) => s.openLightbox);
  const [open, setOpen] = useState(startsOpen);
  const figure = group.kind === 'image' ? group.passages[0].image_url : undefined;
  if (figure) {
    return (
      <button type="button" onClick={() => openLightbox({ src: figure, label: group.label })} title={group.label} className={cn(ROW, 'hover:bg-hover')}>
        <SourceMark entry={entry} />
        <Words name={group.label} from={`${t('messages.figure')} · ${group.passages[0].filename}`} />
      </button>
    );
  }
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={group.label} className={cn(ROW, 'hover:bg-hover')}>
        <SourceMark entry={entry} className="bg-transparent" />
        <Words name={group.label} from={t(group.kind === 'video' ? 'sources.video' : 'sources.file')} />
        <span className={cn('shrink-0 text-xs tabular-nums', open ? 'text-foreground' : 'text-faint')}>
          {t('sources.passages', { count: group.passages.length })}
        </span>
        <ChevronDownIcon className={cn('size-4 shrink-0 text-icon-muted transition-transform duration-200', !open && '-rotate-90')} />
      </button>
      <Collapse open={open}>
        <div className="pt-0.5 pb-1.5">
          {group.passages.map((s, i) => <Passage key={i} group={group} s={s} index={i} />)}
        </div>
      </Collapse>
    </div>
  );
}

function SourceRow({ entry, alone }: { entry: Entry; alone: boolean }) {
  const { t } = useTranslation();
  if (entry.type === 'file') return <FileSource entry={entry} group={entry.g} startsOpen={alone} />;
  const web = entry.type === 'web';
  const href = web ? entry.c.url : entry.s.ref && safeExternalUrl(entry.s.ref);
  const body = web ? (
    <Words name={entry.c.title || siteHost(entry.c)} from={[siteHost(entry.c), entry.c.published].filter(Boolean).join(' · ')} />
  ) : (
    <Words name={entry.s.label} from={t(`interactive.kind.${entry.s.kind}`, { defaultValue: entry.s.kind })} />
  );
  const mark = <SourceMark entry={entry} className={web || href ? undefined : 'bg-transparent'} />;
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" title={web ? entry.c.snippet || href : href} className={cn(ROW, 'hover:bg-hover')}>
      {mark}{body}
      <ArrowUpRightIcon className="size-4 shrink-0 text-icon-muted opacity-0 group-hover/source:opacity-100 group-focus-visible/source:opacity-100" />
    </a>
  ) : (
    <div title={entry.type === 'data' ? entry.s.ref : undefined} className={ROW}>{mark}{body}</div>
  );
}

const KINDS = ['web', 'data', 'file'] as const;

/** Every source of a turn. Kinds get a heading once there is more than one. */
export function SourceList({ ground }: { ground: Omit<TurnGround, 'id'> }) {
  const { t } = useTranslation();
  const entries = useMemo(() => groundEntries(ground), [ground]);
  const kinds = KINDS.filter((kind) => entries.some((e) => e.type === kind));
  return (
    <div className="flex flex-col gap-4 p-2">
      {kinds.map((kind) => {
        const rows = entries.filter((e) => e.type === kind);
        return (
          <section key={kind} className="flex min-w-0 flex-col gap-0.5">
            {kinds.length > 1 && (
              <h3 className="flex h-7 items-center gap-1.5 px-2 text-xs text-faint">
                {t(`sources.${kind}s`)} <span className="tabular-nums">{rows.length}</span>
              </h3>
            )}
            {rows.map((entry) => <SourceRow key={entry.key} entry={entry} alone={entries.length === 1} />)}
          </section>
        );
      })}
    </div>
  );
}

/** The Sources tab beside the chat. */
export function SourcesPane() {
  const ground = useUi((s) => s.turnSources);
  return ground && <SourceList key={ground.id} ground={ground} />;
}

/** The same behind a chip, unfolding in place: where there is no card. */
export function FoldedSources({ sources }: { sources: RagSource[] }) {
  const [open, setOpen] = useState(false);
  const ground = useMemo(() => ({ sources, web: [], data: [] }), [sources]);
  const entries = useMemo(() => groundEntries(ground), [ground]);
  if (entries.length === 0) return null;
  return (
    <div className="pt-2">
      <SourcesChip entries={entries} open={open} onClick={() => setOpen((v) => !v)} />
      <Collapse open={open}><SourceList ground={ground} /></Collapse>
    </div>
  );
}
