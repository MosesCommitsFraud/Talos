import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileTextIcon, PlusIcon, Trash2Icon } from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createIntegration,
  deleteIntegration,
  fetchIntegrationPresets,
  fetchIntegrations,
  fetchSqlConfig,
  saveSqlConfig,
  testSqlConfig,
  updateIntegration,
  fetchRagBases,
  type SqlConfig,
} from '@/api/client';
import { openRagBase } from '@/state/ui';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Field, FormGrid, Input, OnOff } from '../ui/misc';
import { Select } from '../ui/select';
import { toast, toastText } from '../ui/toast';
import { Page, Section } from './parts';

/** External APIs and the SQL databases. */
export function IntegrationsPanel() {
  const { t } = useTranslation();
  const { data: integrations } = useQuery({ queryKey: ['integrations'], queryFn: fetchIntegrations });
  const { data: presets } = useQuery({ queryKey: ['intg-presets'], queryFn: fetchIntegrationPresets });
  const [preset, setPreset] = useState('');
  const [form, setForm] = useState({ name: '', base_url: '', api_key: '' });
  const [msg, setMsg] = useState('');
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['integrations'] });

  const presetEntries = Object.entries(presets ?? {});

  const add = async () => {
    setMsg('');
    try {
      await createIntegration({ ...(preset ? { preset } : {}), ...form });
      setForm({ name: '', base_url: '', api_key: '' });
      setPreset('');
      toast('toasts.added');
      refresh();
    } catch (e) { setMsg((e as Error).message); }
  };

  return (
    <Page>
      <Section title={t('settings.integrations.title')}>
        <div>
          {(integrations ?? []).map((it, i) => {
            const id = String(it.id ?? i);
            return (
              <div key={id} className="flex flex-wrap items-center gap-3 border-b-[0.5px] border-border py-2.5">
                <div className="min-w-0 basis-44 flex-1">
                  <div className="truncate text-sm">{String(it.name ?? id)}</div>
                  {typeof it.base_url === 'string' && it.base_url && <div className="truncate text-xs text-muted-foreground">{it.base_url}</div>}
                </div>
                <OnOff
                  checked={!!it.enabled}
                  onCheckedChange={(v) => void updateIntegration(id, { enabled: v }).then(refresh).catch((e) => setMsg((e as Error).message))}
                />
                <button
                  type="button"
                  aria-label={t('settings.integrations.deleteItem', { name: String(it.name ?? id) })}
                  onClick={() => void deleteIntegration(id).then(refresh).catch((e) => setMsg((e as Error).message))}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive-foreground"
                >
                  <Trash2Icon className="size-3.5" />
                </button>
              </div>
            );
          })}
          {(integrations ?? []).length === 0 && <p className="border-b-[0.5px] border-border py-3 text-sm text-muted-foreground">{t('settings.integrations.none')}</p>}
        </div>

        <div className="space-y-3 py-4">
          <div className="text-sm font-medium">{t('settings.integrations.addIntegration')}</div>
          <FormGrid>
          {presetEntries.length > 0 && (
            <Field label={t('settings.integrations.preset')}>
            <Select
              className="w-full"
              value={preset}
              onChange={(v) => {
                setPreset(v);
                const p = (presets ?? {})[v];
                if (p) setForm((f) => ({ ...f, name: String(p.name ?? v), base_url: String(p.base_url ?? '') }));
              }}
              options={[{ value: '', label: t('settings.integrations.custom') }, ...presetEntries.map(([k, p]) => ({ value: k, label: String(p.name ?? k) }))]}
            />
            </Field>
          )}
          <Field label={t('settings.integrations.name')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label={t('settings.integrations.baseUrl')}>
            <Input placeholder="https://" value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
          </Field>
          <Field label={t('settings.integrations.apiKey')}>
            <Input type="password" autoComplete="off" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} />
          </Field>
          </FormGrid>
          <Button size="sm" disabled={!form.name.trim()} onClick={() => void add()}><PlusIcon /> {t('common.add')}</Button>
          {msg && <p className="text-xs text-destructive-foreground">{msg}</p>}
        </div>
      </Section>

      <SqlDatabaseSection />
      <SqlMiniRagSection />
    </Page>
  );
}

/** Every database has its own mini RAG for schema and navigation files. Whenever
 *  the SQL source is on in chat, the chunks most relevant to the question are
 *  retrieved so the model can navigate that database. It is managed like any
 *  knowledge base, so this only points there. */
function SqlMiniRagSection() {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases });
  const minis = (data?.bases ?? []).filter((b) => b.kind === 'mini' && b.connection);
  return (
    <Section title={t('settings.sql.contextTitle')} hint={t('settings.sql.contextHint')}>
      <div>
        {minis.length === 0 && <p className="py-3 text-sm text-muted-foreground">{t('settings.sql.knowledgeEmpty')}</p>}
        {minis.map((m) => (
          <div key={m.id} className="flex flex-wrap items-center gap-3 border-t-[0.5px] border-border py-2.5 first:border-t-0">
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 basis-44 flex-1">
              <div className="truncate text-sm">{m.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {t('rag.bases.counts', { docs: m.content_count ?? 0, chunks: m.chunk_count ?? 0 })}
              </div>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => openRagBase(m.id)}
            >
              {t('settings.sql.knowledgeOpen')}
            </Button>
          </div>
        ))}
      </div>
    </Section>
  );
}

