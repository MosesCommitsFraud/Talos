import {
  CodeIcon, EllipsisIcon, DownloadIcon, ExternalLinkIcon, EyeIcon, FileIcon, FileTextIcon, FolderArchiveIcon,
  GlobeIcon, PresentationIcon, SheetIcon, type Icon,
} from '@/lib/icons';
import { useTranslation } from 'react-i18next';
import { artifactDownloadUrl, artifactRenderUrl, downloadArtifact, downloadArtifactsZip } from '@/api/client';
import { displayName, fileTypeLabel, isPreviewable, previewKind, type PreviewKind } from '@/lib/files';
import type { SessionFile } from '@/lib/useSessionFiles';
import { useUi } from '@/state/ui';
import { FilePreviewFace } from './AttachmentTile';
import { Button } from './ui/button';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from './ui/menu';

/** Open an output where it belongs: the preview panel when Talos can render it,
 *  otherwise straight to a download. */
export function openSessionFile(sessionId: string, f: SessionFile) {
  if (isPreviewable(f.name, f.mime)) {
    useUi.getState().openPreview({ sessionId, path: f.path, name: f.name, mime: f.mime, version: f.version });
  } else {
    void downloadArtifact(sessionId, f.path, f.name);
  }
}

const KIND_ICON: Partial<Record<PreviewKind, Icon>> = {
  excel: SheetIcon,
  csv: SheetIcon,
  word: FileTextIcon,
  markdown: FileTextIcon,
  text: FileTextIcon,
  presentation: PresentationIcon,
  pdf: FileTextIcon,
  html: GlobeIcon,
  code: CodeIcon,
};

/** The file's face: a picture shows itself, everything else its glyph. */
function OutputTile({ sessionId, file }: { sessionId: string; file: SessionFile }) {
  const kind = previewKind(file.name, file.mime);
  const Glyph = KIND_ICON[kind] ?? FileIcon;
  return (
    <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-hover text-icon">
      {kind === 'image' ? (
        <FilePreviewFace url={artifactDownloadUrl(sessionId, file.path)} name={file.name} mime={file.mime} width={36} height={36} />
      ) : (
        <Glyph className="size-4" />
      )}
    </span>
  );
}

/** Human type name for the subtitle ("Tabelle · XLSX"). */
export function useKindLabel() {
  const { t } = useTranslation();
  return (f: SessionFile) => t(`outputs.kind.${previewKind(f.name, f.mime)}`);
}

/** A turn's headline output on one line: what it is called, what it is, and
 *  the ways to get it. The whole card opens the preview; the rest is in the
 *  menu. */
export function OutputCard({ sessionId, file }: { sessionId: string; file: SessionFile }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  const kind = previewKind(file.name, file.mime);
  const previewable = isPreviewable(file.name, file.mime);
  const ext = fileTypeLabel(file.name, file.mime);

  return (
    // A container, so the Download label folds to an icon when the chat column
    // (not the viewport) is narrow — next to an open preview panel, say.
    <div className="@container/out relative flex h-13 w-full max-w-[440px] items-center gap-1 rounded-xl bg-(--composer) ps-2 pe-3 shadow-raised hover:bg-layer-1 dark:hover:bg-layer-2">
      <button
        type="button"
        onClick={() => openSessionFile(sessionId, file)}
        title={previewable ? t('messages.openPreview', { name: file.name }) : file.name}
        className="flex min-w-0 flex-1 cursor-default items-center gap-2.5 text-start outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:outline-2 focus-visible:after:outline-ring"
      >
        <OutputTile sessionId={sessionId} file={file} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{displayName(file.name)}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {kindLabel(file)}{kind !== 'none' || ext !== 'FILE' ? ` · ${ext}` : ''}
          </span>
        </span>
      </button>
      {/* Above the card-wide click target (after:inset-0), so these buttons
          get their own clicks. */}
      <div className="relative z-10 flex shrink-0 items-center gap-0.5">
        <Button variant="outline" onClick={() => { void downloadArtifact(sessionId, file.path, file.name); }} aria-label={t('artifacts.download', { name: file.name })}>
          <DownloadIcon className="@sm/out:hidden" />
          <span className="hidden @sm/out:inline">{t('outputs.download')}</span>
        </Button>
        <Menu>
          <MenuTrigger asChild>
            <Button size="icon" variant="ghost-muted" aria-label={t('outputs.moreActions')}><EllipsisIcon /></Button>
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-48">
            {previewable && (
              <MenuItem onSelect={() => openSessionFile(sessionId, file)}>
                <EyeIcon /> {t('outputs.open')}
              </MenuItem>
            )}
            {kind === 'html' && (
              <MenuItem onSelect={() => window.open(artifactRenderUrl(sessionId, file.path), '_blank', 'noopener')}>
                <ExternalLinkIcon /> {t('preview.openInTab')}
              </MenuItem>
            )}
            {(previewable || kind === 'html') && <MenuSeparator />}
            <MenuItem onSelect={() => { void downloadArtifactsZip(sessionId); }}>
              <FolderArchiveIcon /> {t('artifacts.downloadZip')}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
