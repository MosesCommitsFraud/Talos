import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpCircleIcon,
  CheckCircle2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  LogInIcon,
  LogOutIcon,
  PlugZapIcon,
  RefreshCwIcon,
  Undo2Icon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  cancelClaudeLogin,
  checkClaudeReleases,
  fetchClaudeStatus,
  fetchConfig,
  removeClaudeToken,
  saveClaudeToken,
  saveConfig,
  sendClaudeCode,
  startClaudeLogin,
  switchToBundledCli,
  testClaude,
  updateClaudeCli,
  type ClaudeStatus,
  type Config,
  type ConfigSchema,
  type Grade,
} from '@/api/modeltest';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Field, FormGrid, Input, Switch } from '../ui/misc';
import { Select } from '../ui/select';
import { toastText } from '../ui/toast';

export const GRADE_KEYS: (keyof Grade)[] = [
  'solved',
  'score',
  'completeness',
  'expected_tools_used',
  'hallucination',
  'rule_violations',
  'loop',
  'skill_followed',
  'rag_source_found',
  'rag_citations_correct',
  'rag_coverage',
  'maf_correct',
  'note',
];

const LIMIT_KEYS = [
  'runs',
  'turn_timeout_min',
  'question_timeout_min',
  'run_max_hours',
  'pause_between_turns_s',
  'pause_between_questions_s',
  'grade_timeout_min',
  'limit_max_wait_min',
];

/** Number fields for the time limits, shared with the start dialog. */
export function LimitFields({
  schema,
  values,
  onChange,
}: {
  schema: ConfigSchema;
  values: Config;
  onChange: (key: string, value: number | string | boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <FormGrid>
      {LIMIT_KEYS.filter((k) => schema.numbers[k]).map((k) => (
        <Field key={k} label={t(`modelTest.fields.${k}`)} hint={`${schema.numbers[k].min}–${schema.numbers[k].max}`}>
          <Input
            type="number"
            min={schema.numbers[k].min}
            max={schema.numbers[k].max}
            value={String(values[k] ?? schema.numbers[k].default)}
            onChange={(e) => onChange(k, Number(e.target.value))}
          />
        </Field>
      ))}
      <Field label={t('modelTest.fields.reasoning_effort')}>
        <Select
          value={String(values.reasoning_effort ?? 'low')}
          onChange={(v) => onChange('reasoning_effort', v)}
          options={(schema.choices.reasoning_effort?.options ?? []).map((o) => ({ value: o, label: o }))}
        />
      </Field>
    </FormGrid>
  );
}

/** Claude sign-in for the grader, grader options and time limits. */
export function SettingsTab() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: config } = useQuery({ queryKey: ['modeltest-config'], queryFn: fetchConfig });
  const [draft, setDraft] = useState<Config>({});
  useEffect(() => {
    if (config) setDraft(config.values);
  }, [config]);
  const save = useMutation({
    mutationFn: () => saveConfig(draft),
    onSuccess: (r) => {
      qc.setQueryData(['modeltest-config'], r);
      toastText(t('modelTest.settings.saved'));
    },
    onError: (e: Error) => toastText(e.message, 'error'),
  });
  const set = (k: string, v: number | string | boolean) => setDraft((prev) => ({ ...prev, [k]: v }));
  return (
    <div className="space-y-8">
      <ClaudeCard model={String(draft.grader_model ?? 'opus')} />
      {config && (
        <section className="space-y-4">
          <div>
            <h2 className="text-base font-semibold text-strong">{t('modelTest.settings.grader')}</h2>
          </div>
          <FormGrid>
            <Field label={t('modelTest.settings.graderModel')}>
              <Select
                value={String(draft.grader_model ?? 'opus')}
                onChange={(v) => set('grader_model', v)}
                options={(config.schema.choices.grader_model?.options ?? []).map((o) => ({ value: o, label: o }))}
              />
            </Field>
            <Field label={t('modelTest.settings.graderEffort')}>
              <Select
                value={String(draft.grader_effort ?? 'medium')}
                onChange={(v) => set('grader_effort', v)}
                options={(config.schema.choices.grader_effort?.options ?? []).map((o) => ({ value: o, label: o }))}
              />
            </Field>
          </FormGrid>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={!!draft.grader_enabled} onCheckedChange={(v) => set('grader_enabled', v)} />
            {t('modelTest.settings.graderEnabled')}
          </label>
          <label className="flex items-start gap-2 text-sm">
            <Switch checked={!!draft.grader_web_check} onCheckedChange={(v) => set('grader_web_check', v)} />
            <span>
              {t('modelTest.settings.webCheck')}
              <span className="block text-xs text-muted-foreground">{t('modelTest.settings.webCheckHint')}</span>
            </span>
          </label>
          <div>
            <h2 className="text-base font-semibold text-strong">{t('modelTest.settings.limits')}</h2>
            <p className="text-sm text-muted-foreground">{t('modelTest.settings.limitsHint')}</p>
          </div>
          <LimitFields schema={config.schema} values={draft} onChange={set} />
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </section>
      )}
    </div>
  );
}

