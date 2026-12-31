import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon, CopyIcon } from '@/lib/icons';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { askConfirm } from '../ui/ask';
import { Page, Row, Section } from './parts';
import { Button } from '../ui/button';
import { Field, FormGrid, Input } from '../ui/misc';
import { Select } from '../ui/select';
import { PluginPage, type ToolResult } from './PluginPage';
import { Loading } from '../ui/spinner';

type Variable = { name: string; secret: boolean; set: boolean; value: string; preset: string };
type Plugin = {
  name: string;
  title: string;
  version: string;
  description: string;
  url: string;
  branch: string;
  commit: string;
  image: string;
  endpoint: string;
  takes_model_server: boolean;
  takes_speech: boolean;
  /** Gets Talos' speech model, if there is one. */
  speech: boolean;
  variables: Variable[];
  state: string;
  log: string;
};
type Overview = { available: boolean; problem: string; plugins: Plugin[]; model_servers: Array<{ id: string; name: string }>; speech_server: boolean };
type Offer = { name: string; title: string; version: string; description: string; image: string; problem: string };
type Found = { url: string; branch: string; commit: string; plugins: Offer[] };
type Tool = {
  name: string;
  title: string;
  description: string;
  read_only: boolean;
  destructive: boolean;
  /** Opens a page the plugin brings. */
  page: boolean;
  inputs: Array<{ name: string; description: string; required: boolean }>;
};
type Answer = { error: boolean; data: Record<string, unknown> | null; content: Array<{ type: 'text'; text: string } | { type: 'image'; mime: string; data: string }> };

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api/admin/plugins${path}`, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    throw new Error(typeof e?.detail === 'string' ? e.detail : `HTTP ${res.status}`);
  }
  return res.json();
}

const KEY = ['admin-plugins'];
const at = (name: string) => `/${encodeURIComponent(name)}`;

function Trouble({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert" className="py-2 text-xs break-words text-destructive-foreground">{(error as Error).message}</p>;
}

/** Administration → Plugins: services from a Git repository that run in a
 *  container of their own, and the operator's tools they bring. */
export function PluginsPanel() {
  const { t } = useTranslation();
  const { data, error, isLoading } = useQuery({
    queryKey: KEY,
    queryFn: () => request<Overview>(''),
    refetchInterval: 10_000,
  });
  if (isLoading) return <Page><Loading className="min-h-60" /></Page>;
  if (!data) return <Page><Trouble error={error} /></Page>;
  if (!data.available) return <Page><p className="text-sm text-muted-foreground">{t('settings.plugins.unavailable')}</p></Page>;
  return (
    <Page>
      {data.problem && <Trouble error={new Error(data.problem)} />}
      {data.plugins.map((p) => <Installed key={p.name} plugin={p} servers={data.model_servers} speechServer={data.speech_server} />)}
      <Add installed={data.plugins} />
    </Page>
  );
}

function useChange(onDone?: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ path, method = 'POST', body }: { path: string; method?: string; body?: unknown }) =>
      request<Overview>(path, method, body),
    onSuccess: (d) => {
      client.setQueryData(KEY, d);
      onDone?.();
    },
    // An installation is saved even when the start fails: show it.
    onError: () => void client.invalidateQueries({ queryKey: KEY }),
  });
}

type Offers = { servers: Overview['model_servers']; speechServer: boolean };

function Installed({ plugin: p, ...offers }: { plugin: Plugin } & Offers) {
  const { t } = useTranslation();
  const change = useChange();
  const path = at(p.name);
  const running = p.state === 'running';
  return (
    <Section title={`${p.title} ${p.version}`} hint={p.description}>
      <Row
        label={t(`settings.plugins.state_${p.state}`, { defaultValue: p.state })}
        // a zero-width space per slash lets a long address wrap
        hint={`${p.url.replace(/^https:\/\//, '').replaceAll('/', '/\u200b')}${p.branch ? ` · ${p.branch}` : ''} · ${p.commit.slice(0, 8)}`}
      >
        <Button size="sm" variant="outline" disabled={change.isPending} onClick={() => change.mutate({ path: `${path}/${running ? 'stop' : 'start'}` })}>
          {t(`settings.plugins.${running ? 'stop' : 'start'}`)}
        </Button>
        <Update plugin={p} pending={change.isPending} onUpdate={() => change.mutate({ path: `${path}/update` })} />
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={change.isPending}
          onClick={async () => {
            const question = t('settings.plugins.confirmRemove', { name: p.title });
            if (await askConfirm(question, { danger: true, action: t('common.remove') })) change.mutate({ path, method: 'DELETE' });
          }}
        >
          {t('settings.plugins.remove')}
        </Button>
      </Row>
      {change.isPending && <p className="py-2 text-xs text-muted-foreground">{t('settings.plugins.working')}</p>}
      <Trouble error={change.error} />
      {!running && p.log && <pre className="mb-3 max-h-48 overflow-auto rounded-lg bg-muted p-2 text-xs whitespace-pre-wrap">{p.log}</pre>}
      <Inside key={p.commit} plugin={p} {...offers} running={running} />
    </Section>
  );
}

