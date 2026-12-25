import { Download, File, Folder, Pencil, RefreshCw, Trash2, Upload } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const Terminal = lazy(() => import('./DeviceTerminal'));
const base = '/api/admin/device';
const button = 'inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 hover:bg-accent disabled:opacity-50';
const icon = 'rounded-md p-2 hover:bg-accent disabled:opacity-50';
type Entry = { name: string; kind: 'file' | 'dir' | 'other'; size: number; modified: number };
type Listing = { entries: Entry[]; free: number | null; total: number | null };
type Status = { files: boolean; shell: boolean; account?: string; talosLogin?: boolean };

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

  if (!status) return <p className="px-8">{error ? t('admin.device.failed') : '…'}</p>;
  const passwordLabel = t(status.talosLogin ? 'admin.device.adminPassword' : 'admin.device.password');
  const tabs = [...(status.shell ? ['personal', 'shell'] : []), ...(status.files ? ['share'] : [])];
  const current = tabs.includes(tab) ? tab : tabs[0];
  return <section className="space-y-4 px-4 pb-8 text-sm sm:px-10">
    {!current && <p>{t('admin.device.locked')}</p>}
    {tabs.length > 1 && <div className="flex flex-wrap gap-2">
      {tabs.map(key => <button key={key} className={button + ' aria-pressed:bg-accent'}
        aria-pressed={current === key} onClick={() => setTab(key)}>{t('admin.device.' + key)}</button>)}
    </div>}
    {status.account && current !== 'share' && <p>{t('admin.device.account')} · <strong>{status.account}</strong></p>}
    {current === 'shell' && <Suspense fallback="…"><Terminal passwordLabel={passwordLabel} /></Suspense>}
    {current === 'personal' && <PersonalFiles passwordLabel={passwordLabel} />}
    {current === 'share' && <FileBrowser home="/" />}
  </section>;
}

function PersonalFiles({ passwordLabel }: { passwordLabel: string }) {
  const { t } = useTranslation();
  const socket = useRef<WebSocket | null>(null);
  const [session, setSession] = useState<{ token: string; home: string }>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => () => {
    const ws = socket.current;
    socket.current = null;
    ws?.close();
  }, []);

  function login(password: string) {
    if (location.protocol !== 'https:') return setMessage('denied');
    setBusy(true);
    setMessage('');
    const ws = new WebSocket('wss://' + location.host + base + '/sftp');
    socket.current = ws;
    let ready = false;
    ws.onopen = () => { ws.send(password); password = ''; };
    ws.onmessage = event => {
      if (socket.current !== ws) return;
      ready = true;
      setSession(JSON.parse(event.data));
      setBusy(false);
    };
    ws.onclose = () => {
      if (socket.current !== ws) return;
      socket.current = null;
      setSession(undefined);
      setMessage(ready ? 'ended' : 'denied');
      setBusy(false);
    };
  }

  return <>
    <p className="text-muted-foreground">{t('admin.device.hint')}</p>
    {message && <p role="status">{t('admin.device.' + message)}</p>}
    {session ? <>
      <button className={button} onClick={() => socket.current?.close()}>{t('admin.device.disconnect')}</button>
      <FileBrowser {...session} />
    </> : <form className="flex flex-wrap gap-2" onSubmit={event => {
      event.preventDefault();
      const field = event.currentTarget.elements.namedItem('password') as HTMLInputElement;
      login(field.value);
      field.value = '';
    }}>
      <input type="password" autoComplete="off" name="password" placeholder={passwordLabel} required
        className="w-72 rounded-lg border border-border bg-transparent px-3 py-2" />
      <button className={button} disabled={busy}>{busy ? '…' : t('admin.device.connect')}</button>
    </form>}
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
        <textarea className="h-[50vh] w-full rounded-lg border border-border bg-transparent p-3 font-mono"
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
                  {token && e.size <= 1024 * 1024 && <button className={icon} title={t('admin.device.edit')}
                    disabled={busy} onClick={async () => {
                      setBusy(true);
                      setError('');
                      try { setEditor({ ...await api('/text' + query), path: target }); }
                      catch (e) { setError(e === 415 ? 'textOnly' : 'failed'); }
                      finally { setBusy(false); }
                    }}><Pencil size={16} /></button>}
                  {token ? <form method="post" action={base + '/download' + query}>
                    <input type="hidden" name="session" value={token} />
                    <button className={icon} title={t('admin.device.download')}><Download size={16} /></button>
                  </form> : <a className={icon} title={t('admin.device.download')} href={base + '/download' + query} download>
                    <Download size={16} />
                  </a>}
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
    </div>
  );
}
