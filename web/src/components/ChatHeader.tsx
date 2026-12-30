import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArchiveIcon,
  BugIcon,
  EllipsisIcon,
  FolderIcon,
  GaugeIcon,
  GhostIcon,
  PanelRightIcon,
  PencilIcon,
  Trash2Icon,
} from '@/lib/icons';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { archiveSession, deleteSession, downloadChatDebugDump, downloadChatMetrics, fetchSessions, renameSession } from '@/api/client';
import { isTitlePending, placeholderTitleText } from '@/lib/sessionTitle';
import { useSidebarAway } from '@/lib/useNarrowWindow';
import { useProjects } from '@/lib/useProjects';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { useAuth } from './auth/AuthGate';
import { ContextMeter } from './ContextMeter';
import { SidebarAwayButtons } from './sidebar/Sidebar';
import { Button } from './ui/button';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from './ui/menu';
import { Skeleton, Tooltip } from './ui/misc';
import { toastError, toastText } from './ui/toast';

/** The chat title, edited in place: a click turns it into an input, Enter or
 *  leaving the field saves, Escape restores the old name. */
function EditableTitle({
  title, editing, onEdit, onDone,
}: {
  title: string;
  editing: boolean;
  onEdit: () => void;
  onDone: (name: string | null) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editing) return;
    setDraft(title);
    // After the menu that may have asked for the edit has handed focus back.
    requestAnimationFrame(() => { input.current?.focus(); input.current?.select(); });
  }, [editing, title]);

  if (editing) {
    return (
      <input
        ref={input}
        value={draft}
        aria-label={t('chatHeader.renameChat')}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => onDone(draft)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); onDone(draft); }
          if (e.key === 'Escape') { e.preventDefault(); onDone(null); }
        }}
        // Sized to its text, so it sits exactly where the title was.
        size={Math.max(8, draft.length + 1)}
        className="h-7 min-w-0 max-w-full rounded-md bg-background px-1.5 text-sm font-medium text-foreground shadow-field outline-1 -outline-offset-1 outline-ring"
      />
    );
  }
  return (
    <button
      type="button"
      onClick={onEdit}
      title={t('chatHeader.clickToRename')}
      className="h-7 min-w-0 truncate rounded-md px-1.5 text-left text-sm font-medium text-foreground outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
    >
      {title}
    </button>
  );
}

/** The chat's head, a row of its own above the messages: the project it belongs
 *  to, its title (a click renames it) and the menu with what can be done to it;
 *  on the right how full the context window is and the card beside the chat. On
 *  a fresh chat, whether the next one is kept. */
