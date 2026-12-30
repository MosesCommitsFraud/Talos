import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadIcon, Maximize2Icon, Minimize2Icon, PanelRightIcon, XIcon } from '@/lib/icons';
import { downloadPreviewFile } from '@/api/client';
import { startDrag } from '@/lib/drag';
import { displayName } from '@/lib/files';
import { lazyNamed } from '@/lib/lazyNamed';
import { useBgTasks } from '@/lib/useBgTasks';
import { useNarrowWindow } from '@/lib/useNarrowWindow';
import { useSessionFiles } from '@/lib/useSessionFiles';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi, type DockTab } from '@/state/ui';
import { useAuth } from './auth/AuthGate';
import { FileTypeIcon } from './FileTypeIcon';
import { Button } from './ui/button';
import { FitTabs } from './ui/fit-tabs';
import { MenuItem, MenuSeparator } from './ui/menu';
import { Tooltip } from './ui/misc';

const ContextPane = lazyNamed(() => import('./ContextPane'), 'ContextPane');
const FilesPane = lazyNamed(() => import('./FilesPane'), 'FilesPane');
const MetricsPane = lazyNamed(() => import('./MetricsPanel'), 'MetricsPane');
const PreviewContent = lazyNamed(() => import('./PreviewPanel'), 'PreviewContent');
const TasksPane = lazyNamed(() => import('./TasksPanel'), 'TasksPane');

const MIN_WIDTH = 340;
/** Cap the card at most of the window so the chat never fully disappears. */
const clampWidth = (px: number) =>
  Math.min(Math.max(MIN_WIDTH, Math.round(window.innerWidth * 0.7)), Math.max(MIN_WIDTH, px));

