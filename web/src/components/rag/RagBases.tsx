import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangleIcon,
  DatabaseIcon,
  LockIcon,
  PencilIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  adoptLegacySql,
  createRagBase,
  deleteRagBase,
  fetchRagBases,
  fetchUsers,
  updateRagBase,
  type RagBase,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { DEFAULT_RAG_BASE, useRagBase } from '@/state/ragBase';
import { Row, Section } from '../settings/parts';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { Input, OnOff, Textarea } from '../ui/misc';
import { Select } from '../ui/select';

/** Shared query for the knowledge-base catalogue. Counts come from Qdrant and
 *  are cached server-side for 30s, so polling here is cheap; the interval keeps
 *  the document tallies moving while an ingest job runs. */
export function useRagBases() {
  return useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases, refetchInterval: 10000 });
}

/** Resolve the persisted selection against what actually exists.
 *
 *  A base can be deleted from another tab (or by the outward REST service), so
 *  the stored id is a hint, not a guarantee — falling back to the default base
 *  beats rendering every panel against a 404. */
export function useActiveRagBase(): { baseId: string; base?: RagBase; bases: RagBase[] } {
  const { baseId, setBaseId } = useRagBase();
  const { data, isFetching } = useRagBases();
  const bases = data?.bases ?? [];
  const known = bases.some((b) => b.id === baseId);
  // Only fall back once the catalogue has settled. A base created a moment ago
  // is legitimately absent from the last response, and resetting on that stale
  // list would bounce the user out of the base they just made.
  const stale = isFetching || bases.length === 0;
  useEffect(() => {
    if (!stale && !known) setBaseId(DEFAULT_RAG_BASE);
  }, [stale, known, setBaseId]);
  const effective = known || stale ? baseId : DEFAULT_RAG_BASE;
  return { baseId: effective, base: bases.find((b) => b.id === effective), bases };
}

/** Compact base picker, for surfaces that act on one base but aren't the
 *  overview (the activity rail's context, mainly). */
