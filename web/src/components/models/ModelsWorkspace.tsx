import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, SlidersHorizontalIcon, Trash2Icon, XIcon } from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  addModelEndpoint,
  checkModelEndpoint,
  deleteModelEndpoint,
  discoverEndpoints,
  fetchAdminModelEndpoints,
  fetchModelEndpointDependents,
  fetchModels,
  testModelEndpoint,
  updateModelEndpoint,
  type AdminModelEndpoint,
  type DiscoveredEndpoint,
  type DiscoveredModel,
  type EndpointCheck,
} from '@/api/client';
import type { ModelIconInfo } from '@/api/types';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { askConfirm } from '../ui/ask';
import { AdminPage } from '../admin/AdminShell';
import { useAuth } from '../auth/AuthGate';
import { effortName } from '../EffortPicker';
import { ModelIcon } from '../ModelIcon';
import { Row, SaveBar, useSettingsDraft } from '../settings/parts';
import { ModelCapabilitiesSection, type CapabilityMap } from '../settings/ModelCapabilitiesSection';
import { Button } from '../ui/button';
import { Input, OnOff } from '../ui/misc';
import { Select } from '../ui/select';
import { toastSaved, toastText } from '../ui/toast';

/** `#/models`: the model servers. Each one is checked live when the page
 *  opens, and only what a reachable server serves right now is listed — with
 *  its display name right beside it. */
export function ModelsWorkspace() {
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat', { replace: true });
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <ModelsPage />;
}

const SERVER_LABEL: Record<string, string> = { vllm: 'vLLM', ollama: 'Ollama', lmstudio: 'LM Studio', openai: 'OpenAI-kompatibel' };

const ctxLabel = (n?: number | null) => (n ? `${n >= 1024 ? Math.round(n / 1024) + 'k' : n}` : '');

function ModelsPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const openSettings = useUi((s) => s.openSettings);
  const { data: endpoints, isLoading } = useQuery({ queryKey: ['adminModelEndpoints'], queryFn: fetchAdminModelEndpoints });
  // Brand icons per model come with the picker's list.
  const { data: pub } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const list = endpoints ?? [];
  const checks = useQueries({
    queries: list.map((e) => ({
      queryKey: ['endpointCheck', e.id],
      queryFn: async () => {
        const res = await checkModelEndpoint(e.id);
        // A check refreshes the server's model list: the pickers follow.
        void queryClient.invalidateQueries({ queryKey: ['models'] });
        return res;
      },
      enabled: e.is_enabled,
      staleTime: 60_000,
      retry: false,
      refetchOnWindowFocus: false,
    })),
  });
  const names = useSettingsDraft();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const refreshList = () => {
    void queryClient.invalidateQueries({ queryKey: ['models'] });
    void queryClient.invalidateQueries({ queryKey: ['adminModelEndpoints'] });
    void queryClient.invalidateQueries({ queryKey: ['reasoning-efforts'] });
  };
  const recheck = (id: string) => void queryClient.refetchQueries({ queryKey: ['endpointCheck', id] });
  const checkingAny = checks.some((c) => c.isFetching);

  const toggle = async (e: AdminModelEndpoint, on: boolean) => {
    try {
      await updateModelEndpoint(e.id, { is_enabled: on });
      toastText(on ? t('settings.models.endpointEnabled') : t('settings.models.endpointDisabled'));
      refreshList();
    } catch (err) {
      toastText((err as Error).message, 'error');
    }
  };
  // Deleting also resets every setting that points at this endpoint (default
  // model, fallback chains, speech), so name those in the confirmation.
  const remove = async (e: AdminModelEndpoint) => {
    const { dependents } = await fetchModelEndpointDependents(e.id).catch(() => ({ dependents: [] as string[] }));
    const question = dependents.length
      ? t('settings.models.deleteConfirmDeps', { name: e.name, deps: dependents.join(', ') })
      : t('settings.models.deleteConfirm', { name: e.name });
    if (!(await askConfirm(question, { danger: true }))) return;
    try {
      await deleteModelEndpoint(e.id);
      toastText(t('settings.models.endpointDeleted'));
      if (editingId === e.id) setEditingId(null);
      refreshList();
    } catch (err) {
      toastText((err as Error).message, 'error');
    }
  };

  const displayNames = (names.value('model_display_names') ?? {}) as Record<string, string>;
  const setName = (model: string, v: string) => {
    const next = { ...displayNames };
    if (v.trim()) next[model] = v;
    else delete next[model];
    names.setValue('model_display_names', next);
  };
  const iconsFor = (id: string) => pub?.find((p) => p.id === id)?.model_icons ?? {};

  return (
    <AdminPage
      title={t('admin.nav.models')}
      description={t('admin.desc.models')}
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={() => openSettings('ai')}>
            <SlidersHorizontalIcon /> {t('settings.models.page.defaultsLink')}
          </Button>
          <Button size="sm" variant="outline" disabled={checkingAny || list.length === 0} onClick={() => list.filter((e) => e.is_enabled).forEach((e) => recheck(e.id))}>
            <RefreshCwIcon className={cn(checkingAny && 'animate-spin')} /> {t('settings.models.page.checkAll')}
          </Button>
          <Button size="sm" onClick={() => setAdding(true)} disabled={adding}>
            <PlusIcon /> {t('settings.models.page.add')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {adding && (
          <AddEndpointCard
            known={list.map((e) => e.base_url)}
            onClose={() => setAdding(false)}
            onAdded={refreshList}
          />
        )}
        {isLoading && <p className="text-sm text-muted-foreground">{t('common.loading')}</p>}
        {!isLoading && list.length === 0 && !adding && (
          <div className="rounded-lg border border-dashed px-6 py-10 text-center">
            <p className="text-sm text-muted-foreground">{t('settings.models.noEndpoints')}</p>
            <Button size="sm" className="mt-3" onClick={() => setAdding(true)}>
              <PlusIcon /> {t('settings.models.page.add')}
            </Button>
          </div>
        )}
        {list.map((e, i) =>
          editingId === e.id ? (
            <EndpointEditor
              key={e.id}
              endpoint={e}
              onDone={() => { setEditingId(null); refreshList(); recheck(e.id); }}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <EndpointCard
              key={e.id}
              endpoint={e}
              check={checks[i]?.data}
              checking={!!checks[i]?.isFetching}
              checkError={checks[i]?.error as Error | null}
              icons={iconsFor(e.id)}
              names={displayNames}
              onName={setName}
              onCheck={() => recheck(e.id)}
              onToggle={(on) => void toggle(e, on)}
              onEdit={() => setEditingId(e.id)}
              onDelete={() => void remove(e)}
            />
          ),
        )}
      </div>
      <SaveBar
        dirty={names.dirty}
        saving={names.save.isPending}
        error={names.save.isError ? (names.save.error as Error).message : undefined}
        onSave={() => names.save.mutate()}
        onDiscard={names.discard}
      />
    </AdminPage>
  );
}

type Status = 'online' | 'empty' | 'offline' | 'off' | 'checking';

