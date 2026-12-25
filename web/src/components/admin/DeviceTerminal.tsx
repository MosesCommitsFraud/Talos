import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

export default function DeviceTerminal({ passwordLabel }: { passwordLabel: string }) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const cleanup = useRef<() => void>(() => {});
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => () => cleanup.current(), []);

  function login(password: string) {
    if (location.protocol !== 'https:') return setMessage('denied');
    const socket = new WebSocket('wss://' + location.host + '/api/admin/device/terminal');
    socket.binaryType = 'arraybuffer';
    const term = new Terminal({ fontSize: 14, scrollback: 3000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const observer = new ResizeObserver(() => fit.fit());
    let ready = false;
    setMessage('');
    setActive(true);
    function stop() {
      socket.onclose = socket.onmessage = socket.onopen = null;
      observer.disconnect();
      socket.close();
      term.dispose();
      cleanup.current = () => {};
    }
    cleanup.current = stop;
    socket.onopen = () => {
      socket.send(password);
      password = '';
    };
    socket.onmessage = ({ data }) => {
      if (data === 'ready' && host.current) {
        ready = true;
        term.open(host.current);
        term.onData(data => socket.send(JSON.stringify({ data })));
        term.onResize(size => socket.send(JSON.stringify(size)));
        observer.observe(host.current);
        term.focus();
      } else if (ready) term.write(new Uint8Array(data));
    };
    socket.onclose = () => {
      stop();
      setActive(false);
      setMessage(ready ? 'ended' : 'denied');
    };
  }

  return <div className="space-y-3">
    <p className="text-muted-foreground">{t('admin.device.hint')}</p>
    {message && <p role="status">{t('admin.device.' + message)}</p>}
    {active ? <button className="rounded-lg border border-border px-3 py-2" onClick={() => {
      cleanup.current();
      setActive(false);
    }}>{t('admin.device.disconnect')}</button> :
      <form className="flex flex-wrap gap-2" onSubmit={e => {
        e.preventDefault();
        const field = e.currentTarget.elements.namedItem('password') as HTMLInputElement;
        login(field.value);
        field.value = '';
      }}>
        <input required type="password" name="password" autoComplete="off" placeholder={passwordLabel}
          className="w-72 rounded-lg border border-border bg-transparent px-3 py-2" />
        <button className="rounded-lg bg-primary px-4 py-2 text-primary-foreground">{t('admin.device.connect')}</button>
      </form>}
    <div ref={host} hidden={!active} className="h-[55vh] rounded-xl bg-black p-3" />
  </div>;
}
