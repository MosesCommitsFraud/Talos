import { useQuery } from '@tanstack/react-query';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BoxIcon,
  CornerDownLeftIcon,
  DatabaseIcon,
  FileTextIcon,
  HardDriveIcon,
  PlugZapIcon,
  SearchIcon,
  ServerIcon,
  UserIcon,
  XIcon,
} from '@/lib/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fetchAdminModelEndpoints,
  fetchAppSettings,
  fetchMcpServers,
  fetchRagBases,
  fetchSandboxOverview,
  fetchSharedSkills,
  fetchUsers,
} from '@/api/client';
import { matchesBinding, useKeybinds } from '@/lib/keybinds';
import { useNarrowWindow } from '@/lib/useNarrowWindow';
import { Button } from '../ui/button';
import { cn } from '@/lib/utils';
import { isPersonalPanel, openRagBase, useUi, type SettingsPage } from '@/state/ui';
import { Kbd, KeybindingPill } from '../ui/kbd';
import { ADMIN_SEARCH_INDEX, type IndexPlace } from './adminSearchIndex';

/* The settings' search: one field over the pages, the settings on them
 * (labels, card titles, hints — see adminSearchIndex.ts) and the things they
 * manage (skills, models, knowledge bases, users, MCP connections, sandboxes).
 * Picking a hit opens its page, switches to its tab, scrolls the setting into
 * view and flashes it. */

const nameKey = (p: SettingsPage) => `${isPersonalPanel(p) ? 'settings' : 'admin'}.nav.${p}`;
const descKey = (p: SettingsPage) => (isPersonalPanel(p) ? `settings.intro.${p}` : `admin.desc.${p}`);

/* ── Matching ── */

/** Lower case without accents, so "kontextlange" finds "Kontextlänge". `map`
 *  points every folded character back at the original one, for highlighting. */
function foldWithMap(s: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const f = c === 'ß' ? 'ss' : c.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    for (const ch of f) {
      text += ch;
      map.push(i);
    }
  }
  return { text, map };
}
const fold = (s: string) => foldWithMap(s).text;

/** How well `text` answers the query: 0 = not at all, 3 = starts with it,
 *  2 = a word starts with it, 1 = somewhere inside. Every word must be there. */
function score(text: string | undefined, words: string[], whole: string): number {
  if (!text) return 0;
  const f = fold(text);
  if (!words.every((w) => f.includes(w))) return 0;
  if (f.startsWith(whole)) return 3;
  const at = f.indexOf(words[0]);
  return at === 0 || /[^\p{L}\p{N}]/u.test(f[at - 1] ?? '') || f.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(words[0])) ? 2 : 1;
}

function Mark({ text, words }: { text: string; words: string[] }) {
  if (words.length === 0) return <>{text}</>;
  const { text: f, map } = foldWithMap(text);
  // Mark every place a query word occurs, in the original characters.
  const marked = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    let at = f.indexOf(w);
    while (at >= 0) {
      for (let i = at; i < at + w.length; i++) marked[map[i]] = true;
      at = f.indexOf(w, at + w.length);
    }
  }
  const parts: React.ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && marked[j] === marked[i]) j++;
    const chunk = text.slice(i, j);
    parts.push(
      marked[i] ? (
        <mark key={i} className="rounded-[3px] bg-primary/20 text-inherit">{chunk}</mark>
      ) : (
        chunk
      ),
    );
    i = j;
  }
  return <>{parts}</>;
}

/** A hint is often longer than the row: start it shortly before the match. */
function excerpt(text: string, words: string[]): string {
  const at = fold(text).indexOf(words[0] ?? '');
  if (at <= 40) return text;
  const from = text.lastIndexOf(' ', at - 24);
  return `…${text.slice(from > 0 ? from + 1 : at - 24)}`;
}

/* ── Hits ── */

interface Target {
  page: SettingsPage;
  space?: IndexPlace['space'];
  /** Tab label text to switch to first. */
  tab?: string;
  /** Card heading text: the label is looked for under it. */
  card?: string;
  /** Text to scroll to and flash. Empty: the tab (or the page) is the target. */
  label?: string;
  expand?: boolean;
  /** Click the row once found (a user opens their detail). */
  select?: boolean;
  /** A knowledge base opens on its own page. */
  ragBase?: string;
}

