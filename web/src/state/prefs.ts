import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_LANG, pickLang, setLanguage, type Lang } from '@/i18n';
import { toast } from '@/components/ui/toast';

export type Theme = 'dark' | 'light' | 'system';
export type Density = 'compact' | 'comfortable' | 'spacious';
export type SortMode = 'active' | 'newest' | 'name';
export type ChatMode = 'chat' | 'knowledge' | 'sql' | 'full';
export type LlmLang = 'auto' | Lang;
/** The working-row animation: the dotted orb, or the original Lottie mark. */
export type WorkingAnimationStyle = 'orb' | 'legacy';
/** What stands over the steps of a finished answer: what was done, or how long
 *  it took. */
export type TurnSummary = 'steps' | 'duration';
/** A thinking budget as the model's `reasoning_effort` chat-template kwarg
 *  names it (low, medium, high, xhigh, …). Which levels exist is measured per
 *  model; '' means the model's own default. */
export type ReasoningEffort = string;

/** A sidebar/Projects-page project. `name` is the folder label the server
 *  stores on each member chat; everything else exists only here. */
export interface Project {
  name: string;
  description?: string;
  /** ISO timestamp — the date the project cards show. */
  createdAt?: string;
}
export type { Lang };

/** Per-surface visibility toggles — the new-UI equivalent of legacy's
 *  Appearance tab (show/hide modules across sidebar, chat area, chat bar). */
export interface Visibility {
  sidebarUserBar: boolean;
  sidebarSettingsBtn: boolean;
  welcomeText: boolean;
  showThinking: boolean;
  incognitoBtn: boolean;
  messageMetrics: boolean;
  composerAttach: boolean;
  composerModelPicker: boolean;
  contextMeter: boolean;
}

export const DEFAULT_VISIBILITY: Visibility = {
  sidebarUserBar: true,
  sidebarSettingsBtn: true,
  welcomeText: true,
  // Off by default: the reasoning is long, and the status beside the working
  // timer already says the model is thinking. Readers who want the text turn it
  // on in Settings → Visibility.
  showThinking: false,
  incognitoBtn: true,
  messageMetrics: true,
  composerAttach: true,
  composerModelPicker: true,
  contextMeter: true,
};

/* ── showThinking's flipped default ──
 * It used to default on, so every install that predates the change carries an
 * explicit `true` — in localStorage and in the server-side copy — and would
 * keep showing reasoning forever despite the new default. Until the reader
 * expresses an opinion by toggling it (the status label in the working row, or
 * Settings → Visibility), the default wins over both stored copies. After that
 * their choice is theirs and is left alone. */
const THINKING_CHOICE_KEY = 'talos-thinking-choice';

const thinkingChosen = (): boolean => {
  try { return localStorage.getItem(THINKING_CHOICE_KEY) === '1'; } catch { return false; }
};

const rememberThinkingChoice = (): void => {
  try { localStorage.setItem(THINKING_CHOICE_KEY, '1'); } catch { /* storage disabled — the default just keeps applying */ }
};

const withThinkingDefault = (visibility: Visibility): Visibility =>
  thinkingChosen() ? visibility : { ...visibility, showThinking: DEFAULT_VISIBILITY.showThinking };

/* ── Web search defaults on ──
 * Same treatment as showThinking, for the opposite reason: the flag is new, so
 * a stored `false` is far more likely to be a stray click than a decision.
 * Until the user actually flips it in the composer's add menu, the `true`
 * default wins over both the local and the server-side copy. */
const WEB_CHOICE_KEY = 'talos-web-choice';

const webChosen = (): boolean => {
  try { return localStorage.getItem(WEB_CHOICE_KEY) === '1'; } catch { return false; }
};

const rememberWebChoice = (): void => {
  try { localStorage.setItem(WEB_CHOICE_KEY, '1'); } catch { /* storage disabled — the default just keeps applying */ }
};

