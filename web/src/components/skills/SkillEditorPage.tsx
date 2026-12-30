import { answersChats } from '@/api/types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckIcon,
  CodeIcon,
  FileIcon,
  FilePlusIcon,
  FileTextIcon,
  ImageIcon,
  Link2Icon,
  Loader2Icon,
  MessageSquareIcon,
  PlayIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from '@/lib/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  draftSharedSkill,
  fetchModels,
  type SkillResearch,
  fetchSharedSkill,
  fetchSharedSkillFile,
  setSharedSkillEnabled,
  testSkillTriggers,
  uploadSharedSkill,
  type TriggerResult,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { askConfirm } from '../ui/ask';
import { AdminPage, AdminTabs } from '../admin/AdminShell';
import { Markdown } from '../Markdown';
import { Section } from '../settings/parts';
import { Button } from '../ui/button';
import { Field, Input, Textarea } from '../ui/misc';
import { Segmented } from '../ui/segmented';
import { toast } from '../ui/toast';
import { CHECK_ICON, type SkillEditorTarget } from './SkillEditor';
import {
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

type Tab = 'idea' | 'brief' | 'source' | 'files' | 'test';

/** The three folders a skill bundle knows, as Claude's skills use them. */
const FOLDERS = [
  { id: 'references', icon: <FileTextIcon /> },
  { id: 'scripts', icon: <CodeIcon /> },
  { id: 'assets', icon: <ImageIcon /> },
] as const;
type Folder = (typeof FOLDERS)[number]['id'];

/** A bundled file as the editor holds it: loaded lazily, edited in place. */
interface FileState {
  text: string | null;
  binary: boolean;
  size: number;
  loaded: boolean;
  changed: boolean;
}

/** Description length the model reads well: enough to say what and when,
 *  short enough to ride along in every chat. */
const DESC_GOOD = [120, 700] as const;

/** Fields that sit in pairs on a wide page. */
const HALF = new Set<BriefField>(['triggers', 'not_for', 'example', 'pitfalls']);

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•–]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);

/** The groups of the brief, each a card: how the skill is found, what it
 *  does once loaded, and what makes it robust. */
const GROUPS: Array<{ id: 'find' | 'do' | 'refine'; fields: BriefField[]; rows: Partial<Record<BriefField, number>> }> = [
  { id: 'find', fields: ['name', 'goal', 'triggers', 'not_for'], rows: { goal: 2, triggers: 3, not_for: 2 } },
  { id: 'do', fields: ['inputs', 'steps', 'output'], rows: { inputs: 2, steps: 6, output: 3 } },
  { id: 'refine', fields: ['example', 'pitfalls'], rows: { example: 3, pitfalls: 3 } },
];

function CheckList({ checks }: { checks: SkillCheck[] }) {
  const { t } = useTranslation();
  if (checks.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <CheckIcon className="size-3.5 text-primary" /> {t('skillEditor.check.allGood')}
      </p>
    );
  }
  return (
    <ul className="space-y-1.5">
      {checks.map((c) => (
        <li key={c.key} className="flex items-start gap-2 text-sm leading-snug text-muted-foreground">
          <span className="mt-0.5">{CHECK_ICON[c.level]}</span>
          <span>{t(`skillEditor.check.${c.key}`, c.params)}</span>
        </li>
      ))}
    </ul>
  );
}

/** How ready the skill is: one bar, filled by what passes. Errors cap it. */
function Readiness({ checks }: { checks: SkillCheck[] }) {
  const { t } = useTranslation();
  const errors = checks.filter((c) => c.level === 'error').length;
  const warns = checks.filter((c) => c.level === 'warn').length;
  const score = errors ? 0.2 : Math.max(0.35, 1 - warns * 0.15);
  const tone = errors ? 'bg-destructive-foreground' : warns > 1 ? 'bg-amber-500' : 'bg-primary';
  const label = errors ? t('skillEditor.ready.blocked') : warns ? t('skillEditor.ready.almost') : t('skillEditor.ready.good');
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between text-sm">
        <span className="font-medium text-foreground">{label}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {errors + warns > 0 ? t('skillEditor.ready.open', { count: errors + warns }) : ''}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className={cn('h-full rounded-full transition-[width] duration-300', tone)} style={{ width: `${score * 100}%` }} />
      </div>
    </div>
  );
}

