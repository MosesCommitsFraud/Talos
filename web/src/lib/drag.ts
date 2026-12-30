import type * as React from 'react';

/** Drag plumbing shared by every resize handle: the cursor and no text
 *  selection for the whole drag, `onMove` live, `onUp` once on release. */
export function startDrag(
  e: React.PointerEvent,
  cursor: string,
  onMove: (ev: PointerEvent) => void,
  onUp: (ev: PointerEvent) => void,
) {
  e.preventDefault();
  const end = (ev: PointerEvent) => {
    onUp(ev);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.documentElement.classList.remove('is-dragging');
  };
  document.body.style.cursor = cursor;
  document.body.style.userSelect = 'none';
  // Frames swallow the pointer; while dragging they must not (styles/index.css).
  document.documentElement.classList.add('is-dragging');
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}
