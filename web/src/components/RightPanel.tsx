import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DownloadIcon, GlobeIcon, Maximize2Icon, Minimize2Icon, PanelRightIcon, PlusIcon, XIcon } from '@/lib/icons';
import { downloadPreviewFile } from '@/api/client';
import { startDrag } from '@/lib/drag';
import { displayName } from '@/lib/files';
import { groundEntries } from '@/lib/turnSources';
import { lazyNamed } from '@/lib/lazyNamed';
import { useBgTasks } from '@/lib/useBgTasks';
import { useNarrowWindow } from '@/lib/useNarrowWindow';
import { sortSessionFiles } from '@/lib/finishedFiles';
import { useSessionFiles } from '@/lib/useSessionFiles';
import { useSlide } from '@/lib/useSlide';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { DOCK_PANES, useUi, type DockPane, type DockTab } from '@/state/ui';
import { useAuth } from './auth/AuthGate';
import { FileTypeIcon } from './FileTypeIcon';
import { Button } from './ui/button';
import {
  ContextMenu, ContextMenuItem, ContextMenuPopup, ContextMenuTrigger,
  Menu, MenuItem, MenuPopup, MenuTrigger,
} from './ui/menu';
import { Tooltip } from './ui/misc';

const ContextPane = lazyNamed(() => import('./ContextPane'), 'ContextPane');
const FilesPane = lazyNamed(() => import('./FilesPane'), 'FilesPane');
const MetricsPane = lazyNamed(() => import('./MetricsPanel'), 'MetricsPane');
const PreviewContent = lazyNamed(() => import('./PreviewPanel'), 'PreviewContent');
const SourcesPane = lazyNamed(() => import('./SourcesPane'), 'SourcesPane');
const TasksPane = lazyNamed(() => import('./TasksPanel'), 'TasksPane');

const MIN_WIDTH = 340;
/** Cap the card at most of the window so the chat never fully disappears. */
const clampWidth = (px: number) =>
  Math.min(Math.max(MIN_WIDTH, Math.round(window.innerWidth * 0.7)), Math.max(MIN_WIDTH, px));

interface TabEntry {
  value: DockTab;
  label: string;
  icon?: React.ReactNode;
  count?: number;
}

/** A tab: a click picks it, the cross or the middle button closes it. The cross
 *  stands on the picked one and on the one under the pointer. */
