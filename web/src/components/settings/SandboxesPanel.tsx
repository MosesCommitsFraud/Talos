import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDownIcon, DownloadIcon, Trash2Icon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteSandboxStorage,
  fetchSandboxFiles,
  fetchSandboxOverview,
  fetchSandboxStorage,
  sandboxDownloadUrl,
  sandboxZipUrl,
  setSandboxDefaultQuota,
  setSandboxQuota,
  type SandboxAccountRow,
} from '@/api/client';
import { cn } from '@/lib/utils';
import { toastText } from '../ui/toast';
import { askConfirm } from '../ui/ask';
import { Page, Row, Section } from './parts';
import { Button } from '../ui/button';
import { Input } from '../ui/misc';
import { Select } from '../ui/select';

type SortKey = 'size' | 'name' | 'recent';

/** Search, sort and a count above a long list, so hundreds of entries stay usable. */
function ListTools({
  query,
  onQuery,
  sort,
  onSort,
  sorts,
  shown,
  total,
}: {
  query: string;
  onQuery: (q: string) => void;
  sort: SortKey;
  onSort: (s: SortKey) => void;
  sorts: SortKey[];
  shown: number;
  total: number;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-2 py-2.5">
      <Input
        className="h-7 w-56 text-xs"
        value={query}
        placeholder={t('settings.sandboxes.search')}
        aria-label={t('settings.sandboxes.search')}
        onChange={(e) => onQuery(e.target.value)}
      />
      <Select
        size="sm"
        className="w-44"
        value={sort}
        onChange={(v) => onSort(v as SortKey)}
        options={sorts.map((k) => ({ value: k, label: t(`settings.sandboxes.sort_${k}`) }))}
      />
      <span className="ml-auto text-2xs tabular-nums text-muted-foreground">
        {shown < total ? t('settings.sandboxes.showing', { shown, total }) : t('settings.sandboxes.count', { count: total })}
      </span>
    </div>
  );
}

/** How many of a long list are rendered; more on request. */
function useLimit(step: number, ...resetOn: unknown[]) {
  const [limit, setLimit] = useState(step);
  const key = JSON.stringify(resetOn);
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) {
    setLastKey(key);
    setLimit(step);
  }
  return [limit, () => setLimit((l) => l + step)] as const;
}

