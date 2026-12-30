import { useQueryClient } from '@tanstack/react-query';
import { ChevronDownIcon, FolderMinusIcon, PencilIcon, PlusIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setSessionSection } from '@/api/client';
import type { Session } from '@/api/types';
import { cn } from '@/lib/utils';
import { useChat } from '@/state/chat';
import { usePrefs, type SortMode } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { ListOptionsMenu } from '../ListOptionsMenu';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '../ui/menu';
import { Tooltip } from '../ui/misc';
import { END_BUTTON, HEADER, ON_HEAD_HOVER, RowInput } from './parts';

/** A section's own block header: name and fold caret, its sort order, and a plus
 *  for a new chat inside it. Renamed or removed from its context menu. Like a project it has no row of its own on the
 *  server — it is a label on its chats plus an entry in prefs, so both operations
 *  are a batch update of its members. */
export function SectionHeader({
  name,
  members,
  sortMode,
  listMenu,
}: {
  name: string;
  members: Session[];
  sortMode: SortMode;
  listMenu: Omit<React.ComponentProps<typeof ListOptionsMenu>, 'sortMode' | 'onSortChange' | 'className'>;
}) {
  const { t } = useTranslation();
  const collapsed = usePrefs((s) => s.collapsedSections.includes(name));
  const toggle = usePrefs((s) => s.toggleSectionCollapsed);
  const setSectionSort = usePrefs((s) => s.setSectionSort);
  const newChatIn = useChat((s) => s.newChatIn);
  const setView = useUi((s) => s.setView);
  const renameSectionPref = usePrefs((s) => s.renameSectionPref);
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);

  const setSection = async (target: string | null) => {
    try {
      await Promise.all(members.map((s) => setSessionSection(s.id, target)));
      renameSectionPref(name, target);
    } catch (err) {
      console.error('Talos: updating section failed', err);
    } finally {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    }
  };

  const commitRename = async (value: string | null) => {
    setRenaming(false);
    if (value && value !== name) await setSection(value);
  };

  if (renaming) {
    return (
      <RowInput
        initial={name}
        placeholder={t('sidebar.sectionPlaceholder')}
        onDone={(value) => void commitRename(value)}
      />
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className={HEADER}>
          <button
            type="button"
            onClick={() => toggle(name)}
            aria-expanded={!collapsed}
            className="flex h-full min-w-0 flex-1 items-center gap-1 text-left hover:text-muted-foreground"
          >
            <span className="min-w-0 truncate">{name}</span>
            <ChevronDownIcon className={cn('size-3.5 shrink-0', collapsed ? '-rotate-90' : ON_HEAD_HOVER)} />
            {collapsed && members.length > 0 && <span className="tabular-nums">{members.length}</span>}
          </button>
          <div className="-me-1 flex shrink-0 items-center gap-0.5">
            <ListOptionsMenu
              {...listMenu}
              sortMode={sortMode}
              onSortChange={(mode) => setSectionSort(name, mode)}
              className={ON_HEAD_HOVER}
            />
            <Tooltip label={t('sidebar.newChat')}>
              <button
                type="button"
                data-nav
                aria-label={t('sidebar.newChat')}
                onClick={() => { newChatIn({ section: name }); setView('chat'); }}
                className={cn(END_BUTTON, ON_HEAD_HOVER)}
              >
                <PlusIcon />
              </button>
            </Tooltip>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuPopup>
        <ContextMenuItem onSelect={() => setRenaming(true)}>
          <PencilIcon /> {t('sidebar.renameSection')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        {/* Deletes the section only — its chats move back to the flat list. */}
        <ContextMenuItem onSelect={() => void setSection(null)}>
          <FolderMinusIcon /> {t('sidebar.deleteSection')}
          <span className="ms-auto ps-2 text-2xs text-muted-foreground">{t('sidebar.deleteSectionHint')}</span>
        </ContextMenuItem>
      </ContextMenuPopup>
    </ContextMenu>
  );
}
