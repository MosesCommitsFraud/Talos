import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderOpenIcon,
  FolderUpIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  UploadCloudIcon,
} from '@/lib/icons';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteRagDocument,
  fetchRagDocuments,
  personalAddDirectory,
  personalReload,
  personalUpload,
  ragSearch,
  rebuildRagSparse,
  syncRagRegister,
  type RagDocument,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { ragIdParam } from '@/state/ragBase';
import { Row, Section } from '../settings/parts';
import { Button } from '../ui/button';
import { Input } from '../ui/misc';
import { Select } from '../ui/select';
import { RagDocumentDetail } from './RagDocumentDetail';
import { RagExplorer } from './RagExplorer';

const DOC_FILTERS = ['all', 'duplicates', 'failed', 'warnings', 'unregistered'] as const;
type DocFilter = (typeof DOC_FILTERS)[number];

function matchesFilter(d: RagDocument, f: DocFilter): boolean {
  switch (f) {
    case 'duplicates':
      return (d.duplicate_count ?? 0) > 0 || d.status === 'duplicate';
    case 'failed':
      return d.status === 'failed';
    case 'warnings':
      return d.status === 'indexed' && (!!d.error || (d.warnings ?? []).length > 0);
    case 'unregistered':
      return d.registered === false;
    default:
      return true;
  }
}

interface SearchHit {
  filename?: string;
  modality?: string;
  similarity?: number | null;
  rerank_score?: number | null;
  snippet?: string;
}

/** "What is in this knowledge base": add content, see every indexed document,
 *  and try a retrieval against it.
 *
 *  This is the working surface of the /rag management area — the settings for
 *  the same base live on their own tab, so filling a base and tuning it never
 *  compete for the same screen.
 */
