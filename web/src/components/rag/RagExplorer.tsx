import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftIcon, BracesIcon, DownloadIcon, FileDownIcon, FileTextIcon, PencilIcon, RotateCcwIcon, SearchIcon, Trash2Icon } from '@/lib/icons';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteRagChunk,
  fetchRagChunks,
  fetchRagDocuments,
  type RagChunk,
  ragDocumentExportUrl,
  ragDocumentOriginalUrl,
  searchRagChunks,
  updateRagChunk,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { ragIdParam } from '@/state/ragBase';
import { useUi } from '@/state/ui';
import { askConfirm } from '../ui/ask';
import { Markdown } from '../Markdown';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { Input, Textarea } from '../ui/misc';
import { useActiveRagBase } from './RagBases';

/** One chunk: rendered markdown by default, switches to a textarea editor that
 *  re-embeds the chunk in place on save. */
function ChunkCard({ source, chunk, highlight, ragId }: { source: string; chunk: RagChunk; highlight?: boolean; ragId?: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const openLightbox = useUi((s) => s.openLightbox);
  const [editing, setEditing] = useState(false);
  const [showMeta, setShowMeta] = useState(false);
  const [draft, setDraft] = useState(chunk.content);
  const cardRef = useRef<HTMLDivElement>(null);

  // Re-sync when the underlying chunk changes (e.g. after a save refetch).
  useEffect(() => { if (!editing) setDraft(chunk.content); }, [chunk.content, editing]);

  // Arriving from a search hit: bring the matched chunk into view instead of
  // making the reader hunt for it in a long document.
  useEffect(() => {
    if (highlight) cardRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [highlight]);

  // Prefix-match invalidation: the key now carries the base id, so drop the
  // trailing segments and let react-query match every base/source variant.
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['rag-chunks'] });
  const save = useMutation({
    mutationFn: () => updateRagChunk(source, chunk.id, draft, ragId),
    onSuccess: () => { setEditing(false); void invalidate(); },
  });
  const remove = useMutation({
    mutationFn: () => deleteRagChunk(source, chunk.id, ragId),
    onSuccess: () => { void invalidate(); void queryClient.invalidateQueries({ queryKey: ['rag-documents'] }); },
  });

  const badges = [
    chunk.language && `${chunk.language}`,
    chunk.symbol && `${chunk.symbol}`,
    chunk.modality && chunk.modality !== 'text' && chunk.modality,
    chunk.section_id && `§ ${chunk.section_id.slice(0, 8)}`,
  ].filter(Boolean) as string[];

  // Figure chunks (extracted PDF images) carry the crop's asset URL — preview it
  // so ingest quality is auditable, not just the VLM caption stored as the text.
  const imageUrl = typeof chunk.metadata?.image_url === 'string' ? chunk.metadata.image_url : undefined;

  return (
    <div
      ref={cardRef}
      className={cn(
        'rounded-lg bg-card shadow-hairline-muted transition-colors',
        highlight && 'border-primary/60 ring-1 ring-primary/40',
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-2xs text-muted-foreground">
        <span className="font-mono tabular-nums">#{chunk.seq}</span>
        {badges.map((b) => (
          <span key={b} className="rounded bg-muted px-1.5 py-0.5 font-mono">{b}</span>
        ))}
        <span className="ml-auto tabular-nums">{t('rag.explorer.chars', { n: chunk.content.length })}</span>
        <button
          type="button"
          aria-label={t('rag.explorer.rawMeta')}
          title={t('rag.explorer.rawMeta')}
          onClick={() => setShowMeta((v) => !v)}
          className={cn('hover:text-foreground', showMeta ? 'text-foreground' : 'text-muted-foreground')}
        >
          <BracesIcon className="size-3.5" />
        </button>
        {!editing && (
          <>
            <button
              type="button"
              aria-label={t('rag.explorer.edit')}
              title={t('rag.explorer.edit')}
              onClick={() => { setDraft(chunk.content); setEditing(true); }}
              className="text-muted-foreground hover:text-foreground"
            >
              <PencilIcon className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('rag.explorer.deleteChunk')}
              title={t('rag.explorer.deleteChunk')}
              disabled={remove.isPending}
              onClick={async () => {
                if (await askConfirm(t('rag.explorer.deleteConfirm'), { danger: true })) remove.mutate();
              }}
              className="text-muted-foreground hover:text-destructive-foreground disabled:opacity-50"
            >
              <Trash2Icon className="size-3.5" />
            </button>
          </>
        )}
      </div>

      {showMeta && (
        <pre className="overflow-x-auto border-b bg-muted/40 px-3 py-2 font-mono text-[10px] leading-relaxed whitespace-pre-wrap">
          {JSON.stringify({ id: chunk.id, ...chunk.metadata }, null, 2)}
        </pre>
      )}

      {/* Ingest enrichment that's embedded but never shown in citations — useful
          to see while debugging recall. */}
      {(chunk.context || chunk.aux_terms || chunk.context_error || chunk.aux_terms_error) && !editing && (
        <div className="space-y-1 border-b bg-muted/30 px-3 py-1.5 text-2xs">
          {chunk.context && (
            <div><span className="font-semibold text-muted-foreground">{t('rag.explorer.context')}: </span>{chunk.context}</div>
          )}
          {chunk.aux_terms && (
            <div className="whitespace-pre-wrap"><span className="font-semibold text-muted-foreground">{t('rag.explorer.auxTerms')}: </span>{chunk.aux_terms}</div>
          )}
          {chunk.context_error && (
            <div className="text-destructive"><span className="font-semibold">{t('rag.explorer.enrichmentError')}: </span>{chunk.context_error}</div>
          )}
          {chunk.aux_terms_error && (
            <div className="text-destructive"><span className="font-semibold">{t('rag.explorer.enrichmentError')}: </span>{chunk.aux_terms_error}</div>
          )}
        </div>
      )}

      {editing ? (
        <div className="space-y-2 p-3">
          <Textarea
            className="min-h-[160px] font-mono text-xs"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            autoFocus
          />
          <p className="text-2xs text-muted-foreground">{t('rag.explorer.editHint')}</p>
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={save.isPending || !draft.trim() || draft === chunk.content} onClick={() => save.mutate()}>
              {save.isPending ? t('rag.explorer.saving') : t('rag.explorer.saveReembed')}
            </Button>
            <Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => { setEditing(false); setDraft(chunk.content); }}>
              {t('common.cancel')}
            </Button>
            {save.isError && <span className="text-2xs text-destructive-foreground">{(save.error as Error).message}</span>}
          </div>
        </div>
      ) : (
        <div className="px-3 py-2 text-sm">
          {imageUrl && (
            <button
              type="button"
              onClick={() => openLightbox({ src: imageUrl, label: source.split('/').pop() })}
              className="block cursor-zoom-in border-0 bg-transparent p-0"
            >
              <img
                src={imageUrl}
                alt=""
                loading="lazy"
                className="mb-2 max-h-64 max-w-full rounded-md border"
              />
            </button>
          )}
          <Markdown text={chunk.content} />
        </div>
      )}
    </div>
  );
}

