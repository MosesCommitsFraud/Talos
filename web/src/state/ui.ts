import type { TurnGround } from '@/lib/turnSources';
import { create } from 'zustand';
import type { ArtifactSelection } from '@/api/types';

/** Ephemeral, non-persisted UI state shared across sibling components (e.g. the
 *  artifacts sidebar, which a message turn opens but `App` renders). Kept out of
 *  `prefs` so it never persists across reloads. */
/** Top-level surface shown in the main column. `chat` is the default; `rag`
 *  swaps in the full-screen knowledge-base workspace (deep-linkable at `#/rag`),
 *  `users` in the admin user/usage workspace (`#/users`), `tickets` in the
 *  admin support-ticket workspace (`#/tickets`), `memories` in the admin page for
 *  the model's notes on the databases (`#/memories`), `ai` in the admin page
 *  for the AI defaults (`#/ai/<section>`), `mcp` in the admin page for what
 *  this instance offers over its own MCP endpoint (`#/mcp/<section>`),
 *  `models` in the admin page for the model endpoints (`#/models/<section>`),
 *  `settings` in the personal settings (`#/settings/<panel>`), and
 *  `projects` / `artifacts`
 *  / `customize` in the three pages the sidebar's primary nav opens. */
const VIEWS = ['chat', 'settings', 'models', 'ai', 'mcp', 'rag', 'users', 'tickets', 'memories', 'projects', 'artifacts', 'customize', 'modeltest', 'monitoring', 'admin'] as const;
export type AppView = (typeof VIEWS)[number];

/** Settings everyone has for themselves, under `#/settings/<panel>`. */
export const PERSONAL_PANELS = ['appearance', 'personalization', 'memory', 'shortcuts', 'account', 'usage'] as const;
export type PersonalPanel = (typeof PERSONAL_PANELS)[number];
export const isPersonalPanel = (page: string): page is PersonalPanel => (PERSONAL_PANELS as readonly string[]).includes(page);

/** Instance-wide settings without a view of their own: `#/admin/<panel>`. */
export const ADMIN_PANELS = ['assistants', 'integrations', 'web', 'mcpServers', 'plugins', 'tools', 'skills', 'sandboxes', 'device', 'system'] as const;
export type AdminPanel = (typeof ADMIN_PANELS)[number];

/** Views that make up the settings. While one is open the app swaps its chat
 *  sidebar for the settings navigation: one sidebar, never two. */
const SETTINGS_VIEWS: readonly AppView[] = ['settings', 'models', 'ai', 'mcp', 'rag', 'users', 'tickets', 'memories', 'modeltest', 'monitoring', 'admin'];
export const isSettingsView = (view: AppView) => SETTINGS_VIEWS.includes(view);

/** Every settings page: a view of its own, or one of the panels. */
export type SettingsPage = Exclude<AppView, 'chat' | 'projects' | 'artifacts' | 'customize' | 'settings' | 'admin'> | AdminPanel | PersonalPanel;

/** Pages for the primary admin only: they reach the machine Talos runs on. */
export const MAIN_ADMIN_PAGES: readonly SettingsPage[] = ['device', 'plugins'];

/** The tabs of the card right of the chat. */
export type DockTab = 'preview' | 'sources' | 'files' | 'tasks' | 'metrics' | 'context';
/** Those that belong to every chat: opened from the "+" beside the tabs, closed like
 *  any other, and the same in every chat. */
export type DockPane = Exclude<DockTab, 'preview' | 'sources'>;
const isPane = (tab: DockTab): tab is DockPane => tab !== 'preview' && tab !== 'sources';
export const DOCK_PANES: readonly DockPane[] = ['files', 'tasks', 'context', 'metrics'];

const PANES_KEY = 'talos-dock-panes';
function storedPanes(): DockPane[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PANES_KEY) ?? 'null');
    if (Array.isArray(stored)) return DOCK_PANES.filter((p) => stored.includes(p)).sort((a, b) => stored.indexOf(a) - stored.indexOf(b));
  } catch {
    /* nothing stored, or nothing readable */
  }
  return ['files', 'context'];
}