interface Hit {
  id: string;
  group: 'pages' | 'settings' | 'items';
  icon: React.ReactNode;
  title: string;
  /** A second line with the matched hint or detail, highlighted. */
  detail?: string;
  /** Where it is mentioned. */
  where: string;
  score: number;
  target: Target;
}

interface SettingEntry {
  label: string;
  hint?: string;
  crumbs: string[];
  target: Target;
}

/** Plain text of a translation: placeholders out, no stray whitespace. */
const plain = (s: string) => s.replace(/\{\{[^}]+\}\}/g, '…').replace(/\s+/g, ' ').trim();

function useSettingEntries(): SettingEntry[] {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  return useMemo(() => {
    const has = (k: string | undefined) => !!k && i18n.exists(k);
    const text = (k: string) => {
      if (import.meta.env.DEV && !i18n.exists(k)) console.warn('[admin search] missing i18n key', k);
      return plain(t(k));
    };
    const hintOf = (place: IndexPlace, k: string, explicit?: string) => {
      const key = explicit ?? [`${k}Hint`, place.hint?.(k)].find(has);
      return key && has(key) ? text(key) : undefined;
    };
    const out: SettingEntry[] = [];
    const seenTabs = new Set<string>();
    for (const place of ADMIN_SEARCH_INDEX) {
      const page = t(nameKey(place.page));
      const space = place.space === 'ragGlobal' ? t('rag.globalSettings') : undefined;
      const tab = place.tab ? text(place.tab) : undefined;
      const base: Target = { page: place.page, space: place.space, tab, expand: place.expand };
      const where = [page, space, tab].filter(Boolean) as string[];
      if (tab && !seenTabs.has(`${place.page}/${tab}`)) {
        seenTabs.add(`${place.page}/${tab}`);
        out.push({ label: tab, crumbs: [page, space].filter(Boolean) as string[], target: base });
      }
      for (const card of place.cards) {
        const title = card.title ? text(card.title) : undefined;
        if (card.title && title) {
          out.push({ label: title, hint: hintOf(place, card.title, card.hint), crumbs: where, target: { ...base, card: title, label: title } });
        }
        for (const row of card.rows ?? []) {
          const k = typeof row === 'string' ? row : row.k;
          const label = text(k);
          out.push({
            label,
            hint: hintOf(place, k, typeof row === 'string' ? undefined : row.hint),
            crumbs: title ? [...where, title] : where,
            target: { ...base, card: title, label },
          });
        }
      }
    }
    return out;
    // The texts follow the language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, i18n, lang]);
}

interface EntityEntry {
  key: string;
  icon: React.ReactNode;
  name: string;
  /** More text the entry answers to (user name, model id, description). */
  also: string[];
  kind: string;
  page: SettingsPage;
  target: Target;
}

/** The things the admin pages manage, from the lists those pages load anyway
 *  (same query keys, so it is usually the cache). Fetched once the search is
 *  first used, never before. */
function useEntities(enabled: boolean): EntityEntry[] {
  const { t } = useTranslation();
  const opts = { enabled, staleTime: 60_000, retry: false } as const;
  const skills = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills, ...opts });
  const endpoints = useQuery({ queryKey: ['adminModelEndpoints'], queryFn: fetchAdminModelEndpoints, ...opts });
  const settings = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings, ...opts });
  const bases = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases, ...opts });
  const users = useQuery({ queryKey: ['users'], queryFn: fetchUsers, ...opts });
  const servers = useQuery({ queryKey: ['mcp-servers'], queryFn: fetchMcpServers, ...opts });
  const sandboxes = useQuery({ queryKey: ['admin-sandboxes'], queryFn: fetchSandboxOverview, ...opts });

  return useMemo(() => {
    const out: EntityEntry[] = [];
    const kind = (k: string) => t(`admin.searchKinds.${k}`);
    for (const s of skills.data?.skills ?? []) {
      out.push({ key: `skill:${s.name}`, icon: <FileTextIcon />, name: s.name, also: [s.description], kind: kind('skill'), page: 'skills', target: { page: 'skills', label: s.name } });
    }
    const names = (settings.data?.model_display_names ?? {}) as Record<string, string>;
    for (const e of endpoints.data ?? []) {
      out.push({ key: `endpoint:${e.id}`, icon: <ServerIcon />, name: e.name, also: [e.base_url], kind: kind('endpoint'), page: 'models', target: { page: 'models', label: e.name } });
      for (const m of e.models) {
        const shown = names[m]?.trim();
        out.push({
          key: `model:${e.id}:${m}`,
          icon: <BoxIcon />,
          name: shown || m,
          also: shown ? [m, e.name] : [e.name],
          kind: `${kind('model')} · ${e.name}`,
          page: 'models',
          target: { page: 'models', label: m },
        });
      }
    }
    for (const b of bases.data?.bases ?? []) {
      out.push({
        key: `rag:${b.id}`,
        icon: <DatabaseIcon />,
        name: b.name || b.id,
        also: [b.description],
        kind: b.kind === 'mini' ? t('rag.mini.badge') : kind('rag'),
        page: 'rag',
        target: { page: 'rag', ragBase: b.id },
      });
    }
    for (const u of users.data ?? []) {
      const name = u.display_name || u.username;
      out.push({ key: `user:${u.username}`, icon: <UserIcon />, name, also: [u.username], kind: kind('user'), page: 'users', target: { page: 'users', label: name, select: true } });
    }
    for (const s of servers.data ?? []) {
      out.push({ key: `mcp:${s.id}`, icon: <PlugZapIcon />, name: s.name, also: [s.url ?? s.command ?? ''], kind: kind('mcpServer'), page: 'mcpServers', target: { page: 'mcpServers', label: s.name } });
    }
    for (const a of sandboxes.data?.accounts ?? []) {
      out.push({ key: `sandbox:${a.account}`, icon: <HardDriveIcon />, name: a.label, also: [a.account], kind: kind('sandbox'), page: 'sandboxes', target: { page: 'sandboxes', label: a.label } });
    }
    return out;
  }, [t, skills.data, endpoints.data, settings.data, bases.data, users.data, servers.data, sandboxes.data]);
}

