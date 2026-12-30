import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { MAIN_ADMIN_PAGES, useUi, type AdminPanel } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { SkillsAdminPage } from '../pages/CustomizeWorkspace';
import { AssistantsPanel } from '../settings/AssistantsPanel';
import { IntegrationsPanel } from '../settings/IntegrationsPanel';
import { McpServersPanel } from '../settings/McpServersPanel';
import { PanelTitleContext } from '../settings/parts';
import { PluginsPanel } from '../settings/PluginsPanel';
import { SandboxesPanel } from '../settings/SandboxesPanel';
import { SystemPanel } from '../settings/SystemPanel';
import { ToolsPanel } from '../settings/ToolsPanel';
import { WebPanel } from '../settings/WebPanel';
import { AdminPage } from './AdminShell';
import { DevicePanel } from './DevicePanel';

const PANELS: Record<Exclude<AdminPanel, 'skills'>, React.ComponentType> = {
  assistants: AssistantsPanel,
  integrations: IntegrationsPanel,
  web: WebPanel,
  mcpServers: McpServersPanel,
  plugins: PluginsPanel,
  tools: ToolsPanel,
  sandboxes: SandboxesPanel,
  device: DevicePanel,
  system: SystemPanel,
};

/** An instance-wide settings page, for admins only. */
export function AdminPanelPage({ panel }: { panel: AdminPanel }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const allowed = MAIN_ADMIN_PAGES.includes(panel)
    ? auth?.is_main_admin === true
    : auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !allowed) setView('chat', { replace: true });
  }, [auth, allowed, setView]);
  if (!allowed) return null;
  const title = t(`admin.nav.${panel}`);
  const description = t(`admin.desc.${panel}`);
  if (panel === 'skills') return <SkillsAdminPage key={panel} title={title} description={description} />;
  const Panel = PANELS[panel];
  return (
    <AdminPage key={panel} title={title} description={description}>
      {/* Sections named like the page leave their heading out. */}
      <PanelTitleContext.Provider value={t(`settings.nav.${panel}`)}>
        <Panel />
      </PanelTitleContext.Provider>
    </AdminPage>
  );
}