export interface PreviewFile {
  sessionId: string;
  path: string;
  /** Fetch the bytes from here instead of the session-artifact endpoint. Set for
   *  files that aren't workspace artifacts — chat uploads, which live under
   *  /api/upload/<id> and belong to no session. */
  url?: string;
  name: string;
  mime?: string;
  content?: string;
  language?: string;
  version?: number;
  streaming?: boolean;
}

/** Map the URL hash to a view on first load so `#/rag` and `#/users` open
 *  their workspaces directly. */
function viewFromHash(): AppView {
  if (typeof location === 'undefined') return 'chat';
  // First segment only: the knowledge-base workspace uses deeper hashes
  // (`#/rag/<id>`, `#/rag/global`) to deep-link one base, and all of them still
  // resolve to the `rag` view.
  const slug = location.hash.replace(/^#\/?/, '').split('/')[0];
  return (VIEWS as readonly string[]).includes(slug) ? (slug as AppView) : 'chat';
}

/** `#/admin/<panel>` names the panel shown under the `admin` view. */
function adminPanelFromHash(): AdminPanel {
  if (typeof location === 'undefined') return 'tools';
  const [slug, sub] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'admin' && (ADMIN_PANELS as readonly string[]).includes(sub) ? (sub as AdminPanel) : 'tools';
}

/** `#/settings/<panel>` names the panel shown under the `settings` view. */
function settingsPanelFromHash(): PersonalPanel {
  if (typeof location === 'undefined') return 'appearance';
  const [slug, sub] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'settings' && isPersonalPanel(sub ?? '') ? (sub as PersonalPanel) : 'appearance';
}

/** `#/projects/<id>` opens that project's page on load. */
function projectFromHash(): string | null {
  if (typeof location === 'undefined') return null;
  const [slug, id] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'projects' && id ? decodeURIComponent(id) : null;
}

function hashFor(view: AppView, openProject: string | null): string {
  if (view === 'chat') return location.pathname + location.search;
  if (view === 'projects' && openProject) return `#/projects/${encodeURIComponent(openProject)}`;
  if (view === 'admin') return `#/admin/${useUi.getState().adminPanel}`;
  if (view === 'settings') return `#/settings/${useUi.getState().settingsPanel}`;
  return `#/${view}`;
}

/** Moves the address bar, so the workspace is shareable and refresh-safe without
 *  a router. Every page gets an entry of its own, which is what the browser's
 *  Back walks through; `replace` for a page that could not be shown. */
export function visit(url: string, replace = false) {
  if (typeof history === 'undefined') return;
  if (url === location.hash || (!url.startsWith('#') && !location.hash)) return;
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
}

interface UiState {
  /** Which top-level surface is shown (chat vs. the /rag workspace). */
  view: AppView;
  /** `replace`: the page being left was no destination (not allowed, say), so
   *  Back should not lead to it. */
  setView: (view: AppView, opts?: { replace?: boolean }) => void;
  /** The panel the `admin` view shows. */
  adminPanel: AdminPanel;
  /** The panel the `settings` view shows. */
  settingsPanel: PersonalPanel;
  /** Open any settings page, by its name. */
  openSettings: (page?: SettingsPage) => void;
  /** Back to where the settings were opened from. */
  closeSettings: () => void;
  /** The view that was on screen before the settings. */
  settingsFrom: AppView;
  /** Set by a form while it holds unsaved work. Leaving goes through it, and it
   *  calls `proceed` once the user has decided; if they stay, it never does. */
  leaveGuard: ((proceed: () => void) => void) | null;
  setLeaveGuard: (guard: ((proceed: () => void) => void) | null) => void;
  /** What the card right of the chat shows; null while it is closed. One thing
   *  at a time, picked from the tabs in its head. */
  dock: DockTab | null;
  setDock: (tab: DockTab | null) => void;
  /** Opens the card on what it showed last, or closes it. */
  toggleDock: () => void;
  /** The tab the card was on when it was last open. */
  lastDock: DockTab;
  /** The open tabs besides the file, in their order. */
  dockPanes: DockPane[];
  /** The answer whose sources have a tab, opened from the chip under it. */
  turnSources: TurnGround | null;
  openSources: (ground: TurnGround) => void;
  /** Closes a tab. The one beside it takes over; with the last one the card
   *  closes. */
  closeDockTab: (tab: DockTab) => void;
  /** Preview spread over the chat column (the sidebar stays). Dropped whenever
   *  the preview leaves the screen, so the next file opens beside the chat. */
  previewFullscreen: boolean;
  setPreviewFullscreen: (fullscreen: boolean) => void;
  /** Full-screen image viewer. Set to open a zoomable/downloadable lightbox over
   *  any image (tool output, generated image, artifact); null when closed. */
  lightbox: { src: string; label?: string } | null;
  openLightbox: (image: { src: string; label?: string }) => void;
  closeLightbox: () => void;
  /** Resizable document preview panel. Set to open it on a specific workspace
   *  file (markdown, text, Word, Excel, pdf, image…); null when closed. */
  preview: PreviewFile | null;
  openPreview: (file: PreviewFile) => void;
  updatePreview: (patch: Partial<PreviewFile>) => void;
  closePreview: () => void;
  /** What the card showed when a file opened over it: closing the file goes
   *  back there, or closes the card if it was closed. */
  dockBefore: DockTab | null;
  artifactSelection: ArtifactSelection | null;
  setArtifactSelection: (selection: ArtifactSelection | null) => void;
  /** Id of the project on screen. The Projects page shows it, and the sidebar list
   *  narrows to the user's chats in it; null = the list of projects, loose chats. */
  openProject: string | null;
  setOpenProject: (name: string | null) => void;
  /** The "Create a project" modal — opened from the sidebar's + and from the
   *  Projects page's "New project" button. */
  createProjectOpen: boolean;
  setCreateProjectOpen: (open: boolean) => void;
  /** In a narrow window the sidebar starts collapsed regardless of the saved
   *  preference; this is the user having opened it there, for this visit. */
  sidebarNarrowOpen: boolean;
  setSidebarNarrowOpen: (open: boolean) => void;
  /** The collapsed sidebar shown for as long as the pointer is on it. */
  sidebarPeek: boolean;
}

export const useUi = create<UiState>((set, get) => ({
  view: viewFromHash(),
  setView: (view, opts) => {
    const go = () => {
      // A page's own sub-address (`#/rag/<id>`) stays when it is already open.
      if (view !== get().view || view === 'projects') visit(hashFor(view, get().openProject), opts?.replace);
      set({ view });
    };
    const { leaveGuard, view: current } = get();
    if (leaveGuard && view !== current) leaveGuard(go);
    else go();
  },
  adminPanel: adminPanelFromHash(),
  settingsPanel: settingsPanelFromHash(),
  openSettings: (page = 'appearance') => {
    const personal = isPersonalPanel(page);
    if (!personal && !(ADMIN_PANELS as readonly string[]).includes(page)) {
      get().setView(page as AppView);
      return;
    }
    const go = () => {
      set(personal ? { settingsPanel: page, view: 'settings' } : { adminPanel: page as AdminPanel, view: 'admin' });
      visit(`#/${personal ? 'settings' : 'admin'}/${page}`);
    };
    const { leaveGuard } = get();
    if (leaveGuard && selectSettingsPage(get()) !== page) leaveGuard(go);
    else go();
  },
  settingsFrom: 'chat',
  closeSettings: () => get().setView(get().settingsFrom),
  leaveGuard: null,
  setLeaveGuard: (leaveGuard) => set({ leaveGuard }),
  dock: null,
  setDock: (dock) => set(dock === 'preview' ? { dock } : { dock, previewFullscreen: false }),
  toggleDock: () => {
    const { dock, lastDock, preview, turnSources, dockPanes, setDock } = get();
    const there = lastDock === 'preview' ? !!preview : lastDock === 'sources' ? !!turnSources : dockPanes.includes(lastDock);
    if (dock) setDock(null);
    else setDock(there ? lastDock : dockPanes[0] ?? 'files');
  },
  lastDock: 'files',
  dockPanes: storedPanes(),
  closeDockTab: (tab) => {
    const { dock, preview, turnSources, dockPanes, closePreview, setDock } = get();
    if (tab === 'preview') {
      closePreview();
      return;
    }
    if (dock === tab) {
      const row: DockTab[] = [...(preview ? ['preview' as const] : []), ...(turnSources ? ['sources' as const] : []), ...dockPanes];
      const at = row.indexOf(tab);
      setDock(row[at + 1] ?? row[at - 1] ?? null);
    }
    set(tab === 'sources' ? { turnSources: null } : { dockPanes: dockPanes.filter((p) => p !== tab) });
  },
  turnSources: null,
  openSources: (turnSources) => { set({ turnSources }); get().setDock('sources'); },
  previewFullscreen: false,
  setPreviewFullscreen: (previewFullscreen) => set({ previewFullscreen }),
  lightbox: null,
  openLightbox: (lightbox) => set({ lightbox }),
  closeLightbox: () => set({ lightbox: null }),
  preview: null,
  // Selecting a file opens the panel on it.
  openPreview: (preview) => set((s) => ({ preview, dock: 'preview', dockBefore: s.dock === 'preview' ? s.dockBefore : s.dock })),
  dockBefore: null,
  updatePreview: (patch) => set((state) => ({
    preview: state.preview ? { ...state.preview, ...patch } : null,
  })),
  closePreview: () => set((s) => ({
    preview: null,
    previewFullscreen: false,
    dock: s.dock === 'preview' ? s.dockBefore : s.dock,
  })),
  artifactSelection: null,
  setArtifactSelection: (artifactSelection) => set({ artifactSelection }),
  openProject: projectFromHash(),
  setOpenProject: (openProject) => {
    set({ openProject });
    if (get().view === 'projects') visit(hashFor('projects', openProject));
  },
  createProjectOpen: false,
  setCreateProjectOpen: (createProjectOpen) => set({ createProjectOpen }),
  sidebarNarrowOpen: false,
  setSidebarNarrowOpen: (sidebarNarrowOpen) => set({ sidebarNarrowOpen }),
  sidebarPeek: false,
}));

/* Back, forward and an address typed by hand. The browser has already moved the
 * address by the time it says so; where a form holds unsaved work, the old one
 * goes back until the user has decided. Which part of a page is open
 * (`#/rag/<id>`) is that page's own business. */
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', (e) => {
    const next = { view: viewFromHash(), adminPanel: adminPanelFromHash(), settingsPanel: settingsPanelFromHash(), openProject: projectFromHash() };
    const now = useUi.getState();
    const samePage = next.view === now.view
      && (next.view !== 'admin' || next.adminPanel === now.adminPanel)
      && (next.view !== 'settings' || next.settingsPanel === now.settingsPanel);
    const show = () => useUi.setState({
      view: next.view,
      ...(next.view === 'admin' && { adminPanel: next.adminPanel }),
      ...(next.view === 'settings' && { settingsPanel: next.settingsPanel }),
      ...(next.view === 'projects' && { openProject: next.openProject }),
    });
    if (samePage || !now.leaveGuard) {
      show();
      return;
    }
    history.replaceState(null, '', e.oldURL);
    now.leaveGuard(() => {
      history.replaceState(null, '', e.newURL);
      show();
    });
  });
}

