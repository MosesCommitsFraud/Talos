import {
  ActivityIcon,
  ArrowLeftIcon,
  BlocksIcon,
  BotIcon,
  BrainIcon,
  DatabaseIcon,
  FileTextIcon,
  FlaskConicalIcon,
  GlobeIcon,
  FolderCogIcon,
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
} from '@/lib/icons';
import { useEffect } from 'react';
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
import { PluginsPanel } from '../settings/PluginsPanel';
import { SandboxesPanel } from '../settings/SandboxesPanel';
import { SkillsAdminPage } from '../pages/CustomizeWorkspace';
import { GROUP, HEADER, ROW, ROW_ACTIVE } from '../sidebar/parts';
import { Segmented } from '../ui/segmented';
import { DevicePanel } from './DevicePanel';
import { AdminSearch } from './AdminSearch';

/* The admin area: every instance-wide setting on full pages, with one
 * navigation on the left. While it is open the chat sidebar steps aside, so
 * there is never a second sidebar beside the first. Personal settings stay in
 * the settings dialog. */

const GROUPS: Array<{ id: string; pages: AdminPageId[] }> = [
  { id: 'ai', pages: ['models', 'ai', 'modeltest', 'monitoring'] },
  { id: 'tools', pages: ['tools', 'skills', 'web', 'integrations', 'mcpServers', 'plugins', 'sandboxes'] },
  { id: 'knowledge', pages: ['rag', 'memories'] },
  { id: 'access', pages: ['assistants', 'mcp'] },
  { id: 'operations', pages: ['users', 'tickets', 'device', 'system'] },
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
  plugins: <BlocksIcon />,
  sandboxes: <HardDriveIcon />,
  rag: <DatabaseIcon />,
  memories: <BrainIcon />,
  assistants: <PlugIcon />,
  mcp: <NetworkIcon />,
  users: <UsersIcon />,
  tickets: <TicketIcon />,
  device: <FolderCogIcon />,
  system: <SettingsIcon />,
};

const SEARCH_PAGES = GROUPS.flatMap((g) => g.pages);

/** Pages for the primary admin only: they reach the machine Talos runs on. */
const MAIN_ADMIN_PAGES: readonly AdminPageId[] = ['device', 'plugins'];

/** Left column of the admin area. Below `md` it keeps only its icons. */
export function AdminNav() {
  const { t } = useTranslation();
  const isMainAdmin = useAuth()?.is_main_admin === true;
  const pages = SEARCH_PAGES.filter(p => isMainAdmin || !MAIN_ADMIN_PAGES.includes(p));
  const page = useUi(selectAdminPage);
  const openAdmin = useUi((s) => s.openAdmin);
  const setView = useUi((s) => s.setView);
  const label = (p: AdminPageId) => t(`admin.nav.${p}`);

  // The chat sidebar's rows, so switching between the two moves nothing. Below
  // 860 px, where that one becomes a drawer, this keeps its icons only.
  const row = cn(ROW, 'gap-2 px-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_svg]:size-4 [&_svg]:shrink-0 max-[860px]:h-9 max-[860px]:justify-center');
  return (
    <nav aria-label={t('admin.title')} className="flex w-62 shrink-0 flex-col bg-deep max-[860px]:w-14">
      <div className="flex shrink-0 flex-col gap-0.5 px-2 pt-2.5 pb-3">
        <button type="button" onClick={() => setView('chat')} title={t('admin.back')} className={cn(row, 'mb-3')}>
          <ArrowLeftIcon className="text-icon-muted" />
          <span className="min-w-0 flex-1 truncate text-left max-[860px]:hidden">{t('admin.back')}</span>
        </button>
        <AdminSearch pages={pages} icons={ICONS} />
      </div>
      <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-4">
        {GROUPS.map((g) => (
          <div key={g.id} className={GROUP}>
            <div className={cn(HEADER, 'max-[860px]:hidden')}>{t(`admin.groups.${g.id}`)}</div>
            {g.pages.filter(p => pages.includes(p)).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => openAdmin(p)}
                title={label(p)}
                aria-current={page === p ? 'page' : undefined}
                className={cn(row, page === p && ROW_ACTIVE)}
              >
                <span className={cn('flex', page === p ? 'text-icon' : 'text-icon-muted')}>{ICONS[p]}</span>
                <span className="min-w-0 flex-1 truncate text-left max-[860px]:hidden">{label(p)}</span>
              </button>
            ))}
          </div>
        ))}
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
              {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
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
  const isAdmin = MAIN_ADMIN_PAGES.includes(panel)
    ? auth?.is_main_admin === true
    : auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat', { replace: true });
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  if (panel === 'skills') {
    return <SkillsAdminPage key={panel} title={t('admin.nav.skills')} description={t('admin.desc.skills')} />;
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
          {panel === 'plugins' && <PluginsPanel />}
          {panel === 'tools' && <ToolsPanel />}
          {panel === 'sandboxes' && <SandboxesPanel />}
          {panel === 'device' && <DevicePanel />}
          {panel === 'system' && <SystemPanel />}
        </div>
      </PanelTitleContext.Provider>
    </AdminPage>
  );
}
