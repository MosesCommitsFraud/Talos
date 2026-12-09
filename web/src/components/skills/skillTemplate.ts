/* The Talos skill layout, shared by the skill editor's brief, its checks and the
 * chat hand-off. The same layout is taught to the model by the `skill-creator`
 * system skill and used by the server's draft step
 * (services/memory/skill_authoring.py) — keep the headings in step. */

export type SkillLang = 'de' | 'en';

export const BRIEF_FIELDS = [
  'name',
  'goal',
  'triggers',
  'not_for',
  'inputs',
  'steps',
  'output',
  'example',
  'pitfalls',
] as const;

export type BriefField = (typeof BRIEF_FIELDS)[number];
export type SkillBrief = Record<BriefField, string>;

export const emptyBrief = (): SkillBrief =>
  Object.fromEntries(BRIEF_FIELDS.map((k) => [k, ''])) as SkillBrief;

export const briefIsEmpty = (b: SkillBrief) => BRIEF_FIELDS.every((k) => !b[k].trim());

/** Body sections in order: the brief field each one comes from, and whether it
 *  is written as a bullet list, a numbered list or as free text. */
const SECTIONS: Array<{ field: Exclude<BriefField, 'name'>; kind: 'text' | 'bullets' | 'steps' }> = [
  { field: 'goal', kind: 'text' },
  { field: 'triggers', kind: 'bullets' },
  { field: 'not_for', kind: 'bullets' },
  { field: 'inputs', kind: 'bullets' },
  { field: 'steps', kind: 'steps' },
  { field: 'output', kind: 'text' },
  { field: 'example', kind: 'text' },
  { field: 'pitfalls', kind: 'bullets' },
];

export const HEADINGS: Record<SkillLang, Record<Exclude<BriefField, 'name'>, string>> = {
  de: {
    goal: 'Ziel',
    triggers: 'Wann einsetzen',
    not_for: 'Wann nicht',
    inputs: 'Eingaben',
    steps: 'Vorgehen',
    output: 'Ergebnis',
    example: 'Beispiel',
    pitfalls: 'Fallstricke',
  },
  en: {
    goal: 'Goal',
    triggers: 'When to use',
    not_for: 'When not to use',
    inputs: 'Inputs',
    steps: 'Procedure',
    output: 'Output',
    example: 'Example',
    pitfalls: 'Pitfalls',
  },
};

const UMLAUTS: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' };

/** The name a skill is stored under — the server's slugify, plus German
 *  umlauts spelled out instead of dropped. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[äöüß]/g, (c) => UMLAUTS[c])
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** "angebot-pruefen" → "Angebot pruefen"; a name typed with spaces stays as typed. */
function titleFor(rawName: string, slug: string): string {
  const raw = rawName.trim();
  if (raw && /\s/.test(raw)) return raw;
  const words = slug.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const LIST_MARKER = /^\s*(?:[-*•–]|\d+[.)])\s+/;

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(LIST_MARKER, '').trim())
    .filter(Boolean);
}

function oneLine(text: string): string {
  return lines(text).join('; ');
}

function sentence(text: string): string {
  const s = text.trim().replace(/\s+/g, ' ');
  return !s || /[.!?]$/.test(s) ? s : `${s}.`;
}

/** The description the model chooses the skill by: what it does, when to use
 *  it, when not — on one line, quoted, as the frontmatter needs it. */