function StatusDot({ status }: { status: Status }) {
  return (
    <span
      className={cn(
        'mt-1.5 size-2 shrink-0 rounded-full',
        status === 'online' && 'bg-success',
        status === 'empty' && 'bg-warning',
        status === 'offline' && 'bg-destructive',
        status === 'off' && 'bg-muted-foreground/40',
        status === 'checking' && 'animate-pulse bg-muted-foreground/60',
      )}
    />
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="rounded bg-muted px-1.5 py-px text-2xs text-muted-foreground">{children}</span>;
}

function EndpointCard({
  endpoint: e,
  check,
  checking,
  checkError,
  icons,
  names,
  onName,
  onCheck,
  onToggle,
  onEdit,
  onDelete,
}: {
  endpoint: AdminModelEndpoint;
  check?: EndpointCheck;
  checking: boolean;
  checkError: Error | null;
  icons: Record<string, ModelIconInfo | null>;
  names: Record<string, string>;
  onName: (model: string, v: string) => void;
  onCheck: () => void;
  onToggle: (on: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const status: Status = !e.is_enabled
    ? 'off'
    : check
      ? check.status
      : checking
        ? 'checking'
        : checkError
          ? 'offline'
          : e.status;
  // Live list once checked; until then what was cached, so the card does not jump.
  const models = check ? check.models : e.models.map((id) => ({ id, context_length: null as number | null }));
  // Only what a check has just confirmed: cached names of a server that has
  // since dropped a model must not show up as if they were still there.
  const showModels = status === 'online' || status === 'empty';
  const server = check && check.server !== 'unknown' ? `${SERVER_LABEL[check.server] ?? check.server}${check.version ? ' ' + check.version.split('+')[0] : ''}` : '';

  return (
    <div className={cn('rounded-lg bg-card shadow-hairline-muted', !e.is_enabled && 'opacity-70')}>
      <div className="flex flex-wrap items-start gap-3 px-4 py-3">
        <StatusDot status={status} />
        <div className="min-w-0 basis-44 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="truncate text-sm font-medium text-strong">{e.name}</span>
            {server && <Chip>{server}</Chip>}
            {e.model_type === 'image' && <Chip>{t('settings.models.image')}</Chip>}
            {e.model_type === 'speech' && <Chip>{t('settings.models.speech')}</Chip>}
          </div>
          <div className="truncate font-mono text-xs text-muted-foreground">{e.base_url}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {t(`settings.models.page.status.${status}`)}
            {status === 'online' && check?.latency_ms != null && <> · {t('settings.models.page.latency', { ms: check.latency_ms })}</>}
            {showModels && <> · {t('settings.models.models', { count: models.length })}</>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" disabled={!e.is_enabled || checking} onClick={onCheck}>
            <RefreshCwIcon className={cn(checking && 'animate-spin')} />
            <span className="@max-lg:hidden">{t('settings.models.page.check')}</span>
          </Button>
          <OnOff
            checked={!!e.is_enabled}
            onCheckedChange={onToggle}
            aria-label={e.is_enabled ? t('settings.models.enabled') : t('settings.models.disabled')}
          />
          <Button size="icon-sm" variant="ghost" onClick={onEdit} aria-label={t('common.edit')}><PencilIcon /></Button>
          <Button size="icon-sm" variant="ghost" onClick={onDelete} aria-label={t('common.delete')}><Trash2Icon /></Button>
        </div>
      </div>
      {status === 'offline' && (
        <div className="border-t px-4 py-2 text-xs text-destructive-foreground">
          {check?.error || checkError?.message || t('settings.models.page.offlineHint')}
        </div>
      )}
      {showModels && models.length > 0 && (
        <div className="divide-y border-t">
          {models.map((m) => {
            const pinned = e.model_capabilities?.[m.id];
            const measured = e.measured_capabilities?.[m.id];
            const vision = pinned?.vision ?? measured?.vision;
            const efforts = pinned?.efforts ?? measured?.efforts ?? [];
            return (
              <div key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2">
                <ModelIcon icon={icons[m.id]} className="size-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-sm" title={m.id}>{m.id}</div>
                  {(m.context_length || vision || efforts.length > 0) && (
                    <div className="mt-0.5 flex flex-wrap gap-1">
                      {m.context_length ? <Chip>{t('settings.models.found.context', { ctx: ctxLabel(m.context_length) })}</Chip> : null}
                      {vision && <Chip>{t('settings.models.found.vision')}</Chip>}
                      {efforts.length > 0 && <Chip>{efforts.map((l) => effortName(t, l)).join(' / ')}</Chip>}
                    </div>
                  )}
                </div>
                <Input
                  className="h-7 w-full text-sm @lg:w-52"
                  aria-label={t('settings.models.page.displayName')}
                  placeholder={t('settings.models.page.displayName')}
                  title={t('settings.models.page.displayNameHint')}
                  value={names[m.id] ?? ''}
                  onChange={(ev) => onName(m.id, ev.target.value)}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Add a model server: find one on this machine, or enter its address. */
function AddEndpointCard({ known, onClose, onAdded }: { known: string[]; onClose: () => void; onAdded: () => void }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState('llm');
  const [apiKey, setApiKey] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<Array<{ base: string; item: DiscoveredEndpoint }> | null>(null);
  const [searching, setSearching] = useState(false);
  const baseOf = (u: string) => u.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '');

  const run = async (fn: () => Promise<unknown>, ok: string, after?: () => void) => {
    setMsg(null);
    setBusy(true);
    try {
      await fn();
      setMsg({ text: ok, ok: true });
      after?.();
    } catch (e) {
      setMsg({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  };
  const discover = async () => {
    setMsg(null);
    setSearching(true);
    try {
      const data = await discoverEndpoints(true);
      const have = new Set(known.map(baseOf));
      setFound(
        (data.items ?? [])
          .filter((it) => typeof it.url === 'string')
          .map((it) => ({ base: baseOf(it.url), item: it }))
          .filter((it) => !have.has(it.base)),
      );
    } catch (e) {
      setMsg({ text: (e as Error).message, ok: false });
    } finally {
      setSearching(false);
    }
  };
  const summary = (m: DiscoveredModel) => {
    if (m.chat === false) return t('settings.models.found.notChat');
    const parts: string[] = [];
    if (m.context_length) parts.push(t('settings.models.found.context', { ctx: ctxLabel(m.context_length) }));
    if (m.vision) parts.push(t('settings.models.found.vision'));
    if (m.efforts?.length) parts.push(m.efforts.map((l) => effortName(t, l)).join('/'));
    return parts.join(' · ');
  };

  return (
    <div className="rounded-lg bg-card shadow-hairline-muted">
      <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5">
        <span className="text-sm font-medium text-strong">{t('settings.models.page.addTitle')}</span>
        <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label={t('common.close')}><XIcon /></Button>
      </div>
      <div className="space-y-4 px-4 py-4">
        {/* Finding is the quick way; the address is for everything else. */}
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" disabled={searching} onClick={() => void discover()}>
            <SearchIcon className={cn(searching && 'animate-pulse')} />
            {searching ? t('settings.models.searching') : t('settings.models.discover')}
          </Button>
          <span className="text-xs text-muted-foreground">{t('settings.models.page.discoverHint')}</span>
        </div>
        {found && (
          <div className="space-y-1.5">
            {found.length === 0 && <p className="text-xs text-muted-foreground">{t('settings.models.page.foundNone')}</p>}
            {found.map(({ base, item }) => {
              const infos = item.model_info?.length ? item.model_info : item.models.map((id) => ({ id }) as DiscoveredModel);
              const speech = infos.some((m) => m.speech);
              const usable = speech || infos.some((m) => m.chat !== false);
              return (
                <div key={base} className="flex items-start justify-between gap-3 rounded-md bg-background shadow-hairline-muted px-3 py-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-sm">{base}</span>
                      {item.server && item.server !== 'unknown' && (
                        <Chip>{SERVER_LABEL[item.server] ?? item.server}{item.version ? ` ${item.version.split('+')[0]}` : ''}</Chip>
                      )}
                      {item.own_host && <Chip>{t('settings.models.found.ownHost')}</Chip>}
                    </div>
                    {infos.map((m) => (
                      <div key={m.id} className="truncate text-xs text-muted-foreground">
                        <span className="text-foreground/80">{m.id}</span>
                        {summary(m) && <> · {summary(m)}</>}
                      </div>
                    ))}
                  </div>
                  {usable ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run(() => addModelEndpoint({ baseUrl: base, modelType: speech ? 'speech' : 'llm' }), t('settings.models.endpointAdded'), () => {
                          setFound((cur) => (cur ?? []).filter((x) => x.base !== base));
                          onAdded();
                        })
                      }
                    >
                      <PlusIcon /> {t('common.add')}
                    </Button>
                  ) : (
                    <span className="shrink-0 pt-1 text-2xs text-muted-foreground">{t('settings.models.found.noChatModels')}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="space-y-2 border-t-[0.5px] border-border pt-4">
          <div className="text-xs text-muted-foreground">{t('settings.models.page.manual')}</div>
          <div className="flex flex-wrap gap-2">
            <Input
              className="min-w-0 flex-[2_1_16rem] font-mono text-sm"
              placeholder={t('settings.models.baseUrlPlaceholder')}
              aria-label={t('settings.models.baseUrl')}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <Input
              className="min-w-0 flex-[1_1_10rem]"
              type="password"
              autoComplete="off"
              placeholder={t('settings.models.apiKeyOptional')}
              aria-label={t('settings.models.apiKeyOptional')}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <Select
              className="w-40"
              value={kind}
              onChange={setKind}
              options={[{ value: 'llm', label: t('settings.models.llm') }, { value: 'image', label: t('settings.models.image') }, { value: 'speech', label: t('settings.models.speech') }]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={!url.trim() || busy}
              onClick={() =>
                void run(() => addModelEndpoint({ baseUrl: url, apiKey: apiKey || undefined, modelType: kind }), t('settings.models.endpointAdded'), () => {
                  setUrl('');
                  setApiKey('');
                  onAdded();
                })
              }
            >
              <PlusIcon /> {t('common.add')}
            </Button>
            <Button size="sm" variant="outline" disabled={!url.trim() || busy} onClick={() => void run(async () => {
              const res = await testModelEndpoint(url, apiKey || undefined);
              const n = Number(res.count ?? 0);
              if (res.status === 'offline') throw new Error(String(res.ping_error || t('settings.models.page.status.offline')));
              setMsg({ text: t('settings.models.page.testOk', { count: n }), ok: true });
            }, '')}>
              {t('common.test')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => { setUrl('http://localhost:11434'); setKind('llm'); }}>
              {t('settings.models.ollamaPreset')}
            </Button>
          </div>
          {msg && msg.text && <p className={cn('text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</p>}
        </div>
      </div>
    </div>
  );
}

/** Edit form for one endpoint. The API key never comes back to the browser,
 *  so an empty key field means "keep the current one". */
function EndpointEditor({ endpoint, onDone, onCancel }: { endpoint: AdminModelEndpoint; onDone: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(endpoint.name);
  const [baseUrl, setBaseUrl] = useState(endpoint.base_url);
  const [kind, setKind] = useState(endpoint.model_type || 'llm');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [caps, setCaps] = useState<CapabilityMap>(endpoint.model_capabilities ?? {});
  const kinds = [{ value: 'llm', label: t('settings.models.llm') }, { value: 'image', label: t('settings.models.image') }, { value: 'speech', label: t('settings.models.speech') }];
  if (!kinds.some((k) => k.value === kind)) kinds.push({ value: kind, label: kind });

  const save = async () => {
    setErr('');
    setSaving(true);
    try {
      const body: Parameters<typeof updateModelEndpoint>[1] = {
        name: name.trim(),
        base_url: baseUrl.trim(),
        model_type: kind,
        model_capabilities: caps,
      };
      if (clearKey) body.api_key = '';
      else if (apiKey.trim()) body.api_key = apiKey.trim();
      await updateModelEndpoint(endpoint.id, body);
      toastSaved();
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3 rounded-lg bg-card shadow-hairline-muted p-4">
      <Row label={t('settings.models.name')}>
        <Input className="w-64" value={name} onChange={(e) => setName(e.target.value)} />
      </Row>
      <Row label={t('settings.models.baseUrl')}>
        <Input className="w-64" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={t('settings.models.baseUrlPlaceholder')} />
      </Row>
      <Row label={t('settings.models.type')}>
        <Select className="w-64" value={kind} onChange={setKind} options={kinds} />
      </Row>
      <Row label={t('settings.models.apiKey')}>
        <Input
          className="w-64"
          type="password"
          value={apiKey}
          disabled={clearKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={endpoint.has_key ? t('settings.models.apiKeyUnchanged') : t('settings.models.apiKeyOptional')}
        />
      </Row>
      {endpoint.has_key && (
        <Row label={t('settings.models.removeKey')}>
          <OnOff checked={clearKey} onCheckedChange={setClearKey} />
        </Row>
      )}
      {kind !== 'speech' && <div className="space-y-2 border-t-[0.5px] border-border pt-3">
        <div className="space-y-0.5">
          <div className="text-sm text-foreground">{t('settings.models.caps.title')}</div>
          <p className="text-sm leading-snug text-muted-foreground">{t('settings.models.caps.hint')}</p>
        </div>
        <ModelCapabilitiesSection
          endpointId={endpoint.id}
          models={endpoint.models}
          value={caps}
          onChange={setCaps}
          measured={endpoint.measured_capabilities}
        />
      </div>}
      {err && <p className="px-1 text-xs text-destructive-foreground">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={saving || !baseUrl.trim()} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.saveChanges')}
        </Button>
      </div>
    </div>
  );
}
