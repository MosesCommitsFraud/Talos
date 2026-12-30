import { useLayoutEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { CheckIcon, ChevronDownIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './menu';

/** Tabs that are all in view or not there at all: where the row in `children`
 *  is wider than its place, a menu with the same entries stands in for it. */
export function FitTabs<T extends string>({ value, onChange, options, label, className, extra, children }: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: React.ReactNode }>;
  label: string;
  className?: string;
  /** What the tabs carry besides their names, as menu items below them. */
  extra?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [fits, setFits] = useState(true);
  const room = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const measure = () => {
      if (room.current && tabs.current) setFits(tabs.current.offsetWidth <= room.current.clientWidth + 1);
    };
    measure();
    const watch = new ResizeObserver(measure);
    if (room.current) watch.observe(room.current);
    if (tabs.current) watch.observe(tabs.current);
    return () => watch.disconnect();
  }, []);
  return (
    <div ref={room} className={cn('min-w-0', className)}>
      {/* Out of sight it keeps its width, which says when there is room again. */}
      <div className={cn(!fits && 'invisible h-0 overflow-hidden')}>
        <div ref={tabs} className="w-max">{children}</div>
      </div>
      {!fits && (
        <Menu>
          <MenuTrigger asChild>
            <Button variant="outline" aria-label={label} className="max-w-full min-w-0">
              <span className="truncate">{options.find((o) => o.value === value)?.label}</span>
              <ChevronDownIcon className="text-icon-muted" />
            </Button>
          </MenuTrigger>
          <MenuPopup align="start" className="max-w-[calc(100vw-1rem)]">
            {options.map((o) => (
              <MenuItem key={o.value} onSelect={() => onChange(o.value)} className="justify-between gap-6">
                <span className="truncate">{o.label}</span>
                {o.value === value && <CheckIcon className="size-4 shrink-0 text-icon" />}
              </MenuItem>
            ))}
            {extra}
          </MenuPopup>
        </Menu>
      )}
    </div>
  );
}