/** Start with a free-form idea or work directly on the brief and Markdown.
 * Drafting returns to the preview so the author can check it before saving. */
export function SkillEditorPage({
  target,
  existing,
  onClose,
}: {
  target: SkillEditorTarget;
  existing: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const uiLang = usePrefs((s) => s.lang);
  const setLeaveGuard = useUi((s) => s.setLeaveGuard);
  const editName = target.mode === 'edit' ? target.name : null;

  const [tab, setTab] = useState<Tab>(editName ? 'source' : 'idea');
  const [lang, setLang] = useState<SkillLang>(uiLang === 'en' ? 'en' : 'de');
  const [brief, setBrief] = useState<SkillBrief>(emptyBrief);
  const [md, setMd] = useState(() => (editName ? '' : buildSkillMd(emptyBrief(), uiLang === 'en' ? 'en' : 'de')));
  const [linked, setLinked] = useState(!editName);
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<'source' | 'preview'>('source');
  const [instruction, setInstruction] = useState('');
  const [webSearch, setWebSearch] = useState(false);
  const [research, setResearch] = useState<SkillResearch | null>(null);
  const { data: endpoints, isPending: loadingModels } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const choices = (endpoints ?? [])
    .filter((e) => e.is_enabled && answersChats(e))
    .flatMap((e) => e.models.map((model) => ({
      key: JSON.stringify([e.id, model]), id: e.id, label: e.name, model, local: e.category === 'local',
    })))
    .sort((a, b) => Number(b.local) - Number(a.local));
  const [modelKey, setModelKey] = useState<string | null>(null);
  const activeKey = modelKey ?? choices.find((c) => c.local)?.key ?? '';
  // Keep the initial local choice if the list refreshes. If it disappears,
  // require an explicit new selection before sending the author's text.
  useEffect(() => {
    if (modelKey === null && activeKey) setModelKey(activeKey);
  }, [modelKey, activeKey]);
  const selected = choices.find((c) => c.key === activeKey);
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Files beside the SKILL.md: what is stored, and what this session changed.
  const [files, setFiles] = useState<Record<string, FileState>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState<Folder>('references');
  const [newName, setNewName] = useState('');

  // The trigger test: sample requests and the last result.
  const [should, setShould] = useState('');
  const [shouldNot, setShouldNot] = useState('');
  const [results, setResults] = useState<TriggerResult[] | null>(null);
  const [testing, setTesting] = useState(false);

  const { data: loaded, isError: loadFailed } = useQuery({
    queryKey: ['sharedSkill', editName],
    queryFn: () => fetchSharedSkill(editName!),
    enabled: !!editName,
    staleTime: 0,
  });

  // An existing skill fills in once, so a background refetch never
  // overwrites what is being typed.
  const filled = useRef(false);
  useEffect(() => {
    if (!editName || !loaded || filled.current) return;
    filled.current = true;
    const content = loaded.content;
    const parsed = parseBrief(content);
    setMd(content);
    if (parsed) {
      setBrief(parsed.brief);
      setLang(parsed.lang);
      // Linked only when the brief rebuilds this exact file: then nothing
      // written by hand can be lost by typing in the brief.
      setLinked(buildSkillMd(parsed.brief, parsed.lang).trim() === content.trim());
    }
    setFiles(Object.fromEntries(loaded.file_paths.map((p) => [p, { text: null, binary: false, size: 0, loaded: false, changed: false }])));
  }, [editName, loaded]);

  // Leaving with unsaved work asks first — the nav, the back arrow, a reload.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    setLeaveGuard(async (proceed) => {
      if (await askConfirm(t('skillEditor.discardConfirm'), { danger: true, action: t('settings.discard') })) proceed();
    });
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      setLeaveGuard(null);
    };
  }, [dirty, setLeaveGuard, t]);

  const setField = (field: BriefField, value: string) => {
    const next = { ...brief, [field]: value };
    setBrief(next);
    setDirty(true);
    if (linked) setMd(buildSkillMd(next, lang));
  };

  const relink = async () => {
    if (dirty && !(await askConfirm(t('skillEditor.relinkConfirm')))) return;
    setLinked(true);
    setMd(buildSkillMd(brief, lang));
  };

  const switchLang = (l: SkillLang) => {
    setLang(l);
    if (linked) setMd(buildSkillMd(brief, l));
  };

  const parsed = readSkillMd(md);
  const name = parsed ? slugify(parsed.name) : '';
  const filePaths = Object.keys(files).sort();
  const checks = useMemo(() => {
    const out = checkSkill(md, { existing, original: editName });
    // A bundled file the SKILL.md never names is a file the agent never opens.
    const body = parsed?.body ?? '';
    const unnamed = filePaths.filter((p) => !body.includes(p) && !body.includes(p.split('/').pop() ?? p));
    if (unnamed.length) out.push({ level: 'warn', key: 'fileUnreferenced', params: { files: unnamed.join(', ') } });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [md, existing, editName, files]);
  const blocked = checks.some((c) => c.level === 'error');
  const pendingEdit = tab === 'idea' && !!instruction.trim();
  const descLen = parsed?.description.length ?? 0;

  const close = async () => {
    if (dirty && !(await askConfirm(t('skillEditor.discardConfirm'), { danger: true, action: t('settings.discard') }))) return;
    setLeaveGuard(null);
    onClose();
  };

  const hasDraft = !!editName || !linked || !briefIsEmpty(brief);
  const canDraft = !drafting && !saving && !loadingModels && (!activeKey || !!selected)
    && (!editName || !!loaded) && (hasDraft || !!instruction.trim());

  const draft = async (override?: string) => {
    if (!canDraft) return;
    setError('');
    setDrafting(true);
    try {
      const { content, research } = await draftSharedSkill({
        endpoint_id: selected?.id,
        model: selected?.model,
        web_search: webSearch && !override,
        brief: { ...brief },
        // The hand-edited file is the better source; a linked one only repeats the brief.
        content: linked && !editName ? '' : md,
        instruction: override ?? instruction,
        lang,
      });
      setMd(content);
      const updated = parseBrief(content);
      if (updated) setBrief(updated.brief);
      setResearch(research);
      if (!override) setInstruction('');
      setResults(null);
      setLinked(false);
      setDirty(true);
      setTab('source');
      setView('preview');
      toast('skillEditor.drafted');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDrafting(false);
    }
  };

  const toChat = async () => {
    if (dirty && !(await askConfirm(t('skillEditor.toChatConfirm')))) return;
    const message = skillChatMessage(lang, {
      idea: instruction,
      draft: hasDraft || editName ? md : '',
      improve: editName,
    });
    setLeaveGuard(null);
    onClose();
    await startSkillChat(message, qc);
  };

  const save = async (enable: boolean) => {
    if (blocked || !name) return;
    setError('');
    setSaving(true);
    try {
      const changes: Record<string, string | null> = {};
      for (const [p, f] of Object.entries(files)) if (f.changed && f.text != null) changes[p] = f.text;
      for (const p of removed) changes[p] = null;
      const renamed = !!editName && editName !== name;
      await uploadSharedSkill(md, {
        files: Object.keys(changes).length || renamed ? changes : undefined,
        source: renamed ? editName : undefined,
      });
      if (enable) await setSharedSkillEnabled(name, true);
      toast(enable ? 'skillEditor.savedOn' : 'skillEditor.saved', { name });
      void qc.invalidateQueries({ queryKey: ['sharedSkills'] });
      void qc.invalidateQueries({ queryKey: ['sharedSkill', name] });
      setDirty(false);
      setLeaveGuard(null);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // ── files ──
  const selectFile = async (path: string) => {
    setOpenFile(path);
    const f = files[path];
    if (!f || f.loaded || !editName) return;
    try {
      const got = await fetchSharedSkillFile(editName, path);
      setFiles((cur) => ({ ...cur, [path]: { text: got.text, binary: got.binary, size: got.size, loaded: true, changed: false } }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const addFile = () => {
    const base = newName.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!base || base.includes('..')) return;
    const path = `${newFolder}/${base}`;
    if (!files[path]) {
      setFiles((cur) => ({ ...cur, [path]: { text: '', binary: false, size: 0, loaded: true, changed: true } }));
      setRemoved((r) => r.filter((x) => x !== path));
      setDirty(true);
    }
    setNewName('');
    setOpenFile(path);
  };

  const editFile = (path: string, text: string) => {
    setFiles((cur) => ({ ...cur, [path]: { ...cur[path], text, size: new Blob([text]).size, changed: true } }));
    setDirty(true);
  };

  const removeFile = async (path: string) => {
    if (!(await askConfirm(t('skillEditor.files.removeConfirm', { path }), { danger: true, action: t('common.remove') }))) return;
    setFiles((cur) => {
      const next = { ...cur };
      delete next[path];
      return next;
    });
    setRemoved((r) => (r.includes(path) ? r : [...r, path]));
    if (openFile === path) setOpenFile(null);
    setDirty(true);
  };

  /** Put a line naming the file into the SKILL.md, so the agent knows to open it. */
  const mention = (path: string) => {
    const heading = lang === 'de' ? '## Dateien' : '## Files';
    const line = `- \`${path}\`: `;
    const next = md.includes(heading) ? md.replace(heading, `${heading}\n${line}`) : `${md.trimEnd()}\n\n${heading}\n${line}\n`;
    setMd(next);
    setLinked(false);
    setDirty(true);
  };

  // ── trigger test ──
  const openTest = () => {
    // Start from the brief: its triggers should hit, its non-triggers miss.
    if (!should.trim() && brief.triggers.trim()) setShould(lines(brief.triggers).join('\n'));
    if (!shouldNot.trim() && brief.not_for.trim()) setShouldNot(lines(brief.not_for).join('\n'));
  };

  const runTest = async () => {
    if (!parsed) return;
    setError('');
    setTesting(true);
    try {
      setResults(
        await testSkillTriggers({
          name: parsed.name,
          description: parsed.description,
          should: lines(should),
          should_not: lines(shouldNot),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  /** Hand the failed requests to the AI: rewrite the description so they land
   *  on the right side, keep the rest. */
  const sharpen = () => {
    if (!results) return;
    const miss = results.filter((r) => !r.ok && r.expected).map((r) => `- ${r.prompt}`).join('\n');
    const wrong = results.filter((r) => !r.ok && !r.expected).map((r) => `- ${r.prompt}`).join('\n');
    return draft(t('skillEditor.test.sharpenInstruction', { miss: miss || '–', wrong: wrong || '–' }));
  };

  const changeTab = (next: Tab) => {
    if (drafting) return;
    if (next === 'test') openTest();
    setTab(next);
  };

  const title = editName ?? (brief.name.trim() || t('skillEditor.newTitle'));
  const current = openFile ? files[openFile] : null;
  const passed = results?.filter((r) => r.ok).length ?? 0;

  return (
    <AdminPage
      title={title}
      description={t('skillEditor.pageDesc')}
      onBack={close}
      backLabel={t('skillEditor.back')}
      actions={
        <>
          <Segmented<SkillLang>
            size="sm"
            label={t('skillEditor.lang')}
            value={lang}
            onChange={(value) => { if (!drafting) switchLang(value); }}
            options={[
              { value: 'de', label: 'DE', title: t('skillEditor.langDe') },
              { value: 'en', label: 'EN', title: t('skillEditor.langEn') },
            ]}
          />
          <Button size="sm" variant="outline" onClick={() => void save(false)} disabled={blocked || saving || drafting || pendingEdit}>
            {t('skillEditor.save')}
          </Button>
          <Button size="sm" onClick={() => void save(true)} disabled={blocked || saving || drafting || pendingEdit}>
            {saving && <Loader2Icon className="animate-spin" />}
            {t('skillEditor.saveOn')}
          </Button>
        </>
      }
      tabs={
        <AdminTabs<Tab>
          label={t('skillEditor.newTitle')}
          value={tab}
          onChange={changeTab}
          options={[
            { value: 'idea', label: t('skillEditor.aiTitle') },
            { value: 'brief', label: t('skillEditor.tab.brief') },
            { value: 'source', label: 'SKILL.md' },
            { value: 'files', label: filePaths.length ? `${t('skillEditor.tab.files')} · ${filePaths.length}` : t('skillEditor.tab.files') },
            { value: 'test', label: t('skillEditor.tab.test') },
          ]}
        />
      }
    >
      <div className="@container/editor">
        <div className="grid grid-cols-1 gap-6 @3xl/editor:grid-cols-[minmax(0,1fr)_272px]">
          <div className="min-w-0 space-y-6">
            {error && (
              <p role="alert" className="rounded-lg border-[0.5px] border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-foreground">
                {error}
              </p>
            )}
            {editName && loadFailed && <p className="text-sm text-destructive-foreground">{t('customize.skillLoadFailed')}</p>}

            {tab === 'idea' && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <label htmlFor="skill-idea" className="block text-lg font-semibold">
                    {t(hasDraft ? 'skillEditor.revise' : 'skillEditor.question')}
                  </label>
                  <p className="text-sm text-muted-foreground">{t('skillEditor.guide')}</p>
                  <Textarea
                    id="skill-idea"
                    autoFocus
                    rows={10}
                    className="min-h-56 resize-y p-4 text-base leading-relaxed"
                    value={instruction}
                    maxLength={8000}
                    disabled={drafting}
                    onChange={(e) => { setInstruction(e.target.value); setDirty(true); }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        void draft();
                      }
                    }}
                    placeholder={t(hasDraft ? 'skillEditor.instructionPlaceholder' : 'skillEditor.exampleIdea')}
                  />
                </div>
                <label className="block space-y-1.5 text-sm font-medium">
                  <span>{t('skillEditor.writer')}</span>
                  <select
                    className="block w-full truncate rounded-md bg-background shadow-hairline-muted px-3 py-2"
                    value={activeKey}
                    disabled={drafting || loadingModels}
                    onChange={(e) => setModelKey(e.target.value)}
                  >
                    {choices.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.local ? t('skillEditor.local') + ' · ' : ''}{c.model} · {c.label}
                      </option>
                    ))}
                    {activeKey && !selected && <option value={activeKey} disabled>{t('modelPicker.selectModel')}</option>}
                    <option value="">{t('skillEditor.defaultModel')}</option>
                  </select>
                </label>
                <label className="flex items-start gap-3 rounded-lg bg-card shadow-hairline-muted p-4">
                  <input type="checkbox" className="mt-1 size-4 shrink-0" checked={webSearch}
                    disabled={drafting} onChange={(e) => setWebSearch(e.target.checked)} />
                  <span className="space-y-1">
                    <span className="block text-sm font-medium">{t('skillEditor.search')}</span>
                    <span className="block text-xs leading-relaxed text-muted-foreground">{t('skillEditor.searchHint')}</span>
                  </span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Button onClick={() => void draft()} disabled={!canDraft}>
                    {drafting ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
                    {t(drafting ? (webSearch ? 'skillEditor.researching' : 'skillEditor.drafting') : 'skillEditor.draft')}
                  </Button>
                  <Button variant="ghost" onClick={() => void toChat()} disabled={drafting || saving}>
                    <MessageSquareIcon /> {t('skillEditor.toChat')}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">{t('skillEditor.draftHint')}</p>
              </div>
            )}

            {tab === 'brief' && (
              <>
                {!editName && briefIsEmpty(brief) && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-4 py-3">
                    <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                    <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t('skillEditor.chatOffer')}</p>
                    <Button size="sm" variant="outline" onClick={() => void toChat()}>
                      {t('skillEditor.chatOfferButton')}
                    </Button>
                  </div>
                )}
                {!linked && (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg bg-card shadow-hairline-muted px-4 py-3">
                    <Link2Icon className="size-4 shrink-0 text-muted-foreground" />
                    <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t('skillEditor.unlinked')}</p>
                    <Button size="sm" variant="ghost" onClick={relink}>
                      {t('skillEditor.relink')}
                    </Button>
                  </div>
                )}
                {GROUPS.map((g) => (
                  <Section key={g.id} title={t(`skillEditor.group.${g.id}`)} hint={t(`skillEditor.groupHint.${g.id}`)} padded>
                    <div className="grid grid-cols-1 gap-4 @2xl/editor:grid-cols-2">
                      {g.fields.map((field) => (
                        <Field
                          key={field}
                          className={cn(!HALF.has(field) && '@2xl/editor:col-span-2')}
                          label={t(`skillEditor.field.${field}`)}
                          hint={
                            field === 'name' && brief.name.trim()
                              ? t('skillEditor.storedAs', { name: slugify(brief.name) || '–' })
                              : t(`skillEditor.hint.${field}`)
                          }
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
                              rows={g.rows[field]}
                              className="min-h-0"
                            />
                          )}
                        </Field>
                      ))}
                    </div>
                    {g.id === 'find' && (
                      <div className="mt-4 rounded-lg bg-muted/50 px-3 py-2.5">
                        <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-foreground">{t('skillEditor.descTitle')}</span>
                          <span
                            className={cn(
                              'tabular-nums',
                              descLen && (descLen < DESC_GOOD[0] || descLen > DESC_GOOD[1]) ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground',
                            )}
                          >
                            {t('skillEditor.descChars', { count: descLen })}
                          </span>
                        </div>
                        <p className="text-sm leading-snug text-muted-foreground">
                          {parsed?.description || t('skillEditor.descEmpty')}
                        </p>
                      </div>
                    )}
                  </Section>
                ))}
              </>
            )}

            {tab === 'source' && (
              <section className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {linked ? (
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Link2Icon className="size-3" /> {t('skillEditor.linked')}
                    </span>
                  ) : (
                    <button type="button" onClick={relink} className="text-xs text-primary hover:underline">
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
                    onChange={(e) => {
                      setMd(e.target.value);
                      setLinked(false);
                      setDirty(true);
                    }}
                    spellCheck={false}
                    aria-label="SKILL.md"
                    className="min-h-[60vh] resize-y rounded-xl bg-card font-mono text-xs leading-relaxed"
                  />
                ) : (
                  <div className="min-h-[60vh] rounded-lg bg-card shadow-hairline-muted px-5 py-4">
                    {parsed?.description && (
                      <p className="mb-4 border-b-[0.5px] border-border pb-3 text-sm text-muted-foreground">
                        <span className="font-medium text-foreground">{t('skillEditor.descriptionLabel')}</span> {parsed.description}
                      </p>
                    )}
                    <Markdown text={parsed ? parsed.body : md} />
                  </div>
                )}
              </section>
            )}

            {tab === 'files' && (
              <>
                <div className="grid grid-cols-1 gap-2 @2xl/editor:grid-cols-3">
                  {FOLDERS.map((f) => (
                    <div key={f.id} className="flex gap-2.5 rounded-lg bg-card shadow-hairline-muted px-3 py-2.5 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
                      {f.icon}
                      <div className="min-w-0">
                        <div className="font-mono text-xs text-foreground">{f.id}/</div>
                        <div className="text-xs leading-snug text-muted-foreground">{t(`skillEditor.files.${f.id}`)}</div>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-1 gap-4 @2xl/editor:grid-cols-[220px_minmax(0,1fr)]">
                  <Section title={t('skillEditor.tab.files')}>
                    <div className="-mx-4">
                      {filePaths.length === 0 && (
                        <p className="px-4 py-3 text-sm text-muted-foreground">{t('skillEditor.files.none')}</p>
                      )}
                      {filePaths.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => void selectFile(p)}
                          className={cn(
                            'flex w-full items-center gap-2 border-t-[0.5px] border-border px-4 py-2 text-left font-mono text-xs first:border-t-0',
                            openFile === p ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60',
                          )}
                        >
                          <FileIcon className="size-3.5 shrink-0 opacity-70" />
                          <span className="min-w-0 flex-1 truncate">{p}</span>
                          {files[p]?.changed && <span className="size-1.5 shrink-0 rounded-full bg-primary" />}
                        </button>
                      ))}
                    </div>
                    <div className="-mx-4 flex flex-col gap-2 border-t-[0.5px] border-border px-4 py-3">
                      <div className="grid gap-1.5">
                        <select
                          value={newFolder}
                          onChange={(e) => setNewFolder(e.target.value as Folder)}
                          aria-label={t('skillEditor.files.folder')}
                          className="h-7 w-full rounded-md bg-background px-1.5 shadow-field outline-none font-mono text-xs"
                        >
                          {FOLDERS.map((f) => (
                            <option key={f.id} value={f.id}>{f.id}/</option>
                          ))}
                        </select>
                        <Input
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') addFile(); }}
                          placeholder={newFolder === 'scripts' ? 'run.py' : newFolder === 'assets' ? 'template.md' : 'guide.md'}
                          className="h-8 font-mono text-xs"
                        />
                      </div>
                      <Button size="sm" variant="outline" onClick={addFile} disabled={!newName.trim()}>
                        <FilePlusIcon /> {t('skillEditor.files.add')}
                      </Button>
                    </div>
                  </Section>
                  <div className="min-w-0">
                    {!openFile && (
                      <div className="flex h-full min-h-40 items-center justify-center rounded-lg border border-dashed px-4 text-center text-sm text-muted-foreground">
                        {t('skillEditor.files.pick')}
                      </div>
                    )}
                    {openFile && current && (
                      <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 flex-1 truncate font-mono text-sm text-foreground">{openFile}</span>
                          {parsed && !parsed.body.includes(openFile) && (
                            <Button size="sm" variant="ghost" onClick={() => mention(openFile)} title={t('skillEditor.files.mentionHint')}>
                              <Link2Icon /> {t('skillEditor.files.mention')}
                            </Button>
                          )}
                          <Button
                            size="icon-sm"
                            variant="ghost-muted"
                            title={t('skillEditor.files.remove')}
                            aria-label={t('skillEditor.files.remove')}
                            onClick={() => removeFile(openFile)}
                          >
                            <Trash2Icon />
                          </Button>
                        </div>
                        {!current.loaded ? (
                          <p className="py-6 text-sm text-muted-foreground">{t('common.loading')}</p>
                        ) : current.binary ? (
                          <p className="rounded-lg bg-card shadow-hairline-muted px-4 py-6 text-sm text-muted-foreground">
                            {t('skillEditor.files.binary', { size: current.size })}
                          </p>
                        ) : (
                          <Textarea
                            value={current.text ?? ''}
                            onChange={(e) => editFile(openFile, e.target.value)}
                            spellCheck={false}
                            aria-label={openFile}
                            className="min-h-[50vh] resize-y rounded-xl bg-card font-mono text-xs leading-relaxed"
                          />
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </>
            )}

            {tab === 'test' && (
              <>
                <Section title={t('skillEditor.test.title')} hint={t('skillEditor.test.hint')} padded>
                  <div className="grid grid-cols-1 gap-4 @2xl/editor:grid-cols-2">
                    <Field label={t('skillEditor.test.should')} hint={t('skillEditor.test.perLine')}>
                      <Textarea value={should} onChange={(e) => setShould(e.target.value)} rows={5} placeholder={t('skillEditor.placeholder.triggers')} />
                    </Field>
                    <Field label={t('skillEditor.test.shouldNot')} hint={t('skillEditor.test.perLine')}>
                      <Textarea value={shouldNot} onChange={(e) => setShouldNot(e.target.value)} rows={5} placeholder={t('skillEditor.placeholder.not_for')} />
                    </Field>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <Button size="sm" onClick={() => void runTest()} disabled={testing || !parsed?.description || (!should.trim() && !shouldNot.trim())}>
                      {testing ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
                      {testing ? t('skillEditor.test.running') : t('skillEditor.test.run')}
                    </Button>
                    {results && !testing && (
                      <span className={cn('text-sm tabular-nums', passed === results.length ? 'text-primary' : 'text-amber-600 dark:text-amber-400')}>
                        {t('skillEditor.test.score', { ok: passed, total: results.length })}
                      </span>
                    )}
                    {results && !testing && passed < results.length && (
                      <Button size="sm" variant="outline" className="ms-auto" onClick={() => void sharpen()} disabled={!canDraft}>
                        {drafting ? <Loader2Icon className="animate-spin" /> : <SparklesIcon />}
                        {t('skillEditor.test.sharpen')}
                      </Button>
                    )}
                  </div>
                </Section>
                {results && results.length > 0 && (
                  <Section title={t('skillEditor.test.results')}>
                    {results.map((r, i) => (
                      <div key={i} className="flex items-start gap-3 border-t-[0.5px] border-border py-2.5 first:border-t-0">
                        <span
                          className={cn(
                            'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full',
                            r.ok ? 'bg-primary/15 text-link' : 'bg-destructive/15 text-destructive-foreground',
                          )}
                        >
                          {r.ok ? <CheckIcon className="size-3" /> : <XIcon className="size-3" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm text-foreground">{r.prompt}</div>
                          <div className="text-xs text-muted-foreground">
                            {r.error
                              ? r.error
                              : r.picked === name
                                ? t('skillEditor.test.pickedThis')
                                : r.picked
                                  ? t('skillEditor.test.pickedOther', { name: r.picked })
                                  : t('skillEditor.test.pickedNone')}
                            {' · '}
                            {r.expected ? t('skillEditor.test.expectHit') : t('skillEditor.test.expectMiss')}
                          </div>
                        </div>
                      </div>
                    ))}
                  </Section>
                )}
              </>
            )}
          </div>

          <aside className="min-w-0 space-y-4 @3xl/editor:sticky @3xl/editor:top-0 @3xl/editor:self-start">
            {tab === 'idea' && !hasDraft ? (
              <Section title={t('skillEditor.sampleTitle')} padded>
                <p className="text-sm leading-relaxed">{t('skillEditor.exampleIdea')}</p>
                <Button className="mt-4" variant="outline" size="sm" disabled={drafting || !!instruction.trim()}
                  onClick={() => { setInstruction(t('skillEditor.exampleIdea')); setDirty(true); }}>
                  {t('skillEditor.useExample')}
                </Button>
              </Section>
            ) : (
              <>
                {tab !== 'idea' && (
                  <Button className="w-full" variant="outline" disabled={drafting} onClick={() => changeTab('idea')}>
                    <SparklesIcon /> {t('skillEditor.aiTitle')}
                  </Button>
                )}
                {research && (
                  <Section title={t('skillEditor.search')} padded>
                    <p role="status" className="text-sm">{t('skillEditor.research.' + research.status)}</p>
                    <p className="my-2 break-words text-xs text-muted-foreground">{research.query}</p>
                    {research.sources?.map((source) => (
                      <a key={source.url} className="mb-2 block break-words text-xs underline"
                        href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>
                    ))}
                  </Section>
                )}
                <Section title={t('skillEditor.checks')} padded>
                  <Readiness checks={checks} />
                  <div className="mt-3">
                    <CheckList checks={checks} />
                  </div>
                  {name && (
                    <p className="mt-3 border-t-[0.5px] border-border pt-2.5 text-xs text-muted-foreground">
                      {t('skillEditor.savesAs', { name })}
                    </p>
                  )}
                </Section>
              </>
            )}
          </aside>
        </div>
      </div>
    </AdminPage>
  );
}
