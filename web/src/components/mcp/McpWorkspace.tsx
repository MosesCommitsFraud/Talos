import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DatabaseIcon,
  GitBranchIcon,
  GlobeIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  MinusIcon,
  TableIcon,
  TerminalIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fetchApiTokens,
  fetchAppSettings,
  fetchRagBases,
  fetchSharedSkills,
  saveAppSettings,
  type AppSettings,
  type GitRepoConfig,
} from '@/api/client';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { useSidebarAway } from '@/lib/useNarrowWindow';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { Row } from '../SettingsDialog';
import { ApiTokensSection } from '../settings/ApiTokensSection';
import { GitSyncSection } from '../settings/GitSyncSection';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogSection } from '../ui/dialog';
import { Input, Switch, Textarea } from '../ui/misc';
import { Segmented } from '../ui/segmented';
import { Select } from '../ui/select';
import { toastSaved } from '../ui/toast';

/* The /mcp workspace: what this instance offers other AI programs over its own
 * MCP endpoint. It replaces the old single-column panel in the settings dialog,
 * which listed every switch of every family one after the other.
 *
 * The page follows the two keys a call has to pass: a family is offered here
 * (instance-wide), and the caller's token carries that family's scope. Each
 * family gets a space of its own with the same shape — offer it, choose what
 * it shows, pick its tools — and the overview shows all of them at a glance. */

type SectionId = 'overview' | 'access' | 'rag' | 'skills' | 'web' | 'sql' | 'sandbox' | 'git';
const SECTIONS: SectionId[] = ['overview', 'access', 'rag', 'skills', 'web', 'sql', 'sandbox', 'git'];
type Family = 'rag' | 'skills' | 'web' | 'sql' | 'sandbox' | 'git';

/** The tools each family can offer over /mcp. Mirrors RAG_TOOLS / WEB_TOOLS /
 *  SKILLS_TOOLS in src/mcp_settings.py — a name missing here is unreachable,
 *  and a name the backend doesn't know is ignored. */
const RAG_TOOLS = ['rag_query', 'rag_list_collections', 'rag_list_documents', 'rag_get_document'];
const WEB_TOOLS = ['web_search', 'web_fetch'];
const SKILLS_TOOLS = ['skills_list', 'skills_search', 'skills_get', 'skills_read_reference'];
/** Namespaces a caller could ask for by name. Mirrors SCOPE_IDS in src/rag_scopes.py. */
const RAG_SCOPES = ['sql'];

/** routes/api_token_routes.py TOKEN_PROFILES, read as families: which profile
 *  opens which part of this page. */
const PROFILES: Array<{ id: string; families: Family[] }> = [
  { id: 'mcp', families: ['rag', 'skills'] },
  { id: 'mcp_web', families: ['rag', 'skills', 'web'] },
  { id: 'mcp_sql', families: ['sql'] },
  { id: 'mcp_sandbox', families: ['sandbox'] },
  { id: 'mcp_update', families: ['git'] },
];
const PROFILE_FAMILIES: Family[] = ['rag', 'skills', 'web', 'sql', 'sandbox', 'git'];
/** The profile to name on a family's page: the narrowest one that opens it. */
const FAMILY_PROFILE: Record<Family, string> = {
  rag: 'mcp',
  skills: 'mcp',
  web: 'mcp_web',
  sql: 'mcp_sql',
  sandbox: 'mcp_sandbox',
  git: 'mcp_update',
};

const ICONS: Record<SectionId, ReactNode> = {
  overview: <LayoutGridIcon />,
  access: <KeyRoundIcon />,
  rag: <DatabaseIcon />,
  skills: <BookOpenIcon />,
  web: <GlobeIcon />,
  sql: <TableIcon />,
  sandbox: <TerminalIcon />,
  git: <GitBranchIcon />,
};

function sectionFromHash(): SectionId {
  if (typeof location === 'undefined') return 'overview';
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  return parts[0] === 'mcp' && SECTIONS.includes(parts[1] as SectionId) ? (parts[1] as SectionId) : 'overview';
}

/* ── Draft over the flat settings dict ── */