export function ChatHeader({ onOpenPalette }: { onOpenPalette: () => void }) {
  const { t } = useTranslation();
  const incognito = usePrefs((s) => s.incognito);
  const toggle = usePrefs((s) => s.toggle);
  const visible = usePrefs((s) => s.visibility.incognitoBtn);
  const showMeter = usePrefs((s) => s.visibility.contextMeter);
  const sidebarAway = useSidebarAway();
  const sessionId = useChat((s) => s.sessionId);
  const newChat = useChat((s) => s.newChat);
  const queryClient = useQueryClient();
  const auth = useAuth();
  const [dumping, setDumping] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);

  const { data: sessions } = useQuery({ queryKey: ['sessions'], queryFn: fetchSessions });
  const session = sessions?.find((s) => s.id === sessionId);
  // Someone else's chat in a shared project isn't in the user's own list.
  const readOnly = useChat((s) => (sessionId ? s.readOnlyChats[sessionId] : undefined));
  const title = session?.name ?? readOnly?.name ?? '';
  // Placeholder name → the naming model is still working; show a skeleton
  // rather than a title that will be swapped out a second later.
  // (While the list itself is loading there is no name to judge, so the header
  // waits with a skeleton too; a session missing from a loaded list — e.g. an
  // archived one — keeps the old blank-title behaviour.)
  const titlePending = !!sessionId && (sessions === undefined || isTitlePending(session));

  const failed = (err: unknown) => {
    console.error('Talos: changing the chat failed', err);
    toastError('toasts.failed');
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['sessions'] });

  const onRenameDone = (name: string | null) => {
    setEditingTitle(false);
    const next = name?.trim();
    if (!sessionId || !next || next === title) return;
    // Show the new name at once; the refetch confirms it.
    queryClient.setQueryData<typeof sessions>(['sessions'], (list) =>
      list?.map((s) => (s.id === sessionId ? { ...s, name: next } : s)));
    void renameSession(sessionId, next).catch(failed).finally(() => void refresh());
  };
  const onArchive = () => {
    if (!sessionId) return;
    void archiveSession(sessionId).then(() => { newChat(); void refresh(); }).catch(failed);
  };
  const onDelete = () => {
    if (!sessionId) return;
    void deleteSession(sessionId).then(() => { newChat(); void refresh(); }).catch(failed);
  };

  const onDebugDump = () => {
    if (!sessionId || dumping) return;
    setDumping(true);
    void downloadChatDebugDump(sessionId)
      .catch((err: unknown) => toastText(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => setDumping(false));
  };

  const onExportMetrics = () => {
    if (!sessionId || exporting) return;
    setExporting(true);
    void downloadChatMetrics(sessionId)
      .catch((err: unknown) => toastText(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => setExporting(false));
  };

  const dockOpen = useUi((s) => s.dock !== null);
  const toggleDock = useUi((s) => s.toggleDock);
  const setView = useUi((s) => s.setView);
  const setOpenProject = useUi((s) => s.setOpenProject);
  const draftProject = useChat((s) => s.draftProject);
  const { data: projects } = useProjects();
  const projectId = sessionId ? session?.project_id ?? readOnly?.projectId : draftProject;
  const project = projects?.find((p) => p.id === projectId);

  return (
    <header className={cn('flex h-12 shrink-0 items-center gap-1 pe-2 transition-[padding] duration-400 ease-spring motion-reduce:transition-none', sidebarAway ? 'ps-2' : 'ps-3')}>
      <SidebarAwayButtons onOpenPalette={onOpenPalette} />
      <div className="flex min-w-0 flex-1 items-center">
        {project && (
          <>
            <button
              type="button"
              onClick={() => { setOpenProject(project.id); setView('projects'); }}
              className="flex h-7 max-w-48 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-sm text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <FolderIcon className="size-4 shrink-0 text-icon-muted" />
              <span className="truncate @max-lg/chat:hidden">{project.name}</span>
            </button>
            <span aria-hidden className="px-0.5 text-sm text-faint">/</span>
          </>
        )}
        {titlePending ? (
          <div className="flex h-7 items-center px-1.5 text-sm font-medium">
            <Skeleton
              className="h-3.5"
              text={placeholderTitleText(session?.name)}
              label={t('chatHeader.titlePending')}
            />
          </div>
        ) : readOnly ? (
          <span className="truncate px-1.5 text-sm font-medium">{title}</span>
        ) : sessionId ? (
          <>
            <EditableTitle
              title={title}
              editing={editingTitle}
              onEdit={() => setEditingTitle(true)}
              onDone={onRenameDone}
            />
            <Menu>
              <MenuTrigger asChild>
                <Button size="icon" variant="ghost-muted" aria-label={t('chatHeader.moreOptions')}>
                  <EllipsisIcon />
                </Button>
              </MenuTrigger>
              {/* No focus return to the dots: Rename moves focus into the
                  title field, and the trigger would steal it right back. */}
              <MenuPopup align="start" className="min-w-48" onCloseAutoFocus={(e) => e.preventDefault()}>
                <MenuItem onSelect={() => setEditingTitle(true)}>
                  <PencilIcon /> {t('chatHeader.rename')}
                </MenuItem>
                <MenuItem onSelect={onArchive}>
                  <ArchiveIcon /> {t('sidebar.archive')}
                </MenuItem>
                {/* Turn metrics as CSV (TTFT, time, tokens, tokens/s, tools),
                    for model comparisons; the caller's own chat only. */}
                <MenuItem onSelect={onExportMetrics} disabled={exporting}>
                  <GaugeIcon /> {t('chatHeader.exportMetrics')}
                </MenuItem>
                {/* Admin-only: raw JSON dump of the whole chat (reasoning, tool
                    calls, tool errors, metrics) for debugging. */}
                {auth?.is_admin && (
                  <MenuItem onSelect={onDebugDump} disabled={dumping}>
                    <BugIcon /> {t('chatHeader.debugDump')}
                  </MenuItem>
                )}
                <MenuSeparator />
                <MenuItem variant="destructive" onSelect={onDelete}>
                  <Trash2Icon /> {t('common.delete')}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </>
        ) : null}
      </div>
      {sessionId && showMeter && <ContextMeter />}
      {sessionId && !dockOpen && (
        <Tooltip label={t('dock.open')}>
          <Button size="icon" variant="ghost-muted" aria-label={t('dock.open')} onClick={toggleDock}>
            <PanelRightIcon />
          </Button>
        </Tooltip>
      )}
      {!sessionId && visible && (
        <Tooltip label={incognito ? t('chatHeader.incognitoOn') : t('chatHeader.incognitoOff')}>
          <Button
            size="icon"
            variant="ghost-muted"
            aria-label={t('chatHeader.toggleIncognito')}
            aria-pressed={incognito}
            onClick={() => toggle('incognito')}
            className={cn(incognito && 'w-auto bg-pressed px-2 text-foreground hover:bg-pressed [&_svg]:text-icon')}
          >
            <GhostIcon />
            {incognito && t('chatHeader.incognito')}
          </Button>
        </Tooltip>
      )}
    </header>
  );
}
