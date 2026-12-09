import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  InfoIcon,
  Link2Icon,
  Loader2Icon,
  MessageSquareIcon,
  SparklesIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { draftSharedSkill, fetchSharedSkill, setSharedSkillEnabled, uploadSharedSkill } from '@/api/client';
import { cn } from '@/lib/utils';
import { usePrefs } from '@/state/prefs';
import { Markdown } from '../Markdown';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { Field, Input, Textarea } from '../ui/misc';
import { Segmented } from '../ui/segmented';
import { toast } from '../ui/toast';
import {
  BRIEF_FIELDS,
  type BriefField,
  type SkillBrief,
  type SkillCheck,
  type SkillLang,
  briefIsEmpty,
  buildSkillMd,
  checkSkill,
  emptyBrief,
  parseBrief,
  readSkillMd,
  skillChatMessage,
  slugify,
} from './skillTemplate';
import { startSkillChat } from './startSkillChat';

/** What the editor is opened for: a new skill (optionally with a first idea),
 *  or an existing one by name. */
export type SkillEditorTarget = { mode: 'new' } | { mode: 'edit'; name: string };

const CHECK_ICON = {
  error: <XCircleIcon className="size-3.5 shrink-0 text-destructive-foreground" />,
  warn: <AlertTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />,
  info: <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" />,
};

function Checks({ checks }: { checks: SkillCheck[] }) {
  const { t } = useTranslation();
  if (checks.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <CheckCircle2Icon className="size-3.5 text-primary" /> {t('skillEditor.check.allGood')}
      </p>
    );
  }
  return (
    <ul className="space-y-1">
      {checks.map((c) => (
        <li key={c.key} className="flex items-start gap-1.5 text-xs leading-snug text-muted-foreground">
          <span className="mt-px">{CHECK_ICON[c.level]}</span>
          <span>{t(`skillEditor.check.${c.key}`, c.params)}</span>
        </li>
      ))}
    </ul>
  );
}

/** The skill editor: on the left a brief in plain words — what the skill is
 *  for, when it applies, how an expert goes about it — and on the right the
 *  SKILL.md it becomes, in the layout the model is taught to read. The two stay
 *  linked until the SKILL.md is edited by hand; the model can write the brief
 *  out properly, and the work can move into a chat with the assistant. Saving
 *  goes into the shared library, switched off unless asked otherwise. */
