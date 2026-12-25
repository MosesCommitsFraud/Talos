import { Download, File, Folder, RefreshCw, Trash2, Upload } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const Terminal = lazy(() => import('./DeviceTerminal'));
const base = '/api/admin/device';
const button = 'inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 hover:bg-accent disabled:opacity-50';
const icon = 'rounded-md p-2 hover:bg-accent disabled:opacity-50';
type Entry = { name: string; kind: 'file' | 'dir' | 'other'; size: number; modified: number };
type Listing = { entries: Entry[]; free: number | null; total: number | null };
type Status = { files: boolean; shell: boolean };

function bytes(n: number) {
  const scale = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return (n / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
    ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale];
}

async function api(url: string, init?: RequestInit) {
  const res = await fetch(base + url, { cache: 'no-store', ...init });
  if (!res.ok) throw res.status;
  return res.json();
}

export function DevicePanel() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>();
  const [shell, setShell] = useState(false);
  const [path, setPath] = useState('/');
  const [listing, setListing] = useState<Listing>();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'name' | 'size' | 'modified'>('name');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const upload = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    api('/status', { signal: controller.signal }).then(setStatus).catch(() => {
      if (!controller.signal.aborted) setError('failed');
    });
    return () => controller.abort();
  }, []);

  async function load(next: string, change?: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await change?.();
      const data = await api('/files?path=' + encodeURIComponent(next));
      setListing(data);
      setPath(next);
      if (next !== path) setFilter('');
    } catch (e) {
      setError(e === 409 ? 'conflict' : 'failed');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (status?.files && !shell) void load(path);
  }, [status, shell]);

  const child = (name: string) => (path === '/' ? '' : path) + '/' + name;
  const entries = listing?.entries.filter(e => e.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => sort === 'name'
      ? Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name)
      : b[sort] - a[sort]) ?? [];
  const parts = path.split('/');
  return (
    <section className="space-y-4 px-4 pb-8 text-sm sm:px-10" aria-busy={busy}>
      {status?.shell && <div className="flex gap-2">
        {(['files', 'shell'] as const).map(key => (
          <button key={key} className={button + ' aria-pressed:bg-accent'} disabled={busy}
            aria-pressed={shell === (key === 'shell')} onClick={() => setShell(key === 'shell')}>
            {t('admin.device.' + key)}
          </button>
        ))}
      </div>}
      {shell ? <Suspense fallback="…"><Terminal /></Suspense> : <>
        {error && <p role="alert" className="text-destructive">{t('admin.device.' + error)}</p>}
        {status && !status.files && <p>{t('admin.device.disabled')}</p>}
        {status?.files && <>
          <div className="flex flex-wrap items-center gap-2">
            <nav className="flex min-w-0 flex-1 flex-wrap items-center font-mono">
              {(path === '/' ? [''] : parts).map((part, i) => (
                <button key={i} className="break-all rounded px-1 py-1 hover:bg-accent" disabled={busy}
                  onClick={() => load(parts.slice(0, i + 1).join('/') || '/')}>{part}/</button>
              ))}
            </nav>
            <button className={icon} disabled={busy} title={t('admin.device.refresh')} onClick={() => load(path)}>
              <RefreshCw size={16} className={busy ? 'animate-spin' : ''} />
            </button>
            <input ref={upload} hidden type="file" onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void load(path, () => api('/files?path=' + encodeURIComponent(child(file.name)),
                { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } }));
            }} />
            <button disabled={busy || !listing} className={button} onClick={() => upload.current?.click()}>
              <Upload size={16} />{t('admin.device.upload')}
            </button>
          </div>
          {listing?.total && listing.free !== null ? <div className="space-y-1 text-xs text-muted-foreground">
            {t('admin.device.space', { free: bytes(listing.free), total: bytes(listing.total) })}
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary" style={{ width: (100 - listing.free / listing.total * 100) + '%' }} />
            </div>
          </div> : null}
          <div className="flex flex-wrap gap-2">
            <input type="search" className={button + ' min-w-0 flex-1 bg-transparent'} value={filter}
              placeholder={t('admin.device.filter')} onChange={e => setFilter(e.target.value)} />
            <select className={button + ' bg-background'} value={sort} aria-label={t('admin.device.files')}
              onChange={e => setSort(e.target.value as typeof sort)}>
              {['name', 'size', 'modified'].map(k => <option key={k} value={k}>{t('admin.device.' + k)}</option>)}
            </select>
          </div>
          <div className="divide-y divide-border rounded-xl border border-border">
            {listing && !entries.length && <p className="p-5 text-center text-muted-foreground">{t('admin.device.empty')}</p>}
            {entries.map(e => {
              const target = child(e.name);
              const query = '?path=' + encodeURIComponent(target);
              return <div key={e.name} className="flex items-center gap-2 px-3 py-2">
                {e.kind === 'dir' ? <Folder size={17} className="shrink-0 text-primary" /> : <File size={17} className="shrink-0" />}
                <div className="min-w-0 flex-1 break-all">
                  {e.kind === 'dir' ? <button className="text-left hover:underline" disabled={busy}
                    onClick={() => load(target)}>{e.name}</button> : <bdi>{e.name}</bdi>}
                  <div className="text-xs text-muted-foreground">{e.modified && new Date(e.modified * 1000).toLocaleString()}</div>
                </div>
                {e.kind === 'file' && <>
                  <span className="text-xs tabular-nums">{bytes(e.size)}</span>
                  <a className={icon} title={t('admin.device.download')} href={base + '/download' + query} download>
                    <Download size={16} />
                  </a>
                </>}
                {e.kind !== 'other' && <button className={icon + ' hover:text-destructive'} disabled={busy}
                  title={t('admin.device.remove')} onClick={() => {
                    if (window.confirm(t('admin.device.confirm', { path: target })))
                      void load(path, () => api('/files' + query, { method: 'DELETE' }));
                  }}><Trash2 size={16} /></button>}
              </div>;
            })}
          </div>
        </>}
      </>}
    </section>
  );
}
