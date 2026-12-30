import { useQueryClient } from '@tanstack/react-query';
import { EllipsisIcon, FolderIcon, FolderMinusIcon, FolderOpenIcon, PencilIcon, PlusIcon } from '@/lib/icons';
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteProject, updateProject, type ProjectSummary } from '@/api/client';
import type { Session } from '@/api/types';
import { cn } from '@/lib/utils';
import { selectFolderStatus, useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { askConfirm } from '../ui/ask';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from '../ui/menu';
import { Tooltip } from '../ui/misc';
import { toastError } from '../ui/toast';
import { END_BUTTON, ROW, ROW_ACTIVE, RowInput, RowTitle, StatusMark } from './parts';
import { ChatRows, type ProjectOption } from './SessionRow';

/** Chats a project shows before it asks for "show more". */
const PAGE = 8;

/** A project and, unfolded, the user's chats in it. The folder folds them, the
 *  name opens the project's page. Its creator can rename or delete it. */
export function ProjectRow({
  project,
  members,
  chats,
  projects,
  sections,
  grouped,
}: {
  project: ProjectSummary;
  /** Every chat of the user in this project: the row reports on all of them. */
  members: Session[];
  /** Those the list shows, sorted and filtered. */
  chats: Session[];
  projects: ProjectOption[];
  sections: string[];
  /** Chats of one section stand together under its name. */
  grouped: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const status = useChat(selectFolderStatus(members.map((s) => s.id)));
  const newChatIn = useChat((s) => s.newChatIn);
  const active = useUi((s) => s.view === 'projects' && s.openProject === project.id);
  const setView = useUi((s) => s.setView);
  const setOpenProject = useUi((s) => s.setOpenProject);
  const expanded = usePrefs((s) => s.expandedProjects.includes(project.id));
  const toggleExpanded = usePrefs((s) => s.toggleProjectExpanded);
  const name = project.name;

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['project', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  };
  const beginRename = () => {
    if (project.is_creator) setRenaming(true);
  };
  const commitRename = async (value: string | null) => {
    setRenaming(false);
    if (!value || value === name) return;
    try {
      await updateProject(project.id, { name: value });
    } catch (err) {
      console.error('Talos: renaming project failed', err);
      toastError('toasts.failed');
    }
    refresh();
  };
  const remove = async () => {
    if (!(await askConfirm(t('projects.deleteConfirm', { name }), { danger: true, action: t('sidebar.deleteProject') }))) return;
    try {
      await deleteProject(project.id);
      if (useUi.getState().openProject === project.id) setOpenProject(null);
    } catch (err) {
      console.error('Talos: deleting project failed', err);
      toastError('toasts.failed');
    }
    refresh();
  };

  if (renaming) {
    return (
      <RowInput
        initial={name}
        placeholder={t('sidebar.projectPlaceholder')}
        onDone={(value) => void commitRename(value)}
        className="ps-8"
      />
    );
  }

  const mark = status === 'awaiting' ? 'awaiting' : status === 'working' ? 'working' : status === 'completed' ? 'unread' : null;
  const markLabel = {
    awaiting: 'sidebar.projectAwaiting',
    working: 'sidebar.projectWorking',
    unread: 'sidebar.projectCompleted',
  };
  const loose = grouped ? chats.filter((s) => !s.section) : chats;
  const named = grouped ? sections.filter((section) => chats.some((s) => s.section === section)) : [];
  const rows = { projects, sections, nested: true };

  const row = (
    <div className={cn('group/row', ROW, active && ROW_ACTIVE)}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={t(expanded ? 'sidebar.hideProjectChats' : 'sidebar.showProjectChats', { name })}
        onClick={() => toggleExpanded(project.id)}
        className="flex h-full w-8 shrink-0 items-center justify-center rounded-md ps-0.5 text-icon-muted outline-none hover:text-icon focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {expanded ? <FolderOpenIcon className="size-4" /> : <FolderIcon className="size-4" />}
      </button>
      <button
        type="button"
        data-nav
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          toggleExpanded(project.id, true);
          setOpenProject(project.id);
          setView('projects');
        }}
        onDoubleClick={beginRename}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center rounded-md text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          project.is_creator ? 'group-hover/row:pe-12' : 'group-hover/row:pe-7',
          mark ? 'pe-7' : 'pe-2',
        )}
      >
        <RowTitle>{name}</RowTitle>
      </button>
      <div className="absolute inset-y-0 end-1 flex items-center">
        {mark && (
          <span className="flex size-5 items-center justify-center group-hover/row:hidden group-has-[[data-state=open]]/row:hidden [@media(hover:none)]:hidden">
            <StatusMark status={mark} label={t(markLabel[mark])} />
          </span>
        )}
        <div className="hidden items-center group-hover/row:flex group-has-[:focus-visible]/row:flex group-has-[[data-state=open]]/row:flex [@media(hover:none)]:flex">
          {project.is_creator && (
            <Menu>
              <MenuTrigger asChild>
                <button type="button" aria-label={t('sidebar.projectOptions')} className={END_BUTTON}>
                  <EllipsisIcon />
                </button>
              </MenuTrigger>
              <MenuPopup align="start" onCloseAutoFocus={(e) => e.preventDefault()}>
                <MenuItem onSelect={beginRename}>
                  <PencilIcon /> {t('sidebar.renameProject')}
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onSelect={() => void remove()}>
                  <FolderMinusIcon /> {t('sidebar.deleteProject')}
                </MenuItem>
              </MenuPopup>
            </Menu>
          )}
          <Tooltip label={t('sidebar.newChat')}>
            <button
              type="button"
              data-nav
              aria-label={t('sidebar.newChat')}
              onClick={() => {
                toggleExpanded(project.id, true);
                newChatIn({ projectId: project.id });
                setView('chat');
              }}
              className={END_BUTTON}
            >
              <PlusIcon />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-0.5">
      {project.is_creator ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
          <ContextMenuPopup>
            <ContextMenuItem onSelect={beginRename}>
              <PencilIcon /> {t('sidebar.renameProject')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem variant="destructive" onSelect={() => void remove()}>
              <FolderMinusIcon /> {t('sidebar.deleteProject')}
            </ContextMenuItem>
          </ContextMenuPopup>
        </ContextMenu>
      ) : row}
      {expanded && (
        <>
          <ChatRows list={loose} limit={limit} {...rows} />
          {loose.length > limit && (
            <button
              type="button"
              onClick={() => setLimit((n) => n + PAGE * 3)}
              className="flex h-7 items-center rounded-md ps-8 pe-2 text-left text-xs text-faint hover:text-foreground"
            >
              {t('sidebar.showMoreChats', { count: Math.min(loose.length - limit, PAGE * 3) })}
            </button>
          )}
          {named.map((section) => (
            <Fragment key={section}>
              <div className="flex h-6 items-end ps-8 pe-2 pb-1 text-2xs font-medium text-faint">
                <span className="truncate">{section}</span>
              </div>
              <ChatRows list={chats.filter((s) => s.section === section)} {...rows} />
            </Fragment>
          ))}
          {chats.length === 0 && (
            <div className="flex h-7 items-center ps-8 text-xs text-faint">{t('sidebar.noProjectChats')}</div>
          )}
        </>
      )}
    </div>
  );
}