/** Full file list + chunk inspector for the /rag workspace. Opens from the
 *  activity rail. Read shows the exact text stored in Qdrant; editing re-embeds
 *  a single chunk in place. */
export function RagExplorer({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t } = useTranslation();
  // The explorer inspects whichever knowledge base the workspace is on.
  const { baseId } = useActiveRagBase();
  const ragId = ragIdParam(baseId);
  const [selected, setSelected] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  // A file selected in one base means nothing in another — clear it on switch
  // so the inspector doesn't sit on a source the new base has never seen.
  useEffect(() => {
    setSelected(null);
    setHighlighted(null);
  }, [baseId]);
  // Content search hits Qdrant for every chunk, so it runs on a debounced copy
  // of the box rather than on every keystroke; filenames filter instantly.
  const [debounced, setDebounced] = useState('');

  useEffect(() => {
    const id = setTimeout(() => setDebounced(filter.trim()), 300);
    return () => clearTimeout(id);
  }, [filter]);

  const docs = useQuery({ queryKey: ['rag-documents', baseId], queryFn: () => fetchRagDocuments(ragId), enabled: open });
  const chunks = useQuery({
    queryKey: ['rag-chunks', baseId, selected],
    queryFn: () => fetchRagChunks(selected as string, ragId),
    enabled: open && !!selected,
  });
  const search = useQuery({
    queryKey: ['rag-chunk-search', baseId, debounced],
    queryFn: () => searchRagChunks(debounced, ragId),
    enabled: open && debounced.length >= 2,
  });

  const docList = docs.data?.documents ?? [];
  const q = filter.trim().toLowerCase();
  const filtered = q
    ? docList.filter((d) => d.filename.toLowerCase().includes(q) || d.source.toLowerCase().includes(q))
    : docList;
  const selectedDoc = docList.find((d) => d.source === selected);
  const hits = debounced.length >= 2 ? (search.data?.hits ?? []) : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('rag.explorer.title')}
        className="h-[85vh] w-[min(1100px,95vw)] max-h-[85vh]"
      >
        <div className="flex h-full min-h-0">
          {/* File list */}
          <div className={cn('flex w-full shrink-0 flex-col @2xl:w-72 @2xl:border-r @4xl:w-80', selected && '@max-2xl:hidden')}>
            <div className="border-b px-3 py-2 text-2xs font-semibold tracking-[0.08em] text-foreground/50 uppercase">
              {t('rag.explorer.files', { n: q ? filtered.length : docList.length })}
            </div>
            <div className="border-b p-1.5">
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-7 pl-6 text-xs"
                  placeholder={t('rag.explorer.searchPlaceholder')}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </div>
              <p className="px-1 pt-1 text-[10px] text-muted-foreground">{t('rag.explorer.searchHint')}</p>
            </div>
            <div className="scroll-fade min-h-0 flex-1 overflow-y-auto p-1.5">
              {docs.data && docs.data.available === false ? (
                <p className="px-2 py-2 text-xs text-destructive-foreground">{docs.data.error || t('settings.rag.ragUnavailable')}</p>
              ) : docList.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">{t('settings.rag.noDocs')}</p>
              ) : filtered.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted-foreground">{t('rag.explorer.noMatches')}</p>
              ) : (
                filtered.map((d) => (
                  <button
                    key={d.source}
                    type="button"
                    onClick={() => { setSelected(d.source); setHighlighted(null); }}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors',
                      d.source === selected ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                    )}
                  >
                    <FileTextIcon className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate" title={d.source}>{d.filename}</span>
                    <span className="shrink-0 tabular-nums opacity-70">{d.chunks}</span>
                  </button>
                ))
              )}
            </div>

            {/* Content matches — the same box searches inside the indexed text,
                so a keyword finds the chunk even when no filename mentions it. */}
            {debounced.length >= 2 && (
              <div className="flex max-h-[45%] min-h-0 flex-col border-t">
                <div className="flex items-center gap-2 px-3 py-2 text-2xs font-semibold tracking-[0.08em] text-foreground/50 uppercase">
                  {t('rag.explorer.matches', { n: hits.length })}
                  {search.isFetching && <RotateCcwIcon className="size-3 animate-spin" />}
                </div>
                <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
                  {search.isLoading ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground">{t('common.loading')}</p>
                  ) : hits.length === 0 ? (
                    <p className="px-2 py-1 text-xs text-muted-foreground">{t('rag.explorer.noHits')}</p>
                  ) : (
                    hits.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => { setSelected(h.source); setHighlighted(h.id); }}
                        className={cn(
                          'w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/50',
                          h.id === highlighted && 'bg-accent',
                        )}
                      >
                        <div className="flex items-center gap-1.5 text-2xs text-foreground/80">
                          <FileTextIcon className="size-3 shrink-0" />
                          <span className="min-w-0 flex-1 truncate" title={h.source}>{h.filename}</span>
                          <span className="shrink-0 font-mono tabular-nums opacity-60">#{h.seq}</span>
                        </div>
                        <p className="mt-0.5 line-clamp-3 text-2xs leading-snug text-muted-foreground">{h.snippet}</p>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Chunk inspector */}
          <div className={cn('flex min-w-0 flex-1 flex-col', !selected && '@max-2xl:hidden')}>
            {!selected ? (
              <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
                {t('rag.explorer.pickFile')}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 border-b px-4 py-2">
                  <Button size="icon-sm" variant="ghost-muted" className="-ms-1.5 @2xl:hidden" aria-label={t('rag.explorer.backToFiles')} title={t('rag.explorer.backToFiles')} onClick={() => { setSelected(null); setHighlighted(null); }}>
                    <ArrowLeftIcon />
                  </Button>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium" title={selected}>{selectedDoc?.filename ?? selected}</span>
                  <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                    {t('settings.rag.chunksN', { n: chunks.data?.chunks?.length ?? selectedDoc?.chunks ?? 0 })}
                  </span>
                  <a
                    href={ragDocumentOriginalUrl(selected, ragId)}
                    download
                    aria-label={t('rag.explorer.downloadOriginal')}
                    title={t('rag.explorer.downloadOriginal')}
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    <FileDownIcon className="size-3.5" />
                  </a>
                  <a
                    href={ragDocumentExportUrl(selected, ragId)}
                    download
                    aria-label={t('rag.explorer.download')}
                    title={t('rag.explorer.download')}
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    <DownloadIcon className="size-3.5" />
                  </a>
                  <button
                    type="button"
                    aria-label={t('common.refresh')}
                    title={t('common.refresh')}
                    onClick={() => void chunks.refetch()}
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    <RotateCcwIcon className={cn('size-3.5', chunks.isFetching && 'animate-spin')} />
                  </button>
                </div>
                <div className="scroll-fade min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                  {chunks.isLoading ? (
                    <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
                  ) : (chunks.data?.chunks?.length ?? 0) === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('rag.explorer.noChunks')}</p>
                  ) : (
                    chunks.data!.chunks.map((c) => (
                      <ChunkCard key={c.id} source={selected} chunk={c} highlight={c.id === highlighted} ragId={ragId} />
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
