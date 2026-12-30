import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpenIcon,
  DownloadIcon,
  FileIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from '@/lib/icons';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteSharedSkill,
  downloadSharedSkill,
  fetchSharedSkill,
  fetchSharedSkills,
  setSharedSkillEnabled,
  uploadSharedSkill,
  uploadSharedSkillBundle,
} from '@/api/client';
import type { SharedSkill } from '@/api/client';
import { formatRelativeTime } from '@/lib/utils';
import { cn } from '@/lib/utils';
import { askConfirm } from '../ui/ask';
import { Markdown } from '../Markdown';
import { Button } from '../ui/button';
import { Dialog, DialogClose, DialogContent } from '../ui/dialog';
import { SearchInput } from '../ui/search';
import { Segmented } from '../ui/segmented';
import { OnOff } from '../ui/misc';
import { toast } from '../ui/toast';
import { useAuth } from '../auth/AuthGate';
import { McpServersPanel } from '../settings/McpServersPanel';
import { SkillChatStart, type SkillEditorTarget } from '../skills/SkillEditor';
import { SkillEditorPage } from '../skills/SkillEditorPage';
import { AdminPage } from '../admin/AdminShell';
import { Badge } from '../users/parts';
import { EmptyState, Page } from './parts';

type Tab = 'skills' | 'connectors';

/** The instructions of a SKILL.md without its frontmatter: the name and the
 *  description it carries are already the dialog's heading. */