const MAX_HITS = 12;

function useHits(query: string, pages: SettingsPage[], icons: Record<SettingsPage, React.ReactNode>, withEntities: boolean) {
  const { t } = useTranslation();
  const settings = useSettingEntries();
  const entities = useEntities(withEntities);
  return useMemo(() => {
    const whole = fold(query.trim()).replace(/\s+/g, ' ');
    const words = whole.split(' ').filter(Boolean);
    if (words.length === 0) return { words, hits: [] as Hit[] };

    const pageHits: Hit[] = [];
    for (const p of pages) {
      const name = t(nameKey(p));
      const s = Math.max(score(name, words, whole) * 10, score(t(descKey(p)), words, whole) * 2);
      if (s > 0) pageHits.push({ id: `page:${p}`, group: 'pages', icon: icons[p], title: name, where: t(descKey(p)), score: s, target: { page: p } });
    }

    const settingHits: Hit[] = [];
    const seen = new Set<string>();
    settings.forEach((e, i) => {
      if (!pages.includes(e.target.page)) return;
      const inLabel = score(e.label, words, whole);
      const inHint = inLabel ? 0 : score(e.hint, words, whole);
      // "kontext limit": words spread over the label and where it sits.
      const inPlace = inLabel || inHint ? 0 : words.some((w) => fold(e.label).includes(w)) && score(`${e.label} ${e.crumbs.join(' ')}`, words, whole) ? 1 : 0;
      const s = inLabel * 10 + inHint * 3 + inPlace * 2;
      const where = e.crumbs.join(' › ');
      const key = `${e.label}|${where}`;
      if (!s || seen.has(key)) return;
      seen.add(key);
      settingHits.push({
        id: `setting:${i}`,
        group: 'settings',
        icon: icons[e.target.page],
        title: e.label,
        detail: inHint && e.hint ? excerpt(e.hint, words) : undefined,
        where,
        // Earlier in the index = earlier on the page: ties keep that order.
        score: s - i / 10_000,
        target: e.target,
      });
    });

    const itemHits: Hit[] = [];
    for (const e of entities) {
      if (!pages.includes(e.page)) continue;
      const inName = score(e.name, words, whole);
      const inAlso = inName ? 0 : Math.max(0, ...e.also.map((a) => score(a, words, whole)));
      const s = inName * 10 + inAlso * 3;
      if (!s) continue;
      const also = e.also.find((a) => score(a, words, whole));
      itemHits.push({
        id: e.key,
        group: 'items',
        icon: e.icon,
        title: e.name,
        detail: !inName && also ? excerpt(also, words) : undefined,
        where: `${e.kind} · ${t(nameKey(e.page))}`,
        score: s,
        target: e.target,
      });
    }

    const byScore = (a: Hit, b: Hit) => b.score - a.score;
    const p = pageHits.sort(byScore).slice(0, 3);
    settingHits.sort(byScore);
    itemHits.sort(byScore);
    const itemCap = Math.max(4, MAX_HITS - p.length - settingHits.length);
    const items = itemHits.slice(0, itemCap);
    const sets = settingHits.slice(0, MAX_HITS - p.length - items.length);
    return { words, hits: [...p, ...sets, ...items] };
  }, [query, pages, icons, settings, entities, t]);
}

