import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCwIcon } from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAppSettings, saveAppSettings } from '@/api/client';
import { refreshServers, type Live } from '@/api/monitoring';
import { Button } from '../ui/button';
import { Field, FormGrid, Input } from '../ui/misc';
import { toastText } from '../ui/toast';
import { Panel, Section } from '../users/parts';
import { Roles } from './LiveTab';
import { serverName } from './shared';
import { Loader } from '../ui/spinner';
import { Dot } from '../ui/badge';

const KEYS = ['monitoring_prometheus_url', 'monitoring_docker_url', 'monitoring_extra_targets'] as const;
type Key = (typeof KEYS)[number];

/** Where the data comes from: Prometheus, Docker proxy, extra servers — all
 *  found on their own, each with a field to set it by hand instead. */
export function SettingsTab({ live, onRefreshed }: { live: Live | null; onRefreshed: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings });
  const [draft, setDraft] = useState<Record<Key, string>>({
    monitoring_prometheus_url: '',
    monitoring_docker_url: '',
    monitoring_extra_targets: '',
  });
  useEffect(() => {
    if (!settings.data) return;
    setDraft({
      monitoring_prometheus_url: String(settings.data.monitoring_prometheus_url ?? ''),
      monitoring_docker_url: String(settings.data.monitoring_docker_url ?? ''),
      monitoring_extra_targets: String(settings.data.monitoring_extra_targets ?? ''),
    });
  }, [settings.data]);

  const save = useMutation({
    mutationFn: async () => {
      await saveAppSettings({ ...draft });
      await refreshServers();
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['app-settings'] });
      void qc.invalidateQueries({ queryKey: ['monitoring-history'] });
      void qc.invalidateQueries({ queryKey: ['monitoring-containers'] });
      onRefreshed();
      toastText(t('monitoring.settings.saved'));
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  const rescan = useMutation({
    mutationFn: refreshServers,
    onSuccess: (r) => {
      onRefreshed();
      toastText(t('monitoring.settings.rescanned', { count: r.servers }));
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });

  const set = (k: Key) => (e: React.ChangeEvent<HTMLInputElement>) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const prom = live?.prometheus;

  return (
    <div className="flex flex-col gap-8">
      <Section title={t('monitoring.settings.sources')}>
        <div className="rounded-lg bg-card p-5 shadow-hairline-muted">
        <FormGrid>
          <Field
            label={t('monitoring.settings.prometheus')}
            hint={
              prom?.url
                ? t(prom.source === 'setting' ? 'monitoring.settings.prometheusSet' : 'monitoring.settings.prometheusFound', { url: prom.url })
                : t('monitoring.settings.prometheusNone')
            }
          >
            <Input value={draft.monitoring_prometheus_url} onChange={set('monitoring_prometheus_url')} placeholder={t('monitoring.settings.auto')} />
          </Field>
          <Field
            label={t('monitoring.settings.docker')}
            hint={live?.docker.enabled ? t('monitoring.settings.dockerOn') : t('monitoring.settings.dockerOff')}
          >
            <Input value={draft.monitoring_docker_url} onChange={set('monitoring_docker_url')} placeholder="http://docker-proxy:2375" />
          </Field>
          <Field label={t('monitoring.settings.extra')} hint={t('monitoring.settings.extraHint')} className="@lg/form:col-span-2">
            <Input value={draft.monitoring_extra_targets} onChange={set('monitoring_extra_targets')} placeholder="http://gpu1:8005, http://gpu2:8000" />
          </Field>
        </FormGrid>
        <Button size="sm" className="mt-5" onClick={() => save.mutate()} disabled={save.isPending || !settings.data}>
          {t('common.save')}
        </Button>
        </div>
      </Section>

      <Section
        title={t('monitoring.settings.found')}
        action={
          <Button size="sm" variant="outline" onClick={() => rescan.mutate()} disabled={rescan.isPending}>
            {rescan.isPending ? <Loader /> : <RefreshCwIcon />}
            {t('monitoring.settings.rescan')}
          </Button>
        }
      >
        <p className="-mt-2 mb-4 text-sm leading-[1.125rem] text-muted-foreground">{t('monitoring.settings.foundHint')}</p>
        <Panel>
          {(live?.servers ?? []).map((s) => (
            <div key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3.5">
              <Dot tone={s.status === 'ok' ? 'success' : s.status === 'down' ? 'danger' : 'neutral'} />
              <span className="w-56 truncate font-medium">{s.root}</span>
              <span className="w-40 truncate">{s.status === 'ok' ? serverName(s) : t(`monitoring.status.${s.status}`)}</span>
              <Roles server={s} />
              <span className="ms-auto text-xs text-muted-foreground">
                {s.sources.map((src) => t(`monitoring.settings.sourceKinds.${src}`, { defaultValue: src })).join(', ')}
                {s.error ? ` · ${s.error}` : ''}
              </span>
            </div>
          ))}
        </Panel>
      </Section>
    </div>
  );
}
