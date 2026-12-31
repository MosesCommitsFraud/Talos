import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { fetchSearchProviders, type SearchProvider } from '@/api/client';
import { Textarea } from '../ui/misc';
import { BoolRow, Page, SaveBar, Section, SelectRow, TextRow, useSettingsDraft } from './parts';
import { Loading } from '../ui/spinner';

/** Search provider, leak guard and domain rules. */
export function WebPanel() {
  const { t } = useTranslation();
  const s = useSettingsDraft();
  // The providers and their fields come from the backend registry
  // (src/search_providers.py), so a new provider needs no change here.
  const { data: providers = [] } = useQuery({ queryKey: ['search-providers'], queryFn: fetchSearchProviders });
  if (!s.ready) return <Page><Loading className="min-h-60" /></Page>;
  const providerId = String(s.value('web_search_provider') || 'searxng');
  const provider = providers.find((p) => p.id === providerId);
  const providerLabel = (p: SearchProvider) =>
    p.id === 'searxng' ? t('settings.web.providerSearxng') : p.paid ? `${p.label} · ${t('settings.web.paid')}` : p.label;
  const missing = !!provider && provider.fields.some((f) => f.required && !s.value(f.setting));

  // Both lists are stored as string arrays but edited as one-per-line text —
  // admins paste domains, they don't manage rows.
  const asText = (k: string) => {
    const v = s.value(k);
    return Array.isArray(v) ? v.join('\n') : String(v ?? '');
  };
  const setFromText = (k: string, text: string) =>
    s.setValue(k, text.split('\n').map((l) => l.trim()).filter(Boolean));

  return (
    <Page>
      <Section title={t('settings.web.backend')}>
        <SelectRow
          s={s} k="web_search_provider"
          label={t('settings.web.provider')}
          hint={t('settings.web.providerHint')}
          options={(providers.length ? providers : [{ id: 'searxng', label: 'SearxNG', paid: false, fields: [] }]).map((p) => ({ value: p.id, label: providerLabel(p) }))}
        />
        {provider?.fields.map((f) => (
          <TextRow
            key={f.setting}
            s={s} k={f.setting}
            type={f.secret ? 'password' : undefined}
            label={t(`settings.web.field.${f.kind}`) + (f.required ? ' *' : '')}
            hint={f.secret ? t('settings.web.apiKeyHint') : undefined}
            placeholder={f.placeholder}
            width="w-72"
          />
        ))}
        {missing && provider && (
          <p className="text-xs text-warning">{t('settings.web.providerIncomplete', { provider: provider.label })}</p>
        )}
        <TextRow
          s={s} k="searxng_url"
          label={t('settings.web.instance')}
          hint={t('settings.web.instanceHint')}
          placeholder="http://searxng:8080"
          width="w-72"
        />
      </Section>

      <Section title={t('settings.web.privacy')}>
        <BoolRow
          s={s} k="web_leak_guard"
          label={t('settings.web.leakGuard')}
          hint={t('settings.web.leakGuardHint')}
        />
      </Section>

      <Section title={t('settings.web.allowlist')} hint={t('settings.web.allowlistHint')} padded>
        <Textarea
          className="min-h-[110px] font-mono text-sm"
          placeholder={'wikipedia.org\ndocs.python.org\nheise.de'}
          value={asText('web_domain_allowlist')}
          onChange={(e) => setFromText('web_domain_allowlist', e.target.value)}
        />
      </Section>

      <Section title={t('settings.web.blocklist')} hint={t('settings.web.blocklistHint')} padded>
        <Textarea
          className="min-h-[110px] font-mono text-sm"
          placeholder={'facebook.com\npastebin.com'}
          value={asText('web_domain_blocklist')}
          onChange={(e) => setFromText('web_domain_blocklist', e.target.value)}
        />
      </Section>

      <SaveBar dirty={s.dirty} saving={s.save.isPending} error={s.save.isError ? (s.save.error as Error).message : undefined} onSave={() => s.save.mutate()} onDiscard={s.discard} />
    </Page>
  );
}
