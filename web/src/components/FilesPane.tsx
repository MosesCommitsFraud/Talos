import { ChevronDownIcon, DownloadIcon } from '@/lib/icons';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { downloadArtifact, downloadArtifactsZip, uploadDownloadUrl } from '@/api/client';
import type { Attachment } from '@/api/types';
import { displayName, fileTypeLabel, formatSize } from '@/lib/files';
import { sortSessionFiles } from '@/lib/finishedFiles';
import { useSessionFiles, type SessionFile } from '@/lib/useSessionFiles';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { openUploadViewer } from './AttachmentTile';
import { FilePoster } from './FilePoster';
import { FileTypeIcon } from './FileTypeIcon';
import { PaneEmpty } from './PaneEmpty';
import { openSessionFile, useKindLabel } from './OutputCard';
import { Button } from './ui/button';

function openUpload(f: Attachment, sessionId: string) {
  const name = f.name || f.id;
  const url = uploadDownloadUrl(f.id);
  if (openUploadViewer({ url, name, mime: f.mime, sessionId })) return;
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
}

function FileRow({ name, mime, size, onOpen, onDownload }: {
  name: string;
  mime?: string;
  size?: number;
  onOpen: () => void;
  onDownload?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="group/file relative flex h-7 items-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground pointer-coarse:h-10">
      <button
        type="button"
        onClick={onOpen}
        title={name}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {/* The type glyph carries the extension (XLSX, PY…), so one icon
            replaces a thumbnail and a type label. */}
        <FileTypeIcon path={name} mime={mime} className="size-4 shrink-0" />
        <span className="fade-end min-w-0 flex-1">{displayName(name)}</span>
        {!!size && <span className={cn('shrink-0 text-xs text-faint tabular-nums', onDownload && 'group-hover/file:invisible')}>{formatSize(size)}</span>}
      </button>
      {onDownload && (
        <button
          type="button"
          onClick={onDownload}
          aria-label={t('preview.download')}
          className="absolute end-1 flex size-6 items-center justify-center rounded-sm text-icon-muted opacity-0 outline-none hover:bg-hover hover:text-icon focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring group-hover/file:opacity-100"
        >
          <DownloadIcon className="size-4" />
        </button>
      )}
    </div>
  );
}

/** A list that folds behind its own heading. */
function FileFold({ title, count, open: startsOpen = false, children }: { title: string; count: number; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startsOpen);
  return (
    <section>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-faint outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {title}
        <span className="tabular-nums">{count}</span>
        <ChevronDownIcon className={cn('size-4 text-icon-muted transition-transform duration-200', !open && '-rotate-90')} />
      </button>
      {open && children}
    </section>
  );
}

/** The Files tab: the finished files, each with a preview; what was finished
 *  before that as plain rows; and the scripts and intermediate files, of which
 *  there can be dozens, folded away together. Then the chat's uploads. */
export function FilesPane({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  const messages = useChat((s) => s.messages);
  const { outputs, inputs, isError } = useSessionFiles(sessionId);
  const { latest, earlier, helpers } = sortSessionFiles(messages, outputs);

  if (outputs.length === 0 && inputs.length === 0) {
    return <PaneEmpty>{t(isError ? 'artifacts.loadError' : 'outputs.empty')}</PaneEmpty>;
  }
  const rows = (files: SessionFile[]) => files.map((f) => (
    <FileRow
      key={f.path}
      name={f.name}
      mime={f.mime}
      size={f.size}
      onOpen={() => openSessionFile(sessionId, f)}
      onDownload={() => { void downloadArtifact(sessionId, f.path, f.name); }}
    />
  ));
  return (
    <div className="@container flex flex-col gap-3 p-2 pb-8">
      {outputs.length > 0 && (
        <section>
          <div className="flex h-7 items-center gap-2 ps-2">
            <h3 className="flex-1 text-xs text-faint">{t('outputs.title')} <span className="ms-0.5 tabular-nums">{latest.length + earlier.length}</span></h3>
            {outputs.length > 1 && (
              <Button size="sm" variant="ghost-muted" onClick={() => { void downloadArtifactsZip(sessionId); }}>
                <DownloadIcon /> {t('outputs.allAsZip')}
              </Button>
            )}
          </div>
          <div className={cn('grid gap-3 p-2', latest.length > 1 && '@md:grid-cols-2')}>
            {latest.map((f) => (
              // The button lies over the preview, not around it: a rendered
              // document has buttons and links of its own.
              <div key={f.path} className="group/poster relative min-w-0">
                <button
                  type="button"
                  onClick={() => openSessionFile(sessionId, f)}
                  title={f.name}
                  aria-label={displayName(f.name)}
                  className="absolute inset-0 z-10 rounded-lg outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                />
                <div inert className={cn('overflow-hidden rounded-lg bg-layer-1 shadow-field group-hover/poster:shadow-raised', latest.length > 1 ? 'h-32' : 'h-44')}>
                  <FilePoster sessionId={sessionId} file={f} />
                </div>
                <div className="mt-2 truncate text-sm font-medium">{displayName(f.name)}</div>
                <div className="truncate text-xs text-faint">
                  {[kindLabel(f), fileTypeLabel(f.name, f.mime), f.size ? formatSize(f.size) : null].filter(Boolean).join(' · ')}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      {earlier.length > 0 && <FileFold title={t('outputs.earlier')} count={earlier.length} open={earlier.length <= 5}>{rows(earlier)}</FileFold>}
      {helpers.length > 0 && <FileFold title={t('outputs.helpers')} count={helpers.length}>{rows(helpers)}</FileFold>}
      {inputs.length > 0 && (
        <FileFold title={t('outputs.uploads')} count={inputs.length} open>
          {inputs.map((f) => <FileRow key={f.id} name={f.name || f.id} mime={f.mime} onOpen={() => openUpload(f, sessionId)} />)}
        </FileFold>
      )}
    </div>
  );
}