/* ── Per-chat dock layout ──
   The right dock (file preview, background tasks, metrics) belongs to the chat
   it was opened in. Leaving a chat files its layout away under the chat's id;
   coming back puts it up again exactly as it was left, and a chat that never
   had anything open shows nothing. Kept in localStorage so it also survives a
   reload. */

interface DockSnapshot {
  dock?: DockTab;
  fullscreen?: boolean;
  preview?: PreviewFile;
  /** For as long as the page lives; the chat has them again after a reload. */
  sources?: TurnGround;
  /** How the open panes were stored while several could be open at once. */
  tasks?: boolean;
  metrics?: boolean;
}

/** The tab a stored layout opens on. */
const dockOf = (snapshot: DockSnapshot): DockTab | null => {
  const dock = snapshot.dock
    ?? (snapshot.preview ? 'preview' : snapshot.tasks ? 'tasks' : snapshot.metrics ? 'metrics' : null);
  if ((dock === 'preview' && !snapshot.preview) || (dock === 'sources' && !snapshot.sources)) return null;
  return dock;
};

/** This page's layouts, complete. The stored copy below is the same minus what
 *  cannot be fetched again after a reload. */
const dockLayouts = new Map<string, DockSnapshot>();

const DOCK_KEY = 'talos-dock-layouts';
/** Layouts kept. Oldest go first: a chat last visited that long ago can open bare. */
const DOCK_KEEP = 200;