function skillBody(content: string): string {
  return content.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One skill opened to read: what it is for, who added it, the instructions the
 *  model gets when it loads the skill, and the files bundled with it. */
function SkillDialog({
  skill,
  canManage,
  onClose,
  onToggle,
  onEdit,
}: {
  skill: SharedSkill | null;
  canManage: boolean;
  onClose: () => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const name = skill?.name ?? '';
  const { data, isError } = useQuery({
    queryKey: ['sharedSkill', name],
    queryFn: () => fetchSharedSkill(name),
    enabled: !!skill,
    staleTime: 30_000,
  });
  const body = data ? skillBody(data.content) : '';
  const meta = skill
    ? [
        skill.uploaded_by ? t('settings.skills.by', { user: skill.uploaded_by }) : null,
        skill.updated_at ? formatRelativeTime(skill.updated_at) : null,
        fileSize(skill.size),
      ].filter(Boolean).join(' · ')
    : '';

  return (
    <Dialog open={!!skill} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        bare
        title={name}
        description={skill?.description}
        className="h-[min(720px,85vh)] w-[min(760px,94vw)]"
      >
        {skill && (
          <>
            <header className="flex flex-wrap items-start justify-end gap-3 border-b px-5 pt-4 pb-3.5">
              <div className="min-w-0 flex-1 basis-60">
                <div className="flex items-center gap-1.5">
                  <h2 className="min-w-0 truncate text-base font-semibold tracking-tight text-strong">{skill.name}</h2>
                  {skill.bundled && <Badge>{t('settings.skills.bundled')}</Badge>}
                  <Badge tone={skill.enabled ? 'primary' : 'muted'}>
                    {t(skill.enabled ? 'customize.skillOn' : 'customize.skillOff')}
                  </Badge>
                </div>
                {skill.description && (
                  <p className="mt-1 text-sm leading-snug text-muted-foreground">{skill.description}</p>
                )}
                {meta && <p className="mt-1 text-2xs text-muted-foreground/80">{meta}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {canManage && <OnOff checked={skill.enabled} onCheckedChange={onToggle} aria-label={skill.name} className="mr-1.5" />}
                {canManage && (
                  <Button size="sm" variant="outline" className="mr-1" onClick={onEdit}>
                    <PencilIcon /> {t('skillEditor.edit')}
                  </Button>
                )}
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  title={t('settings.skills.download')}
                  aria-label={t('settings.skills.download')}
                  onClick={() => downloadSharedSkill(skill.name)}
                >
                  <DownloadIcon />
                </Button>
                <DialogClose asChild>
                  <Button size="icon-sm" variant="ghost-muted" aria-label={t('common.close')}>
                    <XIcon />
                  </Button>
                </DialogClose>
              </div>
            </header>
            <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {isError && <p className="text-sm text-destructive-foreground">{t('customize.skillLoadFailed')}</p>}
              {!data && !isError && <p className="text-sm text-muted-foreground">{t('common.loading')}</p>}
              {data && (body ? <Markdown text={body} /> : <p className="text-sm text-muted-foreground">{t('customize.skillEmpty')}</p>)}
              {data && data.file_paths.length > 0 && (
                <section className="mt-6 border-t-[0.5px] border-border pt-3">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('settings.skills.files', { count: data.file_paths.length })}
                  </h3>
                  <ul className="selectable mt-1.5 space-y-0.5 font-mono text-xs text-muted-foreground">
                    {data.file_paths.map((path) => (
                      <li key={path} className="flex items-center gap-1.5">
                        <FileIcon className="size-3 shrink-0 opacity-70" />
                        <span className="min-w-0 truncate">{path}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A skill in the list: name and what it is for on one line each, when it last
 *  changed, and at the right edge the switch and the actions. The whole row
 *  opens the skill to read; its controls do their own thing. */
function SkillRow({
  skill,
  canManage,
  onOpen,
  onEdit,
  onToggle,
  onDelete,
}: {
  skill: SharedSkill;
  canManage: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="group relative flex flex-wrap items-center justify-end gap-x-3 gap-y-1 border-b-[0.5px] border-border py-2.5 pr-2 pl-4 last:border-b-0 hover:bg-accent/60">
      {/* The row itself is the button; it lies under the controls so they keep
          their own clicks and the row stays one tab stop. */}
      <button
        type="button"
        onClick={onOpen}
        aria-label={t('customize.openSkill', { name: skill.name })}
        className="absolute inset-0 rounded-md"
      />
      <div className="pointer-events-none relative min-w-0 flex-1 basis-44">
        <div className="flex items-center gap-1.5">
          <span className={cn('truncate text-sm font-medium', skill.enabled ? 'text-strong' : 'text-muted-foreground')}>{skill.name}</span>
          {skill.bundled && <Badge>{t('settings.skills.bundled')}</Badge>}
        </div>
        <div className="line-clamp-2 text-xs text-muted-foreground">
          {skill.uploaded_by && <span className="opacity-80">{t('settings.skills.by', { user: skill.uploaded_by })} · </span>}
          {skill.description}
        </div>
      </div>
      {skill.updated_at && (
        <span className="pointer-events-none relative hidden shrink-0 text-2xs text-muted-foreground tabular-nums @lg:block">
          {formatRelativeTime(skill.updated_at)}
        </span>
      )}
      <div className="relative flex shrink-0 items-center gap-0.5">
        {canManage && <OnOff checked={skill.enabled} onCheckedChange={onToggle} aria-label={skill.name} className="mr-1.5" />}
        {canManage && (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            title={t('customize.editSkill')}
            aria-label={t('customize.editSkill')}
            onClick={onEdit}
          >
            <PencilIcon />
          </Button>
        )}
        <Button
          size="icon-sm"
          variant="ghost-muted"
          title={t('settings.skills.download')}
          aria-label={t('settings.skills.download')}
          onClick={() => downloadSharedSkill(skill.name)}
        >
          <DownloadIcon />
        </Button>
        {canManage && (
          <Button
            size="icon-sm"
            variant="ghost-muted"
            title={t('settings.skills.delete')}
            aria-label={t('settings.skills.delete')}
            onClick={onDelete}
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
    </div>
  );
}

/** The shared skill library: search, the skills as a list, and the ways to a
 *  new one — the editor first, a chat with the assistant, or a file. Used on
 *  the Customize page and on the admin page for skills; the page around it
 *  shows the editor when `onEdit` asks for it. */
export function SkillsLibrary({ onEdit }: { onEdit: (target: SkillEditorTarget) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const auth = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [openName, setOpenName] = useState<string | null>(null);
  const [chatStart, setChatStart] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['sharedSkills'] });
  // The library is everyone's to read and the admins' to change; the server
  // says which this is (and enforces it on every write).
  const canManage = data?.can_manage ?? (!!auth?.is_admin || auth?.auth_enabled === false);

  const toggle = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      setSharedSkillEnabled(name, enabled),
    onSuccess: (_result, { name, enabled }) => toast(enabled ? 'toasts.skillOn' : 'toasts.skillOff', { name }),
    onSettled: invalidate,
  });

  const upload = async (file: File) => {
    setError('');
    try {
      if (file.name.toLowerCase().endsWith('.zip')) await uploadSharedSkillBundle(file);
      else await uploadSharedSkill(await file.text());
      toast('settings.skills.uploaded');
      void invalidate();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (skill: SharedSkill) => {
    if (!(await askConfirm(t('customize.deleteConfirm', { name: skill.name }), { danger: true }))) return;
    setError('');
    try {
      await deleteSharedSkill(skill.name);
      toast('toasts.skillDeleted', { name: skill.name });
      void invalidate();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const all = data?.skills ?? [];
  const needle = query.trim().toLowerCase();
  const skills = all.filter(
    (s) =>
      !needle ||
      s.name.toLowerCase().includes(needle) ||
      (s.description ?? '').toLowerCase().includes(needle),
  );
  const opened = openName ? (all.find((s) => s.name === openName) ?? null) : null;
  // The editor is the main way and gets the button; a chat and a file upload
  // sit beside it. Below `sm` the two shrink to their icons.
  const addButtons = canManage && (
    <div className="flex shrink-0 items-center gap-1.5">
      <Button size="sm" variant="ghost" onClick={() => setChatStart(true)} title={t('customize.add.chatHint')}>
        <MessageSquareIcon /> <span className="@max-lg:hidden">{t('customize.add.chat')}</span>
      </Button>
      <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()} title={t('customize.add.uploadHint')}>
        <UploadIcon /> <span className="@max-lg:hidden">{t('customize.add.upload')}</span>
      </Button>
      <Button size="sm" onClick={() => onEdit({ mode: 'new' })}>
        <PlusIcon /> {t('customize.newSkill')}
      </Button>
    </div>
  );

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept=".md,.zip,text/markdown,application/zip"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void upload(f);
          e.target.value = '';
        }}
      />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('customize.searchPlaceholder')}
          wrapperClassName="min-w-40 flex-1 @lg:max-w-72"
          className="h-8"
        />
        {all.length > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums @max-lg:hidden">
            {t('customize.skillCount', { on: all.filter((s) => s.enabled).length, total: all.length })}
          </span>
        )}
        <div className="ml-auto">{addButtons}</div>
      </div>
      {error && <p className="mb-2 text-xs text-destructive-foreground">{error}</p>}
      {isLoading && <p className="py-10 text-sm text-muted-foreground">{t('common.loading')}</p>}
      {!isLoading && skills.length === 0 && (
        <EmptyState
          icon={<BookOpenIcon />}
          title={t(needle ? 'customize.noMatches' : 'customize.emptyTitle')}
          hint={needle ? undefined : t('customize.emptyHint')}
        />
      )}
      {skills.length > 0 && (
        <div className="overflow-hidden rounded-lg bg-card shadow-hairline-muted">
          {skills.map((s) => (
            <SkillRow
              key={s.name}
              skill={s}
              canManage={canManage}
              onOpen={() => setOpenName(s.name)}
              onEdit={() => onEdit({ mode: 'edit', name: s.name })}
              onToggle={(enabled) => toggle.mutate({ name: s.name, enabled })}
              onDelete={() => void remove(s)}
            />
          ))}
        </div>
      )}
      <SkillDialog
        skill={opened}
        canManage={canManage}
        onClose={() => setOpenName(null)}
        onToggle={(enabled) => opened && toggle.mutate({ name: opened.name, enabled })}
        onEdit={() => {
          if (!opened) return;
          setOpenName(null);
          onEdit({ mode: 'edit', name: opened.name });
        }}
      />
      <SkillChatStart open={chatStart} onClose={() => setChatStart(false)} />
    </>
  );
}

/** The /customize page: the skill library, and for admins the MCP connectors. */
export function CustomizeWorkspace() {
  const { t } = useTranslation();
  const auth = useAuth();
  const tabs: Tab[] = auth?.is_admin ? ['skills', 'connectors'] : ['skills'];
  const [selectedTab, setTab] = useState<Tab>('skills');
  const tab: Tab = tabs.includes(selectedTab) ? selectedTab : 'skills';
  const [editor, setEditor] = useState<SkillEditorTarget | null>(null);
  const { data } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  if (editor) {
    return <SkillEditorPage target={editor} existing={(data?.skills ?? []).map((s) => s.name)} onClose={() => setEditor(null)} />;
  }
  return (
    <Page
      title={t('sidebar.customize')}
      belowTitle={
        tabs.length > 1 ? (
          <Segmented<Tab>
            label={t('sidebar.customize')}
            value={tab}
            onChange={setTab}
            options={tabs.map((id) => ({ value: id, label: t(`customize.tab.${id}`) }))}
          />
        ) : undefined
      }
    >
      {tab === 'connectors' ? <McpServersPanel className="px-0 pb-0 @lg:px-0" /> : <SkillsLibrary onEdit={setEditor} />}
    </Page>
  );
}

/** The admin page for skills: the library, or the editor as its own page. */
export function SkillsAdminPage({ title, description }: { title: string; description: string }) {
  const [editor, setEditor] = useState<SkillEditorTarget | null>(null);
  const { data } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  if (editor) {
    return <SkillEditorPage target={editor} existing={(data?.skills ?? []).map((s) => s.name)} onClose={() => setEditor(null)} />;
  }
  return (
    <AdminPage title={title} description={description}>
      <SkillsLibrary onEdit={setEditor} />
    </AdminPage>
  );
}
