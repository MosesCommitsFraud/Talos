import { useQueryClient } from '@tanstack/react-query';
import { PlusIcon } from '@/lib/icons';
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
import { END_BUTTON, GroupHeader, ON_HEAD_HOVER, RowInput } from './parts';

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
        <div>
          <GroupHeader label={name} count={members.length} folded={collapsed} onToggle={() => toggle(name)}>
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
          </GroupHeader>
        </div>
      </ContextMenuTrigger>
      <ContextMenuPopup>
        <ContextMenuItem onSelect={() => setRenaming(true)}>{t('sidebar.renameSection')}</ContextMenuItem>
        <ContextMenuSeparator />
        {/* Deletes the section only — its chats move back to the flat list. */}
        <ContextMenuItem onSelect={() => void setSection(null)}>
          {t('sidebar.deleteSection')}
          <span className="ms-auto ps-4 text-xs text-faint">{t('sidebar.deleteSectionHint')}</span>
        </ContextMenuItem>
      </ContextMenuPopup>
    </ContextMenu>
  );
}
