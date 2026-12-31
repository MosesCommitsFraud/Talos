import { ChevronDownIcon, DownloadIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { downloadArtifact, downloadArtifactsZip, uploadDownloadUrl } from '@/api/client';
import type { Attachment } from '@/api/types';
import { displayName, fileTypeLabel, formatSize } from '@/lib/files';
import { presentedOutputs, useSessionFiles } from '@/lib/useSessionFiles';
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

/** The Files tab: what the model handed over first, each with a preview, then
 *  every other file it wrote, then the uploads used in the chat. */
export function FilesPane({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  const messages = useChat((s) => s.messages);
  const { outputs, inputs, isError } = useSessionFiles(sessionId);
  const [uploadsOpen, setUploadsOpen] = useState(true);

  // What the agent handed over (present_files), newest first. A chat without
  // any still features its newest file, so the tab never opens on a bare list.
  const presented = presentedOutputs(messages, outputs).reverse();
  const featured = presented.length ? presented : outputs.slice(0, 1);
  const rest = outputs.filter((f) => !featured.includes(f));

  if (outputs.length === 0 && inputs.length === 0) {
    return <PaneEmpty>{t(isError ? 'artifacts.loadError' : 'outputs.empty')}</PaneEmpty>;
  }
  return (
    <div className="@container flex flex-col gap-4 p-2 pb-8">
      {outputs.length > 0 && (
        <section>
          <div className="flex h-7 items-center gap-2 ps-2">
            <h3 className="flex-1 text-xs text-faint">{t('outputs.title')} <span className="ms-0.5 tabular-nums">{outputs.length}</span></h3>
            {outputs.length > 1 && (
              <Button size="sm" variant="ghost-muted" onClick={() => { void downloadArtifactsZip(sessionId); }}>
                <DownloadIcon /> {t('outputs.allAsZip')}
              </Button>
            )}
          </div>
          <div className={cn('grid gap-3 p-2', featured.length > 1 && '@md:grid-cols-2')}>
            {featured.map((f) => (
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
                <div inert className={cn('overflow-hidden rounded-lg bg-layer-1 shadow-field group-hover/poster:shadow-raised', featured.length > 1 ? 'h-32' : 'h-44')}>
                  <FilePoster sessionId={sessionId} file={f} />
                </div>
                <div className="mt-2 truncate text-sm font-medium">{displayName(f.name)}</div>
                <div className="truncate text-xs text-faint">
                  {[kindLabel(f), fileTypeLabel(f.name, f.mime), f.size ? formatSize(f.size) : null].filter(Boolean).join(' · ')}
                </div>
              </div>
            ))}
          </div>
          {rest.map((f) => (
            <FileRow
              key={f.path}
              name={f.name}
              mime={f.mime}
              size={f.size}
              onOpen={() => openSessionFile(sessionId, f)}
              onDownload={() => { void downloadArtifact(sessionId, f.path, f.name); }}
            />
          ))}
        </section>
      )}
      {inputs.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setUploadsOpen((open) => !open)}
            aria-expanded={uploadsOpen}
            className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-faint outline-none hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {t('outputs.uploads')}
            <span className="tabular-nums">{inputs.length}</span>
            <ChevronDownIcon className={cn('size-4 text-icon-muted transition-transform duration-200', !uploadsOpen && '-rotate-90')} />
          </button>
          {uploadsOpen && inputs.map((f) => (
            <FileRow key={f.id} name={f.name || f.id} mime={f.mime} onOpen={() => openUpload(f, sessionId)} />
          ))}
        </section>
      )}
    </div>
  );
}
