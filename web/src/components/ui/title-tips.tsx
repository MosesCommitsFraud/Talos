import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TIP, TIP_DELAY, TIP_SKIP } from './misc';

interface Tip { text: string; box: DOMRect }

/** Every plain `title` in the app, shown as the same tip that `Tooltip` draws
 *  instead of the browser's own grey one. One listener for the whole page: a
 *  long list pays nothing per row.
 *
 *  While the pointer is on an element its `title`, and those of what holds it,
 *  are set aside, or the browser would show its tip as well. They go back the
 *  moment the pointer leaves. */
export function TitleTips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current: HTMLElement | null = null;
    let taken: { el: HTMLElement; title: string; named: boolean }[] = [];
    let timer = 0;
    let shown = false;
    let closedAt = -Infinity;

    const release = () => {
      window.clearTimeout(timer);
      for (const { el, title, named } of taken) {
        // Set anew meanwhile: that one is the current text.
        if (!el.hasAttribute('title')) el.title = title;
        if (named) el.removeAttribute('aria-label');
      }
      taken = [];
      current = null;
      if (shown) {
        shown = false;
        closedAt = performance.now();
        setTip(null);
      }
    };
    /** Closes the tip but stays with the element, so it does not open again. */
    const quiet = () => {
      window.clearTimeout(timer);
      if (shown) { shown = false; setTip(null); }
    };

    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !(e.target instanceof Element)) return;
      if (current?.contains(e.target) && !e.target.closest('[title]')) return;
      const next = e.target.closest<HTMLElement>('[title]');
      if (current && !(next && current.contains(next))) release();
      if (!next || !(next instanceof HTMLElement)) return;
      if (current) release();
      const text = next.title.trim();
      if (!text) return;
      current = next;
      for (let el: HTMLElement | null = next; el; el = el.parentElement?.closest<HTMLElement>('[title]') ?? null) {
        // The title may be all the name an icon button has.
        const named = !el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby') && !el.textContent?.trim();
        if (named) el.setAttribute('aria-label', el.title);
        taken.push({ el, title: el.title, named });
        el.removeAttribute('title');
      }
      const el = next;
      timer = window.setTimeout(() => {
        if (!el.isConnected) return release();
        shown = true;
        setTip({ text: el.title.trim() || text, box: el.getBoundingClientRect() });
      }, performance.now() - closedAt < TIP_SKIP ? 0 : TIP_DELAY);
    };
    const out = (e: PointerEvent) => {
      if (current && !(e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) release();
    };

    const passive = { capture: true, passive: true } as const;
    document.addEventListener('pointerover', over, passive);
    document.addEventListener('pointerout', out, passive);
    document.addEventListener('pointerdown', quiet, passive);
    document.addEventListener('keydown', quiet, passive);
    document.addEventListener('scroll', quiet, passive);
    window.addEventListener('blur', release);
    return () => {
      release();
      document.removeEventListener('pointerover', over, passive);
      document.removeEventListener('pointerout', out, passive);
      document.removeEventListener('pointerdown', quiet, passive);
      document.removeEventListener('keydown', quiet, passive);
      document.removeEventListener('scroll', quiet, passive);
      window.removeEventListener('blur', release);
    };
  }, []);

  // Under the element and centred on it; over it where there is no room.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!tip || !el) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const { box } = tip;
    const below = box.bottom + 4 + h <= window.innerHeight - 8;
    el.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - w / 2, window.innerWidth - w - 8))}px`;
    el.style.top = `${below ? box.bottom + 4 : Math.max(8, box.top - 4 - h)}px`;
    el.style.transformOrigin = below ? 'top' : 'bottom';
  }, [tip]);

  if (!tip) return null;
  return <div ref={ref} aria-hidden data-state="open" className={`${TIP} fixed w-max whitespace-pre-line`}>{tip.text}</div>;
}
