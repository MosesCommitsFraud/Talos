import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BugIcon,
  ChevronDownIcon,
  FolderIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  ShapesIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  UserIcon,
} from '@/lib/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchSessions, setSessionUnread } from '@/api/client';
import { brand } from '@/lib/brand';
import { startDrag } from '@/lib/drag';
import { matchesBinding, useKeybinds } from '@/lib/keybinds';
import { anyTitlePending } from '@/lib/sessionTitle';
import { useNarrowWindow, useSidebarAway } from '@/lib/useNarrowWindow';
import { useMoveStoredProjects, useProjects } from '@/lib/useProjects';
import { useSlide } from '@/lib/useSlide';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { SIDEBAR_WIDTH, usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { BrandImage } from '../BrandImage';
import { ListOptionsMenu } from '../ListOptionsMenu';
import { KeybindingPill } from '../ui/kbd';
import { Tooltip } from '../ui/misc';
import { toast, toastError } from '../ui/toast';
import { AccountMenu, type AccountActions } from './AccountMenu';
import { compareSessions, END_BUTTON, GROUP, GroupHeader, MORE_ROW, nestForks, ON_HEAD_HOVER, ROW, ROW_ACTIVE, RowInput } from './parts';
import { holdPeek, releasePeek } from './peek';
import { ProjectRow } from './ProjectRow';
import { SectionHeader } from './SectionHeader';
import { ChatRows } from './SessionRow';

/** Chats rendered before the list asks for "show more": keeps the DOM small for
 *  users with hundreds of chats while the common case needs no click. */
const CHAT_PAGE = 30;

/** The fixed groups fold like sections do. The colon keeps them apart from a
 *  section someone gave the same name. */
const FOLD = { projects: ':projects', pinned: ':pinned', chats: ':chats' };

/** One of the rows at the top: an icon, a name, and its shortcut on hover. */
function NavRow({
  icon,
  label,
  onClick,
  active,
  shortcut,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  /** This row's page is the one on screen. */
  active?: boolean;
  shortcut?: string;
}) {
  return (
    <button
      type="button"
      data-nav
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group/nav gap-2 px-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_svg]:size-4 [&_svg]:shrink-0',
        ROW,
        active ? ROW_ACTIVE : 'text-faint',
      )}
    >
      <span className="flex">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {shortcut && (
        <span className="hidden group-hover/nav:flex group-focus-visible/nav:flex">
          <KeybindingPill value={shortcut} />
        </span>
      )}
    </button>
  );
}

interface SidebarProps {
  onOpenPalette: () => void;
  account: AccountActions;
  /** Opens the "report a problem" modal, available to every user (admins
   *  triage in /tickets). */
  onOpenTicketDialog: () => void;
}

