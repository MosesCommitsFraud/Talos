import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DownloadIcon, PaperclipIcon, PlusIcon, Trash2Icon, UploadIcon, XIcon } from '@/lib/icons';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  addAttachment,
  createQuestion,
  deleteQuestion,
  downloadCatalog,
  fetchCatalog,
  importCatalog,
  removeAttachment,
  updateQuestion,
  type Question,
} from '@/api/modeltest';
import { cn } from '@/lib/utils';
import { askConfirm } from '../ui/ask';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogSection } from '../ui/dialog';
import { Field, FormGrid, Input, OnOff, Textarea } from '../ui/misc';
import { toastText } from '../ui/toast';

const FLAG_KEYS = ['rag', 'db', 'web', 'deep_research'] as const;

const EMPTY: Question = {
  id: '',
  category: 'ALG',
  size: '',
  subcategory: '',
  prompt: '',
  follow_ups: [],
  flags: { rag: false, db: false, web: false, deep_research: false },
  attachments: [],
  setup_note: '',
  expected_tools: '',
  expected_result: '',
  grading_type: '',
  author: '',
  extra: {},
  enabled: true,
  sort: 0,
};

/** The question catalog: grouped by category, edited in a dialog, imported
 *  from and exported to the test workbook. */
export function CatalogTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['modeltest-catalog'], queryFn: fetchCatalog });
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<{ q: Question; isNew: boolean } | null>(null);
  const [replace, setReplace] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const imported = useMutation({
    mutationFn: (file: File) => importCatalog(file, replace),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['modeltest-catalog'] });
      toastText(t('modelTest.catalog.importDone', r));
      if (r.warnings.length) toastText(r.warnings.slice(0, 4).join(' · '), 'error');
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });

  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const out = new Map<string, Question[]>();
    for (const q of data?.questions ?? []) {
      if (needle && !`${q.id} ${q.prompt} ${q.subcategory}`.toLowerCase().includes(needle)) continue;
      out.set(q.category, [...(out.get(q.category) ?? []), q]);
    }
    return [...out.entries()];
  }, [data, filter]);

  const total = data?.questions.length ?? 0;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t('modelTest.catalog.search')}
          className="max-w-xs"
        />
        <span className="text-sm text-muted-foreground">{t('modelTest.catalog.count', { count: total })}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <OnOff checked={replace} onCheckedChange={setReplace} />
            {t('modelTest.catalog.importReplace')}
          </label>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) imported.mutate(f);
              e.target.value = '';
            }}
          />
          <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={imported.isPending}>
            <UploadIcon className="size-4" /> {t('modelTest.catalog.import')}
          </Button>
          <Button variant="outline" size="sm" onClick={downloadCatalog} disabled={!total}>
            <DownloadIcon className="size-4" /> {t('modelTest.catalog.export')}
          </Button>
          <Button size="sm" onClick={() => setEditing({ q: { ...EMPTY }, isNew: true })}>
            <PlusIcon className="size-4" /> {t('modelTest.catalog.new')}
          </Button>
        </div>
      </div>

      {total === 0 && (
        <p className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">{t('modelTest.catalog.empty')}</p>
      )}

      {groups.map(([cat, questions]) => (
        <section key={cat}>
          <h2 className="mb-2 text-sm font-semibold text-strong">
            {cat} <span className="font-normal text-muted-foreground">· {questions.length}</span>
          </h2>
          <ul className="divide-y overflow-hidden rounded-lg bg-card shadow-hairline-muted">
            {questions.map((q) => (
              <li key={q.id}>
                <button
                  type="button"
                  onClick={() => setEditing({ q, isNew: false })}
                  className={cn(
                    'flex w-full items-start gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent/60',
                    !q.enabled && 'opacity-50',
                  )}
                >
                  <span className="w-16 shrink-0 font-mono text-xs text-muted-foreground">{q.id}</span>
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2">{q.prompt}</span>
                    <span className="mt-1 flex flex-wrap gap-1.5 text-2xs text-muted-foreground">
                      {FLAG_KEYS.filter((k) => q.flags[k]).map((k) => (
                        <span key={k} className="rounded-full bg-foreground/5 px-1.5">
                          {t(`modelTest.q.${k}`)}
                        </span>
                      ))}
                      {q.follow_ups.length > 0 && <span>+{q.follow_ups.length} {t('modelTest.q.followUpsShort')}</span>}
                      {q.attachments.length > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <PaperclipIcon className="size-3" />
                          {q.attachments.map((a) => a.name).join(', ')}
                        </span>
                      )}
                    </span>
                  </span>
                  {q.size && <span className="shrink-0 text-xs text-muted-foreground">{q.size}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {editing && (
        <QuestionDialog
          key={editing.q.id || 'new'}
          initial={editing.q}
          isNew={editing.isNew}
          categories={data?.categories ?? []}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function QuestionDialog({
  initial,
  isNew,
  categories,
  onClose,
}: {
  initial: Question;
  isNew: boolean;
  categories: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [q, setQ] = useState<Question>(initial);
  const [followText, setFollowText] = useState(initial.follow_ups.join('\n'));
  const [extraText, setExtraText] = useState(
    Object.entries(initial.extra)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
  );
  const fileRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof Question>(key: K, value: Question[K]) => setQ((prev) => ({ ...prev, [key]: value }));
  const refresh = () => qc.invalidateQueries({ queryKey: ['modeltest-catalog'] });

  const save = useMutation({
    mutationFn: () => {
      const extra: Record<string, string> = {};
      for (const line of extraText.split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) extra[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      const body = {
        ...q,
        follow_ups: followText.split('\n').map((s) => s.trim()).filter(Boolean),
        extra,
      };
      return isNew ? createQuestion(body) : updateQuestion(initial.id, body);
    },
    onSuccess: () => {
      refresh();
      toastText(t('modelTest.catalog.saved'));
      onClose();
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  const remove = useMutation({
    mutationFn: () => deleteQuestion(initial.id),
    onSuccess: () => {
      refresh();
      toastText(t('modelTest.catalog.deleted'));
      onClose();
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  const attach = useMutation({
    mutationFn: (file: File) => addAttachment(initial.id, file),
    onSuccess: (updated) => {
      setQ((prev) => ({ ...prev, attachments: updated.attachments }));
      refresh();
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  const detach = useMutation({
    mutationFn: (name: string) => removeAttachment(initial.id, name),
    onSuccess: (updated) => {
      setQ((prev) => ({ ...prev, attachments: updated.attachments }));
      refresh();
    },
  });

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        title={isNew ? t('modelTest.q.create') : t('modelTest.q.edit', { id: initial.id })}
        className="w-[min(760px,94vw)]"
      >
        <DialogSection className="space-y-4">
          <FormGrid>
            <Field label={t('modelTest.q.id')}>
              <Input value={q.id} onChange={(e) => set('id', e.target.value)} placeholder="ALG-19" />
            </Field>
            <Field label={t('modelTest.q.category')} hint={categories.join(' · ')}>
              <Input value={q.category} onChange={(e) => set('category', e.target.value.toUpperCase())} />
            </Field>
            <Field label={t('modelTest.q.size')}>
              <Input value={q.size} onChange={(e) => set('size', e.target.value)} placeholder="klein / mittel / groß" />
            </Field>
            <Field label={t('modelTest.q.subcategory')}>
              <Input value={q.subcategory} onChange={(e) => set('subcategory', e.target.value)} />
            </Field>
          </FormGrid>
          <Field label={t('modelTest.q.prompt')}>
            <Textarea value={q.prompt} onChange={(e) => set('prompt', e.target.value)} />
          </Field>
          <Field label={t('modelTest.q.followUps')} hint={t('modelTest.q.followUpsHint')}>
            <Textarea value={followText} onChange={(e) => setFollowText(e.target.value)} className="min-h-[64px]" />
          </Field>
          <Field label={t('modelTest.q.flags')}>
            <div className="flex flex-wrap gap-4">
              {FLAG_KEYS.map((k) => (
                <label key={k} className="flex items-center gap-2 text-sm">
                  <OnOff checked={q.flags[k]} onCheckedChange={(v) => set('flags', { ...q.flags, [k]: v })} />
                  {t(`modelTest.q.${k}`)}
                </label>
              ))}
            </div>
          </Field>
          <Field label={t('modelTest.q.attachments')} hint={isNew ? t('modelTest.q.attachAfterSave') : undefined}>
            <div className="flex flex-wrap items-center gap-2">
              {q.attachments.map((a) => (
                <span key={a.name} className="inline-flex items-center gap-1 rounded-full bg-foreground/5 px-2 py-0.5 text-sm">
                  <PaperclipIcon className="size-3.5" /> {a.name}
                  <button type="button" aria-label={t('common.delete')} onClick={() => detach.mutate(a.name)}>
                    <XIcon className="size-3.5" />
                  </button>
                </span>
              ))}
              <input
                ref={fileRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) attach.mutate(f);
                  e.target.value = '';
                }}
              />
              <Button variant="outline" size="sm" disabled={isNew || attach.isPending} onClick={() => fileRef.current?.click()}>
                <PaperclipIcon className="size-4" /> {t('modelTest.q.addAttachment')}
              </Button>
            </div>
          </Field>
          <Field label={t('modelTest.q.setupNote')}>
            <Input value={q.setup_note} onChange={(e) => set('setup_note', e.target.value)} placeholder="Connector AutoTS an" />
          </Field>
          <Field label={t('modelTest.q.expectedTools')}>
            <Input value={q.expected_tools} onChange={(e) => set('expected_tools', e.target.value)} />
          </Field>
          <Field label={t('modelTest.q.expectedResult')}>
            <Textarea value={q.expected_result} onChange={(e) => set('expected_result', e.target.value)} />
          </Field>
          <FormGrid>
            <Field label={t('modelTest.q.gradingType')}>
              <Input value={q.grading_type} onChange={(e) => set('grading_type', e.target.value)} placeholder="prüfbar / Checkliste / subjektiv" />
            </Field>
            <Field label={t('modelTest.q.author')}>
              <Input value={q.author} onChange={(e) => set('author', e.target.value)} />
            </Field>
          </FormGrid>
          <Field label={t('modelTest.q.extra')} hint={t('modelTest.q.extraHint')}>
            <Textarea value={extraText} onChange={(e) => setExtraText(e.target.value)} className="min-h-[64px] font-mono text-xs" />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <OnOff checked={q.enabled} onCheckedChange={(v) => set('enabled', v)} />
            {t('modelTest.q.enabled')}
          </label>
        </DialogSection>
        <div className="flex items-center gap-2 border-t px-5 py-3">
          {!isNew && (
            <Button
              variant="destructive-outline"
              size="sm"
              onClick={async () => {
                if (await askConfirm(t('modelTest.catalog.deleteConfirm', { id: initial.id }), { danger: true })) remove.mutate();
              }}
            >
              <Trash2Icon className="size-4" /> {t('common.delete')}
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending || !q.id.trim() || !q.prompt.trim()}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