const SQL_DEFAULT_PORTS: Record<string, string> = { mssql: '1433', postgresql: '5432', mysql: '3306', sqlite: '' };

let _sqlRowSeq = 0;
const newSqlRow = (): SqlConfig => ({
  id: `new-${++_sqlRowSeq}`,
  name: '',
  enabled: true,
  db_type: 'mssql',
  host: '',
  port: '',
  database: '',
  username: '',
  password: '',
  odbc_driver: '',
});

/** Stacked label-above-control field. Full-width controls below the label
 *  stay readable when translations (e.g. German) run long, unlike a
 *  fixed-width control crammed beside the label. */
function SqlField({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function SqlDatabaseSection() {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['sql-config'], queryFn: fetchSqlConfig });
  const [draft, setDraft] = useState<SqlConfig[] | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (data && !draft) setDraft(data.map((c) => ({ ...c, db_type: c.db_type || 'mssql', password: '' })));
  }, [data, draft]);
  if (!draft) return <Section title={t('settings.sql.title')} padded><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Section>;

  const setRow = (i: number, k: keyof SqlConfig, v: unknown) =>
    setDraft(draft.map((row, idx) => (idx === i ? ({ ...row, [k]: v } as SqlConfig) : row)));
  const run = (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    fn()
      .then(() => {
        setMsg({ text: ok, ok: true });
        toastText(ok);
        void queryClient.invalidateQueries({ queryKey: ['sql-config'] });
        // Each database has a mini RAG, so the list of those just changed too.
        void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
      })
      .catch((e) => setMsg({ text: (e as Error).message, ok: false }));
  };
  const save = () => run(async () => {
    await saveSqlConfig(draft);
    void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
    setDraft(null); // re-seed from the refetched server state (resolves ids, password_set)
  }, t('settings.sql.saved'));

  return (
    <Section title={t('settings.sql.title')} hint={t('settings.sql.intro')}>
      <div className="flex flex-col">
        {draft.length === 0 && <p className="text-sm text-muted-foreground">{t('settings.sql.empty')}</p>}
        {draft.map((row, i) => {
          const saved = data?.find((d) => d.id === row.id);
          return (
            <div key={row.id ?? i} className="border-b-[0.5px] border-border py-4">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="min-w-[10rem] flex-1" placeholder={t('settings.sql.namePlaceholder')}
                  value={row.name} onChange={(e) => setRow(i, 'name', e.target.value)}
                />
                <OnOff checked={row.enabled} onCheckedChange={(v) => setRow(i, 'enabled', v)} />
                <Button
                  size="sm" variant="outline"
                  onClick={() => run(
                    // /api/sql/test reports failures as HTTP 200 + {ok:false, error}.
                    () => testSqlConfig(row.id).then((r) => { if (!r.ok) throw new Error(r.error || t('settings.sql.connectionFailed')); }),
                    t('settings.sql.connectionOk'),
                  )}
                >{t('common.test')}</Button>
                <Button
                  size="sm" variant="destructive-outline"
                  onClick={() => setDraft(draft.filter((_, idx) => idx !== i))}
                >{t('common.remove')}</Button>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-3 @lg:grid-cols-2">
                <SqlField label={t('settings.sql.type')}>
                  <Select
                    className="w-full" value={row.db_type} onChange={(v) => setRow(i, 'db_type', v)}
                    options={[
                      { value: 'mssql', label: 'MSSQL' },
                      { value: 'postgresql', label: 'PostgreSQL' },
                      { value: 'mysql', label: 'MySQL/MariaDB' },
                      { value: 'sqlite', label: 'SQLite' },
                    ]}
                  />
                </SqlField>
                <SqlField label={t('settings.sql.host')}>
                  <Input placeholder="db.example.local" value={row.host} onChange={(e) => setRow(i, 'host', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.port')}>
                  <Input placeholder={SQL_DEFAULT_PORTS[row.db_type] ?? ''} value={row.port} onChange={(e) => setRow(i, 'port', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.database')}>
                  <Input placeholder={t('settings.sql.databasePlaceholder')} value={row.database} onChange={(e) => setRow(i, 'database', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.readonlyUser')}>
                  <Input autoComplete="off" value={row.username} onChange={(e) => setRow(i, 'username', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.password')}>
                  <Input
                    type="password" autoComplete="new-password"
                    placeholder={saved?.password_set ? t('settings.sql.passwordSaved') : ''}
                    value={row.password ?? ''} onChange={(e) => setRow(i, 'password', e.target.value)}
                  />
                </SqlField>
                <SqlField label={t('settings.sql.odbcDriver')} className="@lg:col-span-2">
                  <Input placeholder="ODBC Driver 18 for SQL Server" value={row.odbc_driver} onChange={(e) => setRow(i, 'odbc_driver', e.target.value)} />
                </SqlField>
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2 py-3">
        <Button size="sm" variant="outline" onClick={() => setDraft([...draft, newSqlRow()])}><PlusIcon /> {t('settings.sql.addDatabase')}</Button>
        <Button size="sm" className="ml-auto" onClick={save}>{t('common.save')}</Button>
        {msg && <span className={cn('text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</span>}
      </div>
    </Section>
  );
}
