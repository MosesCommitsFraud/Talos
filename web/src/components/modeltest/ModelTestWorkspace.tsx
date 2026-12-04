import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { Page } from '../pages/parts';
import { Segmented } from '../ui/segmented';
import { CatalogTab } from './CatalogTab';
import { CompareTab } from './CompareTab';
import { RunsTab } from './RunsTab';
import { SettingsTab } from './SettingsTab';

type Tab = 'runs' | 'catalog' | 'compare' | 'settings';

/** Admin page of the model test suite: catalog of test questions, test runs
 *  graded by Claude, runs side by side, sign-in and time limits. */
export function ModelTestWorkspace() {
  const { t } = useTranslation();
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  const [tab, setTab] = useState<Tab>('runs');
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return (
    <Page
      title={t('modelTest.title')}
      belowTitle={
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          label={t('modelTest.title')}
          options={[
            { value: 'runs', label: t('modelTest.tabs.runs') },
            { value: 'catalog', label: t('modelTest.tabs.catalog') },
            { value: 'compare', label: t('modelTest.tabs.compare') },
            { value: 'settings', label: t('modelTest.tabs.settings') },
          ]}
        />
      }
    >
      {tab === 'runs' && <RunsTab onOpenSettings={() => setTab('settings')} />}
      {tab === 'catalog' && <CatalogTab />}
      {tab === 'compare' && <CompareTab />}
      {tab === 'settings' && <SettingsTab />}
    </Page>
  );
}