function useMcpDraft() {
  const { data } = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings });
  const [draft, setDraft] = useState<AppSettings>({});
  const queryClient = useQueryClient();
  const value = (key: string) => (key in draft ? draft[key] : data?.[key]);
  const setValue = (key: string, v: unknown) => setDraft((d) => ({ ...d, [key]: v }));
  const dirty = Object.keys(draft).some((k) => JSON.stringify(draft[k]) !== JSON.stringify(data?.[k]));
  const save = useMutation({
    mutationFn: () => saveAppSettings(draft),
    onSuccess: () => {
      toastSaved();
      setDraft({});
      void queryClient.invalidateQueries({ queryKey: ['app-settings'] });
    },
  });
  const list = (key: string): string[] => {
    const v = value(key);
    return Array.isArray(v) ? (v as string[]) : [];
  };
  /** An unset tool list means every tool, as src/mcp_settings.py reads it. */
  const tools = (key: string, all: string[]): string[] => {
    const v = value(key);
    return Array.isArray(v) ? (v as string[]) : all;
  };
  return {
    ready: !!data,
    value,
    setValue,
    list,
    tools,
    bool: (key: string) => !!value(key),
    dirty,
    save,
    discard: () => {
      setDraft({});
      save.reset();
    },
  };
}
type Draft = ReturnType<typeof useMcpDraft>;

/* ── Workspace shell ── */

export function McpWorkspace() {
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <McpPage />;
}