interface PrefsState {
  theme: Theme;
  density: Density;
  sortMode: SortMode;
  lang: Lang;
  /** False until the reader picks a language themselves — see pickLang. */
  langChosen: boolean;
  llmLang: LlmLang;
  visibility: Visibility;
  workingAnimation: WorkingAnimationStyle;
  turnSummary: TurnSummary;
  /** Composer knowledge sources. The chat-input control (mode dropdown when
   *  both are configured, single toggle when one is) drives these; they map to
   *  the use_rag / use_db request flags. Default on so "Full Knowledge" is the
   *  out-of-the-box mode. */
  useRag: boolean;
  useDb: boolean;
  /** Whether the turn may reach the web. Maps to the `use_web` request flag;
   *  when off the backend withholds web_search, web_fetch, get_news and
   *  get_weather for that turn.
   *  Default on — the composer's add menu toggles it. */
  useWeb: boolean;
  /** Model reasoning/thinking. Maps to the `reasoning` request flag; when off,
   *  the backend tells vLLM `enable_thinking: false`. Default on. */
  reasoning: boolean;
  /** How long the model may think while reasoning is on. Maps to the
   *  `reasoning_effort` request flag; ignored when reasoning is off, and by a
   *  model that doesn't have this level ('' = the model's default). */
  reasoningEffort: ReasoningEffort;
  /** Deep research for the next messages: the main model plans, sends parallel
   *  research subagents, closes gaps and writes a cited report. Maps to the
   *  `deep_research` request flag. Local and reset on reload — a run costs
   *  minutes of model time, so it must not stay on by accident. */
  deepResearch: boolean;
  incognito: boolean;
  /** Preferred microphone for voice dictation; null = system default. */
  micDeviceId: string | null;
  /** Compact (icon-only) sidebar mode. */
  sidebarCollapsed: boolean;
  /** Projects as this browser knew them when they lived here. They are on the
   *  server now; this only waits to be moved there (lib/useProjects.ts). */
  projects: Project[];
  /** Sidebar sections. Like a project, a section is a label on its chats; this
   *  list is what keeps one on screen while it has none. */
  sections: string[];
  /** Sections folded shut in the sidebar. */
  collapsedSections: string[];
  /** Sort order a section was given; the others follow `sortMode`. */
  sectionSort: Record<string, SortMode>;
  /** Chats whose forks are folded away in the sidebar. */
  collapsedForks: string[];
  /** What the chat list's filter menu chose. */
  listGroup: ListGroup;
  showForks: boolean;
  showEmptySections: boolean;
  unreadOnly: boolean;
  /** Width (px) of the card right of the chat. */
  previewWidth: number;
  /** Width (px) of the sidebar. */
  sidebarWidth: number;
  /** The activity figures under a fresh chat's composer. */
  homeActivity: boolean;
  toggleHomeActivity: () => void;
  /** Projects whose chats are unfolded in the sidebar. */
  expandedProjects: string[];
  /** Artifacts page layout: rows with dates, or preview tiles. */
  artifactsView: 'list' | 'grid';
  setTheme: (t: Theme) => void;
  setDensity: (d: Density) => void;
  setSortMode: (m: SortMode) => void;
  setLang: (l: Lang) => void;
  setLlmLang: (l: LlmLang) => void;
  setWorkingAnimation: (a: WorkingAnimationStyle) => void;
  setTurnSummary: (s: TurnSummary) => void;
  setReasoningEffort: (e: ReasoningEffort) => void;
  setVisibility: (key: keyof Visibility, value: boolean) => void;
  resetVisibility: () => void;
  toggle: (key: 'useRag' | 'useDb' | 'useWeb' | 'reasoning' | 'deepResearch' | 'incognito') => void;
  /** Set both knowledge flags at once (used by the mode dropdown). */
  setKnowledge: (useRag: boolean, useDb: boolean) => void;
  setMicDeviceId: (id: string | null) => void;
  toggleSidebar: () => void;
  /** Their move to the server is done (lib/useProjects.ts). */
  clearStoredProjects: () => void;
  addSection: (name: string) => void;
  /** Follow a section through a rename; `to === null` drops it from the list. */
  renameSectionPref: (from: string, to: string | null) => void;
  toggleSectionCollapsed: (name: string) => void;
  setSectionSort: (name: string, mode: SortMode) => void;
  toggleForksCollapsed: (sessionId: string) => void;
  setListOptions: (options: Partial<Pick<PrefsState, 'listGroup' | 'showForks' | 'showEmptySections' | 'unreadOnly'>>) => void;
  /** Back to the list as it starts out: every filter off, default sort orders. */
  resetListOptions: () => void;
  /** Unfold and unfilter so that every chat is on screen. Sort orders stay. */
  revealAllChats: () => void;
  setPreviewWidth: (px: number) => void;
  setSidebarWidth: (px: number) => void;
  toggleProjectExpanded: (id: string, expanded?: boolean) => void;
  setArtifactsView: (v: 'list' | 'grid') => void;
}

export type ListGroup = 'section' | 'none';

export const SIDEBAR_WIDTH = { default: 248, min: 200, max: 400 };

