import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchLive, type Live, type Point } from '@/api/monitoring';

const KEEP_SECONDS = 15 * 60;

/** Polls the live endpoint every 2 s (every 10 s while the tab is hidden).
 *  The first request returns the last 15 minutes of points; after that only
 *  points newer than the newest one held are asked for and appended. */
export function useLive() {
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const points = useRef<Map<string, Point[]>>(new Map());
  const newest = useRef<number | undefined>(undefined);
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (timer) clearTimeout(timer);
      try {
        const data = await fetchLive(newest.current);
        const next = new Map<string, Point[]>();
        let top = newest.current ?? 0;
        for (const s of data.servers) {
          // Two requests can overlap (React's double effect in dev, a slow
          // answer): only take points newer than the newest one held.
          const held = points.current.get(s.id) ?? [];
          const lastHeld = held.length ? held[held.length - 1].t : -Infinity;
          const merged = held
            .concat(s.points.filter((p) => p.t > lastHeld))
            .filter((p) => p.t > data.now - KEEP_SECONDS);
          next.set(s.id, merged);
          s.points = merged;
          for (const p of merged) if (p.t > top) top = p.t;
        }
        points.current = next;
        newest.current = top || undefined;
        if (!stopped) {
          setLive(data);
          setError(null);
        }
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
      if (!stopped) timer = setTimeout(tick, document.hidden ? 10_000 : 2_000);
    };
    kick.current = () => void tick();
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  /** Fetch now instead of waiting for the next tick (after a refresh). */
  const reload = useCallback(() => kick.current(), []);
  return { live, error, reload };
}