/* ── Landing on a hit ── */

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/** Polls until `find` returns something (the page renders, its data loads). */
async function waitFor<T>(find: () => T | null | undefined, ms = 2500): Promise<T | null> {
  const end = performance.now() + ms;
  for (;;) {
    const found = find();
    if (found) return found;
    if (performance.now() > end) return null;
    await new Promise((r) => setTimeout(r, 60));
  }
}

const visible = (el: Element) => el.getClientRects().length > 0;

/** The page on screen: the admin page's own column. */
function pageRoot(): HTMLElement | null {
  const mains = Array.from(document.querySelectorAll<HTMLElement>('main')).filter(visible);
  return mains[mains.length - 1] ?? null;
}

/** The element whose own text is `text`: exact first, then a label with
 *  something after it ("API key *"). Tab pills and select options don't count. */
function findText(scope: Element, text: string, skip?: Element | null): HTMLElement | null {
  const want = fold(text);
  if (!want) return null;
  let prefix: HTMLElement | null = null;
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || el === skip || el.closest('[role="radio"],option,script,style,textarea') || !visible(el)) continue;
    const got = fold((node.nodeValue ?? '').trim());
    if (got === want) return el;
    if (!prefix && got.startsWith(want) && got.length <= want.length + 3) prefix = el;
  }
  return prefix;
}

function findTab(root: Element, label: string): HTMLElement | null {
  const want = fold(label);
  const radios = Array.from(root.querySelectorAll<HTMLElement>('[role="radio"]')).filter(visible);
  return (
    radios.find((r) => fold(r.textContent?.trim() ?? '') === want) ??
    radios.find((r) => fold(r.textContent?.trim() ?? '').startsWith(want)) ??
    null
  );
}

const STOP = new Set(['SECTION', 'MAIN', 'UL', 'OL', 'TABLE', 'TBODY', 'FORM', 'NAV', 'BODY']);

/** From the matched text up to its row: the box the eye should land on. */
function rowOf(el: HTMLElement): HTMLElement {
  if (el.closest('[role="radio"]')) return el.closest<HTMLElement>('[role="radio"]')!;
  const button = el.closest<HTMLElement>('button');
  if (button && button.getBoundingClientRect().height < 80) return button;
  let row = el;
  for (let parent = row.parentElement; parent && !STOP.has(parent.tagName); parent = parent.parentElement) {
    if (parent.getBoundingClientRect().height > 110) break;
    row = parent;
  }
  return row;
}

function flash(el: HTMLElement) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  const tint = 'color-mix(in oklab, var(--primary) 12%, transparent)';
  const ring = 'color-mix(in oklab, var(--primary) 55%, transparent)';
  const clear = 'color-mix(in oklab, var(--primary) 0%, transparent)';
  const radius = getComputedStyle(el).borderRadius;
  if (radius === '0px') el.style.borderRadius = '8px';
  const on = { backgroundColor: tint, boxShadow: `0 0 0 6px ${tint}, 0 0 0 7.5px ${ring}` };
  const off = { backgroundColor: clear, boxShadow: `0 0 0 6px ${clear}, 0 0 0 7.5px ${clear}` };
  const anim = el.animate([off, { ...on, offset: 0.12 }, { ...on, offset: 0.7 }, off], { duration: 1900, easing: 'ease-out' });
  anim.onfinish = anim.oncancel = () => {
    if (radius === '0px') el.style.borderRadius = '';
  };
}