function readDockLayouts(): Record<string, DockSnapshot> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DOCK_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, DockSnapshot>) : {};
  } catch {
    return {};
  }
}

function writeDockLayout(id: string, snapshot: DockSnapshot | null) {
  if (snapshot) dockLayouts.set(id, snapshot);
  else dockLayouts.delete(id);
  try {
    const all = readDockLayouts();
    // Re-inserting moves the chat to the end, so trimming drops the stalest.
    delete all[id];
    if (snapshot) {
      const stored: DockSnapshot = { ...snapshot };
      delete stored.sources;
      if (stored.dock === 'sources') delete stored.dock;
      // A document draft is held in the page, not in a file: after a reload
      // there is nothing to load it from, so only its panes are kept.
      if (stored.preview && /^(streaming-)?document:/.test(stored.preview.path)) {
        delete stored.preview;
        delete stored.fullscreen;
        if (stored.dock === 'preview') delete stored.dock;
      } else if (stored.preview) {
        const { sessionId, path, url, name, mime, version } = stored.preview;
        stored.preview = { sessionId, path, url, name, mime, version };
      }
      if (Object.keys(stored).length > 0) all[id] = stored;
    }
    const ids = Object.keys(all);
    for (const stale of ids.slice(0, Math.max(0, ids.length - DOCK_KEEP))) delete all[stale];
    localStorage.setItem(DOCK_KEY, JSON.stringify(all));
  } catch {
    /* private mode or a full store: the layout just is not remembered */
  }
}