function Tab({ selected, onSelect, label, icon, count, onClose, closeLabel }: {
  selected: boolean;
  onSelect: () => void;
  label: string;
  icon?: React.ReactNode;
  count?: number;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) el.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);
  return (
    <div
      ref={el}
      className={cn(
        'group/tab relative flex h-7 shrink-0 items-center rounded-md text-sm pointer-coarse:h-9',
        selected ? 'bg-layer-2 text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        onClick={onSelect}
        onAuxClick={(e) => { if (e.button === 1) onClose?.(); }}
        title={label}
        className={cn(
          'flex h-full min-w-0 items-center gap-1.5 rounded-md px-2.5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          onClose && 'pe-7',
        )}
      >
        {icon}
        <span className={cn(onClose && 'fade-end max-w-44 font-medium')}>{label}</span>
        {!!count && <span className="text-faint tabular-nums">{count}</span>}
      </button>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="absolute end-1 flex size-5 items-center justify-center rounded-sm text-icon-muted outline-none hover:bg-hover hover:text-icon focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** The chat and the card side by side need at least this much. */
const ROOM_FOR_BOTH = 700;

/** Whether the row the card stands in is too short to share it with the chat. */
function useTightRow(card: React.RefObject<HTMLElement | null>, shown: boolean): boolean {
  const [tight, setTight] = useState(false);
  useLayoutEffect(() => {
    const row = card.current?.parentElement;
    if (!row) return;
    const measure = () => setTight(row.clientWidth < ROOM_FOR_BOTH);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(row);
    return () => watch.disconnect();
  }, [card, shown]);
  return tight;
}

/** The card right of the chat: the open file, the chat's files, its background
 *  tasks, for admins its metrics, and what fills the context window. One of
 *  them at a time, picked in the card's head. Its left edge resizes it; spread
 *  out, the open file covers the chat column. `previewOnly` is the card beside
 *  a page that is not a chat. */
export function RightDock({ previewOnly }: { previewOnly?: boolean }) {
  const { t } = useTranslation();
  const sessionId = useChat((s) => s.sessionId);
  const dock = useUi((s) => s.dock);
  const setDock = useUi((s) => s.setDock);
  const preview = useUi((s) => s.preview);
  const closePreview = useUi((s) => s.closePreview);
  const wantsFullscreen = useUi((s) => s.previewFullscreen);
  const setFullscreen = useUi((s) => s.setPreviewFullscreen);
  const width = usePrefs((s) => s.previewWidth);
  const setWidth = usePrefs((s) => s.setPreviewWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const card = useRef<HTMLElement>(null);
  const isAdmin = !!useAuth()?.is_admin;
  const narrow = useNarrowWindow();
  const { outputs, inputs } = useSessionFiles(previewOnly ? null : sessionId);
  const tasks = useBgTasks();

  const onWidthDrag = useCallback((e: React.PointerEvent) => {
    const startX = e.clientX;
    // From what is on screen: the CSS cap may hold the card below the stored
    // width, and a drag must move it from where the reader sees it.
    const startWidth = card.current?.getBoundingClientRect().width ?? width;
    const at = (ev: PointerEvent) => clampWidth(startWidth + startX - ev.clientX);
    startDrag(e, 'col-resize', (ev) => setDragWidth(at(ev)), (ev) => { setWidth(at(ev)); setDragWidth(null); });
  }, [width, setWidth]);

  const tab: DockTab | null =
    dock === 'preview' ? (preview ? 'preview' : null)
    : previewOnly || !sessionId || (dock === 'metrics' && !isAdmin) ? null
    : dock;
  const tight = useTightRow(card, !!tab);
  const fullscreen = tab === 'preview' && wantsFullscreen;

  // Escape steps out of full screen (before anything closes the panel).
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen, setFullscreen]);

  if (!tab) return null;
  const entries: Array<{ value: DockTab; label: string }> = [
    ...(preview ? [{ value: 'preview' as const, label: displayName(preview.name) }] : []),
    ...(previewOnly ? [] : [
      { value: 'files' as const, label: t('dock.files') },
      ...(tasks.length > 0 || tab === 'tasks' ? [{ value: 'tasks' as const, label: t('dock.tasks') }] : []),
      { value: 'context' as const, label: t('dock.context') },
      ...(isAdmin ? [{ value: 'metrics' as const, label: t('dock.metrics') }] : []),
    ]),
  ];
  // Where there is no room beside the chat, the card lies over it.
  const covers = narrow || tight;
  const over = covers || fullscreen;
  return (
    <aside
      ref={card}
      aria-label={t('dock.label')}
      className={cn('app-card flex flex-col', over ? 'z-40 min-w-0 max-w-none! w-full! absolute! inset-0' : 'shrink-0 overflow-visible!')}
      style={{ width: dragWidth ?? width, maxWidth: 'max(20rem, calc(100% - 23rem))' }}
    >
      {!over && (
        // The gap between the two cards is the handle.
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('preview.resizeDock')}
          onPointerDown={onWidthDrag}
          className="absolute inset-y-0 -start-2 z-10 w-2 cursor-col-resize"
        />
      )}
      <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border-muted ps-2.5 pe-2">
        <FitTabs<DockTab> className="flex-1" label={t('dock.label')} value={tab} onChange={setDock} extra={preview && <><MenuSeparator /><MenuItem onSelect={closePreview}>{t('preview.close')}</MenuItem></>} options={entries}>
        <div role="tablist" className="flex items-center gap-1">
          {preview && (
            <Tab
              selected={tab === 'preview'}
              onSelect={() => setDock('preview')}
              label={displayName(preview.name)}
              icon={<FileTypeIcon path={preview.name} mime={preview.mime} className="size-4 shrink-0" />}
              onClose={closePreview}
              closeLabel={t('preview.close')}
            />
          )}
          {!previewOnly && (
            <>
              <Tab selected={tab === 'files'} onSelect={() => setDock('files')} label={t('dock.files')} count={outputs.length + inputs.length} />
              {(tasks.length > 0 || tab === 'tasks') && (
                <Tab selected={tab === 'tasks'} onSelect={() => setDock('tasks')} label={t('dock.tasks')} count={tasks.length} />
              )}
              <Tab selected={tab === 'context'} onSelect={() => setDock('context')} label={t('dock.context')} />
              {isAdmin && <Tab selected={tab === 'metrics'} onSelect={() => setDock('metrics')} label={t('dock.metrics')} />}
            </>
          )}
        </div>
        </FitTabs>
        {tab === 'preview' && preview && (
          <>
            {!preview.streaming && (
              <Tooltip label={t('preview.download')}>
                <Button size="icon" variant="ghost-muted" aria-label={t('preview.download')} onClick={() => { void downloadPreviewFile(preview); }}>
                  <DownloadIcon />
                </Button>
              </Tooltip>
            )}
            {!covers && (
              <Tooltip label={t(fullscreen ? 'preview.exitFullscreen' : 'preview.fullscreen')}>
                <Button
                  size="icon"
                  variant="ghost-muted"
                  aria-label={t(fullscreen ? 'preview.exitFullscreen' : 'preview.fullscreen')}
                  aria-pressed={fullscreen}
                  onClick={() => setFullscreen(!fullscreen)}
                >
                  {fullscreen ? <Minimize2Icon /> : <Maximize2Icon />}
                </Button>
              </Tooltip>
            )}
          </>
        )}
        <Tooltip label={t('dock.close')}>
          <Button size="icon" variant="ghost-muted" aria-label={t('dock.close')} onClick={() => setDock(null)}>
            {covers ? <XIcon /> : <PanelRightIcon />}
          </Button>
        </Tooltip>
      </div>
      <Suspense>
        {tab === 'preview' && preview ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-xl"><PreviewContent preview={preview} /></div>
        ) : (
          <div key={tab} role="tabpanel" className="min-h-0 flex-1 overflow-y-auto">
            {tab === 'files' && <FilesPane sessionId={sessionId!} />}
            {tab === 'tasks' && <TasksPane />}
            {tab === 'context' && <ContextPane />}
            {tab === 'metrics' && <MetricsPane />}
          </div>
        )}
      </Suspense>
    </aside>
  );
}