/** Opens the page of a hit and walks to it: tab, card, row. */
async function land(target: Target, openSettings: (p: SettingsPage) => void) {
  const guarded = (go: () => void) => {
    const guard = useUi.getState().leaveGuard;
    if (guard) guard(go);
    else go();
  };
  if (target.ragBase) return guarded(() => openRagBase(target.ragBase!));
  if (target.space === 'ragGlobal') guarded(() => openRagBase('global'));
  else openSettings(target.page);
  await frame();
  await frame();

  const root = await waitFor(pageRoot);
  if (!root) return;
  if (target.tab) {
    const tab = await waitFor(() => findTab(pageRoot() ?? root, target.tab!));
    if (tab && tab.getAttribute('aria-checked') !== 'true') {
      tab.click();
      await frame();
    }
    if (tab && !target.label) return flash(tab);
  }
  if (!target.label) return;

  const find = () => {
    const scope = pageRoot();
    if (!scope) return null;
    const heading = target.card ? findText(scope, target.card) : null;
    if (heading && target.label === target.card) return heading;
    const area = heading?.closest('section') ?? heading?.parentElement?.parentElement ?? scope;
    return findText(area, target.label!, heading) ?? (area !== scope ? findText(scope, target.label!) : null);
  };
  let el = await waitFor(find, target.expand ? 1200 : 2500);
  if (!el && target.card) {
    // Folded away (a tool category) or switched off (an MCP family): open the
    // card if it opens, else land on the card itself.
    const scope = pageRoot();
    const heading = scope && findText(scope, target.card);
    const button = heading?.closest('button');
    if (target.expand && button) {
      button.click();
      el = await waitFor(find, 1000);
    }
    el ??= heading ?? null;
  }
  if (!el) {
    const scope = pageRoot();
    const tab = target.tab && scope ? findTab(scope, target.tab) : null;
    if (tab) flash(tab);
    return;
  }
  if (target.select) el.closest('button')?.click();
  flash(rowOf(el));
}

/* ── The field and its suggestions ── */