function ClaudeCard({ model }: { model: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: status } = useQuery({
    queryKey: ['modeltest-claude'],
    queryFn: fetchClaudeStatus,
    refetchInterval: (q) =>
      ['starting', 'waiting_code', 'checking'].includes(q.state.data?.login.state ?? '') ||
      q.state.data?.update?.state === 'downloading'
        ? 2000
        : false,
  });
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const refresh = () => qc.invalidateQueries({ queryKey: ['modeltest-claude'] });
  const onError = (e: Error) => {
    toastText(e.message, 'error');
    refresh();
  };
  const login = useMutation({ mutationFn: startClaudeLogin, onSuccess: refresh, onError });
  const send = useMutation({
    mutationFn: () => sendClaudeCode(code),
    onSuccess: (s) => {
      setCode('');
      refresh();
      if (s.state === 'done') toastText(t('modelTest.settings.signedIn'));
      else if (s.state === 'failed') toastText(s.error || t('modelTest.settings.loginFailed'), 'error');
    },
    onError,
  });
  const cancel = useMutation({ mutationFn: cancelClaudeLogin, onSuccess: refresh });
  const paste = useMutation({
    mutationFn: () => saveClaudeToken(token),
    onSuccess: () => {
      setToken('');
      refresh();
      toastText(t('modelTest.settings.signedIn'));
    },
    onError,
  });
  const logout = useMutation({ mutationFn: removeClaudeToken, onSuccess: refresh });
  const test = useMutation({
    mutationFn: () => testClaude(model),
    onSuccess: (r) => toastText(t('modelTest.settings.testOk', { reply: r.reply, model: r.model })),
    onError: (e: Error) => toastText(e.message, 'error'),
  });

  // Tell once when a download started here ends.
  const updateState = status?.update?.state ?? 'idle';
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    if (!watching || updateState === 'downloading') return;
    setWatching(false);
    if (updateState === 'done') toastText(t('modelTest.settings.updated', { version: status?.update?.version }));
    else if (updateState === 'failed') toastText(t('modelTest.settings.updateFailed', { error: status?.update?.error }), 'error');
  }, [watching, updateState, status?.update?.version, status?.update?.error, t]);

  const info = status?.status;
  const signedIn = !!status?.token.present || !!status?.saved_login;
  const loginState = status?.login.state ?? 'idle';
  return (
    <section className="space-y-4 rounded-xl border p-4">
      <div>
        <h2 className="text-base font-semibold text-strong">{t('modelTest.settings.claude')}</h2>
        <p className="text-sm text-muted-foreground">{t('modelTest.settings.claudeHint')}</p>
      </div>
      {status && !status.cli && <p className="text-sm text-destructive-foreground">{t('modelTest.settings.cliMissing')}</p>}

      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t('modelTest.settings.account')}</dt>
        <dd className="min-w-0">
          {signedIn ? (
            <>
              <span className="font-medium text-success">{t('modelTest.settings.signedIn')}</span>
              {info?.email && (
                <>
                  {' · '}
                  <Hidden value={info.email} />
                </>
              )}
            </>
          ) : (
            <span className="text-muted-foreground">{t('modelTest.settings.notSignedIn')}</span>
          )}
        </dd>
        {signedIn && (info?.subscriptionType || info?.planTier) && (
          <>
            <dt className="text-muted-foreground">{t('modelTest.settings.plan')}</dt>
            <dd>{planLabel(info.subscriptionType, info.planTier)}</dd>
          </>
        )}
        {signedIn && info?.orgName && (
          <>
            <dt className="text-muted-foreground">{t('modelTest.settings.org')}</dt>
            <dd className="min-w-0">
              <Hidden value={info.orgName} />
            </dd>
          </>
        )}
        {signedIn && (
          <>
            <dt className="text-muted-foreground">{t('modelTest.settings.signInKind')}</dt>
            <dd>
              {status?.token.present ? (
                <>
                  {t('modelTest.settings.methodToken')}
                  {status.token.source && <span className="text-muted-foreground"> · {status.token.source}</span>}
                  {status.token.expires_at && (
                    <span className="text-muted-foreground">
                      {' · '}
                      {t('modelTest.settings.validUntil', { date: formatDay(status.token.expires_at * 1000) })}
                    </span>
                  )}
                </>
              ) : (
                <>
                  {t('modelTest.settings.methodLogin')}
                  {info?.loginExpiresAt && (
                    <span className="text-muted-foreground">
                      {' · '}
                      {t('modelTest.settings.validUntil', { date: formatDay(Date.parse(info.loginExpiresAt)) })}
                    </span>
                  )}
                </>
              )}
            </dd>
          </>
        )}
        {status?.cli_info && (
          <>
            <dt className="text-muted-foreground">{t('modelTest.settings.cli')}</dt>
            <dd>
              <CliRow status={status} onStarted={() => setWatching(true)} refresh={refresh} />
            </dd>
          </>
        )}
      </dl>
      {signedIn && status?.token.present && !info?.email && (
        <p className="text-xs text-muted-foreground">{t('modelTest.settings.tokenNoAccount')}</p>
      )}

      {loginState === 'waiting_code' || loginState === 'checking' ? (
        <div className="space-y-2 rounded-lg bg-foreground/[0.03] p-3 text-sm">
          <p>{t('modelTest.settings.openLink')}</p>
          {status?.login.url && (
            <a href={status.login.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 break-all text-primary underline">
              <ExternalLinkIcon className="size-4 shrink-0" /> {t('modelTest.settings.linkLabel')}
            </a>
          )}
          <Field label={t('modelTest.settings.codeLabel')}>
            <Input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" />
          </Field>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => send.mutate()} disabled={!code.trim() || send.isPending || loginState === 'checking'}>
              {t('modelTest.settings.sendCode')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => cancel.mutate()}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => login.mutate()} disabled={login.isPending}>
            <LogInIcon className="size-4" /> {signedIn ? t('modelTest.settings.signInAgain') : t('modelTest.settings.signIn')}
          </Button>
          {signedIn && (
            <>
              <Button variant="outline" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
                <PlugZapIcon className="size-4" /> {t('modelTest.settings.test')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => logout.mutate()} disabled={logout.isPending}>
                <LogOutIcon className="size-4" /> {t('modelTest.settings.signOut')}
              </Button>
            </>
          )}
        </div>
      )}
      {loginState === 'failed' && status?.login.error && (
        <p className="text-sm text-destructive-foreground">{status.login.error}</p>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">{t('modelTest.settings.pasteToken')}</summary>
        <p className="mt-2 text-muted-foreground">{t('modelTest.settings.pasteTokenHint')}</p>
        <div className="mt-2 flex gap-2">
          <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="sk-ant-oat01-…" autoComplete="off" />
          <Button size="sm" variant="outline" onClick={() => paste.mutate()} disabled={!token.trim()}>
            {t('common.save')}
          </Button>
        </div>
      </details>
      <p className="text-xs text-muted-foreground">{t('modelTest.settings.notice')}</p>
    </section>
  );
}