function SidebarBody({ onOpenPalette, account, onOpenTicketDialog, onToggle, peeking }: SidebarProps & {
  onToggle: () => void;
  /** Shown over the page for as long as the pointer is on it. */
  peeking?: boolean;
}) {
  const { t } = useTranslation();
  // While a chat is still waiting for its generated title, poll fast so the
  // skeleton is replaced the moment the backend's naming task finishes;
  // otherwise the list only needs the lazy 30s refresh.
  const { data: sessions } = useQuery({
    queryKey: ['sessions'],
    queryFn: fetchSessions,
    refetchInterval: (query) => (anyTitlePending(query.state.data) ? 2_000 : 30_000),
  });
  const queryClient = useQueryClient();
  const auth = useAuth();
  const newChat = useChat((s) => s.newChat);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const setCreateProjectOpen = useUi((s) => s.setCreateProjectOpen);
  const openProject = useUi((s) => s.openProject);
  const setOpenProject = useUi((s) => s.setOpenProject);

  const sortMode = usePrefs((s) => s.sortMode);
  const setSortMode = usePrefs((s) => s.setSortMode);
  const visibility = usePrefs((s) => s.visibility);
  const { data: projects } = useProjects();
  useMoveStoredProjects();
  const storedSections = usePrefs((s) => s.sections);
  const collapsedSections = usePrefs((s) => s.collapsedSections);
  const toggleFold = usePrefs((s) => s.toggleSectionCollapsed);
  const activeId = useChat((s) => s.sessionId);
  const sectionSort = usePrefs((s) => s.sectionSort);
  const collapsedForks = usePrefs((s) => s.collapsedForks);
  const listGroup = usePrefs((s) => s.listGroup);
  const showForks = usePrefs((s) => s.showForks);
  const showEmptySections = usePrefs((s) => s.showEmptySections);
  const unreadOnly = usePrefs((s) => s.unreadOnly);
  const setListOptions = usePrefs((s) => s.setListOptions);
  const addSection = usePrefs((s) => s.addSection);
  const revealAllChats = usePrefs((s) => s.revealAllChats);
  // Chats with a dot on them. Read as narrowly as this because the sidebar must
  // not re-render on every streamed token of a running chat.
  const completed = useChat((s) => s.completed);
  const awaitingIds = useChat((s) =>
    Object.entries(s.runtimes).filter(([, rt]) => rt.awaitingInput).map(([id]) => id).join(' '),
  );
  const drafting = useChat((s) => s.sessionId === null);
  const keybinds = useKeybinds();

  const sorter = compareSessions(sortMode);
  const active = (sessions ?? []).filter((s) => !s.archived);
  const sortedProjects = (projects ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
  // Only projects with something in them take up room here, and the one whose
  // page is open. The rest are opened from the Projects page.
  const listedProjects = sortedProjects.filter((p) => p.id === openProject || active.some((s) => s.project_id === p.id));
  const projectOptions = sortedProjects.map((p) => ({ value: p.id, label: p.name }));
  const awaiting = awaitingIds.split(' ');
  const shown = unreadOnly
    ? active.filter((s) => s.unread || completed[s.id] || awaiting.includes(s.id))
    : active;
  // A project's chats stand under the project; the list holds the others, with
  // the pinned ones in a group of their own on top.
  const loose = shown.filter((s) => !s.project_id);
  const pinned = loose.filter((s) => s.is_important).sort(sorter);
  const listed = loose.filter((s) => !s.is_important).sort(sorter);
  // Sections are the union of the labels chats carry and the ones created here
  // but still empty. Every one is offered in the menu; the list leaves the
  // empty ones out when it only shows what needs reading.
  const sectionNames = [
    ...new Set([
      ...active.map((s) => s.section).filter((n): n is string => !!n),
      ...storedSections,
    ]),
  ].sort((a, b) => a.localeCompare(b));
  const grouped = listGroup === 'section';
  const listedSections = grouped
    ? sectionNames.filter((name) => listed.some((s) => s.section === name) || (showEmptySections && !unreadOnly))
    : [];
  const rows = grouped ? listed.filter((s) => !s.section) : listed;
  const [creatingSection, setCreatingSection] = useState(false);
  const [visibleCount, setVisibleCount] = useState(CHAT_PAGE);
  // A different order starts at the top again.
  useEffect(() => setVisibleCount(CHAT_PAGE), [sortMode]);
  const hiddenCount = Math.max(0, nestForks(rows).roots.length - visibleCount);
  // Every chat with a blue dot, whatever the list is narrowed to: marked unread,
  // or finished in the background and not looked at yet. A chat waiting on an
  // answer (yellow dot) is not unread; its question is still open afterwards.
  const unreadIds = active.filter((s) => s.unread || completed[s.id]).map((s) => s.id);
  const markAllRead = () => {
    const count = unreadIds.length;
    if (count === 0) return;
    const flagged = active.filter((s) => s.unread).map((s) => s.id);
    useChat.setState((s) => {
      const left = { ...s.completed };
      for (const id of unreadIds) delete left[id];
      return { completed: left };
    });
    // The dots go at once; the refetch below puts back any the server refused.
    queryClient.setQueryData<typeof sessions>(['sessions'], (list) =>
      list?.map((s) => (s.unread && !s.archived ? { ...s, unread: false } : s)),
    );
    void Promise.allSettled(flagged.map((id) => setSessionUnread(id, false))).then((results) => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      if (results.some((r) => r.status === 'rejected')) {
        console.error('Talos: marking all chats read failed', results);
        toastError('toasts.allReadFailed');
      } else {
        toast('toasts.allRead', { count });
      }
    });
  };
  const listMenu = {
    onMarkAllRead: markAllRead,
    unreadCount: unreadIds.length,
    onNewSection: () => setCreatingSection(true),
    onViewAll: () => {
      revealAllChats();
      setVisibleCount(Infinity);
    },
    canViewAll:
      hiddenCount > 0 || collapsedSections.length > 0 || collapsedForks.length > 0 || !showForks || unreadOnly,
  };
  const commitNewSection = (name: string) => {
    setCreatingSection(false);
    if (!name) return;
    addSection(name);
    // A section just created has to be on screen, whatever the list was set to.
    setListOptions({ listGroup: 'section', showEmptySections: true });
  };
  const folded = (key: string) => collapsedSections.includes(key);
  // Folded away, a group still shows the chat that is open.
  const inView = (key: string, list: typeof active) => (folded(key) ? list.filter((s) => s.id === activeId) : list);
  const accountLabel = auth?.display_name || auth?.username || t('sidebar.user');

  return (
    <div className="flex h-full w-full flex-col bg-deep">
      {/* The floating one hangs under the button that keeps it, which stays
          clickable where the pointer already is. */}
      {!peeking && (
        <div className="flex h-12 shrink-0 items-center gap-1 ps-4 pe-2">
          <div className="flex min-w-0 flex-1 items-center">
            {brand.logoLarge ? (
              <BrandImage src={brand.logoLarge} alt={brand.name} align="left" className="h-6 w-full text-foreground" />
            ) : (
              <span className="truncate text-lg font-semibold tracking-tight">{brand.name}</span>
            )}
          </div>
          <Tooltip label={<span className="flex items-center gap-1.5">{t('sidebar.collapseSidebar')}<KeybindingPill value={keybinds.toggle_sidebar} /></span>}>
            <button
              type="button"
              onClick={onToggle}
              aria-label={t('sidebar.collapseSidebar')}
              className={cn(END_BUTTON, 'size-7 rounded-md')}
            >
              <PanelLeftIcon />
            </button>
          </Tooltip>
        </div>
      )}

      <div className={cn('flex shrink-0 flex-col gap-[3px] px-2 pb-4', peeking && 'pt-2')}>
        <NavRow
          icon={<SquarePenIcon />}
          label={t('sidebar.newChat')}
          shortcut={keybinds.new_session}
          active={view === 'chat' && drafting}
          onClick={() => { newChat(); setView('chat'); }}
        />
        <NavRow icon={<SearchIcon />} label={t('sidebar.search')} shortcut={keybinds.search} onClick={onOpenPalette} />
        <NavRow
          icon={<FolderIcon />}
          label={t('sidebar.projects')}
          active={view === 'projects' && openProject === null}
          onClick={() => { setOpenProject(null); setView('projects'); }}
        />
        <NavRow
          icon={<ShapesIcon />}
          label={t('sidebar.artifacts')}
          active={view === 'artifacts'}
          onClick={() => setView('artifacts')}
        />
        <NavRow
          icon={<SlidersHorizontalIcon />}
          label={t('sidebar.customize')}
          active={view === 'customize'}
          onClick={() => setView('customize')}
        />
      </div>

      {/* Everything below scrolls as one: projects with their chats, pinned
          chats, each section, then the chats in none. */}
      <div className="scroll-fade scroll-bare min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-4">
        {listedProjects.length > 0 && (
          <div className={GROUP}>
            <GroupHeader
              label={t('sidebar.projects')}
              count={listedProjects.length}
              folded={folded(FOLD.projects)}
              onToggle={() => toggleFold(FOLD.projects)}
            >
              <Tooltip label={t('sidebar.newProject')}>
                <button
                  type="button"
                  onClick={() => setCreateProjectOpen(true)}
                  aria-label={t('sidebar.newProject')}
                  className={cn(END_BUTTON, ON_HEAD_HOVER)}
                >
                  <PlusIcon />
                </button>
              </Tooltip>
            </GroupHeader>
            {!folded(FOLD.projects) && listedProjects.map((project) => (
              <ProjectRow
                key={project.id}
                project={project}
                members={active.filter((s) => s.project_id === project.id)}
                chats={shown.filter((s) => s.project_id === project.id).sort(sorter)}
                projects={projectOptions}
                sections={sectionNames}
                grouped={grouped}
              />
            ))}
          </div>
        )}

        {creatingSection && (
          <div className={GROUP}>
            <RowInput placeholder={t('sidebar.sectionPlaceholder')} onDone={(value) => commitNewSection(value ?? '')} />
          </div>
        )}
        {pinned.length > 0 && (
          <div className={GROUP}>
            <GroupHeader label={t('sidebar.pinned')} count={pinned.length} folded={folded(FOLD.pinned)} onToggle={() => toggleFold(FOLD.pinned)} />
            <ChatRows list={inView(FOLD.pinned, pinned)} projects={projectOptions} sections={sectionNames} />
          </div>
        )}
        {listedSections.map((name) => {
          const mode = sectionSort[name] ?? sortMode;
          const members = listed.filter((s) => s.section === name).sort(compareSessions(mode));
          return (
            <div key={name} className={GROUP}>
              <SectionHeader name={name} members={members} sortMode={mode} listMenu={listMenu} />
              <ChatRows list={inView(name, members)} projects={projectOptions} sections={sectionNames} />
            </div>
          );
        })}
        {(rows.length > 0 || listedSections.length === 0) && (
          <div className="flex flex-col gap-[3px]">
            {/* Without a section on screen this is the only way to the filter
                menu, so it stays even when a filter has emptied the list. */}
            <GroupHeader label={t('sidebar.chats')} count={rows.length} folded={folded(FOLD.chats)} onToggle={() => toggleFold(FOLD.chats)}>
              <ListOptionsMenu
                {...listMenu}
                sortMode={sortMode}
                onSortChange={setSortMode}
                className={cn(!unreadOnly && ON_HEAD_HOVER)}
              />
            </GroupHeader>
            <ChatRows list={inView(FOLD.chats, rows)} projects={projectOptions} sections={sectionNames} limit={visibleCount} />
            {hiddenCount > 0 && !folded(FOLD.chats) && (
              <button type="button" onClick={() => setVisibleCount((n) => n + CHAT_PAGE)} className={MORE_ROW}>
                {t('sidebar.showMoreChats', { count: Math.min(hiddenCount, CHAT_PAGE) })}
              </button>
            )}
            {rows.length === 0 && pinned.length === 0 && listedProjects.length === 0 && !folded(FOLD.chats) && (
              <div className="flex flex-col items-center gap-1 px-3 py-7 text-center text-balance">
                <span className="text-sm leading-4 font-medium text-muted-foreground">{t(unreadOnly ? 'sidebar.noUnreadChats' : 'sidebar.noChats')}</span>
                {!unreadOnly && <span className="text-xs leading-4 text-faint">{t('sidebar.noChatsHint')}</span>}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 p-2">
        {(visibility.sidebarUserBar || visibility.sidebarSettingsBtn) && (
          <AccountMenu
            authEnabled={auth?.auth_enabled !== false}
            username={auth?.username ?? t('sidebar.user')}
            displayName={auth?.display_name}
            isAdmin={!!auth?.is_admin || auth?.auth_enabled === false}
            actions={account}
            onReport={onOpenTicketDialog}
            trigger={
              <button
                type="button"
                aria-label={t('sidebar.account')}
                className={cn('group/account min-w-0 flex-1 gap-2 px-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring', ROW, 'w-auto')}
              >
                <UserIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{accountLabel}</span>
                <ChevronDownIcon className="size-3.5 shrink-0 rotate-180 text-icon-muted opacity-0 group-hover/account:opacity-100 group-data-[state=open]/account:opacity-100" />
              </button>
            }
          />
        )}
        <Tooltip label={t('tickets.report')} side="top">
          <button
            type="button"
            onClick={onOpenTicketDialog}
            aria-label={t('tickets.report')}
            className={cn(END_BUTTON, 'ms-auto size-7 rounded-md')}
          >
            <BugIcon />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

/** Left navigation on the app's dark ground, beside the cards. Collapsed it is
 *  gone altogether; moving the pointer to the window's left edge lays it over
 *  the page, working, until the pointer leaves it. In a window too narrow for
 *  a column it opens as a drawer and closes once something was picked. */
export function Sidebar(props: SidebarProps) {
  const { t } = useTranslation();
  const prefCollapsed = usePrefs((s) => s.sidebarCollapsed);
  const togglePref = usePrefs((s) => s.toggleSidebar);
  const storedWidth = usePrefs((s) => s.sidebarWidth);
  const setWidth = usePrefs((s) => s.setSidebarWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const width = dragWidth ?? storedWidth;
  const narrow = useNarrowWindow();
  const narrowOpen = useUi((s) => s.sidebarNarrowOpen);
  const setNarrowOpen = useUi((s) => s.setSidebarNarrowOpen);
  const peek = useUi((s) => s.sidebarPeek);
  useEffect(() => { if (!narrow) setNarrowOpen(false); }, [narrow, setNarrowOpen]);
  const collapsed = narrow || prefCollapsed;
  const { sliding } = useSlide(!collapsed, narrow);
  const toggleSidebar = useCallback(() => {
    if (narrow) setNarrowOpen(!useUi.getState().sidebarNarrowOpen);
    else togglePref();
  }, [narrow, setNarrowOpen, togglePref]);
  const keybinds = useKeybinds();
  const newChat = useChat((s) => s.newChat);
  const setView = useUi((s) => s.setView);
  const { onOpenPalette } = props;

  // The sidebar's actions by keyboard, with the bindings from Settings →
  // Shortcuts — the same ones the search field, "New" row and collapse
  // tooltip show. Mounted while collapsed too, so they always work.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesBinding(e, keybinds.toggle_sidebar)) {
        e.preventDefault();
        toggleSidebar();
      } else if (matchesBinding(e, keybinds.search)) {
        e.preventDefault();
        onOpenPalette();
      } else if (matchesBinding(e, keybinds.new_session)) {
        e.preventDefault();
        newChat();
        setView('chat');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keybinds.toggle_sidebar, keybinds.search, keybinds.new_session, toggleSidebar, onOpenPalette, newChat, setView]);

  useEffect(() => { if (!collapsed || narrow) useUi.setState({ sidebarPeek: false }); }, [collapsed, narrow]);

  const drawer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!narrow || !narrowOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNarrowOpen(false); };
    drawer.current?.focus();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [narrow, narrowOpen, setNarrowOpen]);

  if (narrow) {
    return (
      <nav aria-label={t('sidebar.navLabel')} aria-hidden={!narrowOpen} inert={!narrowOpen}>
        <div className={cn('sidebar-scrim', narrowOpen && 'is-open')} onClick={() => setNarrowOpen(false)} />
        <div
          ref={drawer}
          tabIndex={-1}
          className={cn('sidebar-drawer', narrowOpen && 'is-open')}
          onClick={(e) => { if ((e.target as HTMLElement).closest('[data-nav]')) setNarrowOpen(false); }}
        >
          <SidebarBody {...props} onToggle={toggleSidebar} />
        </div>
      </nav>
    );
  }

  const clamp = (px: number) => Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, px));
  // Out of its column, the body waits at the window's edge to be peeked at.
  const floating = collapsed && !sliding;
  return (
    <nav
      aria-label={t('sidebar.navLabel')}
      className={cn('side-slot', sliding && 'is-sliding', sliding && collapsed && 'is-closed')}
      style={{ width: collapsed ? 0 : width }}
    >
      {floating && <div className="fixed inset-y-0 start-0 z-30 w-2" onPointerEnter={holdPeek} onPointerLeave={releasePeek} />}
      <div
        inert={collapsed && !(floating && peek)}
        className={floating ? cn('sidebar-peek', peek && 'is-open') : 'absolute inset-y-0 end-0'}
        style={{ width }}
        onPointerEnter={floating ? holdPeek : undefined}
        onPointerLeave={floating ? releasePeek : undefined}
      >
        <SidebarBody {...props} onToggle={toggleSidebar} peeking={floating} />
      </div>
      {/* The gap between sidebar and card is the handle; a double click puts
          the width back. */}
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resize')}
          className="absolute inset-y-0 -end-1 z-10 w-2 cursor-col-resize"
          onDoubleClick={() => setWidth(SIDEBAR_WIDTH.default)}
          onPointerDown={(e) => {
            const startX = e.clientX;
            const at = (ev: PointerEvent) => clamp(storedWidth + ev.clientX - startX);
            startDrag(e, 'col-resize', (ev) => setDragWidth(at(ev)), (ev) => { setWidth(at(ev)); setDragWidth(null); });
          }}
        />
      )}
    </nav>
  );
}

