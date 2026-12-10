import {
  ActivityIcon,
  ArrowLeftIcon,
  BotIcon,
  BrainIcon,
  DatabaseIcon,
  FileTextIcon,
  FlaskConicalIcon,
  GlobeIcon,
  HardDriveIcon,
  Link2Icon,
  NetworkIcon,
  PlugIcon,
  PlugZapIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  TicketIcon,
  UsersIcon,
  WrenchIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { selectAdminPage, useUi, type AdminPage as AdminPageId, type AdminPanel } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import {
  AssistantsPanel,
  IntegrationsPanel,
  PanelTitleContext,
  SystemPanel,
  ToolsPanel,
  WebPanel,
} from '../SettingsDialog';
import { McpServersPanel } from '../settings/McpServersPanel';
import { SandboxesPanel } from '../settings/SandboxesPanel';
import { SkillsLibrary } from '../pages/CustomizeWorkspace';
import { Segmented } from '../ui/segmented';

/* The admin area: every instance-wide setting on full pages, with one
 * navigation on the left. While it is open the chat sidebar steps aside, so
 * there is never a second sidebar beside the first. Personal settings stay in
 * the settings dialog. */

const GROUPS: Array<{ id: string; pages: AdminPageId[] }> = [
  { id: 'ai', pages: ['models', 'ai', 'modeltest', 'monitoring'] },
  { id: 'tools', pages: ['tools', 'skills', 'web', 'integrations', 'mcpServers', 'sandboxes'] },
  { id: 'knowledge', pages: ['rag', 'memories'] },
  { id: 'access', pages: ['assistants', 'mcp'] },
  { id: 'operations', pages: ['users', 'tickets', 'system'] },
];

const ICONS: Record<AdminPageId, React.ReactNode> = {
  models: <ServerIcon />,
  ai: <BotIcon />,
  modeltest: <FlaskConicalIcon />,
  monitoring: <ActivityIcon />,
  tools: <WrenchIcon />,
  skills: <FileTextIcon />,
  web: <GlobeIcon />,
  integrations: <Link2Icon />,
  mcpServers: <PlugZapIcon />,
  sandboxes: <HardDriveIcon />,
  rag: <DatabaseIcon />,
  memories: <BrainIcon />,
  assistants: <PlugIcon />,
  mcp: <NetworkIcon />,
  users: <UsersIcon />,
  tickets: <TicketIcon />,
  system: <SettingsIcon />,
};

/** Left column of the admin area. Below `md` it keeps only its icons. */
export function AdminNav() {
  const { t } = useTranslation();
  const page = useUi(selectAdminPage);
  const openAdmin = useUi((s) => s.openAdmin);
  const setView = useUi((s) => s.setView);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const label = (p: AdminPageId) => t(`admin.nav.${p}`);
  const matches = (p: AdminPageId) =>
    !q || label(p).toLowerCase().includes(q) || t(`admin.desc.${p}`).toLowerCase().includes(q);
  const groups = GROUPS.map((g) => ({ ...g, pages: g.pages.filter(matches) })).filter((g) => g.pages.length > 0);

  // Same measures as the chat sidebar (w-64, 48 px header, 30 px rows, 18 px
  // icons), so switching between the two moves nothing. Below 860 px — where
  // the chat sidebar collapses — it keeps its icons only.
  const row = 'my-px flex h-[30px] w-full items-center gap-2.5 rounded-lg px-2 text-sm transition-colors [&_svg]:size-[18px] [&_svg]:shrink-0 max-[860px]:justify-center';
  return (
    <nav aria-label={t('admin.title')} className="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar text-strong max-[860px]:w-14">
      <div className="flex h-12 shrink-0 items-center px-3 max-[860px]:justify-center max-[860px]:px-2">
        <span className="truncate text-xl font-semibold tracking-tight text-primary max-[860px]:hidden">{t('admin.title')}</span>
        <ShieldIcon className="hidden size-5 text-primary max-[860px]:block" />
      </div>
      <div className="px-2">
        <label className="mb-1.5 flex h-[30px] w-full items-center gap-2.5 rounded-lg border border-input px-[calc(0.5rem-1px)] text-sm shadow-xs/5 transition-colors focus-within:border-ring dark:bg-input/20 max-[860px]:hidden">
          <span className="flex size-5 shrink-0 items-center justify-center">
            <SearchIcon className="size-[18px] opacity-80" />
          </span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('admin.search')}
            aria-label={t('admin.search')}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-foreground"
          />
        </label>
        <button type="button" onClick={() => setView('chat')} title={t('admin.back')} className={cn(row, 'bg-sidebar-active')}>
          <span className="flex size-5 shrink-0 items-center justify-center"><ArrowLeftIcon /></span>
          <span className="min-w-0 flex-1 truncate text-left max-[860px]:hidden">{t('admin.back')}</span>
        </button>
      </div>
      <div className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {groups.map((g) => (
          <div key={g.id} className="mt-3 first:mt-1">
            <div className="px-2 pb-1 text-xs font-medium text-muted-foreground max-[860px]:hidden">{t(`admin.groups.${g.id}`)}</div>
            <div className="mx-1 mb-1 hidden h-px bg-border max-[860px]:block" />
            {g.pages.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => openAdmin(p)}
                title={label(p)}
                aria-current={page === p ? 'page' : undefined}
                className={cn(row, page === p ? 'bg-sidebar-active' : 'hover:bg-sidebar-accent')}
              >
                <span className="flex size-5 shrink-0 items-center justify-center">{ICONS[p]}</span>
                <span className="min-w-0 flex-1 truncate text-left max-[860px]:hidden">{label(p)}</span>
              </button>
            ))}
          </div>
        ))}
        {groups.length === 0 && (
          <div className="px-2 py-8 text-center text-xs text-muted-foreground">{t('settings.noResults')}</div>
        )}
      </div>
    </nav>
  );
}

