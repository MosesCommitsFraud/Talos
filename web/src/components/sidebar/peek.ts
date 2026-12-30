import { useUi } from '@/state/ui';

/** Passing over the edge does not open the sidebar, slipping off it for a
 *  moment does not close it. */
const OPEN_AFTER = 80;
const CLOSE_AFTER = 130;

let timer: number | undefined;

export function holdPeek() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => useUi.setState({ sidebarPeek: true }), OPEN_AFTER);
}

export function releasePeek() {
  window.clearTimeout(timer);
  const close = () => {
    // A menu opened from the sidebar, or a name being typed in it, belongs to it.
    const busy = document.querySelector('[role="menu"][data-state="open"], .sidebar-peek input:focus');
    if (busy) timer = window.setTimeout(close, 250);
    else useUi.setState({ sidebarPeek: false });
  };
  timer = window.setTimeout(close, CLOSE_AFTER);
}
