import { useTranslation } from 'react-i18next';
import type { PersonalPanel } from '@/state/ui';
import { AdminPage } from '../admin/AdminShell';
import { AccountPanel } from './AccountPanel';
import { AppearancePanel } from './AppearancePanel';
import { MemoryPanel } from './MemoryPanel';
import { PanelTitleContext } from './parts';
import { PersonalizationPanel } from './PersonalizationPanel';
import { ShortcutsPanel } from './ShortcutsPanel';
import { UsagePanel } from './UsagePanel';

const PANELS: Record<PersonalPanel, React.ComponentType> = {
  appearance: AppearancePanel,
  personalization: PersonalizationPanel,
  memory: MemoryPanel,
  shortcuts: ShortcutsPanel,
  account: AccountPanel,
  usage: UsagePanel,
};

/** The settings everyone has for themselves, one page each. */
export function PersonalPage({ panel }: { panel: PersonalPanel }) {
  const { t } = useTranslation();
  const Panel = PANELS[panel];
  const title = t(`settings.nav.${panel}`);
  return (
    <AdminPage key={panel} title={title} description={t(`settings.intro.${panel}`)}>
      <PanelTitleContext.Provider value={title}>
        <Panel />
      </PanelTitleContext.Provider>
    </AdminPage>
  );
}