export const usePrefs = create<PrefsState>()(
  persist(
    (set, get) => ({
      theme: 'dark',
      density: 'comfortable',
      sortMode: 'active',
      lang: DEFAULT_LANG,
      langChosen: false,
      llmLang: 'auto',
      visibility: DEFAULT_VISIBILITY,
      workingAnimation: 'orb',
      turnSummary: 'steps',
      useRag: true,
      useDb: true,
      useWeb: true,
      reasoning: true,
      reasoningEffort: '',
      deepResearch: false,
      incognito: false,
      micDeviceId: null,
      sidebarCollapsed: false,
      projects: [],
      sections: [],
      collapsedSections: [],
      sectionSort: {},
      collapsedForks: [],
      listGroup: 'section',
      showForks: true,
      showEmptySections: true,
      unreadOnly: false,
      previewWidth: 480,
      sidebarWidth: SIDEBAR_WIDTH.default,
      expandedProjects: [],
      homeActivity: false,
      toggleHomeActivity: () => set((s) => ({ homeActivity: !s.homeActivity })),
      artifactsView: 'list',
      setTheme: (theme) => set({ theme }),
      setDensity: (density) => set({ density }),
      setSortMode: (sortMode) => set({ sortMode }),
      // Picking a language is the reader stating an opinion, which from here on
      // outranks the flipped default (see pickLang in @/i18n).
      setLang: (lang) => { void setLanguage(lang); set({ lang, langChosen: true }); },
      setLlmLang: (llmLang) => set({ llmLang }),
      setWorkingAnimation: (workingAnimation) => set({ workingAnimation }),
      setTurnSummary: (turnSummary) => set({ turnSummary }),
      setReasoningEffort: (reasoningEffort) => set({ reasoningEffort }),
      setVisibility: (key, value) => {
        // Toggling it is the reader stating a preference, which from here on
        // outranks the flipped default (see THINKING_CHOICE_KEY).
        if (key === 'showThinking') {
          rememberThinkingChoice();
          // The status caption that flips this sits at the very bottom of a
          // long turn, and what it flips can be several screens up — so the
          // switch confirms itself in the corner instead of leaving the reader
          // to scroll and check. Fired here rather than in the caption so the
          // same confirmation appears when Settings flips it too.
          if (value !== get().visibility.showThinking) {
            toast(value ? 'thinking.shownToast' : 'thinking.hiddenToast');
          }
        }
        set((s) => ({ visibility: { ...s.visibility, [key]: value } }));
      },
      resetVisibility: () => set({ visibility: DEFAULT_VISIBILITY }),
      toggle: (key) => {
        // Flipping web search is the user stating an opinion, which from here
        // on outranks the on-by-default rule (see WEB_CHOICE_KEY).
        if (key === 'useWeb') rememberWebChoice();
        set((s) => ({ [key]: !s[key] }) as Partial<PrefsState>);
      },
      setKnowledge: (useRag, useDb) => set({ useRag, useDb }),
      setMicDeviceId: (micDeviceId) => set({ micDeviceId }),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      clearStoredProjects: () => set({ projects: [] }),
      addSection: (name) => set((s) => (s.sections.includes(name) ? {} : { sections: [...s.sections, name] })),
      renameSectionPref: (from, to) => set((s) => {
        const keep = (list: string[]) => list.filter((n) => n !== from && n !== to);
        const { [from]: sort, ...sectionSort } = s.sectionSort;
        if (to && sort) sectionSort[to] = sort;
        return {
          sectionSort,
          sections: to ? [...keep(s.sections), to] : keep(s.sections),
          collapsedSections: to && s.collapsedSections.includes(from)
            ? [...keep(s.collapsedSections), to]
            : keep(s.collapsedSections),
        };
      }),
      toggleSectionCollapsed: (name) => set((s) => ({
        collapsedSections: s.collapsedSections.includes(name)
          ? s.collapsedSections.filter((n) => n !== name)
          : [...s.collapsedSections, name],
      })),
      setSectionSort: (name, mode) => set((s) => ({ sectionSort: { ...s.sectionSort, [name]: mode } })),
      toggleForksCollapsed: (sessionId) => set((s) => ({
        collapsedForks: s.collapsedForks.includes(sessionId)
          ? s.collapsedForks.filter((id) => id !== sessionId)
          : [...s.collapsedForks, sessionId],
      })),
      setListOptions: (options) => set(options),
      resetListOptions: () => set({
        sortMode: 'active',
        sectionSort: {},
        listGroup: 'section',
        showForks: true,
        showEmptySections: true,
        unreadOnly: false,
      }),
      revealAllChats: () => set({ collapsedSections: [], collapsedForks: [], showForks: true, unreadOnly: false }),
      setPreviewWidth: (previewWidth) => set({ previewWidth }),
      setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
      toggleProjectExpanded: (id, expanded) => set((s) => {
        const open = s.expandedProjects.includes(id);
        if (expanded === open) return {};
        return { expandedProjects: open ? s.expandedProjects.filter((p) => p !== id) : [...s.expandedProjects, id] };
      }),
      setArtifactsView: (artifactsView) => set({ artifactsView }),
    }),
    {
      name: 'talos-prefs',
      // Old persisted states predate `visibility`; merge so new keys exist.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<PrefsState>;
        return {
          ...current,
          ...p,
          visibility: withThinkingDefault({ ...DEFAULT_VISIBILITY, ...(p.visibility ?? {}) }),
          useWeb: webChosen() ? (p.useWeb ?? true) : true,
          deepResearch: false,
          lang: pickLang(p.lang, p.langChosen),
          // Projects were bare names before they gained a description.
          projects: ((p.projects ?? []) as Array<string | Project>).map((entry) =>
            typeof entry === 'string' ? { name: entry } : entry,
          ),
        };
      },
    },
  ),
);

