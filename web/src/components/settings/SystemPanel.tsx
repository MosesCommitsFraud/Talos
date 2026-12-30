import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchBuildInfo, fetchVersionUpdates, importData, wipeData } from '@/api/client';
import { askConfirm } from '../ui/ask';
import { Button } from '../ui/button';
import { WIPE_KINDS } from './constants';
import { Page, Row, Section } from './parts';

/** Version + update status.
 *
 *  Both queries are deliberately quiet: /api/version/updates answers
 *  latest === current whenever the check is off or GitHub is unreachable, so
 *  there is no error branch to render — the row just reads "up to date". */
function AboutSection() {
  const { t } = useTranslation();
  const build = useQuery({ queryKey: ['build-info'], queryFn: fetchBuildInfo });
  const updates = useQuery({
    queryKey: ['version-updates'],
    queryFn: fetchVersionUpdates,
    // The answer changes at most a few times a week; don't re-hit GitHub every
    // time the page is reopened.
    staleTime: 60 * 60 * 1000,
  });

  const current = build.data?.version ?? updates.data?.current ?? '';
  // Anything not built from a release tag: main builds, local builds, running
  // from source. There's no release to compare against, so don't pretend.
  const isDev = updates.data?.dev ?? !current.startsWith('v');
  const latest = updates.data?.latest ?? '';
  const outdated = !isDev && Boolean(latest && current && latest !== current);
  // "dev-build" means a locally built image rather than one CI published, so
  // the sha would be noise.
  const sha = build.data?.build && build.data.build !== 'dev-build' ? build.data.build.slice(0, 7) : '';

  return (
    <Section title={t('settings.system.about')}>
      <Row label={t('settings.system.version')} hint={sha ? t('settings.system.buildHint', { sha }) : undefined}>
        <span className="font-mono text-sm tabular-nums">
          {isDev ? t('settings.system.devBuild') : current || '—'}
        </span>
      </Row>
      <Row label={t('settings.system.updates')} hint={outdated ? t('settings.system.updateHint') : undefined}>
        {outdated ? (
          <a
            href={`https://github.com/MosesCommitsFraud/Talos/releases/tag/${latest}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md px-2 py-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {t('settings.system.updateAvailable', { version: latest })}
          </a>
        ) : (
          <span className="text-sm text-muted-foreground">
            {updates.isPending
              ? t('settings.system.checking')
              : isDev
                ? t('settings.system.devHint')
                : t('settings.system.upToDate')}
          </span>
        )}
      </Row>
    </Section>
  );
}

/** Version, backup and the danger zone. */
export function SystemPanel() {
  const { t } = useTranslation();
  const [msg, setMsg] = useState('');
  return (
    <Page>
      <AboutSection />

      <Section title={t('settings.system.dataBackup')}>
        <Row label={t('settings.system.backupHint')}>
          <Button variant="outline" size="sm" onClick={() => { window.location.href = '/api/export'; }}>{t('settings.system.exportData')}</Button>
          <Button variant="outline" size="sm" onClick={() => document.getElementById('sys-import-input')?.click()}>{t('settings.system.importData')}</Button>
          <input
            id="sys-import-input" type="file" accept=".json" hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void file.text()
                .then((txt) => importData(JSON.parse(txt)))
                .then((r) => setMsg(r.message ?? t('settings.system.importSuccess')))
                .catch((err) => setMsg((err as Error).message));
            }}
          />
        </Row>
      </Section>

      <Section title={t('settings.system.dangerZone')} hint={t('settings.system.dangerHint')}>
        {WIPE_KINDS.map((kind) => {
          const label = t(`settings.system.rows.${kind}.label`);
          return (
            <Row key={kind} label={label} hint={t(`settings.system.rows.${kind}.sub`)}>
              <Button
                variant="destructive-outline"
                size="sm"
                className="shrink-0"
                onClick={async () => {
                  if (await askConfirm(t('settings.system.wipeConfirm', { label }), { danger: true })) {
                    void wipeData(kind).then(() => setMsg(t('settings.system.wiped', { kind }))).catch((e) => setMsg((e as Error).message));
                  }
                }}
              >
                {t('settings.system.wipe')}
              </Button>
            </Row>
          );
        })}
      </Section>
      {msg && <p className="px-1 text-xs text-muted-foreground">{msg}</p>}
    </Page>
  );
}