export function AdminSearch({ pages, icons, admin }: {
  pages: SettingsPage[];
  icons: Record<SettingsPage, React.ReactNode>;
  /** Also search what the admin pages manage; its lists are for admins only. */
  admin: boolean;
}) {
  const { t } = useTranslation();
  const openSettings = useUi((s) => s.openSettings);
  const narrow = useNarrowWindow();
  const keybinds = useKeybinds();
  const [value, setValue] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [armed, setArmed] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Typing settles for a moment before the lists are searched.
  useEffect(() => {
    const id = setTimeout(() => setQuery(value), 90);
    return () => clearTimeout(id);
  }, [value]);

  const { words, hits } = useHits(query, pages, icons, armed && admin);
  const shown = Math.min(active, Math.max(0, hits.length - 1));
  useEffect(() => setActive(0), [query]);

  // Ctrl/⌘+K (the chat's search shortcut, which has nothing to do in here).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!matchesBinding(e, keybinds.search)) return;
      e.preventDefault();
      setArmed(true);
      setOpen(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keybinds.search]);

  // A click anywhere else closes the suggestions.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [shown]);

  const pick = (hit: Hit) => {
    setOpen(false);
    setValue('');
    setQuery('');
    inputRef.current?.blur();
    void land(hit.target, openSettings);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive(Math.min(shown + 1, hits.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(Math.max(shown - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (hits[shown]) pick(hits[shown]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (value && !narrow) setValue('');
      else {
        setOpen(false);
        inputRef.current?.blur();
      }
    }
  };

  const input = (
    <input
      ref={inputRef}
      value={value}
      onChange={(e) => {
        setValue(e.target.value);
        setOpen(true);
      }}
      onFocus={() => {
        setArmed(true);
        setOpen(true);
      }}
      onKeyDown={onKeyDown}
      placeholder={t('admin.search')}
      aria-label={t('admin.search')}
      role="combobox"
      aria-expanded={open && !!value.trim()}
      aria-controls="admin-search-list"
      aria-autocomplete="list"
      className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-faint"
    />
  );

  const results = (
    <div ref={listRef} id="admin-search-list" role="listbox" className="scroll-fade max-h-[min(28rem,calc(100vh-8rem))] overflow-y-auto p-1 [--fade:24px]">
      {hits.map((hit, i) => {
        const first = i === 0 || hits[i - 1].group !== hit.group;
        return (
          <div key={hit.id}>
            {first && (
              <div className={cn('px-2 pb-1 text-xs font-medium text-faint', i === 0 ? 'pt-1.5' : 'pt-3')}>
                {t(`admin.searchGroups.${hit.group}`)}
              </div>
            )}
            <button
              type="button"
              role="option"
              aria-selected={i === shown}
              data-active={i === shown}
              onMouseMove={() => i !== shown && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(hit)}
              className={cn(
                'flex w-full cursor-default items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm leading-snug',
                i === shown ? 'bg-hover text-strong' : 'text-foreground',
              )}
            >
              <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">{hit.icon}</span>
              <span className="min-w-0 flex-1 pt-px">
                <span className="block truncate">
                  <Mark text={hit.title} words={words} />
                </span>
                {hit.detail && (
                  <span className="block truncate text-xs text-muted-foreground">
                    <Mark text={hit.detail} words={words} />
                  </span>
                )}
                <span className="block truncate text-xs text-muted-foreground">{hit.where}</span>
              </span>
            </button>
          </div>
        );
      })}
      {hits.length === 0 && (
        <div className="px-3 py-6 text-center text-sm text-muted-foreground">{t('admin.searchEmpty', { query: query.trim() })}</div>
      )}
    </div>
  );

  const footer = (
    <div className="flex items-center gap-3 border-t-[0.5px] border-border px-3 py-1.5 text-2xs text-muted-foreground [&_kbd]:h-4 [&_kbd]:min-w-4 [&_kbd]:text-[10px]">
      <span className="flex items-center gap-1">
        <Kbd><ArrowUpIcon /></Kbd>
        <Kbd><ArrowDownIcon /></Kbd>
        {t('admin.searchKeys.move')}
      </span>
      <span className="flex items-center gap-1">
        <Kbd><CornerDownLeftIcon /></Kbd>
        {t('admin.searchKeys.open')}
      </span>
      <span className="flex items-center gap-1">
        <Kbd>Esc</Kbd>
        {t('admin.searchKeys.close')}
      </span>
    </div>
  );

  const panel = 'overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-floating';
  const typed = !!value.trim();

  // Narrow window: a button, opening the same search as a panel over the page.
  if (narrow) {
    return (
      <div ref={boxRef}>
        <Button
          size="icon"
          variant="ghost-muted"
          onClick={() => {
            setArmed(true);
            setOpen((o) => !o);
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
          title={t('admin.search')}
          aria-label={t('admin.search')}
          aria-expanded={open}
        >
          <SearchIcon />
        </Button>
        {open && (
          <div className={cn(panel, 'pop-in fixed inset-x-2 top-12 z-50')}>
            <label className="flex h-10 items-center gap-2.5 px-3 text-sm">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              {input}
              {value && (
                <button
                  type="button"
                  aria-label={t('palette.clear')}
                  onClick={() => {
                    setValue('');
                    inputRef.current?.focus();
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              )}
            </label>
            {typed && <div className="border-t-[0.5px] border-border">{results}</div>}
            {typed && hits.length > 0 && footer}
          </div>
        )}
      </div>
    );
  }

  return (
    <div ref={boxRef} className="group/search relative">
      <label className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-sm hover:bg-hover focus-within:bg-hover">
        <SearchIcon className="size-4 shrink-0 text-icon-muted" />
        {input}
        {value ? (
          <button
            type="button"
            aria-label={t('palette.clear')}
            onClick={() => {
              setValue('');
              inputRef.current?.focus();
            }}
            className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        ) : (
          keybinds.search && (
            <span className="opacity-0 transition-opacity group-hover/search:opacity-100">
              <KeybindingPill value={keybinds.search} />
            </span>
          )
        )}
      </label>
      {open && typed && (
        <div className={cn(panel, 'pop-in absolute top-8 left-0 z-50 w-[24rem]')}>
          {results}
          {hits.length > 0 && footer}
        </div>
      )}
    </div>
  );
}
