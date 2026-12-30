import { useQueryClient } from '@tanstack/react-query';
import { ChevronDownIcon, EllipsisIcon, PinIcon } from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  archiveSession,
  createProject,
  deleteSession,
  forkSession,
  markImportant,
  renameSession,
  setSessionProject,
  setSessionSection,
  setSessionUnread,
} from '@/api/client';
import type { Session } from '@/api/types';
import { isTitlePending, placeholderTitleText } from '@/lib/sessionTitle';
import { cn } from '@/lib/utils';
import { selectChatStatus, useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { runSessionShortcut, SessionMenuPopup, type SessionMenuActions } from '../SessionMenu';
import { ContextMenu, ContextMenuTrigger, Menu, MenuTrigger } from '../ui/menu';
import { Skeleton } from '../ui/misc';
import { toast } from '../ui/toast';
import { END_BUTTON, nestForks, ROW, ROW_ACTIVE, RowInput, RowTitle, StatusMark, useHoverShortcuts } from './parts';

/** A project as the chat menu offers it. */
export type ProjectOption = { value: string; label: string };

function SessionRow({
  session,
  projects,
  sections,
  hasForks,
  nested,
  showPin,
}: {
  session: Session;
  projects: ProjectOption[];
  sections: string[];
  /** Forks are nested under this row, so it gets the caret that folds them. */
  hasForks?: boolean;
  /** Under a project: the title starts where the project's name does. */
  nested?: boolean;
  /** Pinned chats have a group of their own, except inside a project. */
  showPin?: boolean;
}) {
  const { t } = useTranslation();
  const activeId = useChat((s) => s.sessionId);
  const status = useChat(selectChatStatus(session.id));
  const openSession = useChat((s) => s.openSession);
  const newChat = useChat((s) => s.newChat);
  const queryClient = useQueryClient();
  // 'rename' edits the chat name; 'project' and 'section' type a new one to move into.
  const [mode, setMode] = useState<'idle' | 'rename' | 'project' | 'section'>('idle');
  const addSection = usePrefs((s) => s.addSection);
  const forksCollapsed = usePrefs((s) => s.collapsedForks.includes(session.id));
  const toggleForksCollapsed = usePrefs((s) => s.toggleForksCollapsed);
  const pinned = !!session.is_important;
  const isActive = session.id === activeId;
  const onScreen = useUi((s) => s.view === 'chat') && isActive;
  const unread = !!session.unread || status === 'completed';
  const titlePending = isTitlePending(session);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['sessions'] });

  const beginRename = () => setMode('rename');

  // Refresh either way: on failure the list snaps back to what the server
  // actually has, instead of showing a move that never happened.
  const refreshProjects = () => {
    void refresh();
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['projectChats'] });
    void queryClient.invalidateQueries({ queryKey: ['projectFiles'] });
  };
  const moveToProject = (project: string | null) =>
    void setSessionProject(session.id, project)
      .catch((err) => console.error('Talos: moving chat to project failed', err))
      .finally(refreshProjects);
  const moveToSection = (section: string | null) =>
    void setSessionSection(session.id, section)
      .catch((err) => console.error('Talos: moving chat to section failed', err))
      .finally(refresh);

  const markRead = () => {
    useChat.setState((s) => {
      if (!s.completed[session.id]) return s;
      const completed = { ...s.completed };
      delete completed[session.id];
      return { completed };
    });
    if (session.unread) {
      void setSessionUnread(session.id, false)
        .catch((err) => console.error('Talos: marking chat read failed', err))
        .finally(refresh);
    }
  };

  // Opening a chat is what reads it. Only on arrival, not whenever the flag is
  // set, or marking the chat on screen as unread would undo itself at once.
  useEffect(() => {
    if (isActive) markRead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  const fork = async () => {
    try {
      const forked = await forkSession(session.id);
      await refresh();
      // The new chat opens, so it has to be on screen as well.
      if (forksCollapsed) toggleForksCollapsed(session.id);
      void openSession(forked.id);
      if (!forked.files_forked) toast('sidebar.forkFilesMissing');
    } catch (err) {
      console.error('Talos: forking chat failed', err);
      toast('sidebar.forkFailed');
    }
  };

  const menuActions: SessionMenuActions = {
    togglePin: () => void markImportant(session.id, !pinned).then(refresh),
    toggleUnread: () => {
      if (unread) markRead();
      else void setSessionUnread(session.id, true).then(refresh);
    },
    rename: beginRename,
    fork: () => void fork(),
    moveToSection,
    newSection: () => setMode('section'),
    moveToProject,
    newProject: () => setMode('project'),
    archive: () => void archiveSession(session.id).then(refresh),
    remove: () => {
      void deleteSession(session.id).then(() => {
        if (isActive) newChat();
        refresh();
      });
    },
  };

  const hoverShortcuts = useHoverShortcuts(
    (key) => runSessionShortcut(key, menuActions, pinned),
    mode === 'idle',
  );

  const commit = async (value: string | null) => {
    setMode('idle');
    if (mode === 'rename') {
      if (value && value !== session.name) { await renameSession(session.id, value); refresh(); }
    } else if (mode === 'project') {
      if (value) {
        try {
          const created = await createProject(value);
          await setSessionProject(session.id, created.id);
        } catch (err) { console.error('Talos: creating project failed', err); }
        refreshProjects();
      }
    } else if (mode === 'section') {
      if (value && value !== (session.section ?? '')) {
        try { await setSessionSection(session.id, value); addSection(value); }
        catch (err) { console.error('Talos: creating section failed', err); }
        refresh();
      }
    }
  };

  const indent = nested ? 'ps-8' : 'ps-2';

  if (mode !== 'idle') {
    const placeholder = { rename: undefined, project: 'sidebar.projectPlaceholder', section: 'sidebar.sectionPlaceholder' }[mode];
    return (
      <RowInput
        initial={mode === 'rename' ? session.name : ''}
        placeholder={placeholder && t(placeholder)}
        onDone={(value) => void commit(value)}
        className={indent}
      />
    );
  }

  const mark = status === 'awaiting' ? 'awaiting' : status === 'working' ? 'working' : unread ? 'unread' : null;
  const markLabel = {
    awaiting: 'sidebar.awaiting',
    working: 'sidebar.running',
    unread: status === 'completed' ? 'sidebar.completed' : 'sidebar.unread',
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div {...hoverShortcuts} className={cn('group/row', ROW, onScreen && ROW_ACTIVE)}>
          {/* The whole row opens the chat; the fold caret and the dots lie on it. */}
          <button
            type="button"
            data-nav
            aria-current={onScreen ? 'page' : undefined}
            onClick={() => void openSession(session.id)}
            onDoubleClick={beginRename}
            className={cn(
              'flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
              indent,
              // Room for the dots, only while they or the mark are there.
              mark ? 'pe-7' : 'pe-2 group-hover/row:pe-7 group-data-[state=open]/row:pe-7 group-has-[[data-state=open]]/row:pe-7 [@media(hover:none)]:pe-7',
              hasForks && (mark ? 'pe-12' : 'pe-7 group-hover/row:pe-12 group-data-[state=open]/row:pe-12 group-has-[[data-state=open]]/row:pe-12 [@media(hover:none)]:pe-12'),
            )}
          >
            {showPin && pinned && <PinIcon className="size-3 shrink-0 text-icon-muted" />}
            {/* Until the model has written a title, the row shows a skeleton
                instead of the placeholder ("Chat: <first words>") the backend
                parks on the session: a title that changes under the user reads
                worse than one that is visibly still loading. */}
            {titlePending ? (
              <span className="min-w-0 flex-1">
                <Skeleton
                  className="h-3"
                  text={placeholderTitleText(session.name)}
                  label={t('sidebar.titlePending')}
                />
              </span>
            ) : (
              <RowTitle>{session.name || t('common.untitled')}</RowTitle>
            )}
          </button>
          <div className="absolute inset-y-0 end-1 flex items-center">
            {hasForks && (
              <button
                type="button"
                aria-expanded={!forksCollapsed}
                aria-label={t(forksCollapsed ? 'sidebar.showForks' : 'sidebar.hideForks')}
                onClick={() => toggleForksCollapsed(session.id)}
                className={cn(END_BUTTON, 'aria-expanded:bg-transparent')}
              >
                <ChevronDownIcon className={cn(forksCollapsed && '-rotate-90')} />
              </button>
            )}
            {mark && (
              <span className="flex size-5 items-center justify-center group-hover/row:hidden group-data-[state=open]/row:hidden group-has-[[data-state=open]]/row:hidden [@media(hover:none)]:hidden">
                <StatusMark status={mark} label={t(markLabel[mark])} />
              </span>
            )}
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('sidebar.chatOptions')}
                  className={cn(
                    END_BUTTON,
                    'hidden focus-visible:flex group-hover/row:flex group-data-[state=open]/row:flex group-has-[:focus-visible]/row:flex data-[state=open]:flex [@media(hover:none)]:flex',
                  )}
                >
                  <EllipsisIcon />
                </button>
              </MenuTrigger>
              <SessionMenuPopup
                kind="dropdown"
                align="start"
                session={session}
                unread={unread}
                projects={projects}
                sections={sections}
                actions={menuActions}
              />
            </Menu>
          </div>
        </div>
      </ContextMenuTrigger>
      <SessionMenuPopup
        kind="context"
        session={session}
        unread={unread}
        projects={projects}
        sections={sections}
        actions={menuActions}
      />
    </ContextMenu>
  );
}

