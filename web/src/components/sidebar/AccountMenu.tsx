import {
  ArchiveIcon,
  BugIcon,
  GaugeIcon,
  GlobeIcon,
  HelpCircleIcon,
  KeyboardIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  SettingsIcon,
  ShieldIcon,
  SunIcon,
  SunMoonIcon,
} from '@/lib/icons';
import { useTranslation } from 'react-i18next';
import { logout } from '@/api/client';
import { LANGUAGES } from '@/i18n';
import { applyLang, applyTheme, usePrefs, type Theme } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { requestSettingsPanel } from '../ComposerAddMenu';
import {
  Menu,
  MenuCheck,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from '../ui/menu';

export interface AccountActions {
  onOpenSettings: () => void;
  onOpenHelp: () => void;
  onOpenArchive: () => void;
}

/** The account dropdown anchored to the footer avatar. Headed by who is signed
 *  in (the username is the account's mail address), then three bands: what is
 *  yours to set (settings, usage, language, design, shortcuts), where to turn
 *  (help, report a problem, archive), and for admins the pages that run the
 *  deployment. Log out stands alone at the foot. */
export function AccountMenu({
  trigger,
  authEnabled,
  username,
  displayName,
  isAdmin,
  actions,
  onReport,
}: {
  trigger: React.ReactNode;
  authEnabled: boolean;
  username: string;
  displayName?: string | null;
  isAdmin: boolean;
  actions: AccountActions;
  onReport: () => void;
}) {
  const { t } = useTranslation();
  const theme = usePrefs((s) => s.theme);
  const setTheme = usePrefs((s) => s.setTheme);
  const lang = usePrefs((s) => s.lang);
  const setLang = usePrefs((s) => s.setLang);
  const themes: Array<{ value: Theme; label: string; icon: React.ReactNode }> = [
    { value: 'system', label: t('settings.appearance.system'), icon: <MonitorIcon /> },
    { value: 'light', label: t('settings.appearance.light'), icon: <SunIcon /> },
    { value: 'dark', label: t('settings.appearance.dark'), icon: <MoonIcon /> },
  ];
  return (
    <Menu>
      <MenuTrigger asChild>{trigger}</MenuTrigger>
      <MenuPopup side="top" align="start" sideOffset={6} className="w-56">
        <div className="px-2.5 pt-1.5 pb-1.5">
          <div className="truncate text-xs font-medium text-foreground" title={username}>{username}</div>
          {displayName && displayName !== username && (
            <div className="truncate text-2xs text-faint">
              {displayName}
              {isAdmin && ` · ${t('settings.account.administrator')}`}
            </div>
          )}
        </div>
        <MenuItem onSelect={actions.onOpenSettings}>
          <SettingsIcon /> {t('sidebar.menu.settings')}
        </MenuItem>
        <MenuItem onSelect={() => requestSettingsPanel('usage', 'all')}>
          <GaugeIcon /> {t('settings.nav.usage')}
        </MenuItem>
        <MenuSub>
          <MenuSubTrigger>
            <GlobeIcon /> {t('settings.appearance.language')}
          </MenuSubTrigger>
          <MenuSubPopup className="min-w-40">
            {LANGUAGES.map((l) => (
              <MenuItem key={l.value} onSelect={() => { setLang(l.value); applyLang(l.value); }}>
                {l.label}
                <MenuCheck on={lang === l.value} />
              </MenuItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
        <MenuSub>
          <MenuSubTrigger>
            <SunMoonIcon /> {t('settings.appearance.theme')}
          </MenuSubTrigger>
          <MenuSubPopup className="min-w-40">
            {themes.map((th) => (
              <MenuItem key={th.value} onSelect={() => { setTheme(th.value); applyTheme(th.value); }}>
                {th.icon} {th.label}
                <MenuCheck on={theme === th.value} />
              </MenuItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
        <MenuItem onSelect={() => requestSettingsPanel('shortcuts', 'all')}>
          <KeyboardIcon /> {t('settings.nav.shortcuts')}
        </MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={actions.onOpenHelp}>
          <HelpCircleIcon /> {t('sidebar.menu.help')}
        </MenuItem>
        <MenuItem onSelect={onReport}>
          <BugIcon /> {t('tickets.report')}
        </MenuItem>
        <MenuItem onSelect={actions.onOpenArchive}>
          <ArchiveIcon /> {t('sidebar.menu.archive')}
        </MenuItem>
        {isAdmin && (
          <>
            <MenuSeparator />
            <MenuItem onSelect={() => useUi.getState().openAdmin('models')}>
              <ShieldIcon /> {t('sidebar.menu.administration')}
            </MenuItem>
          </>
        )}
        <MenuSeparator />
        {/* Always there, so it is found where one looks for it; without
            sign-in there is nothing to sign out of, and the row says so. */}
        <MenuItem
          disabled={!authEnabled}
          title={authEnabled ? undefined : t('settings.account.authDisabled')}
          onSelect={() => void logout()}
        >
          <LogOutIcon /> {t('sidebar.menu.logOut')}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