export function SkillEditor({
  target,
  existing,
  onClose,
}: {
  target: SkillEditorTarget | null;
  existing: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const uiLang = usePrefs((s) => s.lang);
  const editName = target?.mode === 'edit' ? target.name : null;

  const [lang, setLang] = useState<SkillLang>(uiLang === 'en' ? 'en' : 'de');
  const [brief, setBrief] = useState<SkillBrief>(emptyBrief);
  const [md, setMd] = useState('');
  const [linked, setLinked] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [instruction, setInstruction] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const { data: loaded, isError: loadFailed } = useQuery({
    queryKey: ['sharedSkill', editName],
    queryFn: () => fetchSharedSkill(editName!),
    enabled: !!editName,
    staleTime: 0,
  });

  // Reset for every opening; an existing skill fills in once it has loaded —
  // once, so a background refetch never overwrites what is being typed.
  const filledFor = useRef<SkillEditorTarget | null>(null);
  useEffect(() => {
    if (!target) return;
    filledFor.current = null;
    const l: SkillLang = uiLang === 'en' ? 'en' : 'de';
    setLang(l);
    setBrief(emptyBrief());
    setMd(target.mode === 'new' ? buildSkillMd(emptyBrief(), l) : '');
    setLinked(target.mode === 'new');
    setDirty(false);
    setView('source');
    setInstruction('');
    setError('');
  }, [target, uiLang]);

  useEffect(() => {
    if (!editName || !loaded || loaded.name !== editName || filledFor.current === target) return;
    filledFor.current = target;
    const content = loaded.content;
    const parsed = parseBrief(content);
    setMd(content);
    if (parsed) {
      setBrief(parsed.brief);
      setLang(parsed.lang);
      // Linked only when the brief rebuilds this exact file: then nothing
      // written by hand can be lost by typing in the brief.
      setLinked(buildSkillMd(parsed.brief, parsed.lang).trim() === content.trim());
    } else {
      setLinked(false);
    }
  }, [editName, loaded, target]);

  const setField = (field: BriefField, value: string) => {
    const next = { ...brief, [field]: value };
    setBrief(next);
    setDirty(true);
    if (linked) setMd(buildSkillMd(next, lang));
  };

  const relink = () => {
    if (!linked && dirty && !window.confirm(t('skillEditor.relinkConfirm'))) return;
    setLinked(true);
    setMd(buildSkillMd(brief, lang));
  };

  const switchLang = (l: SkillLang) => {
    setLang(l);
    if (linked) setMd(buildSkillMd(brief, l));
  };

  const checks = useMemo(
    () => checkSkill(md, { existing, original: editName }),
    [md, existing, editName],
  );
  const blocked = checks.some((c) => c.level === 'error');
  const parsed = readSkillMd(md);
  const name = parsed ? slugify(parsed.name) : '';

  const close = () => {
    if (dirty && !window.confirm(t('skillEditor.discardConfirm'))) return;
    onClose();
  };

  const draft = async () => {
    setError('');
    setDrafting(true);
    try {
      const content = await draftSharedSkill({
        brief: { ...brief },
        // The hand-edited file is the better source; a linked one only repeats the brief.
        content: linked && !editName ? '' : md,
        instruction,
        lang,
      });
      setMd(content);
      setLinked(false);
      setDirty(true);
      setView('preview');
      toast('skillEditor.drafted');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDrafting(false);
    }
  };

  const toChat = async () => {
    if (dirty && !window.confirm(t('skillEditor.toChatConfirm'))) return;
    const hasDraft = !(linked && briefIsEmpty(brief));
    const message = skillChatMessage(lang, {
      idea: instruction,
      draft: hasDraft || editName ? md : '',
      improve: editName,
    });
    onClose();
    await startSkillChat(message, qc);
  };

  const save = async (enable: boolean) => {
    if (blocked || !name) return;
    setError('');
    setSaving(true);
    try {
      await uploadSharedSkill(md);
      if (enable) await setSharedSkillEnabled(name, true);
      toast(enable ? 'skillEditor.savedOn' : 'skillEditor.saved', { name });
      void qc.invalidateQueries({ queryKey: ['sharedSkills'] });
      void qc.invalidateQueries({ queryKey: ['sharedSkill', name] });
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const title = editName ? t('skillEditor.editTitle', { name: editName }) : t('skillEditor.newTitle');
  const multiline: Partial<Record<BriefField, number>> = { goal: 2, triggers: 3, not_for: 2, inputs: 2, steps: 5, output: 3, example: 3, pitfalls: 3 };

  return (
    <Dialog open={!!target} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent
        bare
        title={title}
        description={t('skillEditor.intro')}
        className="h-[min(860px,94vh)] max-h-[94vh] w-[min(1180px,96vw)]"
        onEscapeKeyDown={(e) => { if (dirty) { e.preventDefault(); close(); } }}
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <header className="flex items-start gap-3 border-b px-5 pt-4 pb-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold tracking-tight text-strong">{title}</h2>
            <p className="mt-0.5 text-[13px] leading-snug text-muted-foreground">{t('skillEditor.intro')}</p>
          </div>
          <Segmented<SkillLang>
            size="sm"
            label={t('skillEditor.lang')}
            value={lang}
            onChange={switchLang}
            options={[
              { value: 'de', label: 'DE', title: t('skillEditor.langDe') },
              { value: 'en', label: 'EN', title: t('skillEditor.langEn') },
            ]}
          />
          <Button size="icon-sm" variant="ghost-muted" aria-label={t('common.close')} onClick={close}>
            <XIcon />
          </Button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] md:overflow-hidden">
          {/* The brief */}
          <section className="min-h-0 space-y-3 border-b px-5 py-4 md:overflow-y-auto md:border-r md:border-b-0">
            <div>
              <h3 className="text-[13px] font-semibold text-foreground">{t('skillEditor.briefTitle')}</h3>
              <p className="text-xs leading-snug text-muted-foreground">{t('skillEditor.briefHint')}</p>
            </div>
            {editName && loadFailed && <p className="text-xs text-destructive-foreground">{t('customize.skillLoadFailed')}</p>}
            {BRIEF_FIELDS.map((field) => (
              <Field
                key={field}
                label={t(`skillEditor.field.${field}`)}
                hint={field === 'name' && brief.name.trim() ? t('skillEditor.storedAs', { name: slugify(brief.name) || '–' }) : t(`skillEditor.hint.${field}`)}
              >
                {field === 'name' ? (
                  <Input
                    value={brief.name}
                    onChange={(e) => setField('name', e.target.value)}
                    placeholder={t('skillEditor.placeholder.name')}
                    disabled={!!editName && !loaded}
                  />
                ) : (
                  <Textarea
                    value={brief[field]}
                    onChange={(e) => setField(field, e.target.value)}
                    placeholder={t(`skillEditor.placeholder.${field}`)}
                    rows={multiline[field]}
                    className="min-h-0"
                  />
                )}
              </Field>
            ))}
          </section>

          {/* The SKILL.md */}
          <section className="flex min-h-[420px] flex-col gap-2 px-5 py-4 md:min-h-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13px] font-semibold text-foreground">SKILL.md</h3>
              {linked ? (
                <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Link2Icon className="size-3" /> {t('skillEditor.linked')}
                </span>
              ) : (
                <button type="button" onClick={relink} className="text-[11px] text-primary hover:underline">
                  {t('skillEditor.relink')}
                </button>
              )}
              <Segmented<'source' | 'preview'>
                size="sm"
                className="ms-auto"
                label="SKILL.md"
                value={view}
                onChange={setView}
                options={[
                  { value: 'source', label: t('skillEditor.source') },
                  { value: 'preview', label: t('skillEditor.preview') },
                ]}
              />
            </div>
            {view === 'source' ? (
              <Textarea
                value={md}
                onChange={(e) => { setMd(e.target.value); setLinked(false); setDirty(true); }}
                spellCheck={false}
                aria-label="SKILL.md"
                className="min-h-[280px] flex-1 resize-none font-mono text-xs leading-relaxed"
              />
            ) : (
              <div className="min-h-[280px] flex-1 overflow-y-auto rounded-lg border border-input px-3 py-2">
                {parsed?.description && (
                  <p className="mb-3 border-b border-border/60 pb-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{t('skillEditor.descriptionLabel')}</span> {parsed.description}
                  </p>
                )}
                <Markdown text={parsed ? parsed.body : md} />
              </div>
            )}
            <div className="rounded-lg bg-foreground/[0.03] px-3 py-2">
              <h4 className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t('skillEditor.checks')}</h4>
              <Checks checks={checks} />
            </div>
          </section>
        </div>

        <footer className="flex flex-col gap-2 border-t px-5 py-3">
          {error && <p className="text-xs text-destructive-foreground">{error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder={t('skillEditor.instructionPlaceholder')}
              className="min-w-48 flex-1"
              onKeyDown={(e) => { if (e.key === 'Enter' && !drafting) void draft(); }}
            />
            <Button variant="outline" onClick={() => void draft()} disabled={drafting || saving} title={t('skillEditor.draftHint')}>
              {drafting ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
              {drafting ? t('skillEditor.drafting') : t('skillEditor.draft')}
            </Button>
            <Button variant="outline" onClick={() => void toChat()} disabled={drafting || saving} title={t('skillEditor.toChatHint')}>
              <MessageSquareIcon /> {t('skillEditor.toChat')}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className={cn('me-auto text-xs text-muted-foreground', !name && 'invisible')}>
              {t('skillEditor.savesAs', { name })}
            </span>
            <Button variant="ghost" onClick={close}>{t('common.cancel')}</Button>
            <Button variant="outline" onClick={() => void save(false)} disabled={blocked || saving || drafting}>
              {t('skillEditor.save')}
            </Button>
            <Button onClick={() => void save(true)} disabled={blocked || saving || drafting}>
              {saving && <Loader2Icon className="animate-spin" />}
              {t('skillEditor.saveOn')}
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/** A short first step for building a skill in a chat: what it should be
 *  about, in a sentence or two — the assistant asks for the rest. */
export function SkillChatStart({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const uiLang = usePrefs((s) => s.lang);
  const [idea, setIdea] = useState('');
  useEffect(() => { if (open) setIdea(''); }, [open]);

  const start = async () => {
    const message = skillChatMessage(uiLang === 'en' ? 'en' : 'de', { idea });
    onClose();
    await startSkillChat(message, qc);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('skillEditor.chatTitle')} description={t('skillEditor.chatIntro')}>
        <div className="space-y-3 px-5 py-4">
          <Field label={t('skillEditor.chatIdea')} hint={t('skillEditor.chatIdeaHint')}>
            <Textarea
              autoFocus
              value={idea}
              rows={4}
              onChange={(e) => setIdea(e.target.value)}
              placeholder={t('skillEditor.chatPlaceholder')}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start(); }}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button onClick={() => void start()}>
              <MessageSquareIcon /> {t('skillEditor.chatStart')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
