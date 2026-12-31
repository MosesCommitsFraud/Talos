import { askConfirm } from '../ui/ask';
import { DownloadIcon, FileIcon, FolderIcon, PencilIcon, RefreshCwIcon, Trash2Icon, UploadIcon } from '@/lib/icons';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AdminTabs } from './AdminShell';
import { buttonVariants } from '../ui/button';
import { Textarea } from '../ui/misc';
import { SearchInput } from '../ui/search';
import { Meter } from '../ui/metrics';
import { Empty } from '../users/parts';
import { Loader } from '../ui/spinner';

const Terminal = lazy(() => import('./DeviceTerminal'));
const base = '/api/admin/device';
const button = buttonVariants({ variant: 'outline' });
const icon = buttonVariants({ variant: 'ghost-muted', size: 'icon-sm' });
type Entry = { name: string; kind: 'file' | 'dir' | 'other'; size: number; modified: number };
type Listing = { entries: Entry[]; free: number | null; total: number | null };
type Status = { files: boolean; shell: boolean; account?: string; origin?: string; ready?: boolean };

function bytes(n: number) {
  const scale = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return (n / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
    ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale];
}

async function deviceRequest(url: string, init?: RequestInit) {
  const res = await fetch(base + url, { cache: 'no-store', ...init });
  if (!res.ok) throw res.status;
  return res.json();
}

export function DevicePanel() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState('personal');
  useEffect(() => {
    const controller = new AbortController();
    deviceRequest('/status', { signal: controller.signal }).then(setStatus).catch(() => {
      if (!controller.signal.aborted) setError('failed');
    });
    return () => controller.abort();
  }, []);

  if (!status) return <p className="text-sm text-muted-foreground">{error ? t('admin.device.failed') : '…'}</p>;

  const tabs = [...(status.shell ? ['personal', 'shell'] : []), ...(status.files ? ['share'] : [])];
  const current = tabs.includes(tab) ? tab : tabs[0];
  const personal = current === 'personal' || current === 'shell';
  const wrongOrigin = personal && status.origin !== location.origin;
  const ready = personal && !wrongOrigin && status.ready;
  return <section className="space-y-4 text-sm">
    {!current && <Empty>{t('admin.device.locked')}</Empty>}
    {tabs.length > 1 && <AdminTabs value={current} onChange={setTab} label={t('admin.device.files')}
      options={tabs.map(key => ({ value: key, label: t('admin.device.' + key) }))} />}
    {status.account && current !== 'share' && <p>{t('admin.device.account')} · <strong>{status.account}</strong></p>}
    {wrongOrigin && status.origin?.startsWith('https://') &&
      <a className="underline" href={status.origin + '/#/admin/device'}>{t('admin.device.openSecure')}</a>}
    {personal && !wrongOrigin && !status.ready && <p role="alert">{t('admin.device.keyError')}</p>}
    {ready && current === 'shell' && <Suspense fallback="…"><Terminal /></Suspense>}
    {ready && current === 'personal' && <PersonalFiles />}
    {current === 'share' && <FileBrowser home="/" />}
  </section>;
}

function PersonalFiles() {
  const { t } = useTranslation();
  const socket = useRef<WebSocket | null>(null);
  const [session, setSession] = useState<{ token: string; home: string }>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    connect();
    return () => {
      const ws = socket.current;
      socket.current = null;
      ws?.close();
    };
  }, []);

  function connect() {
    if (location.protocol !== 'https:') return setMessage('denied');
    setBusy(true);
    setMessage('');
    const ws = new WebSocket('wss://' + location.host + base + '/sftp');
    socket.current = ws;
    let opened = false;
    let ready = false;
    ws.onopen = () => { opened = true; };
    ws.onmessage = event => {
      if (socket.current !== ws) return;
      ready = true;
      setSession(JSON.parse(event.data));
      setBusy(false);
    };
    ws.onclose = event => {
      if (socket.current !== ws) return;
      socket.current = null;
      setSession(undefined);
      setMessage(ready ? 'ended' : event.reason === 'refused' ? 'refused' : opened ? 'denied' : 'blocked');
      setBusy(false);
    };
  }

  return <>
    <p className="text-muted-foreground">{t('admin.device.hint')}</p>
    {message && <p role="status">{t('admin.device.' + message)}</p>}
    {session ? <>
      <button className={button} onClick={() => socket.current?.close()}>{t('admin.device.disconnect')}</button>
      <FileBrowser {...session} />
    </> : <button className={button} disabled={busy} onClick={connect}>
      {busy ? '…' : t('admin.device.connect')}
    </button>}
  </>;
}