/** One button: it says which version it brings, or looks for one. */
function Update({ plugin: p, pending, onUpdate }: { plugin: Plugin; pending: boolean; onUpdate: () => void }) {
  const { t } = useTranslation();
  const check = useQuery({
    queryKey: [...KEY, p.name, 'newer', p.version, p.commit],
    queryFn: () => request<{ version: string }>(`${at(p.name)}/newer`),
    staleTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const version = check.data?.version;
  if (version) return <Button size="sm" disabled={pending} onClick={onUpdate}>{t('settings.plugins.updateTo', { version })}</Button>;
  return (
    <>
      {check.data && !check.isFetching && <span className="text-xs text-muted-foreground">{t('settings.plugins.upToDate')}</span>}
      <Button size="sm" variant="outline" disabled={pending || check.isFetching} title={check.error?.message} onClick={() => void check.refetch()}>
        {t(`settings.plugins.${check.isFetching ? 'checking' : check.error ? 'checkFailed' : 'check'}`)}
      </Button>
    </>
  );
}

/** A plugin with a page of its own is managed there; variables and single
 *  tools are then out of the way below it. */
function Inside({ plugin: p, running, ...offers }: { plugin: Plugin; running: boolean } & Offers) {
  const { t } = useTranslation();
  const { data, error } = useQuery({ queryKey: [...KEY, p.name, 'tools', p.commit], queryFn: () => request<Tool[]>(`${at(p.name)}/tools`), enabled: running, retry: 2 });
  const tools = running ? data : undefined;
  const settings = <PluginSettings plugin={p} {...offers} />;
  if (!tools?.some((x) => x.page)) {
    return (
      <>
        {settings}
        {running && <Trouble error={error} />}
        {tools && <Tools name={p.name} tools={tools} />}
      </>
    );
  }
  const call = async (tool: string, args: unknown): Promise<ToolResult> => {
    const a = await request<Answer>(`${at(p.name)}/tools/${encodeURIComponent(tool)}`, 'POST', { arguments: args });
    return {
      content: a.content.map((c) => (c.type === 'image' ? { type: 'image', mimeType: c.mime, data: c.data } : c)),
      ...(a.data && { structuredContent: a.data }),
      isError: a.error,
    };
  };
  return (
    <>
      <div className="border-t-[0.5px] border-border py-3">
        <PluginPage src={`/api/admin/plugins${at(p.name)}/page`} title={p.title} onCall={call} />
      </div>
      {p.variables.length > 0 && <Fold label={t('settings.plugins.connection')}>{settings}</Fold>}
      <Fold label={t('settings.plugins.tools')}><Tools name={p.name} tools={tools} /></Fold>
    </>
  );
}

function Fold({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t-[0.5px] border-border">
      <button type="button" aria-expanded={open} className="flex w-full items-center gap-1.5 py-3 text-left text-sm text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)}>
        <ChevronRightIcon className={`size-4 transition-transform ${open ? 'rotate-90' : ''}`} />
        {label}
      </button>
      {open && children}
    </div>
  );
}

function PluginSettings({ plugin: p, servers, speechServer }: { plugin: Plugin } & Offers) {
  const { t } = useTranslation();
  // Only what was touched: a stored secret is never shown, so it can't be sent back.
  const [env, setEnv] = useState<Record<string, string>>({});
  const [endpoint, setEndpoint] = useState<string>();
  const [speech, setSpeech] = useState<boolean>();
  const change = useChange(() => {
    setEnv({});
    setEndpoint(undefined);
    setSpeech(undefined);
  });
  const chosen = endpoint ?? p.endpoint;
  const speaks = speech ?? p.speech;
  const ownSpeech = env.DICTATION_BASE_URL ?? p.variables.find((v) => v.name === 'DICTATION_BASE_URL')?.value;
  const preset = (v: Variable) => {
    if (v.set && v.secret) return t('settings.plugins.secretSet');
    if (chosen && (v.name === 'AI_BASE_URL' || v.name === 'AI_API_KEY')) return t('settings.plugins.fromServer');
    if (speaks && speechServer && !ownSpeech && v.name === 'DICTATION_BASE_URL') return t('settings.plugins.fromSpeech');
    return v.preset;
  };
  const dirty = Object.keys(env).length > 0 || endpoint !== undefined || speech !== undefined;
  if (p.variables.length === 0) return null;
  return (
    <div className="border-t-[0.5px] border-border py-3">
      <FormGrid>
        {p.takes_model_server && (
          <Field label={t('settings.plugins.modelServer')} hint={t('settings.plugins.modelServerHint')} className="@lg/form:col-span-2">
            <Select
              aria-label={t('settings.plugins.modelServer')}
              value={chosen}
              onChange={setEndpoint}
              options={[{ value: '', label: t('settings.plugins.noModelServer') }, ...servers.map((s) => ({ value: s.id, label: s.name }))]}
            />
          </Field>
        )}
        {p.takes_speech && (
          <Field label={t('settings.plugins.speech')} hint={t(`settings.plugins.${speechServer ? 'speechHint' : 'speechMissing'}`)} className="@lg/form:col-span-2">
            <Select
              aria-label={t('settings.plugins.speech')}
              value={speaks ? 'talos' : ''}
              onChange={(v) => setSpeech(v === 'talos')}
              options={[{ value: 'talos', label: t('settings.plugins.speechTalos') }, { value: '', label: t('settings.plugins.noModelServer') }]}
            />
          </Field>
        )}
        {p.variables.map((v) => (
          <Field key={v.name} label={v.name}>
            <Input
              type={v.secret ? 'password' : 'text'}
              autoComplete="off"
              value={env[v.name] ?? v.value}
              placeholder={preset(v)}
              onChange={(e) => setEnv({ ...env, [v.name]: e.target.value })}
            />
          </Field>
        ))}
      </FormGrid>
      <Trouble error={change.error} />
      {dirty && (
        <Button
          size="sm"
          className="mt-3"
          disabled={change.isPending}
          onClick={() => change.mutate({ path: at(p.name), method: 'PATCH', body: { env, endpoint: endpoint ?? null, speech: speech ?? null } })}
        >
          {t('settings.plugins.save')}
        </Button>
      )}
    </div>
  );
}

function Tools({ name, tools }: { name: string; tools: Tool[] }) {
  const { t } = useTranslation();
  return (
    <>
      {tools.map((tool) => <ToolRow key={tool.name} plugin={name} tool={tool} />)}
      <p className="border-t-[0.5px] border-border py-3 text-xs text-muted-foreground">{t('settings.plugins.toolsHint')}</p>
    </>
  );
}

function ToolRow({ plugin, tool }: { plugin: string; tool: Tool }) {
  const { t } = useTranslation();
  const [args, setArgs] = useState<Record<string, string>>({});
  const run = useMutation({
    // The answer may be an invitation: it goes when the page is left.
    gcTime: 0,
    mutationFn: () => {
      const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== ''));
      return request<Answer>(`${at(plugin)}/tools/${encodeURIComponent(tool.name)}`, 'POST', { arguments: given });
    },
  });
  const label = tool.title || tool.name;
  return (
    <div className="border-t-[0.5px] border-border">
      <Row label={label} hint={tool.description}>
        {tool.inputs.map((i) => (
          <Input
            key={i.name}
            className="w-40"
            aria-label={i.name}
            placeholder={i.name}
            title={i.description}
            value={args[i.name] ?? ''}
            onChange={(e) => setArgs({ ...args, [i.name]: e.target.value })}
          />
        ))}
        <Button
          size="sm"
          variant={tool.destructive ? 'destructive-outline' : 'outline'}
          disabled={run.isPending || tool.inputs.some((i) => i.required && !args[i.name])}
          onClick={async () => {
            const question = t('settings.plugins.confirmTool', { name: label });
            const options = { danger: true, action: t('settings.plugins.run') };
            if (!tool.destructive || (await askConfirm(question, options))) run.mutate();
          }}
        >
          {t('settings.plugins.run')}
        </Button>
      </Row>
      <Trouble error={run.error} />
      {run.data && (
        <div className="mb-3 space-y-2 rounded-lg bg-muted p-3">
          {run.data.content.map((c, n) => c.type === 'image'
            ? <img key={n} src={`data:${c.mime};base64,${c.data}`} alt={label} className="w-full max-w-sm rounded bg-white [image-rendering:pixelated]" />
            : (
              <div key={n} className="flex items-start gap-2">
                <pre className={`min-w-0 flex-1 text-xs break-all whitespace-pre-wrap ${run.data.error ? 'text-destructive-foreground' : ''}`}>{c.text}</pre>
                <Button size="icon-sm" variant="ghost-muted" aria-label={t('settings.plugins.copy')} title={t('settings.plugins.copy')} onClick={() => void navigator.clipboard?.writeText(lastBlock(c.text))}>
                  <CopyIcon />
                </Button>
              </div>
            ))}
          <Button size="sm" variant="ghost-muted" onClick={() => run.reset()}>{t('settings.plugins.hide')}</Button>
        </div>
      )}
    </div>
  );
}

