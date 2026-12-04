import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchLive, streamUrl, type Call, type Live, type Point } from '@/api/monitoring';

const KEEP_SECONDS = 15 * 60;
const KEEP_CALLS_SECONDS = 60 * 60;

/** How the page updates: pushed as soon as there is news, at most every n
 *  seconds, or not at all. */
export type Refresh = 'live' | '1' | '2' | '5' | '10' | '30' | 'pause';
export const REFRESH_OPTIONS: Refresh[] = ['live', '1', '2', '5', '10', '30', 'pause'];
const STORE_KEY = 'talos.monitoring.refresh';

export function loadRefresh(): Refresh {
  try {
    const v = localStorage.getItem(STORE_KEY) as Refresh | null;
    if (v && REFRESH_OPTIONS.includes(v)) return v;
  } catch {
    /* private mode */
  }
  return 'live';
}

export function saveRefresh(v: Refresh) {
  try {
    localStorage.setItem(STORE_KEY, v);
  } catch {
    /* private mode */
  }
}

export type Transport = 'push' | 'poll' | 'paused' | 'connecting';

/** Keeps the monitoring state current. Uses the server's event stream (the
 *  server pushes when a scrape ends or a model call changes); falls back to
 *  polling when the stream cannot be opened, e.g. behind a proxy that holds
 *  it back. The first message is complete, later ones only add what is new. */
export function useMonitor(refresh: Refresh) {
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [transport, setTransport] = useState<Transport>('connecting');
  const held = useRef<{ points: Map<string, Point[]>; recent: Call[]; prometheus: Live['prometheus'] }>({
    points: new Map(),
    recent: [],
    prometheus: undefined,
  });
  const cursor = useRef<{ since?: number; callsSince?: number }>({});

  const apply = useCallback((data: Live, full: boolean) => {
    const store = held.current;
    const points = new Map<string, Point[]>();
    let newest = full ? 0 : (cursor.current.since ?? 0);
    for (const s of data.servers) {
      const old = full ? [] : (store.points.get(s.id) ?? []);
      const last = old.length ? old[old.length - 1].t : -Infinity;
      const merged = old.concat(s.points.filter((p) => p.t > last)).filter((p) => p.t > data.now - KEEP_SECONDS);
      points.set(s.id, merged);
      s.points = merged;
      for (const p of merged) if (p.t > newest) newest = p.t;
    }
    store.points = points;
    const seen = new Set(data.recent.map((c) => c.id));
    const recent = (full ? data.recent : data.recent.concat(store.recent.filter((c) => !seen.has(c.id)))).filter(
      (c) => (c.ended ?? 0) > data.now - KEEP_CALLS_SECONDS,
    );
    store.recent = recent;
    if (data.prometheus) store.prometheus = data.prometheus;
    cursor.current = {
      since: newest || undefined,
      callsSince: recent.length ? Math.max(...recent.map((c) => c.ended ?? 0)) : cursor.current.callsSince,
    };
    setLive({ ...data, recent, prometheus: store.prometheus });
  }, []);

  useEffect(() => {
    if (refresh === 'pause') {
      setTransport('paused');
      return;
    }
    const interval = refresh === 'live' ? 0 : Number(refresh);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let es: EventSource | null = null;
    let gotMessage = false;
    let failures = 0;

    const poll = async (first: boolean) => {
      try {
        const c = first ? {} : cursor.current;
        const data = await fetchLive(c.since, c.callsSince, Math.max(1, interval));
        if (stopped) return;
        apply(data, first);
        setError(null);
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
      if (!stopped) timer = setTimeout(() => void poll(false), Math.max(1, interval || 2) * 1000);
    };

    const startPolling = () => {
      es?.close();
      es = null;
      setTransport('poll');
      void poll(true);
    };

    if (typeof EventSource === 'undefined') {
      startPolling();
    } else {
      setTransport('connecting');
      es = new EventSource(streamUrl(interval), { withCredentials: true });
      es.addEventListener('state', (ev) => {
        gotMessage = true;
        failures = 0;
        const data = JSON.parse((ev as MessageEvent).data) as Live;
        apply(data, !!data.full);
        setTransport('push');
        setError(null);
      });
      es.onerror = () => {
        failures += 1;
        // Never got through: the stream is blocked, poll instead. After a
        // working stream broke, EventSource reconnects by itself.
        if (!gotMessage && failures >= 2) startPolling();
        else setError('reconnecting');
      };
    }
    return () => {
      stopped = true;
      es?.close();
      if (timer) clearTimeout(timer);
    };
  }, [refresh, apply]);

  return { live, error, transport };
}