export function RagContent({ baseId }: { baseId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const ragId = ragIdParam(baseId);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const [dir, setDir] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [uploadRedact, setUploadRedact] = useState<boolean | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [searchK, setSearchK] = useState(5);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searchErr, setSearchErr] = useState('');
  const [rerankErr, setRerankErr] = useState('');
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [openDoc, setOpenDoc] = useState<string | null>(null);
  const [docFilter, setDocFilter] = useState<DocFilter>('all');

  const docs = useQuery({
    queryKey: ['rag-documents', baseId],
    queryFn: () => fetchRagDocuments(ragId),
    refetchInterval: 5000,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['rag-jobs'] });
    void queryClient.invalidateQueries({ queryKey: ['rag-documents'] });
    void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
  };

  const run = (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    fn()
      .then(() => {
        setMsg({ text: ok, ok: true });
        refresh();
      })
      .catch((e) => setMsg({ text: (e as Error).message, ok: false }));
  };

  const remove = useMutation({
    mutationFn: (source: string) => deleteRagDocument(source, ragId),
    onSuccess: refresh,
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });

  const search = () => {
    setSearchErr('');
    setRerankErr('');
    setHits(null);
    void ragSearch(searchQ, searchK, ragId)
      .then((r) => {
        const res = r as { results?: SearchHit[]; rerank_error?: string };
        setHits(res.results ?? []);
        setRerankErr(res.rerank_error ?? '');
      })
      .catch((e) => setSearchErr((e as Error).message));
  };

  const list: RagDocument[] = docs.data?.documents ?? [];
  // Indexed before the document register existed: no id/hash/version yet.
  const unregistered = list.filter((d) => d.registered === false).length;
  const filterCounts = Object.fromEntries(
    DOC_FILTERS.map((f) => [f, list.filter((d) => matchesFilter(d, f)).length]),
  ) as Record<DocFilter, number>;
  const shown = list.filter((d) => matchesFilter(d, docFilter));
  // Copies sit next to each other when looking at duplicates.
  if (docFilter === 'duplicates') {
    shown.sort((a, b) => (a.content_sha256 ?? '').localeCompare(b.content_sha256 ?? ''));
  }

  const uploadFiles = (files: FileList | null) => {
    if (!files?.length) return;
    const list = Array.from(files);
    run(() => personalUpload(list, { redactPii: uploadRedact, ragId }), t('settings.rag.uploadQueued'));
  };

  const notices = docs.data && docs.data.available !== false && (
    <>
      {docs.data.sparse?.stale && (
        <Notice
          title={t('rag.sparse.stale', {
            indexed: t(`rag.sparse.lang.${docs.data.sparse.indexed_language}`, docs.data.sparse.indexed_language ?? ''),
            configured: t(`rag.sparse.lang.${docs.data.sparse.configured_language}`, docs.data.sparse.configured_language ?? ''),
          })}
          action={
            <Button size="sm" variant="outline" onClick={() => run(() => rebuildRagSparse(ragId), t('rag.sparse.queued'))}>
              {t('rag.sparse.rebuild')}
            </Button>
          }
        >
          {t('rag.sparse.staleShort', {
            defaultValue: 'Keyword search is built for {{indexed}}, the base is set to {{configured}}.',
            indexed: t(`rag.sparse.lang.${docs.data.sparse.indexed_language}`, docs.data.sparse.indexed_language ?? ''),
            configured: t(`rag.sparse.lang.${docs.data.sparse.configured_language}`, docs.data.sparse.configured_language ?? ''),
          })}
        </Notice>
      )}
      {unregistered > 0 && (
        <Notice
          action={
            <Button size="sm" variant="outline" onClick={() => run(() => syncRagRegister(ragId), t('rag.doc.syncQueued'))}>
              {t('rag.doc.sync')}
            </Button>
          }
        >
          {t('rag.doc.unregistered', { n: unregistered })}
        </Notice>
      )}
    </>
  );

  return (
    <div className="flex flex-col gap-8">
      <Section title={t('rag.content.add')}>
        <div className="flex flex-wrap items-center gap-2 py-3">
          <Button size="sm" onClick={() => fileInput.current?.click()}>
            <UploadCloudIcon /> {t('settings.rag.uploadFiles')}
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              uploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <Button size="sm" variant="outline" onClick={() => folderInput.current?.click()}>
            <FolderUpIcon /> {t('settings.rag.uploadFolder')}
          </Button>
          {/* webkitdirectory: every file of the chosen folder, with its path
              inside it (keeps equal names in different folders apart). */}
          <input
            ref={folderInput}
            type="file"
            multiple
            hidden
            {...({ webkitdirectory: '' } as Record<string, string>)}
            onChange={(e) => {
              uploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <Button size="sm" variant="outline" onClick={() => setExplorerOpen(true)}>
            <FolderOpenIcon /> {t('rag.explorer.open')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => run(personalReload, t('settings.rag.reindexStarted'))}>
            <RefreshCwIcon /> {t('settings.rag.reloadIndex')}
          </Button>
        </div>

        <Row label={t('settings.rag.uploadRedact')}>
          <Select
            className="w-56"
            value={uploadRedact === null ? 'default' : uploadRedact ? 'on' : 'off'}
            onChange={(v) => setUploadRedact(v === 'default' ? null : v === 'on')}
            options={[
              { value: 'default', label: t('settings.rag.uploadRedactDefault') },
              { value: 'on', label: t('settings.rag.uploadRedactOn') },
              { value: 'off', label: t('settings.rag.uploadRedactOff') },
            ]}
          />
        </Row>

        <Row label={t('rag.content.directory', { defaultValue: 'Server directory' })}>
          <Input
            className="min-w-0 flex-1 @lg/settings:w-64 @lg/settings:flex-none"
            placeholder={t('settings.rag.addDirectory')}
            value={dir}
            onChange={(e) => setDir(e.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!dir.trim()}
            onClick={() => run(() => personalAddDirectory(dir, ragId), t('settings.rag.directoryAdded'))}
          >
            {t('common.add')}
          </Button>
        </Row>
        {msg && (
          <p className={cn('border-t-[0.5px] border-border py-2.5 text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>
            {msg.text}
          </p>
        )}
      </Section>

      <div className="flex flex-col gap-3">
        {notices}
        <Section
          title={t('settings.rag.indexedDocs')}
          action={
            list.length > 0 ? (
              <>
                <span className="text-xs text-muted-foreground tabular-nums @max-lg:hidden">
                  {t('settings.rag.docCount', { n: list.length })}
                </span>
                <Select
                  size="sm"
                  className="w-44"
                  value={docFilter}
                  onChange={(v) => setDocFilter(v as DocFilter)}
                  options={DOC_FILTERS.filter(
                    (f) => f === 'all' || f === docFilter || filterCounts[f] > 0,
                  ).map((f) => ({
                    value: f,
                    label: `${t(`rag.doc.filter.${f}`)} (${filterCounts[f]})`,
                  }))}
                />
              </>
            ) : undefined
          }
        >
          {docs.data && docs.data.available === false ? (
            <p className="py-3 text-sm text-destructive-foreground">
              {docs.data.error || t('settings.rag.ragUnavailable')}
            </p>
          ) : list.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">{t('rag.content.empty')}</p>
          ) : shown.length === 0 ? (
            <p className="py-3 text-sm text-muted-foreground">{t('rag.doc.filterEmpty')}</p>
          ) : (
            shown.map((d) => {
              const open = !!d.doc_id && openDoc === d.doc_id;
              return (
                <div key={d.source} className="border-t-[0.5px] border-border first:border-t-0">
                  <div className="flex items-center gap-2 py-2 text-sm">
                    <button
                      className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
                      disabled={!d.doc_id}
                      onClick={() => setOpenDoc(open ? null : (d.doc_id ?? null))}
                      title={d.doc_id ? t('rag.doc.showDetails') : d.source}
                    >
                      {d.doc_id ? (
                        <ChevronRightIcon
                          className={cn(
                            'size-4 shrink-0 text-muted-foreground transition-transform',
                            open && 'rotate-90',
                          )}
                        />
                      ) : (
                        <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                      )}
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="max-w-full min-w-0 truncate">{d.filename}</span>
                      {!d.container && d.logical_path?.includes('/') && d.origin === 'upload' && (
                        <span
                          className="hidden max-w-full min-w-0 truncate text-xs text-muted-foreground @lg:inline"
                          title={d.logical_path}
                        >
                          {d.logical_path.slice(0, d.logical_path.lastIndexOf('/'))}
                        </span>
                      )}
                      {d.container && (
                        <span
                          className="hidden max-w-full min-w-0 truncate text-xs text-muted-foreground @lg:inline"
                          title={d.logical_path}
                        >
                          {t('rag.doc.fromContainer', { name: d.container })}
                        </span>
                      )}
                      {(d.version ?? 1) > 1 && <Chip className="tabular-nums">v{d.version}</Chip>}
                      {d.status && d.status !== 'indexed' && (
                        <Chip
                          className={cn(d.status === 'failed' && 'bg-destructive/10 text-destructive-foreground')}
                          title={d.error || undefined}
                        >
                          {t(`rag.doc.status.${d.status}`, d.status)}
                        </Chip>
                      )}
                      {(d.duplicate_count ?? 0) > 0 && (
                        <Chip className="bg-amber-500/10 text-amber-700 dark:text-amber-400" title={t('rag.doc.dupGroupHint')}>
                          {t('rag.doc.dupGroup', { n: (d.duplicate_count ?? 0) + 1 })}
                        </Chip>
                      )}
                      {d.status === 'indexed' && (d.error || (d.warnings ?? []).length > 0) && (
                        <AlertTriangleIcon
                          className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                          aria-label={d.error || (d.warnings ?? [])[0]}
                        />
                      )}
                      <span className="text-xs text-muted-foreground tabular-nums @md:hidden">{t('settings.rag.chunksN', { n: d.chunks })}</span>
                      </span>
                    </button>
                    {d.content_sha256 && (
                      <code
                        className="hidden shrink-0 font-mono text-2xs text-muted-foreground/80 @2xl:inline"
                        title={`SHA-256 ${d.content_sha256}`}
                      >
                        {d.content_sha256.slice(0, 8)}
                      </code>
                    )}
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums @max-md:hidden">
                      {t('settings.rag.chunksN', { n: d.chunks })}
                    </span>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('common.delete')}
                      title={t('common.delete')}
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(d.source)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                  {open && d.doc_id && (
                    <div className="-mx-4 border-t-[0.5px] border-border bg-muted/30 px-1 pt-2">
                      <RagDocumentDetail docId={d.doc_id} ragId={ragId} />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </Section>
      </div>

      <Section title={t('rag.content.tryRetrieval')}>
        <div className="flex flex-wrap gap-2 py-3">
          <Input
            className="min-w-0 flex-1 basis-48"
            placeholder={t('settings.rag.testSearch')}
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && searchQ.trim()) search();
            }}
          />
          <Input
            type="number"
            className="w-16"
            title={t('settings.rag.searchTopK')}
            aria-label={t('settings.rag.searchTopK')}
            value={searchK}
            onChange={(e) => setSearchK(Number(e.target.value) || 5)}
          />
          <Button size="sm" variant="outline" disabled={!searchQ.trim()} onClick={search}>
            <SearchIcon /> {t('settings.rag.search')}
          </Button>
        </div>
        {searchErr && <p className="pb-3 text-xs text-destructive-foreground">{searchErr}</p>}
        {rerankErr && (
          <p className="pb-3 text-xs text-amber-600 dark:text-amber-400">
            {t('rag.content.rerankFailed', { error: rerankErr })}
          </p>
        )}
        {/* Rendered as rows rather than raw JSON: this is the view an admin
            uses to judge retrieval quality, so the score and the passage
            have to be readable at a glance. */}
        {hits && hits.length === 0 && (
          <p className="border-t-[0.5px] border-border py-3 text-sm text-muted-foreground">{t('rag.content.noHits')}</p>
        )}
        {hits?.map((h, i) => (
          <div key={i} className="border-t-[0.5px] border-border py-2.5">
            <div className="flex items-center gap-2 text-xs">
              <span className="min-w-0 truncate font-medium text-foreground">{h.filename || '—'}</span>
              {h.modality && h.modality !== 'text' && <Chip>{h.modality}</Chip>}
              <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                {(h.rerank_score ?? h.similarity ?? 0).toFixed(4)}
              </span>
            </div>
            <p className="mt-1 line-clamp-4 text-xs whitespace-pre-wrap text-muted-foreground">{h.snippet}</p>
          </div>
        ))}
      </Section>

      <RagExplorer open={explorerOpen} onOpenChange={setExplorerOpen} />
    </div>
  );
}

function Chip({ children, className, title }: { children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cn('shrink-0 rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground', className)}>
      {children}
    </span>
  );
}

/** A notice above a list: amber, one line of text and its action. */
function Notice({ children, action, title }: { children: React.ReactNode; action?: React.ReactNode; title?: string }) {
  return (
    <div
      title={title}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border-[0.5px] border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-sm text-amber-700 dark:text-amber-400"
    >
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-3">
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{children}</span>
      </span>
      {action}
    </div>
  );
}