/** Chats with their forks nested underneath, joined by a thin rounded line.
 *  `limit` caps the top-level rows; forks come along with their chat. */
export function ChatRows({
  list,
  projects,
  sections,
  limit,
  nested,
}: {
  list: Session[];
  projects: ProjectOption[];
  sections: string[];
  limit?: number;
  /** Under a project's row. */
  nested?: boolean;
}) {
  const collapsedForks = usePrefs((s) => s.collapsedForks);
  const showForks = usePrefs((s) => s.showForks);
  const { roots, forks } = nestForks(list);
  const row = { projects, sections, nested, showPin: nested };
  const line = nested ? 'start-9' : 'start-3';
  return (
    <>
      {roots.slice(0, limit).map((root) => {
        const children = showForks ? forks.get(root.id) ?? [] : [];
        return (
          <div key={root.id} className="flex flex-col gap-0.5">
            <SessionRow session={root} hasForks={children.length > 0} {...row} />
            {!collapsedForks.includes(root.id) && children.map((fork, index) => (
              <div key={fork.id} className="relative ps-4">
                {index < children.length - 1 && (
                  <span aria-hidden className={cn('pointer-events-none absolute -top-0.5 bottom-0 border-s border-border-strong', line)} />
                )}
                <span
                  aria-hidden
                  className={cn('pointer-events-none absolute -top-0.5 h-4 w-2 rounded-es-md border-s border-b border-border-strong', line)}
                />
                <SessionRow session={fork} {...row} />
              </div>
            ))}
          </div>
        );
      })}
    </>
  );
}