function FileBrowser({ home, token }: { home: string; token?: string }) {
  const { t } = useTranslation();
  const [editor, setEditor] = useState<{ path: string; content: string; version: string }>();
  const [error, setError] = useState('');
  const api = (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (token) headers.set('X-Device-Session', token);
    return deviceRequest(url, { ...init, headers });
  };
  const [path, setPath] = useState(home);
  const [listing, setListing] = useState<Listing>();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'name' | 'size' | 'modified'>('name');
  const [busy, setBusy] = useState(false);

  const upload = useRef<HTMLInputElement>(null);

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
      setError(e === 409 ? 'conflict' : e === 412 ? 'changed' : e === 413 ? 'textOnly' : 'failed');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load(home);
  }, [home, token]);

  const child = (name: string) => (path === '/' ? '' : path) + '/' + name;
  const entries = listing?.entries.filter(e => e.name.toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => sort === 'name'
      ? Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name)
      : b[sort] - a[sort]) ?? [];
  const parts = path.split('/');
  return (
    <div className="space-y-4" aria-busy={busy}>
      {error && <p role="alert" className="text-destructive">{t('admin.device.' + error)}</p>}
      {editor ? <>
        <p className="break-all font-mono">{editor.path}</p>
        <Textarea className="h-[50vh] font-mono"
          value={editor.content} disabled={busy} spellCheck={false}
          onChange={event => setEditor({ ...editor, content: event.target.value })} />
        <div className="flex gap-2">
          <button className={button} disabled={busy} onClick={() => load(path, async () => {
            await api('/text?path=' + encodeURIComponent(editor.path), {
              method: 'PUT', body: editor.content, headers: { 'If-Match': editor.version },
            });
            setEditor(undefined);
          })}>{t('admin.device.save')}</button>
          <button className={button} disabled={busy} onClick={() => { setEditor(undefined); setError(''); }}>
            {t('admin.device.cancel')}
          </button>
        </div>
      </> : <>
          <div className="flex flex-wrap items-center gap-2">
            <nav className="flex min-w-0 flex-1 flex-wrap items-center font-mono">
              {(path === '/' ? [''] : parts).map((part, i) => (
                <button key={i} className="break-all rounded px-1 py-1 hover:bg-accent" disabled={busy}
                  onClick={() => load(parts.slice(0, i + 1).join('/') || '/')}>{part}/</button>
              ))}
            </nav>
            <button className={icon} disabled={busy} title={t('admin.device.refresh')} onClick={() => load(path)}>
              {busy ? <Loader /> : <RefreshCwIcon />}
            </button>
            <input ref={upload} hidden type="file" onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void load(path, () => api('/files?path=' + encodeURIComponent(child(file.name)),
                { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' } }));
            }} />
            <button disabled={busy || !listing} className={button} onClick={() => upload.current?.click()}>
              <UploadIcon size={16} />{t('admin.device.upload')}
            </button>
          </div>
          {listing?.total && listing.free !== null ? <div className="space-y-1 text-xs text-muted-foreground">
            {t('admin.device.space', { free: bytes(listing.free), total: bytes(listing.total) })}
            <Meter value={listing.total - listing.free} max={listing.total} label={t('admin.device.files')} />
          </div> : null}
          <div className="flex flex-wrap gap-2">
            <SearchInput wrapperClassName="min-w-0 flex-1" value={filter}
              placeholder={t('admin.device.filter')} onChange={e => setFilter(e.target.value)} />
            <select className={button} value={sort} aria-label={t('admin.device.files')}
              onChange={e => setSort(e.target.value as typeof sort)}>
              {['name', 'size', 'modified'].map(k => <option key={k} value={k}>{t('admin.device.' + k)}</option>)}
            </select>
          </div>
          <div className="divide-y-[0.5px] divide-border rounded-lg bg-card shadow-hairline-muted">
            {listing && !entries.length && <p className="p-5 text-center text-muted-foreground">{t('admin.device.empty')}</p>}
            {entries.map(e => {
              const target = child(e.name);
              const query = '?path=' + encodeURIComponent(target);
              return <div key={e.name} className="flex items-center gap-2 px-4 py-2.5 text-sm">
                {e.kind === 'dir' ? <FolderIcon size={17} className="shrink-0 text-icon-muted" /> : <FileIcon size={17} className="shrink-0 text-icon-muted" />}
                <div className="min-w-0 flex-1 break-all">
                  {e.kind === 'dir' ? <button className="text-left hover:underline" disabled={busy}
                    onClick={() => load(target)}>{e.name}</button> : <bdi>{e.name}</bdi>}
                  <div className="text-xs text-muted-foreground">{e.modified && new Date(e.modified * 1000).toLocaleString()}</div>
                </div>
                {e.kind === 'file' && <>
                  <span className="text-xs tabular-nums">{bytes(e.size)}</span>
                  {token && e.size <= 1024 * 1024 && <button className={icon} title={t('admin.device.edit')}
                    disabled={busy} onClick={async () => {
                      setBusy(true);
                      setError('');
                      try { setEditor({ ...await api('/text' + query), path: target }); }
                      catch (e) { setError(e === 415 ? 'textOnly' : 'failed'); }
                      finally { setBusy(false); }
                    }}><PencilIcon size={16} /></button>}
                  {token ? <form method="post" action={base + '/download' + query}>
                    <input type="hidden" name="session" value={token} />
                    <button className={icon} title={t('admin.device.download')}><DownloadIcon size={16} /></button>
                  </form> : <a className={icon} title={t('admin.device.download')} href={base + '/download' + query} download>
                    <DownloadIcon size={16} />
                  </a>}
                </>}
                {e.kind !== 'other' && <button className={icon + ' hover:text-destructive'} disabled={busy}
                  title={t('admin.device.remove')} onClick={async () => {
                    if (await askConfirm(t('admin.device.confirm', { path: target }), { danger: true }))
                      void load(path, () => api('/files' + query, { method: 'DELETE' }));
                  }}><Trash2Icon size={16} /></button>}
              </div>;
            })}
          </div>
      </>}
    </div>
  );
}
