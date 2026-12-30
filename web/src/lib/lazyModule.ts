import { useEffect, useSyncExternalStore } from 'react';

/** A module that is only fetched once something on screen needs it. The hook
 *  returns null until it has arrived, then every user of it re-renders once.
 *  `preload` fetches it ahead of need. */
export function lazyModule<T>(load: () => Promise<T>) {
  let value: T | null = null;
  let loading: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const preload = () => {
    loading ??= load().then(
      (v) => { value = v; for (const l of listeners) l(); },
      // A dropped connection must not leave it missing for good.
      () => { loading = null; },
    );
  };
  const useModule = (needed: boolean): T | null => {
    useEffect(() => { if (needed) preload(); }, [needed]);
    return useSyncExternalStore(subscribe, () => value);
  };
  return { use: useModule, preload };
}