export function buildDescription(brief: SkillBrief, lang: SkillLang): string {
  const parts: string[] = [];
  const goal = brief.goal.trim().replace(/\s+/g, ' ');
  if (goal) parts.push(sentence(goal));
  const triggers = oneLine(brief.triggers);
  if (triggers) parts.push(sentence(lang === 'de' ? `Verwenden bei: ${triggers}` : `Use when: ${triggers}`));
  const notFor = oneLine(brief.not_for);
  if (notFor) parts.push(sentence(lang === 'de' ? `Nicht verwenden für: ${notFor}` : `Do NOT use for: ${notFor}`));
  return parts.join(' ').replace(/"/g, "'");
}

/** A SKILL.md in the Talos layout from the brief. Empty sections are left out. */
export function buildSkillMd(brief: SkillBrief, lang: SkillLang): string {
  const slug = slugify(brief.name) || (lang === 'de' ? 'neuer-skill' : 'new-skill');
  const out = ['---', `name: ${slug}`, `description: "${buildDescription(brief, lang)}"`, '---', '', `# ${titleFor(brief.name, slug)}`];
  for (const { field, kind } of SECTIONS) {
    const raw = brief[field].trim();
    if (!raw) continue;
    out.push('', `## ${HEADINGS[lang][field]}`);
    if (kind === 'text') out.push(raw);
    else if (kind === 'bullets') out.push(...lines(raw).map((l) => `- ${l}`));
    else out.push(...lines(raw).map((l, i) => `${i + 1}. ${l}`));
  }
  return `${out.join('\n')}\n`;
}

const FRONTMATTER = /^﻿?\s*---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/;

export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
}

/** Frontmatter `name` and `description` plus the body, the way the server
 *  reads them; null without a frontmatter block. */