function McpPage() {
  const { t } = useTranslation();
  const setView = useUi((s) => s.setView);
  const sidebarAway = useSidebarAway();
  const s = useMcpDraft();
  const [section, setSectionState] = useState<SectionId>(sectionFromHash);

  const setSection = (next: SectionId) => {
    setSectionState(next);
    if (typeof history !== 'undefined') history.replaceState(null, '', next === 'overview' ? '#/mcp' : `#/mcp/${next}`);
  };

  // Back/forward inside the workspace. One draft spans every section, so moving
  // between them never loses an edit and needs no guard.
  useEffect(() => {
    const onHash = () => setSectionState(sectionFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Leaving the workspace with unsaved changes asks first, as the RAG settings do.
  const setLeaveGuard = useUi((st) => st.setLeaveGuard);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  useEffect(() => {
    if (!s.dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    setLeaveGuard((proceed) => setPendingLeave(() => proceed));
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      setLeaveGuard(null);
    };
  }, [s.dirty, setLeaveGuard]);

  const status = useFamilyStatus(s);

  const navItem = (id: SectionId) => {
    const st = id in status ? status[id as Family] : undefined;
    return (
      <button
        key={id}
        type="button"
        onClick={() => setSection(id)}
        aria-current={section === id ? 'page' : undefined}
        className={cn(
          'flex h-8 w-full shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-sm whitespace-nowrap transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
          section === id
            ? 'bg-accent font-medium text-foreground'
            : 'text-foreground/80 hover:bg-accent/60 hover:text-foreground [&_svg]:text-muted-foreground',
          'max-md:w-auto',
        )}
      >
        {ICONS[id]}
        <span className="min-w-0 flex-1 truncate">{t(`mcpServer.nav.${id}`)}</span>
        {st && (
          <span
            title={t(st.on ? 'mcpServer.on' : 'mcpServer.off')}
            className={cn('size-1.5 shrink-0 rounded-full max-md:hidden', st.on ? 'bg-success' : 'bg-muted-foreground/40')}
          />
        )}
      </button>
    );
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="shrink-0">
        <div className={cn('mx-auto flex w-full max-w-[1100px] flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-3', sidebarAway ? 'pt-12' : 'pt-4')}>
          <button
            type="button"
            onClick={() => setView('chat')}
            aria-label={t('mcpServer.backToChat')}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftIcon className="size-4" />
          </button>
          <h1 className="min-w-0 truncate text-xl font-semibold tracking-tight">{t('mcpServer.title')}</h1>
          <div className="ml-auto flex items-center gap-2">
            {s.save.isError && (
              <span className="max-w-72 truncate text-xs text-destructive-foreground">{(s.save.error as Error).message}</span>
            )}
            {s.dirty && (
              <>
                <span className="text-xs text-muted-foreground max-sm:hidden">{t('mcpServer.unsaved')}</span>
                <Button size="sm" variant="ghost" disabled={s.save.isPending} onClick={s.discard}>
                  {t('mcpServer.discard')}
                </Button>
                <Button size="sm" disabled={s.save.isPending} onClick={() => s.save.mutate()}>
                  {s.save.isPending ? t('common.saving') : t('common.save')}
                </Button>
              </>
            )}
          </div>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-[1100px] gap-8 px-5 pt-2 pb-10 max-md:flex-col max-md:gap-4">
          <nav
            aria-label={t('mcpServer.title')}
            className="flex w-52 shrink-0 flex-col gap-0.5 self-start md:sticky md:top-2 max-md:w-full max-md:flex-row max-md:overflow-x-auto"
          >
            {navItem('overview')}
            {navItem('access')}
            <div className="px-2.5 pt-4 pb-1 text-xs text-muted-foreground max-md:hidden">{t('mcpServer.navGroup')}</div>
            {navItem('rag')}
            {navItem('skills')}
            {navItem('web')}
            {navItem('sql')}
            {navItem('sandbox')}
            {navItem('git')}
          </nav>

          <div className="@container/settings min-w-0 flex-1">
            {!s.ready ? (
              <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
            ) : (
              <>
                {section === 'overview' && <Overview s={s} status={status} onOpen={setSection} />}
                {section === 'access' && <AccessSection s={s} />}
                {section === 'rag' && <RagSection s={s} />}
                {section === 'skills' && <SkillsSection s={s} />}
                {section === 'web' && <WebSection s={s} />}
                {section === 'sql' && <SqlSection s={s} />}
                {section === 'sandbox' && <SandboxSection s={s} />}
                {section === 'git' && <GitSection s={s} />}
              </>
            )}
          </div>
        </div>
      </div>

      <Dialog open={!!pendingLeave} onOpenChange={(open) => { if (!open && !s.save.isPending) setPendingLeave(null); }}>
        <DialogContent className="w-[min(440px,92vw)]" title={t('settings.rag.leaveTitle')} description={t('settings.rag.leaveText')}>
          <DialogSection className="flex flex-col gap-3">
            {s.save.isError && (
              <p role="alert" className="text-xs text-destructive-foreground">{(s.save.error as Error).message}</p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={s.save.isPending} onClick={() => setPendingLeave(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={s.save.isPending}
                onClick={() => {
                  s.discard();
                  pendingLeave?.();
                  setPendingLeave(null);
                }}
              >
                {t('settings.rag.leaveDiscard')}
              </Button>
              <Button
                size="sm"
                disabled={s.save.isPending}
                onClick={() => s.save.mutate(undefined, { onSuccess: () => { pendingLeave?.(); setPendingLeave(null); } })}
              >
                {s.save.isPending ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </DialogSection>
        </DialogContent>
      </Dialog>
    </main>
  );
}

/* ── Status of every family, for the overview and the nav dots ── */

interface FamilyStatus {
  on: boolean;
  /** Tools switched on / offered by the family; absent where there is one tool. */
  tools?: [number, number];
  /** One line on what the family hands out. */
  detail: string;
}

function useFamilyStatus(s: Draft): Record<Family, FamilyStatus> {
  const { t } = useTranslation();
  const count = (all: string[], key: string): [number, number] => [s.tools(key, all).filter((n) => all.includes(n)).length, all.length];
  const gitRepos = s.list('rag_git_repos').length;
  return {
    rag: {
      on: s.bool('mcp_rag_enabled'),
      tools: count(RAG_TOOLS, 'mcp_rag_tools'),
      detail: s.bool('mcp_rag_inherit')
        ? t('mcpServer.status.allBases')
        : t('mcpServer.status.someBases', { count: s.list('mcp_rag_allowed').length }),
    },
    skills: {
      on: s.bool('mcp_skills_enabled'),
      tools: count(SKILLS_TOOLS, 'mcp_skills_tools'),
      detail: s.bool('mcp_skills_inherit')
        ? t('mcpServer.status.allSkills')
        : t('mcpServer.status.someSkills', { count: s.list('mcp_skills_allowed').length }),
    },
    web: {
      on: s.bool('mcp_web_enabled'),
      tools: count(WEB_TOOLS, 'mcp_web_tools'),
      detail: t(s.bool('mcp_web_inherit') ? 'mcpServer.status.webInherit' : 'mcpServer.status.webOwn'),
    },
    sql: { on: s.bool('mcp_sql_enabled'), detail: t('mcpServer.status.sql') },
    sandbox: { on: s.bool('mcp_sandbox_enabled'), detail: t('mcpServer.status.sandbox') },
    git: {
      on: gitRepos > 0,
      detail: gitRepos > 0 ? t('mcpServer.status.repos', { count: gitRepos }) : t('mcpServer.status.noRepos'),
    },
  };
}

/* ── Building blocks ── */

/** A family's head: what it does for an external client, its master switch,
 *  and which token profile a client needs for it. */
function FamilyHead({
  family,
  lead,
  on,
  onChange,
  switchLabel,
}: {
  family: Family;
  lead: string;
  on: boolean;
  onChange?: (v: boolean) => void;
  switchLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="mb-8">
      <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-foreground [&_svg]:size-5 [&_svg]:text-muted-foreground">
        {ICONS[family]}
        {t(`mcpServer.nav.${family}`)}
      </h2>
      <p className="mt-1 max-w-[68ch] text-sm leading-relaxed text-muted-foreground">{lead}</p>
      {onChange && (
        <div
          className={cn(
            'mt-4 flex flex-col gap-3 rounded-xl border px-4 py-3 @lg/settings:flex-row @lg/settings:items-center @lg/settings:justify-between',
            on ? 'border-success/40 bg-success/5' : 'border-border bg-muted/30',
          )}
        >
          <label className="flex cursor-pointer items-center gap-3">
            <Switch checked={on} onCheckedChange={onChange} aria-label={switchLabel} />
            <span>
              <span className="block text-sm font-medium text-foreground">{switchLabel}</span>
              <span className="block text-[13px] leading-snug text-muted-foreground">
                {t(on ? 'mcpServer.family.onNote' : 'mcpServer.family.offNote')}
              </span>
            </span>
          </label>
          <ProfileBadge profile={FAMILY_PROFILE[family]} />
        </div>
      )}
    </div>
  );
}

function ProfileBadge({ profile }: { profile: string }) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs text-muted-foreground">
      <KeyRoundIcon className="size-3" />
      {t('mcpServer.family.needsProfile')}
      <span className="font-medium text-foreground">{t(`settings.mcp.tokens.profile.${profile}`)}</span>
    </span>
  );
}

/** A titled, framed group of rows inside a family's space. */
function Block({ title, hint, action, children }: { title: string; hint?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-8">
      <header className="flex flex-wrap items-end justify-between gap-x-3 gap-y-1 pb-2">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">{title}</h3>
          {hint && <p className="mt-0.5 max-w-[68ch] text-[13px] leading-snug text-muted-foreground">{hint}</p>}
        </div>
        {action}
      </header>
      <div className="rounded-xl border px-4">{children}</div>
    </section>
  );
}

/** Switches over one family's tools, with a readable name over the code name. */
function ToolList({ s, k, tools }: { s: Draft; k: string; tools: string[] }) {
  const { t } = useTranslation();
  const on = s.tools(k, tools);
  return (
    <>
      {tools.map((name) => (
        <Row
          key={name}
          label={
            <span className="flex flex-wrap items-baseline gap-x-2">
              {t(`mcpServer.toolNames.${name}`)}
              <code className="font-mono text-[11px] text-muted-foreground">{name}</code>
            </span>
          }
          hint={t(`settings.mcp.toolHints.${name}`)}
        >
          <Switch
            checked={on.includes(name)}
            onCheckedChange={(v) => s.setValue(k, v ? [...on, name] : on.filter((n) => n !== name))}
          />
        </Row>
      ))}
    </>
  );
}

/** "Everything, as in the browser" or "only these": the choice the old page
 *  hid behind an inherit switch. */
function ScopeChoice({
  value,
  onChange,
  allLabel,
  someLabel,
  hint,
}: {
  value: 'all' | 'some';
  onChange: (v: 'all' | 'some') => void;
  allLabel: string;
  someLabel: string;
  hint: string;
}) {
  return (
    <div className="py-3">
      <Segmented
        value={value}
        onChange={onChange}
        options={[
          { value: 'all', label: allLabel },
          { value: 'some', label: someLabel },
        ]}
      />
      <p className="mt-2 text-[13px] leading-snug text-muted-foreground">{hint}</p>
    </div>
  );
}

function NumberRow({ s, k, label, hint, width = 'w-24' }: { s: Draft; k: string; label: string; hint?: string; width?: string }) {
  return (
    <Row label={label} hint={hint}>
      <Input type="number" className={width} value={String(s.value(k) ?? '')} onChange={(e) => s.setValue(k, Number(e.target.value))} />
    </Row>
  );
}

function CopyField({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const [done, setDone] = useState(false);
  return (
    <div className="flex min-w-0 items-start gap-2">
      <pre className="min-w-0 flex-1 overflow-x-auto rounded-lg border bg-muted/40 px-3 py-2 font-mono text-[12.5px] leading-relaxed whitespace-pre">{value}</pre>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={label}
        title={label}
        onClick={() => void copyTextToClipboard(value).then((ok) => { if (ok) { setDone(true); setTimeout(() => setDone(false), 1500); } })}
      >
        {done ? <CheckIcon /> : <CopyIcon />}
      </Button>
      <span className="sr-only" aria-live="polite">{done ? t('mcpServer.copied') : ''}</span>
    </div>
  );
}

/* ── Overview ── */

function Overview({ s, status, onOpen }: { s: Draft; status: Record<Family, FamilyStatus>; onOpen: (id: SectionId) => void }) {
  const { t } = useTranslation();
  const { data: tokens } = useQuery({ queryKey: ['api-tokens'], queryFn: fetchApiTokens });
  const url = `${window.location.origin}/mcp`;
  const rate = Number(s.value('mcp_rate_limit_per_minute') ?? 0);
  const families: Family[] = ['rag', 'skills', 'web', 'sql', 'sandbox', 'git'];

  return (
    <div>
      <p className="max-w-[70ch] text-sm leading-relaxed text-muted-foreground">{t('mcpServer.overview.intro')}</p>

      <ol className="mt-6 grid gap-3 @2xl/settings:grid-cols-3">
        {(['offer', 'token', 'connect'] as const).map((step, i) => (
          <li key={step} className="rounded-xl border px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <span className="flex size-5 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">{i + 1}</span>
              {t(`mcpServer.overview.steps.${step}.title`)}
            </div>
            <p className="mt-1 text-[13px] leading-snug text-muted-foreground">{t(`mcpServer.overview.steps.${step}.text`)}</p>
          </li>
        ))}
      </ol>
      <p className="mt-3 max-w-[70ch] text-[13px] leading-snug text-muted-foreground">{t('mcpServer.overview.rule')}</p>

      <h3 className="mt-8 pb-2 text-[15px] font-semibold tracking-[-0.01em] text-foreground">{t('mcpServer.overview.familiesTitle')}</h3>
      <div className="grid gap-3 @xl/settings:grid-cols-2 @4xl/settings:grid-cols-3">
        {families.map((f) => {
          const st = status[f];
          return (
            <button
              key={f}
              type="button"
              onClick={() => onOpen(f)}
              className="group flex flex-col gap-2 rounded-xl border px-4 py-3 text-left transition-colors hover:border-foreground/20 hover:bg-accent/40"
            >
              <div className="flex w-full items-center gap-2 text-sm font-medium text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground">
                {ICONS[f]}
                <span className="min-w-0 flex-1 truncate">{t(`mcpServer.nav.${f}`)}</span>
                <span
                  className={cn(
                    'rounded-full px-2 py-px text-[11px] font-medium',
                    st.on ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground',
                  )}
                >
                  {t(f === 'git' ? (st.on ? 'mcpServer.status.configured' : 'mcpServer.status.notConfigured') : st.on ? 'mcpServer.on' : 'mcpServer.off')}
                </span>
              </div>
              <div className={cn('text-[13px] leading-snug text-muted-foreground', !st.on && f !== 'git' && 'opacity-60')}>
                {st.detail}
                {st.tools && <> · {t('mcpServer.status.tools', { on: st.tools[0], total: st.tools[1] })}</>}
              </div>
              <div className="mt-auto flex w-full items-center justify-between pt-1 text-xs text-muted-foreground">
                <span className="truncate">{t(`settings.mcp.tokens.profile.${FAMILY_PROFILE[f]}`)}</span>
                <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5" />
              </div>
            </button>
          );
        })}
      </div>

      <h3 className="mt-8 pb-2 text-[15px] font-semibold tracking-[-0.01em] text-foreground">{t('mcpServer.overview.connectTitle')}</h3>
      <div className="space-y-3 rounded-xl border px-4 py-4">
        <div>
          <div className="mb-1 text-[13px] text-muted-foreground">{t('mcpServer.overview.endpoint')}</div>
          <CopyField value={url} label={t('mcpServer.copy')} />
        </div>
        <div>
          <div className="mb-1 text-[13px] text-muted-foreground">{t('mcpServer.overview.header')}</div>
          <CopyField value="Authorization: Bearer <TOKEN>" label={t('mcpServer.copy')} />
        </div>
        <div>
          <div className="mb-1 text-[13px] text-muted-foreground">{t('mcpServer.overview.claudeCode')}</div>
          <CopyField
            value={`claude mcp add --transport http talos ${url} \\\n  --header "Authorization: Bearer <TOKEN>"`}
            label={t('mcpServer.copy')}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[13px] text-muted-foreground">
          <span>
            {t('mcpServer.overview.tokens', { count: tokens?.length ?? 0 })}
            {' · '}
            {rate > 0 ? t('mcpServer.overview.rate', { n: rate }) : t('mcpServer.overview.rateNone')}
          </span>
          <Button size="sm" variant="outline" onClick={() => onOpen('access')}>
            <KeyRoundIcon className="size-3.5" />
            {t('mcpServer.overview.manageTokens')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/* ── Access: tokens, what each profile opens, limits ── */

function AccessSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <div>
      <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-foreground [&_svg]:size-5 [&_svg]:text-muted-foreground">
        {ICONS.access}
        {t('mcpServer.nav.access')}
      </h2>
      <p className="mt-1 mb-8 max-w-[68ch] text-sm leading-relaxed text-muted-foreground">{t('mcpServer.access.lead')}</p>

      <div className="mb-8">
        <ApiTokensSection />
      </div>

      <section className="mb-8">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">{t('mcpServer.access.profilesTitle')}</h3>
        <p className="mt-0.5 mb-2 max-w-[68ch] text-[13px] leading-snug text-muted-foreground">{t('mcpServer.access.profilesHint')}</p>
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b text-muted-foreground">
                <th className="px-3 py-2 text-left font-medium">{t('mcpServer.access.profile')}</th>
                {PROFILE_FAMILIES.map((f) => (
                  <th key={f} className="px-2 py-2 text-center font-medium whitespace-nowrap">{t(`mcpServer.nav.${f}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PROFILES.map((p) => (
                <tr key={p.id} className="border-b last:border-b-0">
                  <td className="px-3 py-2 text-foreground">{t(`settings.mcp.tokens.profile.${p.id}`)}</td>
                  {PROFILE_FAMILIES.map((f) => (
                    <td key={f} className="px-2 py-2 text-center">
                      {p.families.includes(f) ? (
                        <CheckIcon className="mx-auto size-4 text-success" aria-label={t('mcpServer.yes')} />
                      ) : (
                        <MinusIcon className="mx-auto size-3.5 text-muted-foreground/40" aria-label={t('mcpServer.no')} />
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <Block title={t('mcpServer.access.limits')}>
        <NumberRow s={s} k="mcp_rate_limit_per_minute" label={t('settings.mcp.rateLimit')} hint={t('settings.mcp.rateLimitHint')} />
      </Block>
    </div>
  );
}

/* ── Knowledge bases ── */

function RagSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const { data: baseData } = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases });
  const on = s.bool('mcp_rag_enabled');
  const all = s.bool('mcp_rag_inherit');
  // Mini RAGs aren't reachable over MCP as bases; the special indexes below open them.
  const bases = (baseData?.bases ?? []).filter((b) => b.kind !== 'mini');
  const allowed = s.list('mcp_rag_allowed');
  const scopes = s.list('mcp_rag_allowed_scopes');

  return (
    <div>
      <FamilyHead
        family="rag"
        lead={t('mcpServer.rag.lead')}
        on={on}
        onChange={(v) => s.setValue('mcp_rag_enabled', v)}
        switchLabel={t('settings.mcp.ragEnabled')}
      />
      {on && (
        <>
          <Block
            title={t('mcpServer.family.content')}
            action={!all && bases.length > 0 ? (
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_rag_allowed', bases.map((b) => b.id))}>{t('mcpServer.selectAll')}</Button>
                <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_rag_allowed', [])}>{t('mcpServer.selectNone')}</Button>
              </div>
            ) : undefined}
          >
            <ScopeChoice
              value={all ? 'all' : 'some'}
              onChange={(v) => s.setValue('mcp_rag_inherit', v === 'all')}
              allLabel={t('mcpServer.rag.all')}
              someLabel={t('mcpServer.rag.some')}
              hint={t(all ? 'mcpServer.rag.allHint' : 'mcpServer.rag.someHint')}
            />
            {!all && (
              bases.length === 0 ? (
                <Row label={t('settings.mcp.ragEmpty')} />
              ) : (
                bases.map((b) => (
                  <Row key={b.id} label={b.name || b.id} hint={b.description || undefined}>
                    <Switch
                      checked={allowed.includes(b.id)}
                      onCheckedChange={(v) => s.setValue('mcp_rag_allowed', v ? [...allowed, b.id] : allowed.filter((x) => x !== b.id))}
                    />
                  </Row>
                ))
              )
            )}
          </Block>

          <Block title={t('mcpServer.family.tools')} hint={t('mcpServer.family.toolsHint')}>
            <ToolList s={s} k="mcp_rag_tools" tools={RAG_TOOLS} />
          </Block>

          <Block title={t('mcpServer.rag.special')} hint={t('settings.mcp.ragScopesHint')}>
            {RAG_SCOPES.map((id) => (
              <Row key={id} label={t(`settings.mcp.ragScopes.${id}`)}>
                <Switch
                  checked={scopes.includes(id)}
                  onCheckedChange={(v) => s.setValue('mcp_rag_allowed_scopes', v ? [...scopes, id] : scopes.filter((x) => x !== id))}
                />
              </Row>
            ))}
          </Block>

          <Block title={t('mcpServer.family.limits')}>
            <NumberRow s={s} k="mcp_rag_max_results" label={t('settings.mcp.ragMaxResults')} hint={t('settings.mcp.ragMaxResultsHint')} />
          </Block>
        </>
      )}
    </div>
  );
}

/* ── Skills ── */

function SkillsSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  // Same query key as the Skills panel, so the library comes from the cache.
  const { data: skillData } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  const on = s.bool('mcp_skills_enabled');
  const all = s.bool('mcp_skills_inherit');
  // Only skills switched on for the agent: a disabled one never reaches any caller.
  const library = (skillData?.skills ?? []).filter((sk) => sk.enabled);
  const allowed = s.list('mcp_skills_allowed');
  const isAllowed = (name: string) => allowed.some((n) => n.toLowerCase() === name.toLowerCase());

  return (
    <div>
      <FamilyHead
        family="skills"
        lead={t('mcpServer.skills.lead')}
        on={on}
        onChange={(v) => s.setValue('mcp_skills_enabled', v)}
        switchLabel={t('settings.mcp.skillsEnabled')}
      />
      {on && (
        <>
          <Block
            title={t('mcpServer.family.content')}
            action={!all && library.length > 0 ? (
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_skills_allowed', library.map((sk) => sk.name))}>{t('mcpServer.selectAll')}</Button>
                <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_skills_allowed', [])}>{t('mcpServer.selectNone')}</Button>
              </div>
            ) : undefined}
          >
            <ScopeChoice
              value={all ? 'all' : 'some'}
              onChange={(v) => s.setValue('mcp_skills_inherit', v === 'all')}
              allLabel={t('mcpServer.skills.all')}
              someLabel={t('mcpServer.skills.some')}
              hint={t(all ? 'mcpServer.skills.allHint' : 'mcpServer.skills.someHint')}
            />
            {!all && (
              library.length === 0 ? (
                <Row label={t('settings.mcp.skillsEmpty')} />
              ) : (
                library.map((sk) => (
                  <Row key={sk.name} label={sk.name} hint={sk.description}>
                    <Switch
                      checked={isAllowed(sk.name)}
                      onCheckedChange={(v) =>
                        s.setValue('mcp_skills_allowed', v ? [...allowed, sk.name] : allowed.filter((n) => n.toLowerCase() !== sk.name.toLowerCase()))
                      }
                    />
                  </Row>
                ))
              )
            )}
          </Block>

          <Block title={t('mcpServer.family.tools')} hint={t('mcpServer.family.toolsHint')}>
            <ToolList s={s} k="mcp_skills_tools" tools={SKILLS_TOOLS} />
          </Block>

          <Block title={t('mcpServer.skills.presentation')}>
            <Row label={t('settings.mcp.perSkillTools')} hint={t('settings.mcp.perSkillToolsHint')}>
              <Switch checked={s.bool('mcp_skills_per_skill_tools')} onCheckedChange={(v) => s.setValue('mcp_skills_per_skill_tools', v)} />
            </Row>
          </Block>
        </>
      )}
    </div>
  );
}

/* ── Web search ── */

function WebSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const on = s.bool('mcp_web_enabled');
  const inherit = s.bool('mcp_web_inherit');
  const asText = (k: string) => s.list(k).join('\n');
  const setFromText = (k: string, text: string) => s.setValue(k, text.split('\n').map((l) => l.trim()).filter(Boolean));

  return (
    <div>
      <FamilyHead
        family="web"
        lead={t('mcpServer.web.lead')}
        on={on}
        onChange={(v) => s.setValue('mcp_web_enabled', v)}
        switchLabel={t('settings.mcp.webEnabled')}
      />
      {on && (
        <>
          <Block title={t('mcpServer.web.rules')}>
            <ScopeChoice
              value={inherit ? 'all' : 'some'}
              onChange={(v) => s.setValue('mcp_web_inherit', v === 'all')}
              allLabel={t('mcpServer.web.inherit')}
              someLabel={t('mcpServer.web.own')}
              hint={t(inherit ? 'mcpServer.web.inheritHint' : 'mcpServer.web.ownHint')}
            />
            <Row label={t('settings.mcp.safesearch')} hint={t('settings.mcp.safesearchHint')}>
              <Select
                className="w-40"
                value={String(s.value('mcp_web_safesearch') ?? 0)}
                onChange={(v) => s.setValue('mcp_web_safesearch', Number(v))}
                options={[
                  { value: '0', label: t('settings.mcp.safesearchOff') },
                  { value: '1', label: t('settings.mcp.safesearchModerate') },
                  { value: '2', label: t('settings.mcp.safesearchStrict') },
                ]}
              />
            </Row>
          </Block>

          {!inherit && (
            <>
              <Block title={t('mcpServer.web.search')}>
                <Row label={t('settings.mcp.searxng')} hint={t('settings.mcp.searxngHint')}>
                  <Input className="w-72" placeholder="http://searxng:8080" value={String(s.value('mcp_web_searxng_url') ?? '')} onChange={(e) => s.setValue('mcp_web_searxng_url', e.target.value)} />
                </Row>
                <NumberRow s={s} k="mcp_web_max_results" label={t('settings.mcp.maxResults')} hint={t('settings.mcp.maxResultsHint')} />
                <NumberRow s={s} k="mcp_web_max_fetch_chars" label={t('settings.mcp.maxChars')} hint={t('settings.mcp.maxCharsHint')} width="w-28" />
              </Block>

              <section className="mb-8">
                <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">{t('mcpServer.web.domains')}</h3>
                <div className="mt-2 grid gap-4 @2xl/settings:grid-cols-2">
                  <label className="block">
                    <span className="text-sm text-foreground">{t('settings.mcp.allowlist')}</span>
                    <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground">{t('settings.mcp.allowlistHint')}</span>
                    <Textarea
                      className="mt-2 min-h-[130px] font-mono text-[13px]"
                      placeholder={'wikipedia.org\ndocs.python.org'}
                      value={asText('mcp_web_domain_allowlist')}
                      onChange={(e) => setFromText('mcp_web_domain_allowlist', e.target.value)}
                    />
                  </label>
                  <label className="block">
                    <span className="text-sm text-foreground">{t('settings.mcp.blocklist')}</span>
                    <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground">{t('settings.mcp.blocklistHint')}</span>
                    <Textarea
                      className="mt-2 min-h-[130px] font-mono text-[13px]"
                      placeholder={'facebook.com\npastebin.com'}
                      value={asText('mcp_web_domain_blocklist')}
                      onChange={(e) => setFromText('mcp_web_domain_blocklist', e.target.value)}
                    />
                  </label>
                </div>
              </section>
            </>
          )}

          <Block title={t('mcpServer.family.tools')} hint={t('mcpServer.family.toolsHint')}>
            <ToolList s={s} k="mcp_web_tools" tools={WEB_TOOLS} />
          </Block>
        </>
      )}
    </div>
  );
}

/* ── SQL Server ── */

function SqlSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const on = s.bool('mcp_sql_enabled');
  return (
    <div>
      <FamilyHead
        family="sql"
        lead={t('settings.mcp.sqlDescription')}
        on={on}
        onChange={(v) => s.setValue('mcp_sql_enabled', v)}
        switchLabel={t('settings.mcp.sqlEnabled')}
      />
      {on && (
        <>
          <Block title={t('mcpServer.sql.connection')}>
            <p className="py-3 text-[13px] leading-snug text-muted-foreground">{t('settings.mcp.sqlConnectionHint')}</p>
          </Block>
          <Block title={t('mcpServer.sql.network')}>
            <Row label={t('settings.mcp.sqlDnsSearch')} hint={t('settings.mcp.sqlDnsSearchHint')}>
              <Input className="w-72" placeholder="corp.example" value={String(s.value('mcp_sql_dns_search') ?? '')} onChange={(e) => s.setValue('mcp_sql_dns_search', e.target.value)} />
            </Row>
          </Block>
        </>
      )}
    </div>
  );
}

/* ── Sandbox ── */

function SandboxSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const on = s.bool('mcp_sandbox_enabled');
  return (
    <div>
      <FamilyHead
        family="sandbox"
        lead={t('mcpServer.sandbox.lead')}
        on={on}
        onChange={(v) => s.setValue('mcp_sandbox_enabled', v)}
        switchLabel={t('settings.mcp.sandboxEnabled')}
      />
      {on && (
        <Block title={t('mcpServer.sandbox.howTitle')}>
          <ul className="list-disc space-y-1.5 py-3 pl-5 text-[13px] leading-snug text-muted-foreground">
            <li>{t('mcpServer.sandbox.how1')}</li>
            <li>{t('mcpServer.sandbox.how2')}</li>
            <li>{t('mcpServer.sandbox.how3')}</li>
          </ul>
        </Block>
      )}
    </div>
  );
}

/* ── Git sync (update_rag) ── */

function GitSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const { data: baseData } = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases });
  return (
    <div>
      <FamilyHead family="git" lead={t('mcpServer.git.lead')} on />
      <div className="-mt-4 mb-6">
        <ProfileBadge profile={FAMILY_PROFILE.git} />
      </div>
      <GitSyncSection
        repos={Array.isArray(s.value('rag_git_repos')) ? (s.value('rag_git_repos') as GitRepoConfig[]) : []}
        bases={baseData?.bases ?? []}
        dirty={s.dirty}
        onChange={(repos) => s.setValue('rag_git_repos', repos)}
      >
        <Row label={t('settings.mcp.git.openOnLan')} hint={t('mcpServer.git.openOnLanHint')}>
          <Switch checked={s.bool('mcp_update_rag_open')} onCheckedChange={(v) => s.setValue('mcp_update_rag_open', v)} />
        </Row>
      </GitSyncSection>
    </div>
  );
}