/** Called by the chat store when the chat on screen changes. `adopt` is the one
 *  case where nothing moves: a draft that has just become a chat by its first
 *  message keeps what was open around it. */
export function switchDockLayout(from: string | null, to: string | null, adopt = false) {
  const s = useUi.getState();
  if (from) {
    const snapshot: DockSnapshot = {};
    if (s.preview && !s.preview.streaming) snapshot.preview = s.preview;
    if (s.turnSources) snapshot.sources = s.turnSources;
    if (s.dock && (s.dock !== 'preview' || snapshot.preview)) snapshot.dock = s.dock;
    if (snapshot.dock === 'preview' && s.previewFullscreen) snapshot.fullscreen = true;
    writeDockLayout(from, Object.keys(snapshot).length > 0 ? snapshot : null);
  }
  if (adopt) return;
  const next = (to && (dockLayouts.get(to) ?? readDockLayouts()[to])) || {};
  const dock = dockOf(next);
  useUi.setState({
    dock,
    dockBefore: null,
    preview: next.preview ?? null,
    turnSources: next.sources ?? null,
    previewFullscreen: dock === 'preview' && !!next.fullscreen,
  });
}

/** Open one knowledge base in the /rag workspace from anywhere else in the app.
 *  The hash comes first: the workspace reads it when it mounts, and listens for
 *  it when it is already showing. */
export function openRagBase(id: string) {
  location.hash = `#/rag/${encodeURIComponent(id)}`;
  useUi.setState({ view: 'rag' });
}

/** The settings page on screen, or null outside the settings. */
export const selectSettingsPage = (s: UiState): SettingsPage | null =>
  s.view === 'admin' ? s.adminPanel
    : s.view === 'settings' ? s.settingsPanel
      : isSettingsView(s.view) ? (s.view as SettingsPage) : null;

useUi.subscribe((s, before) => {
  // Whatever opened a tab, the card comes back on it the next time.
  if (s.dock && s.dock !== before.dock) useUi.setState({ lastDock: s.dock });
  // And whatever is shown has a tab.
  const { dock, dockPanes } = s;
  if (dock && isPane(dock) && !dockPanes.includes(dock)) useUi.setState({ dockPanes: [...dockPanes, dock] });
  if (dockPanes !== before.dockPanes) {
    try {
      localStorage.setItem(PANES_KEY, JSON.stringify(dockPanes));
    } catch {
      /* private mode: they are back to the usual ones next time */
    }
  }
  // Whatever opened the settings, closing them goes back there.
  if (isSettingsView(s.view) && !isSettingsView(before.view)) useUi.setState({ settingsFrom: before.view });
});