export function readSkillMd(md: string): ParsedSkill | null {
  const m = md.match(FRONTMATTER);
  if (!m) return null;
  const field = (key: string) => {
    const line = m[1].split(/\r?\n/).find((l) => new RegExp(`^${key}\\s*:`, 'i').test(l.trim()));
    return line ? line.trim().replace(new RegExp(`^${key}\\s*:\\s*`, 'i'), '').trim().replace(/^['"]|['"]$/g, '') : '';
  };
  return { name: field('name'), description: field('description'), body: md.slice(m[0].length) };
}

/** The brief back out of a SKILL.md in the Talos layout (either language), so
 *  a skill made in the editor opens in it again. Sections it does not know
 *  are not lost — the editor then keeps the hand-written text as it is. */
export function parseBrief(md: string): { brief: SkillBrief; lang: SkillLang } | null {
  const parsed = readSkillMd(md);
  if (!parsed) return null;
  const brief = emptyBrief();
  const title = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? '';
  brief.name = title && slugify(title) === parsed.name && /\s/.test(title) ? title : parsed.name;
  const chunks = parsed.body.split(/^##\s+/m).slice(1);
  let lang: SkillLang = 'de';
  for (const chunk of chunks) {
    const nl = chunk.indexOf('\n');
    const heading = (nl < 0 ? chunk : chunk.slice(0, nl)).trim();
    const text = nl < 0 ? '' : chunk.slice(nl + 1).trim();
    for (const l of ['de', 'en'] as SkillLang[]) {
      const field = (Object.keys(HEADINGS[l]) as Array<Exclude<BriefField, 'name'>>).find((f) => HEADINGS[l][f] === heading);
      if (!field) continue;
      lang = l;
      const kind = SECTIONS.find((s) => s.field === field)?.kind;
      brief[field] = kind === 'text' ? text : lines(text).join('\n');
    }
  }
  return { brief, lang };
}

export type CheckLevel = 'error' | 'warn' | 'info';
export interface SkillCheck {
  level: CheckLevel;
  /** i18n key under skillEditor.check */
  key: string;
  params?: Record<string, string | number>;
}

const TRIGGER_HINT = /\b(use when|use this|when the user|trigger|verwend|nutze|einsetzen|wenn|bei:)/i;
const NEGATIVE_HINT = /\b(do not|don't|not for|never|nicht)\b/i;

/** What the editor flags before saving. Errors block the save (the server
 *  would refuse it); warnings are about how well the model will use it. */
export function checkSkill(
  md: string,
  ctx: { existing: string[]; original?: string | null },
): SkillCheck[] {
  const parsed = readSkillMd(md);
  if (!parsed) return [{ level: 'error', key: 'noFrontmatter' }];
  const out: SkillCheck[] = [];
  const slug = slugify(parsed.name);
  if (!slug) out.push({ level: 'error', key: 'noName' });
  else if (slug !== parsed.name) out.push({ level: 'warn', key: 'nameFormat', params: { name: slug } });
  const desc = parsed.description;
  if (!desc) out.push({ level: 'error', key: 'noDescription' });
  else {
    if (desc.length < 80) out.push({ level: 'warn', key: 'descShort' });
    if (desc.length > 1200) out.push({ level: 'warn', key: 'descLong', params: { count: desc.length } });
    if (!TRIGGER_HINT.test(desc)) out.push({ level: 'warn', key: 'descNoTrigger' });
    if (!NEGATIVE_HINT.test(desc)) out.push({ level: 'warn', key: 'descNoNegative' });
  }
  const body = parsed.body.trim();
  if (!body) out.push({ level: 'warn', key: 'noBody' });
  else {
    if (!/^\s*\d+[.)]\s+/m.test(body)) out.push({ level: 'warn', key: 'noSteps' });
    const n = body.split('\n').length;
    if (n > 500) out.push({ level: 'warn', key: 'bodyLong', params: { count: n } });
  }
  if (/\bTODO\b/.test(md)) out.push({ level: 'warn', key: 'todo' });
  if (slug) {
    if (ctx.original && slug !== ctx.original) out.push({ level: 'info', key: 'renamed', params: { name: ctx.original } });
    else if (!ctx.original && ctx.existing.includes(slug)) out.push({ level: 'warn', key: 'overwrites', params: { name: slug } });
  }
  return out;
}

/** The opening message of a chat that builds (or improves) a skill with the
 *  assistant. It names the skill-creator method so the model loads it, and
 *  carries the editor's draft along so nothing has to be typed twice. */
export function skillChatMessage(
  lang: SkillLang,
  opts: { idea?: string; draft?: string; improve?: string | null },
): string {
  const idea = opts.idea?.trim() ?? '';
  const draft = opts.draft?.trim() ?? '';
  const fence = '````';
  if (lang === 'de') {
    const head = opts.improve
      ? `Ich möchte den Skill \`${opts.improve}\` aus der Skill-Bibliothek verbessern.`
      : 'Ich möchte mit dir einen neuen Skill für die Skill-Bibliothek erstellen.';
    const how =
      'Lade dazu zuerst den Skill `skill-creator` mit read_skill und folge ihm: Frag mich nach dem, was du noch nicht weißt ' +
      '(Ziel, wann der Skill greifen soll und wann nicht, Eingaben, Vorgehen, Ergebnis, ein Beispiel, Fallstricke) – immer nur wenige Fragen auf einmal. ' +
      'Zeig mir den fertigen Entwurf, bevor du ihn mit create_skill speicherst' +
      (opts.improve ? ', und behalte den Namen bei.' : '.');
    return [
      head,
      how,
      idea ? `${opts.improve ? 'Was ich ändern möchte' : 'Worum es geht'}: ${idea}` : '',
      draft ? `${opts.improve ? 'Die aktuelle SKILL.md' : 'Mein bisheriger Entwurf'}:\n\n${fence}markdown\n${draft}\n${fence}` : '',
    ].filter(Boolean).join('\n\n');
  }
  const head = opts.improve
    ? `I want to improve the skill \`${opts.improve}\` in the skill library.`
    : 'I want to create a new skill for the skill library with you.';
  const how =
    'First load the `skill-creator` skill with read_skill and follow it: ask me for what you do not know yet ' +
    '(goal, when the skill should trigger and when not, inputs, procedure, output, an example, pitfalls) – only a few questions at a time. ' +
    'Show me the finished draft before you save it with create_skill' +
    (opts.improve ? ', and keep its name.' : '.');
  return [
    head,
    how,
    idea ? `${opts.improve ? 'What I want changed' : 'What it is about'}: ${idea}` : '',
    draft ? `${opts.improve ? 'The current SKILL.md' : 'My draft so far'}:\n\n${fence}markdown\n${draft}\n${fence}` : '',
  ].filter(Boolean).join('\n\n');
}
