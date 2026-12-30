import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { AdminPage, AdminTabs } from '../admin/AdminShell';
import { Select } from '../ui/select';
import { Empty } from '../users/parts';
import { HistoryTab } from './HistoryTab';
import { LiveTab } from './LiveTab';
import { LogsTab } from './LogsTab';
import { ListSkeleton, LiveSkeleton } from './MonitoringSkeleton';
import { RequestsTab } from './RequestsTab';
import { SettingsTab } from './SettingsTab';
import { useFmt } from './shared';
import { REFRESH_OPTIONS, loadRefresh, saveRefresh, useMonitor, type Refresh } from './useLive';

type Tab = 'live' | 'requests' | 'history' | 'logs' | 'settings';

/** Admin page: what the model servers are doing right now (vLLM metrics),
 *  every single model call and who it is for, how that looked over hours and
 *  days (Prometheus), and the servers' logs (Docker). */
export function MonitoringWorkspace() {
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat', { replace: true });
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <Monitoring />;
}

function Monitoring() {
  const { t } = useTranslation();
  const f = useFmt();
  const [tab, setTab] = useState<Tab>('live');
  const [refresh, setRefresh] = useState<Refresh>(loadRefresh);
  // Kept open on every tab: the live state also names and colors the servers
  // on the other tabs, and keeps the server-side scraper awake.
  const { live, error, transport } = useMonitor(refresh);
  const title = t('monitoring.title');

  const dot =
    transport === 'paused'
      ? 'bg-muted-foreground'
      : error
        ? 'bg-destructive'
        : transport === 'push'
          ? 'bg-success animate-pulse'
          : 'bg-success';

  return (
    <AdminPage
      title={title}
      description={t('admin.desc.monitoring')}
      actions={
        <span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span className={cn('size-2 rounded-full', dot)} />
          <span title={t(`monitoring.transport.${transport}`)}>
            {transport === 'paused'
              ? t('monitoring.paused')
              : error && !live
                ? t('monitoring.stale')
                : live
                  ? t('monitoring.updated', { time: f.clock(live.now) })
                  : t('monitoring.transport.connecting')}
          </span>
          <Select
            size="sm"
            value={refresh}
            onChange={(v) => {
              setRefresh(v as Refresh);
              saveRefresh(v as Refresh);
            }}
            options={REFRESH_OPTIONS.map((r) => ({ value: r, label: t(`monitoring.refresh.${r}`) }))}
          />
        </span>
      }
      tabs={
        <AdminTabs<Tab>
          value={tab}
          onChange={setTab}
          label={title}
          options={[
            { value: 'live', label: t('monitoring.tabs.live') },
            { value: 'requests', label: t('monitoring.tabs.requests') },
            { value: 'history', label: t('monitoring.tabs.history') },
            { value: 'logs', label: t('monitoring.tabs.logs') },
            { value: 'settings', label: t('monitoring.tabs.settings') },
          ]}
        />
      }
    >
      {!live && !error && transport !== 'paused' && tab === 'live' && <LiveSkeleton />}
      {!live && !error && transport !== 'paused' && (tab === 'requests' || tab === 'logs') && <ListSkeleton />}
      {!live && error && <Empty>{error}</Empty>}
      {live && tab === 'live' && <LiveTab live={live} />}
      {live && tab === 'requests' && <RequestsTab live={live} />}
      {tab === 'history' && <HistoryTab live={live} />}
      {live && tab === 'logs' && <LogsTab enabled={live.docker.enabled} />}
      {tab === 'settings' && <SettingsTab live={live} onRefreshed={() => undefined} />}
    </AdminPage>
  );
}