function MoreButton({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const { t } = useTranslation();
  if (shown >= total) return null;
  return (
    <button type="button" className="w-full py-1.5 text-center text-2xs text-muted-foreground hover:text-foreground" onClick={onMore}>
      {t('settings.sandboxes.more', { count: total - shown })}
    </button>
  );
}

const matches = (q: string, ...texts: Array<string | undefined>) => {
  const needle = q.trim().toLowerCase();
  return !needle || texts.some((x) => (x ?? '').toLowerCase().includes(needle));
};

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** Settings → Sandboxes: storage per user and project, files, limits. */
export function SandboxesPanel() {
  const { t } = useTranslation();
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['admin-sandboxes'], queryFn: fetchSandboxOverview });
  const [defaultMb, setDefaultMb] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('size');
  const [limit, more] = useLimit(50, query, sort);

  if (isLoading) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;
  if (error || !data) {
    return (
      <Page>
        <p className="text-sm text-destructive-foreground">{(error as Error | null)?.message ?? t('settings.sandboxes.unavailable')}</p>
      </Page>
    );
  }
  if (!data.enabled) return <Page><p className="text-sm text-muted-foreground">{t('settings.sandboxes.disabled')}</p></Page>;

  const shownDefault = defaultMb ?? String(data.default_mb || '');
  const saveDefault = async () => {
    setBusy(true);
    try {
      await setSandboxDefaultQuota(Number(shownDefault || 0));
      setDefaultMb(null);
      void refetch();
    } catch (e) {
      toastText((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page>
      <Section
        title={t('settings.sandboxes.limitTitle')}
        hint={t(data.mode === 'per-account' ? 'settings.sandboxes.modePerAccount' : 'settings.sandboxes.modeShared')}
      >
        <Row label={t('settings.sandboxes.defaultLimit')} hint={t('settings.sandboxes.limitHint')}>
          <Input
            className="w-28"
            inputMode="numeric"
            value={shownDefault}
            placeholder="0"
            aria-label={t('settings.sandboxes.defaultLimit')}
            onChange={(e) => setDefaultMb(e.target.value.replace(/[^0-9]/g, ''))}
          />
          <span className="text-xs text-muted-foreground">MB {t('settings.sandboxes.zeroIsNone')}</span>
          <Button size="sm" disabled={busy || defaultMb === null} onClick={() => void saveDefault()}>
            {t('settings.sandboxes.save')}
          </Button>
        </Row>
      </Section>

      <Section title={t('settings.sandboxes.accountsTitle')}>
        {(() => {
          const rows = data.accounts
            .filter((r) => matches(query, r.label, r.account))
            .sort((a, b) =>
              sort === 'name'
                ? a.label.localeCompare(b.label)
                : (b.usage_bytes ?? -1) - (a.usage_bytes ?? -1),
            );
          return (
            <>
              <ListTools query={query} onQuery={setQuery} sort={sort} onSort={setSort} sorts={['size', 'name']} shown={Math.min(limit, rows.length)} total={rows.length} />
              <div className="border-t-[0.5px] border-border">
                {rows.slice(0, limit).map((row) => (
            <AccountRow
              key={row.account}
              row={row}
              ownMb={data.per_account_mb[row.account]}
              defaultMb={data.default_mb}
              open={open === row.account}
              onToggle={() => setOpen((o) => (o === row.account ? null : row.account))}
              onChanged={() => void refetch()}
            />
                ))}
              </div>
              <MoreButton shown={Math.min(limit, rows.length)} total={rows.length} onMore={more} />
            </>
          );
        })()}
      </Section>
    </Page>
  );
}

function UsageBar({ used, quota }: { used: number | null | undefined; quota: number }) {
  if (!quota || used === null || used === undefined) return null;
  const pct = Math.min(100, Math.round((used / quota) * 100));
  return (
    <span className="block h-1.5 w-20 overflow-hidden rounded-full bg-muted" title={`${pct} %`}>
      <span
        className={cn('block h-full rounded-full', pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary')}
        style={{ width: `${pct}%` }}
      />
    </span>
  );
}

function AccountRow({
  row,
  ownMb,
  defaultMb,
  open,
  onToggle,
  onChanged,
}: {
  row: SandboxAccountRow;
  ownMb: number | undefined;
  defaultMb: number;
  open: boolean;
  onToggle: () => void;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  // One compact line per account, so a long list stays scannable; the own
  // limit and the files are in the opened row.
  return (
    <div className={cn('-mx-4 border-b-[0.5px] border-border last:border-b-0', open && 'bg-accent/20')}>
      <button
        type="button"
        className="grid w-full grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-left hover:bg-accent/40 @lg:grid-cols-[1rem_minmax(0,1fr)_auto_auto]"
        onClick={onToggle}
        aria-expanded={open}
      >
        <ChevronDownIcon className={cn('size-4 transition-transform', open && 'rotate-180')} />
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="max-w-full truncate text-sm font-medium" title={row.label}>{row.label}</span>
          <span className="min-w-0 text-2xs text-muted-foreground">
            {t(`settings.sandboxes.kind_${row.kind}`)}
            {row.state && row.state !== 'shared' ? ` · ${t(`settings.sandboxes.state_${row.state}`, { defaultValue: row.state })}` : ''}
            {ownMb !== undefined ? ` · ${t('settings.sandboxes.ownLimitShort')}` : ''}
          </span>
        </span>
        <span className="text-right @lg:w-36 text-xs tabular-nums text-muted-foreground">
          {formatBytes(row.usage_bytes)}
          {row.quota_bytes ? ` / ${formatBytes(row.quota_bytes)}` : ''}
        </span>
        <span className="w-20 @max-lg:hidden">
          <UsageBar used={row.usage_bytes} quota={row.quota_bytes} />
        </span>
      </button>
      {open && (
        <>
          <QuotaEditor account={row.account} label={row.label} ownMb={ownMb} defaultMb={defaultMb} onChanged={onChanged} />
          <AccountDetail account={row.account} onChanged={onChanged} />
        </>
      )}
    </div>
  );
}

function QuotaEditor({
  account,
  label,
  ownMb,
  defaultMb,
  onChanged,
}: {
  account: string;
  label: string;
  ownMb: number | undefined;
  defaultMb: number;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [mb, setMb] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = mb ?? (ownMb === undefined ? '' : String(ownMb));
  const save = async () => {
    setBusy(true);
    try {
      await setSandboxQuota(account, shown === '' ? null : Number(shown));
      setMb(null);
      onChanged();
    } catch (e) {
      toastText((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2">
      <span className="text-xs">{t('settings.sandboxes.ownLimitLabel')}</span>
      <Input
        className="h-7 w-24 text-xs"
        inputMode="numeric"
        value={shown}
        placeholder={String(defaultMb || 0)}
        aria-label={t('settings.sandboxes.ownLimit', { name: label })}
        onChange={(e) => setMb(e.target.value.replace(/[^0-9]/g, ''))}
      />
      <span className="text-2xs text-muted-foreground">
        MB · {t('settings.sandboxes.ownLimitHint', { mb: defaultMb || 0 })}
      </span>
      <Button size="sm" variant="outline" disabled={busy || mb === null} onClick={() => void save()}>
        {t('settings.sandboxes.save')}
      </Button>
    </div>
  );
}

function AccountDetail({ account, onChanged }: { account: string; onChanged: () => void }) {
  const { t } = useTranslation();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['admin-sandbox-storage', account],
    queryFn: () => fetchSandboxStorage(account),
  });
  const [openWs, setOpenWs] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('recent');
  const [limit, more] = useLimit(30, query, sort);

  const remove = async (workspace?: string, path?: string, confirmText?: string) => {
    if (confirmText && !(await askConfirm(confirmText, { danger: true }))) return;
    setBusy(true);
    try {
      await deleteSandboxStorage(account, workspace, path);
      void refetch();
      void queryClient.invalidateQueries({ queryKey: ['admin-sandbox-files', account] });
      onChanged();
    } catch (e) {
      toastText((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  if (isLoading) return <p className="border-t px-3 py-2 text-xs text-muted-foreground">{t('settings.sandboxes.starting')}</p>;
  if (error || !data) return <p className="border-t px-3 py-2 text-xs text-destructive-foreground">{(error as Error | null)?.message}</p>;

  return (
    <div className="space-y-2 border-t px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {t('settings.sandboxes.summary', { size: formatBytes(data.usage_bytes), count: data.workspaces.length })}
        </span>
        <span className="flex-1" />
        <a className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" href={sandboxZipUrl(account)} download>
          <DownloadIcon className="size-3.5" />
          {t('settings.sandboxes.downloadAll')}
        </a>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || data.usage_bytes === 0}
          onClick={() => void remove(undefined, undefined, t('settings.sandboxes.confirmClear', { name: data.label }))}
        >
          <Trash2Icon />
          {t('settings.sandboxes.clearAll')}
        </Button>
      </div>
      {data.workspaces.length === 0 && <p className="text-xs text-muted-foreground">{t('settings.sandboxes.empty')}</p>}
      {(() => {
        const list = data.workspaces
          .filter((w) => matches(query, w.name, w.id, w.orphaned ? t('settings.sandboxes.orphaned', { id: w.id.slice(0, 8) }) : ''))
          .sort((a, b) =>
            sort === 'name'
              ? (a.name || '~').localeCompare(b.name || '~')
              : sort === 'size'
                ? b.bytes - a.bytes
                : b.modified - a.modified,
          );
        return (
          <>
            {data.workspaces.length > 8 && (
              <ListTools query={query} onQuery={setQuery} sort={sort} onSort={setSort} sorts={['recent', 'size', 'name']} shown={Math.min(limit, list.length)} total={list.length} />
            )}
            <div className="scroll-fade max-h-[28rem] space-y-1.5 overflow-y-auto">
      {list.slice(0, limit).map((ws) => (
        <div key={ws.id} className="rounded-md bg-background shadow-hairline-muted">
          <div className="flex flex-wrap items-center gap-2 px-2.5 py-1.5">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={() => setOpenWs((o) => (o === ws.id ? null : ws.id))}>
              <ChevronDownIcon className={cn('size-3.5 shrink-0 transition-transform', openWs === ws.id && 'rotate-180')} />
              <span className={cn('truncate text-xs', ws.orphaned && 'italic text-muted-foreground')}>
                {ws.orphaned ? t('settings.sandboxes.orphaned', { id: ws.id.slice(0, 8) }) : ws.name}
              </span>
            </button>
            <span className="text-2xs tabular-nums text-muted-foreground">
              {t('settings.sandboxes.files', { count: ws.files })} · {formatBytes(ws.bytes)}
            </span>
            <a className="text-muted-foreground hover:text-foreground" href={sandboxZipUrl(account, ws.id)} download title={t('settings.sandboxes.downloadZip')}>
              <DownloadIcon className="size-3.5" />
            </a>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground disabled:opacity-50"
              disabled={busy}
              title={t('settings.sandboxes.clearWorkspace')}
              onClick={() => void remove(ws.id, undefined, t('settings.sandboxes.confirmWorkspace', { name: ws.name || ws.id.slice(0, 8) }))}
            >
              <Trash2Icon className="size-3.5" />
            </button>
          </div>
          {openWs === ws.id && <FileList account={account} workspace={ws.id} onDelete={(p) => void remove(ws.id, p)} busy={busy} />}
        </div>
      ))}
              <MoreButton shown={Math.min(limit, list.length)} total={list.length} onMore={more} />
            </div>
          </>
        );
      })()}
    </div>
  );
}

function FileList({ account, workspace, onDelete, busy }: { account: string; workspace: string; onDelete: (path: string) => void; busy: boolean }) {
  const { t } = useTranslation();
  const { data, isLoading } = useQuery({
    queryKey: ['admin-sandbox-files', account, workspace],
    queryFn: () => fetchSandboxFiles(account, workspace),
  });
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('size');
  const [limit, more] = useLimit(100, query, sort);
  if (isLoading || !data) return <p className="border-t px-2.5 py-1.5 text-2xs text-muted-foreground">{t('common.loading')}</p>;
  if (data.files.length === 0) return <p className="border-t px-2.5 py-1.5 text-2xs text-muted-foreground">{t('settings.sandboxes.noFiles')}</p>;
  const files = data.files
    .filter((f) => matches(query, f.path))
    .sort((a, b) =>
      sort === 'name' ? a.path.localeCompare(b.path) : sort === 'size' ? b.bytes - a.bytes : b.modified - a.modified,
    );
  return (
    <div className="border-t px-2.5 pt-1.5">
      {data.files.length > 10 && (
        <ListTools query={query} onQuery={setQuery} sort={sort} onSort={setSort} sorts={['size', 'name', 'recent']} shown={Math.min(limit, files.length)} total={files.length} />
      )}
      <div className="scroll-fade max-h-80 overflow-y-auto">
        {files.slice(0, limit).map((f) => {
          const cut = f.path.lastIndexOf('/');
          const dir = cut >= 0 ? f.path.slice(0, cut + 1) : '';
          const name = cut >= 0 ? f.path.slice(cut + 1) : f.path;
          return (
            <div key={f.path} className="flex items-center gap-2 rounded py-1 pr-1 text-2xs hover:bg-accent/50" title={f.path}>
              <span className="min-w-0 flex-1 truncate font-mono">
                {dir && <span className="text-muted-foreground">{dir}</span>}
                <span>{name}</span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(f.bytes)}</span>
              <a className="shrink-0 text-muted-foreground hover:text-foreground" href={sandboxDownloadUrl(account, workspace, f.path)} download title={t('settings.sandboxes.download')}>
                <DownloadIcon className="size-3.5" />
              </a>
              <button type="button" className="shrink-0 text-muted-foreground hover:text-foreground disabled:opacity-50" disabled={busy} title={t('settings.sandboxes.delete')} onClick={() => onDelete(f.path)}>
                <Trash2Icon className="size-3.5" />
              </button>
            </div>
          );
        })}
        <MoreButton shown={Math.min(limit, files.length)} total={files.length} onMore={more} />
      </div>
      {data.truncated && <p className="py-1 text-2xs text-muted-foreground">{t('settings.sandboxes.truncated')}</p>}
    </div>
  );
}
