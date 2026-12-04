import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { Page } from '../pages/parts';
import { Skeleton } from '../ui/misc';
import { Segmented } from '../ui/segmented';
import { Empty } from '../users/parts';
import { HistoryTab } from './HistoryTab';
import { LiveTab } from './LiveTab';
import { LogsTab } from './LogsTab';
import { SettingsTab } from './SettingsTab';
import { useFmt } from './shared';
import { useLive } from './useLive';

type Tab = 'live' | 'history' | 'logs' | 'settings';

/** Admin page: what the model servers are doing right now (vLLM metrics),
 *  how that looked over hours and days (Prometheus), their logs (Docker) and
 *  who in Talos is using which model. */
export function MonitoringWorkspace() {
  const { t } = useTranslation();
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  const [tab, setTab] = useState<Tab>('live');
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <Monitoring tab={tab} setTab={setTab} title={t('monitoring.title')} />;
}

function Monitoring({ tab, setTab, title }: { tab: Tab; setTab: (t: Tab) => void; title: string }) {
  const { t } = useTranslation();
  const f = useFmt();
  // Polled for every tab: the live numbers feed the colors and names of the
  // other tabs, and keep the server-side scraper awake while the page is open.
  const { live, error, reload } = useLive();
  return (
    <Page
      title={title}
      actions={
        live && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <span className={error ? 'size-2 rounded-full bg-destructive' : 'size-2 animate-pulse rounded-full bg-success'} />
            {error ? t('monitoring.stale') : t('monitoring.updated', { time: f.clock(live.now) })}
          </span>
        )
      }
      belowTitle={
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          label={title}
          options={[
            { value: 'live', label: t('monitoring.tabs.live') },
            { value: 'history', label: t('monitoring.tabs.history') },
            { value: 'logs', label: t('monitoring.tabs.logs') },
            { value: 'settings', label: t('monitoring.tabs.settings') },
          ]}
        />
      }
    >
      {!live && !error && <Skeleton className="h-64" />}
      {!live && error && <Empty>{error}</Empty>}
      {live && tab === 'live' && <LiveTab live={live} />}
      {tab === 'history' && <HistoryTab live={live} />}
      {live && tab === 'logs' && <LogsTab enabled={live.docker.enabled} />}
      {tab === 'settings' && <SettingsTab live={live} onRefreshed={reload} />}
    </Page>
  );
}
