import { Button } from '../ui/button';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

export default function DeviceTerminal() {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const cleanup = useRef<() => void>(() => {});
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    connect();
    return () => cleanup.current();
  }, []);

  function connect() {
    if (location.protocol !== 'https:') return setMessage('denied');
    const socket = new WebSocket('wss://' + location.host + '/api/admin/device/terminal');
    socket.binaryType = 'arraybuffer';
    const term = new Terminal({ fontSize: 14, scrollback: 3000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const observer = new ResizeObserver(() => fit.fit());
    let opened = false;
    let ready = false;
    socket.onopen = () => { opened = true; };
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
    socket.onmessage = ({ data }) => {
      if (data === 'ready' && host.current) {
        ready = true;
        term.open(host.current);
        term.onData(data => socket.send(JSON.stringify({ data })));
        term.onResize(size => socket.send(JSON.stringify(size)));
        observer.observe(host.current);
        // The device starts with a size of its own, also when fitting changes nothing.
        fit.fit();
        socket.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
        term.focus();
      } else if (ready) term.write(new Uint8Array(data));
    };
    socket.onclose = event => {
      stop();
      setActive(false);
      setMessage(ready ? 'ended' : event.reason === 'refused' ? 'refused' : opened ? 'denied' : 'blocked');
    };
  }

  return <div className="space-y-3">
    <p className="text-muted-foreground">{t('admin.device.hint')}</p>
    {message && <p role="status">{t('admin.device.' + message)}</p>}
    {active ? <Button variant="outline" onClick={() => {
      cleanup.current();
      setActive(false);
    }}>{t('admin.device.disconnect')}</Button> :
      <Button variant="outline" onClick={connect}>
        {t('admin.device.connect')}
      </Button>}
    {/* The padding stands outside: the fit counts the whole height of its host. */}
    <div hidden={!active} className="rounded-lg bg-black p-3">
      <div ref={host} className="h-[55vh] overflow-hidden" />
    </div>
  </div>;
}