/* ── Per-user server sync ──
 * localStorage keeps prefs fast and offline-capable, but it's per-browser.
 * The durable, user-scoped copy lives server-side in /api/prefs under the
 * `ui` key: hydrate from it after login (server wins), then push changes
 * back debounced. Device-ish state (sidebar width, collapsed folders,
 * incognito, plan mode, mic) intentionally stays local-only. */

const SYNCED_KEYS = [
  'theme', 'density', 'sortMode', 'lang', 'langChosen', 'llmLang', 'visibility', 'workingAnimation', 'turnSummary',
  'useRag', 'useDb', 'useWeb', 'reasoning', 'reasoningEffort',
] as const;
type SyncedKey = (typeof SYNCED_KEYS)[number];
type SyncedPrefs = Pick<PrefsState, SyncedKey>;

const UI_PREF_KEY = 'ui';
let hydrating = false;
let syncStarted = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let hydratedFor: string | null = null;

function collectSynced(): SyncedPrefs {
  const s = usePrefs.getState();
  return Object.fromEntries(SYNCED_KEYS.map((k) => [k, s[k]])) as unknown as SyncedPrefs;
}

function startPrefsPush() {
  if (syncStarted) return;
  syncStarted = true;
  usePrefs.subscribe((state, prev) => {
    if (hydrating) return;
    if (SYNCED_KEYS.every((k) => state[k] === prev[k])) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void import('@/api/client').then(({ saveUserPref }) =>
        saveUserPref(UI_PREF_KEY, collectSynced()).catch(() => { /* offline/401 — local copy stands */ }),
      );
    }, 600);
  });
}

/** Pull this user's prefs from the server and start pushing changes back.
 *  Call once auth is settled; `who` distinguishes users so switching accounts
 *  in the same browser re-hydrates. */
export async function syncPrefsForUser(who: string): Promise<void> {
  if (hydratedFor === who) return;
  hydratedFor = who;
  try {
    const { fetchUserPref } = await import('@/api/client');
    const value = await fetchUserPref<Partial<SyncedPrefs>>(UI_PREF_KEY);
    if (value && typeof value === 'object') {
      hydrating = true;
      const patch: Partial<PrefsState> = {};
      for (const k of SYNCED_KEYS) {
        if (value[k] !== undefined) (patch as Record<string, unknown>)[k] = value[k];
      }
      // The server copy carries the old default too, so it gets the same
      // treatment as the local one.
      patch.visibility = withThinkingDefault({ ...DEFAULT_VISIBILITY, ...(value.visibility ?? {}) });
      // Same for web search: a server blob written before the user ever flipped
      // it doesn't get to turn the tool off.
      if (!webChosen()) patch.useWeb = true;
      // Server wins, so a blob predating `langChosen` counts as "never picked"
      // and lands on the default even if this browser thinks otherwise.
      patch.langChosen = !!value.langChosen;
      patch.lang = pickLang(value.lang, value.langChosen);
      usePrefs.setState(patch);
      void setLanguage(patch.lang);
      hydrating = false;
    } else {
      // First login on this account: seed the server with the local prefs.
      const { saveUserPref } = await import('@/api/client');
      await saveUserPref(UI_PREF_KEY, collectSynced()).catch(() => undefined);
    }
  } catch {
    // Server unreachable — keep local prefs, still push future changes.
  }
  startPrefsPush();
}

export function applyTheme(theme: Theme) {
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}

/** Everything is rem-based, so density is one root font-size. */
export function applyDensity(density: Density) {
  // The whole UI is sized in rem, so this root step is what "slightly bigger
  // text everywhere" means — each density keeps its relative footing.
  document.documentElement.style.fontSize = { compact: '15px', comfortable: '16px', spacious: '17.5px' }[density];
}

/** Sync i18next + <html lang> with the stored language. */
export function applyLang(lang: Lang) {
  void setLanguage(lang);
  document.documentElement.lang = lang;
}
