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
 *  `models` in the admin page for the model endpoints (`#/models/<section>`), and
 *  `projects` / `artifacts`
 *  / `customize` in the three pages the sidebar's primary nav opens. */
export type AppView = 'chat' | 'models' | 'ai' | 'mcp' | 'rag' | 'users' | 'tickets' | 'memories' | 'projects' | 'artifacts' | 'customize' | 'modeltest' | 'monitoring' | 'admin';

/** Admin pages that used to be panels of the settings dialog. They live under
 *  `#/admin/<panel>` in the admin area. */
export const ADMIN_PANELS = ['assistants', 'integrations', 'web', 'mcpServers', 'plugins', 'tools', 'skills', 'sandboxes', 'device', 'system'] as const;
export type AdminPanel = (typeof ADMIN_PANELS)[number];

/** Views that make up the admin area. While one is open the app swaps its chat
 *  sidebar for the admin navigation: one sidebar, never two. */
const ADMIN_VIEWS: readonly AppView[] = ['models', 'ai', 'mcp', 'rag', 'users', 'tickets', 'memories', 'modeltest', 'monitoring', 'admin'];
export const isAdminView = (view: AppView) => ADMIN_VIEWS.includes(view);

/** Every page of the admin area: a view of its own, or one of the panels. */
export type AdminPage = Exclude<AppView, 'chat' | 'projects' | 'artifacts' | 'customize' | 'admin'> | AdminPanel;

/** The tabs of the card right of the chat. */
export type DockTab = 'preview' | 'files' | 'tasks' | 'metrics' | 'context';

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
  return slug === 'models' || slug === 'ai' || slug === 'mcp' || slug === 'rag' || slug === 'users' || slug === 'tickets' || slug === 'memories' || slug === 'projects' || slug === 'artifacts' || slug === 'customize' || slug === 'modeltest' || slug === 'monitoring' || slug === 'admin'
    ? slug
    : 'chat';
}

/** `#/admin/<panel>` names the panel shown under the `admin` view. */
function adminPanelFromHash(): AdminPanel {
  if (typeof location === 'undefined') return 'tools';
  const [slug, sub] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'admin' && (ADMIN_PANELS as readonly string[]).includes(sub) ? (sub as AdminPanel) : 'tools';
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
  /** Open any page of the admin area, by its name. */
  openAdmin: (page: AdminPage) => void;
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
  openAdmin: (page) => {
    if ((ADMIN_PANELS as readonly string[]).includes(page)) {
      const go = () => {
        set({ adminPanel: page as AdminPanel, view: 'admin' });
        visit(`#/admin/${page}`);
      };
      const { leaveGuard, view, adminPanel } = get();
      if (leaveGuard && !(view === 'admin' && adminPanel === page)) leaveGuard(go);
      else go();
    } else {
      get().setView(page as AppView);
    }
  },
  leaveGuard: null,
  setLeaveGuard: (leaveGuard) => set({ leaveGuard }),
  dock: null,
  setDock: (dock) => set(dock === 'preview' ? { dock } : { dock, previewFullscreen: false }),
  toggleDock: () => {
    const { dock, lastDock, preview, setDock } = get();
    if (dock) setDock(null);
    else setDock(lastDock === 'preview' && !preview ? 'files' : lastDock);
  },
  lastDock: 'files',
  previewFullscreen: false,
  setPreviewFullscreen: (previewFullscreen) => set({ previewFullscreen }),
  lightbox: null,
  openLightbox: (lightbox) => set({ lightbox }),
  closeLightbox: () => set({ lightbox: null }),
  preview: null,
  // Selecting a file opens the panel on it.
  openPreview: (preview) => set({ preview, dock: 'preview' }),
  updatePreview: (patch) => set((state) => ({
    preview: state.preview ? { ...state.preview, ...patch } : null,
  })),
  closePreview: () => set((s) => ({
    preview: null,
    previewFullscreen: false,
    dock: s.dock === 'preview' ? null : s.dock,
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
    const next = { view: viewFromHash(), adminPanel: adminPanelFromHash(), openProject: projectFromHash() };
    const now = useUi.getState();
    const samePage = next.view === now.view && (next.view !== 'admin' || next.adminPanel === now.adminPanel);
    const show = () => useUi.setState({
      view: next.view,
      ...(next.view === 'admin' && { adminPanel: next.adminPanel }),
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
  /** How the open panes were stored while several could be open at once. */
  tasks?: boolean;
  metrics?: boolean;
}

/** The tab a stored layout opens on. */
const dockOf = (snapshot: DockSnapshot): DockTab | null => {
  const dock = snapshot.dock
    ?? (snapshot.preview ? 'preview' : snapshot.tasks ? 'tasks' : snapshot.metrics ? 'metrics' : null);
  return dock === 'preview' && !snapshot.preview ? null : dock;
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
    if (s.dock && (s.dock !== 'preview' || snapshot.preview)) snapshot.dock = s.dock;
    if (snapshot.dock === 'preview' && s.previewFullscreen) snapshot.fullscreen = true;
    writeDockLayout(from, Object.keys(snapshot).length > 0 ? snapshot : null);
  }
  if (adopt) return;
  const next = (to && (dockLayouts.get(to) ?? readDockLayouts()[to])) || {};
  const dock = dockOf(next);
  useUi.setState({
    dock,
    preview: next.preview ?? null,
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

/** The admin page on screen, or null outside the admin area. */
export const selectAdminPage = (s: UiState): AdminPage | null =>
  s.view === 'admin' ? s.adminPanel : isAdminView(s.view) ? (s.view as AdminPage) : null;

// Whatever opened a tab, the card comes back on it the next time.
useUi.subscribe((s, before) => {
  if (s.dock && s.dock !== before.dock) useUi.setState({ lastDock: s.dock });
});