/** What stands at the top left of a page while the sidebar is away: the button
 *  that brings it back and, where there is room, search and a new chat. It
 *  opens its place as the sidebar gives up its own, and the other way round. */
export function SidebarAwayButtons({ onOpenPalette, compact }: { onOpenPalette?: () => void; compact?: boolean }) {
  const { t } = useTranslation();
  const away = useSidebarAway();
  const { present, sliding } = useSlide(away);
  const narrow = useNarrowWindow();
  const togglePref = usePrefs((s) => s.toggleSidebar);
  const setNarrowOpen = useUi((s) => s.setSidebarNarrowOpen);
  const peek = useUi((s) => s.sidebarPeek);
  const newChat = useChat((s) => s.newChat);
  const setView = useUi((s) => s.setView);
  const keybinds = useKeybinds();
  const button = cn(END_BUTTON, 'size-7 rounded-md pointer-coarse:size-9');
  const tip = (label: string, keys: string) => (
    <span className="flex items-center gap-1.5">{label}<KeybindingPill value={keys} /></span>
  );
  if (!present) return null;
  return (
    <div inert={!away} className={cn('flex shrink-0 items-center gap-0.5', sliding && (away ? 'slide-open' : 'slide-shut'))}>
      <Tooltip open={peek ? false : undefined} label={tip(t('sidebar.expandSidebar'), keybinds.toggle_sidebar)}>
        <button
          type="button"
          onClick={() => { if (narrow) setNarrowOpen(true); else togglePref(); }}
          onPointerEnter={narrow ? undefined : holdPeek}
          onPointerLeave={narrow ? undefined : releasePeek}
          aria-label={t('sidebar.expandSidebar')}
          className={button}
        >
          <PanelLeftIcon />
        </button>
      </Tooltip>
      {!compact && onOpenPalette && (
        <Tooltip label={tip(t('sidebar.search'), keybinds.search)}>
          <button type="button" onClick={onOpenPalette} aria-label={t('sidebar.search')} className={button}>
            <SearchIcon />
          </button>
        </Tooltip>
      )}
      {!compact && (
        <Tooltip label={tip(t('sidebar.newChat'), keybinds.new_session)}>
          <button
            type="button"
            onClick={() => { newChat(); setView('chat'); }}
            aria-label={t('sidebar.newChat')}
            className={button}
          >
            <SquarePenIcon />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