/** CLI version, where it comes from, and the update controls. */
function CliRow({ status, onStarted, refresh }: { status: ClaudeStatus; onStarted: () => void; refresh: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const onError = (e: Error) => {
    toastText(e.message, 'error');
    refresh();
  };
  const check = useMutation({
    mutationFn: checkClaudeReleases,
    onSuccess: (releases) => {
      qc.setQueryData<ClaudeStatus>(['modeltest-claude'], (old) => (old ? { ...old, releases } : old));
      if (releases.error) toastText(releases.error, 'error');
    },
    onError,
  });
  const update = useMutation({
    mutationFn: () => updateClaudeCli('latest'),
    onSuccess: () => {
      onStarted();
      refresh();
    },
    onError,
  });
  const bundled = useMutation({ mutationFn: switchToBundledCli, onSuccess: refresh, onError });

  const cli = status.cli_info!;
  const latest = status.releases?.latest;
  const outdated = !!(cli.version && latest && compareVersions(latest, cli.version) > 0);
  const upd = status.update;
  const busy = upd?.state === 'downloading';
  const mb = (n?: number) => String(Math.round((n ?? 0) / 1e6));
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono">{cli.version ?? '–'}</span>
        {cli.source && <span className="text-muted-foreground">· {t(`modelTest.settings.cliSource.${cli.source}`)}</span>}
        {latest &&
          (outdated ? (
            <span className="inline-flex items-center gap-1 font-medium text-warning">
              <ArrowUpCircleIcon className="size-4" /> {t('modelTest.settings.updateAvailable', { version: latest })}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-success">
              <CheckCircle2Icon className="size-4" /> {t('modelTest.settings.upToDate')}
            </span>
          ))}
      </div>
      {status.releases?.latest && status.releases.stable && (
        <p className="text-xs text-muted-foreground">
          {t('modelTest.settings.releases', { latest: status.releases.latest, stable: status.releases.stable })}
        </p>
      )}
      {busy ? (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">
            {t('modelTest.settings.downloading', { version: upd?.version, done: mb(upd?.done), total: mb(upd?.total) || '?' })}
          </p>
          <div className="h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-foreground/10">
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${upd?.total ? Math.min(100, ((upd.done ?? 0) / upd.total) * 100) : 5}%` }}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {outdated && (
            <Button size="sm" onClick={() => update.mutate()} disabled={update.isPending}>
              <DownloadIcon className="size-4" /> {t('modelTest.settings.update', { version: latest })}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => check.mutate()} disabled={check.isPending}>
            <RefreshCwIcon className={cn('size-4', check.isPending && 'animate-spin')} /> {t('modelTest.settings.checkUpdates')}
          </Button>
          {cli.source === 'installed' && (
            <Button variant="ghost" size="sm" onClick={() => bundled.mutate()} disabled={bundled.isPending}>
              <Undo2Icon className="size-4" /> {t('modelTest.settings.useBundled')}
            </Button>
          )}
        </div>
      )}
      {upd?.state === 'failed' && upd.error && <p className="text-xs text-destructive-foreground">{upd.error}</p>}
      {status.releases?.error && <p className="text-xs text-muted-foreground">{status.releases.error}</p>}
    </div>
  );
}

/** A value shown blurred until clicked, like an e-mail address on a shared screen. */
function Hidden({ value }: { value: string }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setShown((v) => !v)}
      title={shown ? t('modelTest.settings.hide') : t('modelTest.settings.reveal')}
      aria-label={shown ? value : t('modelTest.settings.reveal')}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md align-bottom outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className={cn('truncate transition-[filter]', !shown && 'blur-[5px] select-none')}>{value}</span>
      {shown ? (
        <EyeOffIcon className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <EyeIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
    </button>
  );
}

/** "max_5x" → "Max 5x", "pro" → "Pro". */
export function planLabel(subscription?: string, tier?: string): string {
  const raw = tier || subscription || '';
  return raw
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

function formatDay(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : '–';
}
