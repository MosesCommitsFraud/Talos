import { useEffect, useState } from 'react';

/** As long as `--ease-spring` runs, see `.is-sliding` in index.css. */
export const SLIDE_MS = 400;

/** A panel that slides in and out at the side of the window. `present` stays
 *  true until it is out, `sliding` is true while it moves. Turned round in
 *  mid-air it goes back from where it is. `instant` skips the movement, for a
 *  panel that comes or goes with the whole page. */
export function useSlide(open: boolean, instant = false): { present: boolean; sliding: boolean } {
  const [state, setState] = useState({ open, sliding: false });
  let now = state;
  if (state.open !== open) {
    now = { open, sliding: !instant };
    setState(now);
  }
  useEffect(() => {
    if (!now.sliding) return;
    const timer = window.setTimeout(() => setState((s) => ({ ...s, sliding: false })), SLIDE_MS);
    return () => window.clearTimeout(timer);
  }, [now]);
  return { present: open || now.sliding, sliding: now.sliding };
}