function Tab({ entry, selected, onSelect, onClose, onCloseOthers }: {
  entry: TabEntry;
  selected: boolean;
  onSelect: () => void;
  onClose: () => void;
  onCloseOthers?: () => void;
}) {
  const { t } = useTranslation();
  const { label, icon, count } = entry;
  const el = useRef<HTMLDivElement>(null);
  // The picked one is in view, a new one also once it has opened to its width.
  useEffect(() => {
    if (!selected) return;
    const show = () => {
      const tab = el.current?.getBoundingClientRect();
      const strip = el.current?.closest('[role=tablist]');
      const frame = strip?.getBoundingClientRect();
      if (!tab || !strip || !frame) return;
      if (tab.left < frame.left) strip.scrollLeft -= frame.left - tab.left;
      else if (tab.right + 4 > frame.right) strip.scrollLeft += tab.right + 4 - frame.right;
    };
    show();
    const timer = window.setTimeout(show, 320);
    return () => window.clearTimeout(timer);
  }, [selected]);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={el}
          className={cn(
            'group/tab relative flex h-7 min-w-18 items-center rounded-md text-sm pointer-coarse:h-9',
            selected ? 'bg-layer-2 text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
          )}
        >
          <button
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={onSelect}
            onAuxClick={(e) => { if (e.button === 1) onClose(); }}
            title={label}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-md ps-2.5 pe-8 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          >
            {/* In colour only where the eye is or the pointer. */}
            {icon && <span className={cn('flex shrink-0', !selected && 'opacity-60 grayscale group-hover/tab:opacity-100 group-hover/tab:grayscale-0')}>{icon}</span>}
            <span className={cn(icon ? 'fade-end -me-4 max-w-48 pe-4 font-medium' : 'whitespace-nowrap')}>{label}</span>
            {!!count && <span className="text-faint tabular-nums">{count}</span>}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label={`${t('dock.closeTab')}: ${label}`}
            className={cn(
              'absolute end-1 flex size-5 items-center justify-center rounded-sm text-icon-muted outline-none hover:bg-hover hover:text-icon focus-visible:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:opacity-100',
              !selected && 'opacity-0 group-hover/tab:opacity-100',
            )}
          >
            <XIcon className="size-4" />
          </button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuPopup>
        <ContextMenuItem onSelect={onClose}>{t('dock.closeTab')}</ContextMenuItem>
        {onCloseOthers && <ContextMenuItem onSelect={onCloseOthers}>{t('dock.closeOthers')}</ContextMenuItem>}
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/** How long a closed tab takes to give up its place, see `.tab-slot`. */
const LEAVE_MS = 220;

/** The tabs with those just closed still in their place, for as long as they
 *  take to go. */
function useLeavingTabs(entries: TabEntry[]): Array<TabEntry & { leaving?: boolean }> {
  const [last, setLast] = useState(entries);
  const [leaving, setLeaving] = useState<Array<{ entry: TabEntry; at: number }>>([]);
  const has = (list: TabEntry[], value: DockTab) => list.some((e) => e.value === value);
  let gone = leaving;
  if (entries.map((e) => e.value).join() !== last.map((e) => e.value).join()) {
    gone = [
      ...leaving.filter((l) => !has(entries, l.entry.value)),
      ...last.flatMap((entry, at) => (has(entries, entry.value) ? [] : [{ entry, at }])),
    ];
    setLast(entries);
    setLeaving(gone);
  }
  useEffect(() => {
    if (leaving.length === 0) return;
    const timer = window.setTimeout(() => setLeaving([]), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  const row: Array<TabEntry & { leaving?: boolean }> = [...entries];
  for (const { entry, at } of gone) row.splice(Math.min(at, row.length), 0, { ...entry, leaving: true });
  return row;
}

/** A tab's place in the row. One that joins later opens in its own width. */
function TabSlot({ joins, leaving, children }: { joins: boolean; leaving?: boolean; children: React.ReactNode }) {
  const [unrolls] = useState(joins);
  return (
    <div inert={leaving} className={cn('tab-slot shrink-0', unrolls && !leaving && 'unroll', leaving && 'is-leaving')}>
      <div><div className="pe-1">{children}</div></div>
    </div>
  );
}

/** The chat and the card side by side need at least this much. */
const ROOM_FOR_BOTH = 700;

/** What the row leaves the chat at the least. */
const CHAT_ROOM = 368;

/** The row the card stands in: whether it is too short to be shared with the
 *  chat, and how wide the card may be. */
function useRow(slot: React.RefObject<HTMLElement | null>, wanted: number): { tight: boolean; width: number } {
  const [row, setRow] = useState({ tight: false, width: wanted });
  useLayoutEffect(() => {
    const el = slot.current?.parentElement;
    if (!el) return;
    const measure = () => {
      const tight = el.clientWidth < ROOM_FOR_BOTH;
      const width = Math.min(wanted, Math.max(320, el.clientWidth - CHAT_ROOM - 16));
      setRow((r) => (r.tight === tight && r.width === width ? r : { tight, width }));
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [slot, wanted]);
  return row;
}

/** The card right of the chat: the open file, an answer's sources, the chat's files, its background
 *  tasks, for admins its metrics, and what fills the context window. One of
 *  them at a time, each a tab that can be closed; the "+" brings back what is
 *  not open. Its left edge resizes it; spread out, the open file covers the
 *  chat column. The card slides in from the window's edge and out again. `previewOnly` is the card beside
 *  a page that is not a chat. */
export function RightDock({ previewOnly }: { previewOnly?: boolean }) {
  const { t } = useTranslation();
  const sessionId = useChat((s) => s.sessionId);
  const dock = useUi((s) => s.dock);
  const setDock = useUi((s) => s.setDock);
  const preview = useUi((s) => s.preview);
  const ground = useUi((s) => s.turnSources);
  const panes = useUi((s) => s.dockPanes);
  const closeTab = useUi((s) => s.closeDockTab);
  const wantsFullscreen = useUi((s) => s.previewFullscreen);
  const setFullscreen = useUi((s) => s.setPreviewFullscreen);
  const width = usePrefs((s) => s.previewWidth);
  const setWidth = usePrefs((s) => s.setPreviewWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const isAdmin = !!useAuth()?.is_admin;
  const narrow = useNarrowWindow();
  const { outputs, inputs } = useSessionFiles(previewOnly ? null : sessionId);
  const messages = useChat((s) => s.messages);
  const files = sortSessionFiles(messages, outputs);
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
    : dock === 'sources' ? (ground && !previewOnly ? 'sources' : null)
    : previewOnly || !sessionId || (dock === 'metrics' && !isAdmin) ? null
    : dock;
  const { tight, width: cardWidth } = useRow(slot, dragWidth ?? width);
  // Where there is no room beside the chat, the card lies over it.
  const covers = narrow || tight;
  const fullscreen = tab === 'preview' && wantsFullscreen;
  const over = covers || fullscreen;

  // A card that comes or goes with its chat is simply there or gone.
  const chatBefore = useRef(sessionId);
  const { present, sliding } = useSlide(!!tab, chatBefore.current !== sessionId);
  useEffect(() => { chatBefore.current = sessionId; }, [sessionId]);
  // On its way out it still shows what it held.
  const held = useRef<{ tab: DockTab; preview: typeof preview; over: boolean }>({ tab: 'files', preview: null, over: false });
  useEffect(() => { if (tab) held.current = { tab, preview, over }; });

  // Spreading out uncovers the card from where it stood.
  const spread = useRef(fullscreen);
  useLayoutEffect(() => {
    const el = card.current;
    if (fullscreen && !spread.current && el && !covers && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const from = Math.max(0, el.offsetWidth - cardWidth - 8);
      el.animate([{ clipPath: `inset(0 0 0 ${from}px)` }, { clipPath: 'inset(0)' }], { duration: 400, easing: getComputedStyle(el).getPropertyValue('--ease-spring') || 'ease-out' });
    }
    spread.current = fullscreen;
  }, [fullscreen, covers, cardWidth]);

  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!present) { setSettled(false); return; }
    // Tabs opened from now on are new ones.
    const timer = window.setTimeout(() => setSettled(true), 50);
    return () => window.clearTimeout(timer);
  }, [present]);

  // Escape steps out of full screen (before anything closes the panel).
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen, setFullscreen]);

  const shownTab = tab ?? held.current.tab;
  const shownPreview = tab ? preview : held.current.preview;
  const lies = tab ? over : held.current.over;
  const names: Record<DockPane, TabEntry> = {
    files: { value: 'files', label: t('dock.files'), count: files.latest.length + files.earlier.length + inputs.length },
    tasks: { value: 'tasks', label: t('dock.tasks'), count: tasks.length },
    context: { value: 'context', label: t('dock.context') },
    metrics: { value: 'metrics', label: t('dock.metrics') },
  };
  const allowed = previewOnly ? [] : DOCK_PANES.filter((p) => p !== 'metrics' || isAdmin);
  const entries: TabEntry[] = [
    ...(shownPreview ? [{
      value: 'preview' as const,
      label: displayName(shownPreview.name),
      icon: <FileTypeIcon path={shownPreview.name} mime={shownPreview.mime} className="size-4 shrink-0" />,
    }] : []),
    ...(ground && !previewOnly ? [{
      value: 'sources' as const,
      label: t('messages.sources'),
      icon: <GlobeIcon className="size-4 shrink-0 text-icon" />,
      count: groundEntries(ground).length,
    }] : []),
    ...panes.filter((p) => allowed.includes(p)).map((p) => names[p]),
  ];
  const row = useLeavingTabs(entries);
  const closed = allowed.filter((p) => !panes.includes(p));
  const openItems = closed.map((p) => <MenuItem key={p} onSelect={() => setDock(p)}>{names[p].label}</MenuItem>);
  const closeOthers = (keep: DockTab) => {
    setDock(keep);
    for (const entry of entries) if (entry.value !== keep) closeTab(entry.value);
  };

  return (
    <div
      ref={slot}
      className={cn(!lies && 'side-slot', !lies && sliding && 'is-sliding', !lies && !tab && 'is-closed')}
      style={{ width: tab && !over ? cardWidth + 8 : 0 }}
    >
      {present && (
        <aside
          ref={card}
          aria-label={t('dock.label')}
          inert={!tab}
          className={cn(
            'app-card flex flex-col absolute! inset-y-0',
            lies ? 'z-40 inset-x-0' : 'start-2 overflow-visible!',
            lies && sliding && !fullscreen && (tab ? 'side-cover-in' : 'side-cover-out'),
          )}
          style={lies ? undefined : { width: cardWidth }}
        >
          {!lies && (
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
            <div className="flex min-w-0 flex-1 items-center">
              <div role="tablist" className="scroll-x flex min-w-0 items-center [scrollbar-width:none]" onWheel={(e) => { if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY; }}>
                {row.map((entry) => (
                  <TabSlot key={entry.value} joins={settled} leaving={entry.leaving}>
                    <Tab
                      entry={entry}
                      selected={!entry.leaving && shownTab === entry.value}
                      onSelect={() => setDock(entry.value)}
                      onClose={() => closeTab(entry.value)}
                      onCloseOthers={entries.length > 1 ? () => closeOthers(entry.value) : undefined}
                    />
                  </TabSlot>
                ))}
              </div>
              {openItems.length > 0 && (
                <Menu>
                  <MenuTrigger asChild>
                    <Button size="icon" variant="ghost-muted" aria-label={t('dock.openTab')} title={t('dock.openTab')} className="shrink-0"><PlusIcon /></Button>
                  </MenuTrigger>
                  <MenuPopup align="start">{openItems}</MenuPopup>
                </Menu>
              )}
            </div>
            {shownTab === 'preview' && shownPreview && (
              <>
                {!shownPreview.streaming && (
                  <Tooltip label={t('preview.download')}>
                    <Button size="icon" variant="ghost-muted" aria-label={t('preview.download')} onClick={() => { void downloadPreviewFile(shownPreview); }}>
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
            {shownTab === 'preview' && shownPreview ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-xl"><PreviewContent preview={shownPreview} /></div>
            ) : (
              <div key={shownTab} role="tabpanel" className="scroll-fade min-h-0 flex-1 overflow-y-auto">
                {shownTab === 'sources' && <SourcesPane />}
                {shownTab === 'files' && sessionId && <FilesPane sessionId={sessionId} />}
                {shownTab === 'tasks' && <TasksPane />}
                {shownTab === 'context' && <ContextPane />}
                {shownTab === 'metrics' && <MetricsPane />}
              </div>
            )}
          </Suspense>
        </aside>
      )}
    </div>
  );
}
