import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';

/** Lines a long message folds to, and how many it takes to be long: folding has
 *  to hide enough to be worth its button. */
const FOLDED_LINES = 8;
const LONG_LINES = 12;

/** A long message, folded behind a fade with a "show more" under it. Measured
 *  rather than counted in characters, so line breaks and the bubble's width are
 *  already in the number. */
export function CollapsibleText({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const content = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ height: 0, line: 21 });
  const [open, setOpen] = useState(false);

  // Before paint, so a long message never flashes at full length. Observed, since
  // a narrower column or a late font changes how many lines it takes.
  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    const line = parseFloat(getComputedStyle(element).lineHeight) || 21;
    const measure = () => setSize({ height: element.scrollHeight, line });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const foldable = size.height > size.line * LONG_LINES + 1;
  const folded = foldable && !open;

  return (
    <>
      <div
        className={cn(
          'overflow-hidden',
          foldable && 'transition-[max-height] duration-200 ease-out',
          folded && '[mask-image:linear-gradient(to_bottom,black_calc(100%-40px),transparent)]',
        )}
        style={foldable ? { maxHeight: open ? size.height : size.line * FOLDED_LINES } : undefined}
      >
        <div ref={content}>{children}</div>
      </div>
      {foldable && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex h-6 cursor-default items-center gap-0.5 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          {open ? t('messages.showLess') : t('messages.showMore')}
          <ChevronDownIcon className={cn('size-4', open && 'rotate-180')} />
        </button>
      )}
    </>
  );
}
