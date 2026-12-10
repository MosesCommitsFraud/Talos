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
  ServerIcon,
  SettingsIcon,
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
  SharedSkillsPanel,
  SystemPanel,
  ToolsPanel,
  WebPanel,
} from '../SettingsDialog';
import { McpServersPanel } from '../settings/McpServersPanel';
import { SandboxesPanel } from '../settings/SandboxesPanel';
import { SearchInput } from '../ui/search';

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

  return (
    <nav aria-label={t('admin.title')} className="flex w-14 shrink-0 flex-col border-r border-border bg-sidebar md:w-60">
      <div className="flex flex-col gap-2 p-2 md:p-3">
        <button
          type="button"
          onClick={() => setView('chat')}
          title={t('admin.back')}
          className="flex h-8 items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground max-md:justify-center max-md:px-0"
        >
          <ArrowLeftIcon className="size-4 shrink-0" />
          <span className="truncate max-md:hidden">{t('admin.back')}</span>
        </button>
        <div className="px-2.5 pt-1 text-[15px] font-semibold tracking-tight text-strong max-md:hidden">{t('admin.title')}</div>
        <div className="max-md:hidden">
          <SearchInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('admin.search')}
            aria-label={t('admin.search')}
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 md:px-3">
        {groups.map((g) => (
          <div key={g.id} className="pb-2">
            <div className="px-2.5 pt-2 pb-1 text-xs text-muted-foreground max-md:hidden">{t(`admin.groups.${g.id}`)}</div>
            <div className="mx-2 my-2 h-px bg-border md:hidden" />
            {g.pages.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => openAdmin(p)}
                title={label(p)}
                aria-current={page === p ? 'page' : undefined}
                className={cn(
                  'flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm whitespace-nowrap transition-colors [&_svg]:size-4 [&_svg]:shrink-0 max-md:justify-center max-md:px-0',
                  page === p
                    ? 'bg-sidebar-accent font-medium text-foreground'
                    : 'text-foreground/80 hover:bg-sidebar-accent/60 hover:text-foreground [&_svg]:text-muted-foreground',
                )}
              >
                {ICONS[p]}
                <span className="min-w-0 truncate max-md:hidden">{label(p)}</span>
              </button>
            ))}
          </div>
        ))}
        {groups.length === 0 && (
          <div className="px-2.5 py-8 text-center text-xs text-muted-foreground">{t('settings.noResults')}</div>
        )}
      </div>
    </nav>
  );
}

/** Tabs under a page title, for the parts of one page. */
export function AdminTabs<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string; dot?: 'on' | 'off' }>;
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="-mb-px flex gap-1 overflow-x-auto [scrollbar-width:none]">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-sm whitespace-nowrap transition-colors',
            value === o.value
              ? 'border-foreground font-medium text-foreground'
              : 'border-transparent text-muted-foreground hover:text-foreground',
          )}
        >
          {o.label}
          {o.dot && <span className={cn('size-1.5 rounded-full', o.dot === 'on' ? 'bg-success' : 'bg-muted-foreground/40')} />}
        </button>
      ))}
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
  children,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  tabs?: React.ReactNode;
  bare?: boolean;
  children: React.ReactNode;
}) {
  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className={cn('shrink-0', tabs && 'border-b border-border')}>
        <div className="mx-auto w-full max-w-[1100px] px-6 pt-6 sm:px-10">
          <div className={cn('flex flex-wrap items-start justify-between gap-x-4 gap-y-2', tabs ? 'pb-4' : 'pb-2')}>
            <div className="min-w-0">
              <h1 className="text-xl leading-tight font-semibold tracking-tight text-strong">{title}</h1>
              {description && <p className="mt-1 text-[13px] text-muted-foreground">{description}</p>}
            </div>
            {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
          </div>
          {tabs}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className={cn('@container/settings mx-auto w-full max-w-[1100px] pt-6', bare ? '' : 'px-6 pb-10 sm:px-10')}>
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
          {panel === 'skills' && <SharedSkillsPanel />}
          {panel === 'sandboxes' && <SandboxesPanel />}
          {panel === 'system' && <SystemPanel />}
        </div>
      </PanelTitleContext.Provider>
    </AdminPage>
  );
}