/** A code comes after its explanation, set off by a blank line: copy just that. */
const lastBlock = (text: string) => text.trim().split(/\n\s*\n/).pop() ?? text;

function Add({ installed }: { installed: Plugin[] }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  const [branch, setBranch] = useState('');
  const look = useMutation({ mutationFn: () => request<Found>('/look', 'POST', { url, branch }) });
  const install = useChange(() => look.reset());
  const found = look.data;
  return (
    <Section title={t('settings.plugins.addTitle')} hint={t('settings.plugins.addHint')}>
      <div className="py-3">
        <FormGrid>
          <Field label={t('settings.plugins.url')} hint={t('settings.plugins.urlHint')}>
            <Input value={url} placeholder="https://github.com/…" onChange={(e) => setUrl(e.target.value)} />
          </Field>
          <Field label={t('settings.plugins.branch')} hint={t('settings.plugins.branchHint')}>
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} />
          </Field>
        </FormGrid>
        <Button size="sm" className="mt-3" disabled={!url.trim() || look.isPending} onClick={() => look.mutate()}>
          {look.isPending ? t('common.loading') : t('settings.plugins.look')}
        </Button>
        <Trouble error={look.error} />
      </div>
      {found?.plugins.length === 0 && <p className="border-t-[0.5px] border-border py-3 text-sm text-muted-foreground">{t('settings.plugins.none')}</p>}
      {found?.plugins.map((p) => (
        <Row key={p.name} label={`${p.title} ${p.version}`} hint={p.problem || `${p.description} · ${p.image}`}>
          {!p.problem && (
            <Button
              size="sm"
              disabled={install.isPending || installed.some((i) => i.name === p.name)}
              onClick={() => install.mutate({ path: '', body: { url: found.url, branch: found.branch, name: p.name } })}
            >
              {t(installed.some((i) => i.name === p.name) ? 'settings.plugins.installed' : 'settings.plugins.install')}
            </Button>
          )}
        </Row>
      ))}
      {install.isPending && <p className="py-2 text-xs text-muted-foreground">{t('settings.plugins.working')}</p>}
      <Trouble error={install.error} />
    </Section>
  );
}