export function RagBaseSelect({
  value,
  onChange,
  className,
}: {
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { data } = useRagBases();
  const bases = data?.bases ?? [];
  if (bases.length <= 1) return null;
  return (
    <Select
      className={cn('max-w-[16rem]', className)}
      size="sm"
      value={value}
      onChange={onChange}
      options={bases.map((b) => {
        const name = b.kind === 'mini' ? `${t('rag.mini.badge')}: ${b.name}` : b.name;
        return {
          value: b.id,
          label:
            b.content_count == null
              ? name
              : `${name} · ${t('rag.bases.docCount', { n: b.content_count })}`,
        };
      })}
    />
  );
}

interface FormState {
  id: string;
  name: string;
  description: string;
  language: string;
  restricted: boolean;
  users: string[];
}

/** Languages the keyword (BM25) stemmer supports, as base language codes. */
const BASE_LANGUAGES = ['de', 'en', 'fr', 'es', 'it', 'nl', 'pt', 'da', 'sv', 'no', 'fi'];

const EMPTY: FormState = {
  id: '',
  name: '',
  description: '',
  language: 'de',
  restricted: false,
  users: [],
};

/** Who may retrieve from a base. Admins always can, so only regular accounts
 *  are listed; a restricted base with nobody ticked is admin-only. */
function AccessEditor({
  restricted,
  users,
  onChange,
}: {
  restricted: boolean;
  users: string[];
  onChange: (restricted: boolean, users: string[]) => void;
}) {
  const { t } = useTranslation();
  const accounts = useQuery({ queryKey: ['users'], queryFn: fetchUsers });
  const regular = (accounts.data ?? []).filter((u) => !u.is_admin);
  const toggle = (name: string) =>
    onChange(
      restricted,
      users.includes(name) ? users.filter((u) => u !== name) : [...users, name],
    );
  return (
    <div className="space-y-2">
      <span className="text-sm font-semibold">{t('rag.access.title')}</span>
      <Select
        className="w-full text-sm"
        value={restricted ? 'restricted' : 'all'}
        onChange={(v) => onChange(v === 'restricted', users)}
        options={[
          { value: 'all', label: t('rag.access.all') },
          { value: 'restricted', label: t('rag.access.restricted') },
        ]}
      />
      {restricted && (
        <div className="space-y-1.5 rounded-md bg-card shadow-hairline-muted p-2.5">
          <p className="text-xs text-muted-foreground/80">{t('rag.access.hint')}</p>
          {accounts.isLoading ? (
            <p className="text-xs text-muted-foreground">{t('common.loading', 'Loading…')}</p>
          ) : regular.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('rag.access.noUsers')}</p>
          ) : (
            <div className="scroll-fade grid max-h-44 grid-cols-1 gap-1 overflow-y-auto @lg:grid-cols-2">
              {regular.map((u) => (
                <label key={u.username} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={users.includes(u.username.toLowerCase())}
                    onChange={() => toggle(u.username.toLowerCase())}
                  />
                  <span className="truncate">{u.display_name || u.username}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Create/edit form. `editing` is the base being changed, or null for a new one
 *  — the id field only appears for new bases, since it is immutable afterwards
 *  (external callers address bases by it). */
function BaseFormDialog({
  open,
  onOpenChange,
  editing,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: RagBase | null;
  onCreated?: (base: RagBase) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const mini = editing?.kind === 'mini';
  const [form, setForm] = useState<FormState>(EMPTY);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    setError('');
    setForm(
      editing
        ? {
            id: editing.id,
            name: editing.name,
            description: editing.description,
            language: editing.language,
            restricted: !!editing.access?.restricted,
            users: editing.access?.users ?? [],
          }
        : EMPTY,
    );
  }, [open, editing]);

  const save = useMutation({
    mutationFn: () =>
      editing
        ? updateRagBase(editing.id, {
            name: form.name,
            description: form.description,
            language: form.language,
            access: { restricted: form.restricted, users: form.users },
          })
        : createRagBase({
            name: form.name,
            description: form.description,
            language: form.language,
            id: form.id.trim() || undefined,
          }),
    onSuccess: async (base) => {
      // Refetch before navigating, not just invalidate: the target base has to
      // be in the catalogue by the time the workspace renders its header, or
      // it briefly shows the previously selected base's name.
      await queryClient.refetchQueries({ queryKey: ['rag-bases'] });
      onOpenChange(false);
      // Newly created bases are empty, so drop the user straight into them —
      // the next thing they want is to put something in.
      if (!editing && base?.id) onCreated?.(base);
    },
    onError: (e) => setError((e as Error).message),
  });

  const set = (k: 'id' | 'name' | 'description' | 'language', v: string) =>
    setForm((f) => ({ ...f, [k]: v }));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={editing ? t('rag.bases.editTitle') : t('rag.bases.newTitle')}
        className="w-[min(520px,92vw)]"
      >
        <div className="space-y-4 px-5 py-4">
          <label className="block space-y-1.5">
            <span className="text-sm font-semibold">{t('rag.bases.name')}</span>
            <Input
              autoFocus
              value={form.name}
              disabled={mini}
              placeholder={t('rag.bases.namePlaceholder')}
              onChange={(e) => set('name', e.target.value)}
            />
            {mini && (
              <span className="block text-xs text-muted-foreground/80">{t('rag.mini.nameFollows')}</span>
            )}
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-semibold">{t('rag.bases.description')}</span>
            <Textarea
              className="min-h-[72px] w-full"
              value={form.description}
              placeholder={t('rag.bases.descriptionPlaceholder')}
              onChange={(e) => set('description', e.target.value)}
            />
            <span className="block text-xs text-muted-foreground/80">
              {t('rag.bases.descriptionHint')}
            </span>
          </label>
          <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2">
            <label className="block space-y-1.5">
              <span className="text-sm font-semibold">{t('rag.bases.language')}</span>
              {/* Drives keyword-search stemming and stopwords, so it is a
                  choice from the languages that stemmer supports. An older
                  free-text value stays selectable rather than being dropped. */}
              <Select
                className="w-full text-sm"
                value={form.language}
                onChange={(v) => set('language', v)}
                options={[
                  ...BASE_LANGUAGES.map((code) => ({
                    value: code,
                    label: t(`rag.bases.languages.${code}`),
                  })),
                  ...(form.language && !BASE_LANGUAGES.includes(form.language)
                    ? [{ value: form.language, label: form.language }]
                    : []),
                ]}
              />
              <span className="block text-xs text-muted-foreground/80">
                {t('rag.bases.languageHint')}
              </span>
            </label>
            {!editing && (
              <label className="block space-y-1.5">
                <span className="text-sm font-semibold">{t('rag.bases.id')}</span>
                <Input
                  value={form.id}
                  placeholder={t('rag.bases.idPlaceholder')}
                  onChange={(e) => set('id', e.target.value)}
                />
              </label>
            )}
          </div>
          {editing && (
            <p className="text-xs text-muted-foreground/80">
              {t('rag.bases.idFixed', { id: editing.id })}
            </p>
          )}
          {editing && !mini && (
            <AccessEditor
              restricted={form.restricted}
              users={form.users}
              onChange={(restricted, users) => setForm((f) => ({ ...f, restricted, users }))}
            />
          )}
          {error && <p className="text-xs text-destructive-foreground">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button disabled={!form.name.trim() || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? t('common.saving') : t('common.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  base,
  onOpenChange,
}: {
  base: RagBase | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const setBaseId = useRagBase((s) => s.setBaseId);
  const [error, setError] = useState('');
  const remove = useMutation({
    mutationFn: () => deleteRagBase(base!.id, true),
    onSuccess: () => {
      setBaseId(DEFAULT_RAG_BASE);
      void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
      void queryClient.invalidateQueries({ queryKey: ['rag-documents'] });
      onOpenChange(false);
    },
    onError: (e) => setError((e as Error).message),
  });
  return (
    <Dialog open={!!base} onOpenChange={onOpenChange}>
      <DialogContent title={t('rag.bases.deleteTitle')} className="w-[min(480px,92vw)]">
        <div className="space-y-5 px-5 py-4">
          <div className="flex gap-3 rounded-lg border-[0.5px] border-destructive/25 bg-destructive/5 p-3.5">
            <AlertTriangleIcon className="mt-0.5 size-5 shrink-0 text-destructive-foreground" />
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t('rag.bases.deleteConfirm', { name: base?.name ?? '' })}
            </p>
          </div>
          {error && <p className="text-xs text-destructive-foreground">{error}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {t('rag.bases.deleteAction')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Chip({ children, className, title }: { children: React.ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cn('inline-flex max-w-full shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground', className)}>
      {children}
    </span>
  );
}

/** A notice above a list: amber, one line of text and its action. */
function Notice({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border-[0.5px] border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-sm text-amber-700 dark:text-amber-400">
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-3">
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{children}</span>
      </span>
      {action}
    </div>
  );
}

/** Which database a mini RAG belongs to, and what that means for it right now. */
function MiniRagBinding({ base }: { base: RagBase }) {
  const { t } = useTranslation();
  if (!base.connection) {
    return (
      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400" title={t('rag.mini.orphaned')}>
        <AlertTriangleIcon className="size-3.5 shrink-0" />
        {t('rag.mini.orphanedShort', { defaultValue: 'Database removed' })}
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="min-w-0 truncate">{t('rag.mini.database', { name: base.connection.name })}</span>
      {!base.connection.enabled && <Chip>{t('rag.mini.disabled')}</Chip>}
    </span>
  );
}

/** Above a mini RAG's own space: only when its database is gone — the page
 *  description already names the database it belongs to. */
export function MiniRagNote({ base }: { base: RagBase }) {
  const { t } = useTranslation();
  if (base.connection) return null;
  return (
    <div className="mb-6">
      <Notice>{t('rag.mini.orphaned')}</Notice>
    </div>
  );
}

/** The settings tab's choice of database. Saved at once rather than with the form:
 *  it isn't a pipeline setting, and it changes what the rest of the form belongs to. */
export function MiniRagDatabase({ base }: { base: RagBase }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data } = useRagBases();
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // Every database has a mini RAG, so together they name all the choices.
  const connections = (data?.bases ?? []).flatMap((b) =>
    b.kind === 'mini' && b.connection ? [b.connection] : [],
  );
  const move = useMutation({
    mutationFn: (connectionId: string) => updateRagBase(base.id, { connection_id: connectionId }),
    onSuccess: async (updated) => {
      await queryClient.refetchQueries({ queryKey: ['rag-bases'] });
      setMsg({ text: t('rag.mini.dbChanged', { name: updated.name }), ok: true });
    },
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });
  return (
    <div className="mb-8 rounded-lg bg-card shadow-hairline-muted px-4 text-card-foreground">
        <Row
          label={t('rag.mini.dbLabel')}
          hint={
            msg ? (
              <span className={msg.ok ? 'text-success' : 'text-destructive-foreground'}>{msg.text}</span>
            ) : (
              t('rag.mini.dbHint')
            )
          }
        >
          <Select
            className="w-64 max-w-full"
            value={base.connection?.id ?? ''}
            onChange={(v) => {
              if (v && v !== base.connection?.id) move.mutate(v);
            }}
            options={[
              ...(base.connection ? [] : [{ value: '', label: t('rag.mini.dbPick') }]),
              ...connections.map((c) => ({
                value: c.id,
                label: c.enabled ? c.name : `${c.name} (${t('rag.mini.disabled')})`,
              })),
            ]}
          />
        </Row>
    </div>
  );
}

/** Schema files from before there was one mini RAG per database. They keep being
 *  retrieved until an administrator says which database they describe, which the
 *  system can't know as soon as there is more than one. */
function LegacySqlBanner({ count, minis }: { count: number; minis: RagBase[] }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const targets = minis.filter((m) => m.connection);
  const [picked, setPicked] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const target = targets.some((m) => m.id === picked) ? picked : (targets[0]?.id ?? '');
  const adopt = useMutation({
    mutationFn: () => adoptLegacySql(target),
    onSuccess: (r) => {
      setMsg({
        text:
          r.skipped.length > 0
            ? t('rag.mini.legacy.partial', { n: r.queued, names: r.skipped.join(', ') })
            : t('rag.mini.legacy.queued', { n: r.queued }),
        ok: r.skipped.length === 0,
      });
      void queryClient.invalidateQueries({ queryKey: ['rag-jobs'] });
      void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
    },
    onError: (e) => setMsg({ text: (e as Error).message, ok: false }),
  });
  return (
    <Notice
      action={
        targets.length === 0 ? undefined : (
          <div className="flex flex-wrap items-center gap-2">
            {targets.length > 1 && (
              <Select
                className="w-44"
                size="sm"
                value={target}
                onChange={setPicked}
                options={targets.map((m) => ({ value: m.id, label: m.name }))}
              />
            )}
            <Button size="sm" variant="outline" className="max-w-full" disabled={adopt.isPending} onClick={() => adopt.mutate()}>
              <span className="min-w-0 truncate">{t('rag.mini.legacy.action', { name: targets.find((m) => m.id === target)?.name ?? '' })}</span>
            </Button>
          </div>
        )
      }
    >
      {t('rag.mini.legacy.text', { n: count })}
      {targets.length === 0 && <> {t('rag.mini.noDatabases')}</>}
      {msg && (
        <span className={cn('mt-1 block', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</span>
      )}
    </Notice>
  );
}

/** One knowledge base as a row of the list: what it holds, in which language,
 *  how far its pipeline differs from the global defaults, and whether chat uses it. */
function BaseRow({
  base,
  onOpen,
  onEdit,
  onDelete,
}: {
  base: RagBase;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const isDefault = base.id === DEFAULT_RAG_BASE;
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => updateRagBase(base.id, { chat_enabled: enabled }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['rag-bases'] }),
  });
  const mini = base.kind === 'mini';
  // A mini RAG goes with its database; only an orphaned one can be deleted here.
  const deletable = !isDefault && (!mini || !base.connection);
  const description = base.description || (mini ? '' : t('rag.bases.noDescription'));
  return (
    <div className="border-t-[0.5px] border-border first:border-t-0">
      <div className="flex flex-wrap items-center gap-3 py-3">
        <button type="button" onClick={onOpen} className="group flex min-w-0 flex-1 basis-52 items-start gap-3 text-left">
          <DatabaseIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="truncate text-sm font-medium text-strong group-hover:underline group-hover:underline-offset-2">
                {base.name}
              </span>
              {base.language && <Chip className="font-mono uppercase">{base.language}</Chip>}
              {isDefault && <Chip>{t('rag.bases.defaultBadge')}</Chip>}
              {base.access?.restricted && (
                <Chip title={t('rag.access.badgeHint', { users: base.access.users.join(', ') || '—' })}>
                  <LockIcon className="size-3" />
                  <span aria-label={t('rag.access.badge', { n: base.access.users.length })}>{base.access.users.length}</span>
                </Chip>
              )}
              {(base.override_count ?? 0) > 0 && (
                <Chip className="bg-primary/10 text-link" title={t('rag.bases.overridesHint')}>
                  <SlidersHorizontalIcon className="size-3" />
                  {base.override_count}
                </Chip>
              )}
            </span>
            {description && <span className="block truncate text-xs text-muted-foreground">{description}</span>}
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
              {base.available === false ? (
                <span className="text-destructive-foreground">{base.error ?? t('rag.bases.unavailable')}</span>
              ) : (
                <span>{t('rag.bases.counts', { docs: base.content_count ?? 0, chunks: base.chunk_count ?? 0 })}</span>
              )}
              {mini && (
                <>
                  <span aria-hidden>·</span>
                  <MiniRagBinding base={base} />
                </>
              )}
              <span aria-hidden className="@max-lg:hidden">·</span>
              <code className="truncate font-mono text-2xs @max-lg:hidden">{base.id}</code>
            </span>
          </span>
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!mini && (
            <label className="mr-1 flex items-center gap-2" title={t('rag.bases.chatEnabled')}>
              <span className="text-xs text-muted-foreground @max-lg:hidden">
                {t('rag.bases.inChat', { defaultValue: 'In chat' })}
              </span>
              <OnOff
                checked={base.chat_enabled ?? isDefault}
                disabled={toggle.isPending}
                onCheckedChange={(enabled) => toggle.mutate(enabled)}
                aria-label={t('rag.bases.chatEnabledFor', { name: base.name })}
              />
            </label>
          )}
          <Button size="icon-sm" variant="ghost" aria-label={t('common.edit')} title={t('common.edit')} onClick={onEdit}>
            <PencilIcon />
          </Button>
          {/* Kept in place when it can't be used, so every row lines up. */}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('common.delete')}
            title={t('common.delete')}
            onClick={onDelete}
            className={cn(!deletable && 'invisible')}
            disabled={!deletable}
          >
            <Trash2Icon />
          </Button>
        </div>
      </div>
      {toggle.error && (
        <p role="alert" className="pb-2 text-xs text-destructive-foreground">
          {toggle.error.message}
        </p>
      )}
    </div>
  );
}

/** The knowledge-base overview — its own space in the /rag workspace.
 *
 *  Deliberately separate from the pipeline settings: this answers "which
 *  knowledge bases exist and what is in them", while a base's own space
 *  answers "what is inside this one and how is it tuned". The "new" action
 *  sits in the page header, which hands its state in.
 */
export function RagOverview({
  onOpen,
  creating,
  onCreatingChange,
}: {
  onOpen: (id: string) => void;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { data, isLoading } = useRagBases();
  const [editing, setEditing] = useState<RagBase | null>(null);
  const [deleting, setDeleting] = useState<RagBase | null>(null);
  const all = data?.bases ?? [];
  const bases = all.filter((b) => b.kind !== 'mini');
  const minis = all.filter((b) => b.kind === 'mini');
  const legacyCount = all.find((b) => b.id === DEFAULT_RAG_BASE)?.legacy_sql_count ?? 0;
  const row = (b: RagBase) => (
    <BaseRow
      key={b.id}
      base={b}
      onOpen={() => onOpen(b.id)}
      onEdit={() => setEditing(b)}
      onDelete={() => setDeleting(b)}
    />
  );

  return (
    <div className="flex flex-col gap-8">
      {isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
      ) : (
        <>
          <Section
            title={t('rag.bases.listTitle', { defaultValue: 'Bases' })}
            hint={t('rag.bases.chatEnabledHint')}
          >
            {bases.map(row)}
          </Section>

          <div className="flex flex-col gap-3">
            {legacyCount > 0 && <LegacySqlBanner count={legacyCount} minis={minis} />}
            <Section title={t('rag.mini.title')} hint={t('rag.mini.intro')} padded={minis.length === 0}>
              {minis.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('rag.mini.noDatabases')}</p>
              ) : (
                minis.map(row)
              )}
            </Section>
          </div>
        </>
      )}

      <BaseFormDialog
        open={creating || !!editing}
        onOpenChange={(open) => {
          if (open) return;
          onCreatingChange(false);
          setEditing(null);
        }}
        editing={editing}
        onCreated={(b) => onOpen(b.id)}
      />
      <DeleteDialog base={deleting} onOpenChange={(open) => !open && setDeleting(null)} />
    </div>
  );
}
