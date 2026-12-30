import {
  ActivityIcon,
  ArrowLeftIcon,
  BarChart3Icon,
  BlocksIcon,
  BotIcon,
  BrainIcon,
  ChevronDownIcon,
  DatabaseIcon,
  FileTextIcon,
  FlaskConicalIcon,
  FolderCogIcon,
  GlobeIcon,
  HardDriveIcon,
  KeyboardIcon,
  Link2Icon,
  NetworkIcon,
  PaletteIcon,
  PlugIcon,
  PlugZapIcon,
  ServerIcon,
  SettingsIcon,
  SparklesIcon,
  TicketIcon,
  UserIcon,
  UsersIcon,
  WrenchIcon,
} from '@/lib/icons';
import { Fragment, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNarrowWindow } from '@/lib/useNarrowWindow';
import { cn } from '@/lib/utils';
import { isPersonalPanel, MAIN_ADMIN_PAGES, selectSettingsPage, useUi, type SettingsPage } from '@/state/ui';
import { AdminSearch } from '../admin/AdminSearch';
import { useAuth } from '../auth/AuthGate';
import { ROW, ROW_ACTIVE } from '../sidebar/parts';
import { Button } from '../ui/button';
import { Menu, MenuCheck, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '../ui/menu';

/* One navigation over all settings: everyone's own first, then, for admins,
 * what applies to the whole instance. While it is open the chat sidebar steps
 * aside, so there is never a second one beside the first. */

const GROUPS: Array<{ id: string; pages: SettingsPage[] }> = [
  { id: 'personal', pages: ['appearance', 'personalization', 'memory', 'shortcuts', 'account', 'usage'] },
  { id: 'ai', pages: ['models', 'ai', 'modeltest', 'monitoring'] },
  { id: 'tools', pages: ['tools', 'skills', 'web', 'integrations', 'mcpServers', 'plugins', 'sandboxes'] },
  { id: 'knowledge', pages: ['rag', 'memories'] },
  { id: 'access', pages: ['assistants', 'mcp'] },
  { id: 'operations', pages: ['users', 'tickets', 'device', 'system'] },
];

const ICONS: Record<SettingsPage, React.ReactNode> = {
  appearance: <PaletteIcon />,
  personalization: <SparklesIcon />,
  memory: <BrainIcon />,
  shortcuts: <KeyboardIcon />,
  account: <UserIcon />,
  usage: <BarChart3Icon />,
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

export function SettingsNav() {
  const { t } = useTranslation();
  const auth = useAuth();
  const isAdmin = !!auth?.is_admin || auth?.auth_enabled === false;
  const isMainAdmin = auth?.is_main_admin === true;
  const page = useUi(selectSettingsPage);
  const openSettings = useUi((s) => s.openSettings);
  const closeSettings = useUi((s) => s.closeSettings);
  const narrow = useNarrowWindow();

  const groups = useMemo(
    () =>
      GROUPS.map((g) => ({
        ...g,
        pages: g.pages.filter((p) => isPersonalPanel(p) || (isAdmin && (isMainAdmin || !MAIN_ADMIN_PAGES.includes(p)))),
      })).filter((g) => g.pages.length > 0),
    [isAdmin, isMainAdmin],
  );
  const pages = useMemo(() => groups.flatMap((g) => g.pages), [groups]);
  const label = (p: SettingsPage) => t(`${isPersonalPanel(p) ? 'settings' : 'admin'}.nav.${p}`);
  const search = <AdminSearch pages={pages} icons={ICONS} admin={isAdmin} />;

  // No room for a column: the pages fold into a menu over the content.
  if (narrow) {
    return (
      <nav aria-label={t('settings.title')} className="flex h-12 shrink-0 items-center gap-1 px-2 shadow-[0_0.5px_0_var(--border)]">
        <Button size="icon" variant="ghost-muted" aria-label={t('settings.back')} onClick={closeSettings}>
          <ArrowLeftIcon />
        </Button>
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" className="min-w-0">
              <span className="truncate">{page ? label(page) : t('settings.title')}</span>
              <ChevronDownIcon className="text-icon-muted" />
            </Button>
          </MenuTrigger>
          <MenuPopup align="start" className="max-h-[70vh] w-64 overflow-y-auto">
            {groups.map((g, i) => (
              <Fragment key={g.id}>
                {i > 0 && <MenuSeparator />}
                {g.pages.map((p) => (
                  <MenuItem key={p} onSelect={() => openSettings(p)}>
                    {ICONS[p]} {label(p)}
                    <MenuCheck on={page === p} />
                  </MenuItem>
                ))}
              </Fragment>
            ))}
          </MenuPopup>
        </Menu>
        <div className="ml-auto">{search}</div>
      </nav>
    );
  }

  const row = cn(ROW, 'shrink-0 cursor-default gap-2 px-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_svg]:size-4 [&_svg]:shrink-0');
  return (
    // Its left edge centres navigation and page together in a wide window.
    <nav
      aria-label={t('settings.title')}
      className="box-content flex w-64 shrink-0 flex-col ps-[max(1.5rem,calc((100%-1384px)/2))] pt-[46px]"
    >
      <button type="button" onClick={closeSettings} className={row}>
        <ArrowLeftIcon className="text-icon-muted" />
        <span className="min-w-0 flex-1 truncate text-left">{t('settings.back')}</span>
      </button>
      <div className="pt-8 pb-3">{search}</div>
      <div className="scroll-fade -mx-1 min-h-0 flex-1 overflow-y-auto px-1 pt-1 pb-12 [scrollbar-width:none]">
        {groups.map((g) => (
          <div key={g.id} role="group" aria-label={t(`admin.groups.${g.id}`)} className="mb-[1.125rem] flex flex-col gap-1">
            {g.pages.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => openSettings(p)}
                aria-current={page === p ? 'page' : undefined}
                className={cn(row, page === p && ROW_ACTIVE)}
              >
                <span className={cn('flex', page === p ? 'text-icon' : 'text-icon-muted')}>{ICONS[p]}</span>
                <span className="min-w-0 flex-1 truncate text-left">{label(p)}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </nav>
  );
}