/** Tabs under a page title, for the parts of one page: the app's segmented
 *  control, scrolling sideways when the window is too narrow for all of it. */
export function AdminTabs<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  label: string;
}) {
  return (
    <div className="-mx-1 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
      <Segmented<T> label={label} value={value} onChange={onChange} options={options} />
    </div>
  );
}

/** The frame of every admin page: name, one line on what it is for, actions on
 *  the right, optional tabs, then the content as the page's only scroller.
 *  `bare` leaves the horizontal padding to the content (the settings panels
 *  bring their own, which their sticky save bar lines up with). */
export function AdminPage({
  title,
  description,
  actions,
  tabs,
  bare,
  onBack,
  backLabel,
  children,
}: {
  title: string;
  /** A level up inside the page (e.g. from one knowledge base to the list):
   *  an arrow left of the title. */
  onBack?: () => void;
  backLabel?: string;
  description?: string;
  actions?: React.ReactNode;
  tabs?: React.ReactNode;
  bare?: boolean;
  children: React.ReactNode;
}) {
  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="shrink-0">
        <div className="mx-auto w-full max-w-[1100px] px-4 pt-6 sm:px-10">
          <div className={cn('flex flex-wrap items-start justify-between gap-x-4 gap-y-2', tabs ? 'pb-4' : 'pb-2')}>
            <div className="min-w-0">
              <h1 className="flex min-w-0 items-center gap-1.5 text-xl leading-tight font-semibold tracking-tight text-strong">
                {onBack && (
                  <button
                    type="button"
                    onClick={onBack}
                    aria-label={backLabel}
                    title={backLabel}
                    className="-ml-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ArrowLeftIcon className="size-4" />
                  </button>
                )}
                <span className="truncate">{title}</span>
              </h1>
              {description && <p className="mt-1 text-[13px] text-muted-foreground">{description}</p>}
            </div>
            {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
          </div>
          {tabs}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className={cn('@container/settings mx-auto w-full max-w-[1100px] pt-4', bare ? '' : 'px-4 pb-10 sm:px-10')}>
          {children}
        </div>
      </div>
    </main>
  );
}

/** One of the former settings-dialog panels, as a page of the admin area. */
export function AdminPanelPage({ panel }: { panel: AdminPanel }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  if (panel === 'skills') {
    return (
      <AdminPage key={panel} title={t('admin.nav.skills')} description={t('admin.desc.skills')}>
        <SkillsLibrary />
      </AdminPage>
    );
  }
  return (
    <AdminPage key={panel} title={t(`admin.nav.${panel}`)} description={t(`admin.desc.${panel}`)} bare>
      {/* Sections named like the page leave their heading out. */}
      <PanelTitleContext.Provider value={t(`settings.nav.${panel}`)}>
        <div className="settings-panel-in">
          {panel === 'assistants' && <AssistantsPanel />}
          {panel === 'integrations' && <IntegrationsPanel onClose={() => undefined} />}
          {panel === 'web' && <WebPanel />}
          {panel === 'mcpServers' && <McpServersPanel />}
          {panel === 'tools' && <ToolsPanel />}
          {panel === 'sandboxes' && <SandboxesPanel />}
          {panel === 'system' && <SystemPanel />}
        </div>
      </PanelTitleContext.Provider>
    </AdminPage>
  );
}
