import { createContext, useContext } from 'react';
import { CheckIcon, ChevronDownIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './menu';

export type SelectOption = { value: string; label?: string };

/** Set where a select closes a settings row: it then shows as plain text with
 *  a chevron, as wide as its value. */
export const InlineSelects = createContext(false);

/** A choice from a list: a button with a chevron that opens the app's menu,
 *  instead of the OS-native `<select>`. Long lists scroll. */
export function Select({
  value,
  onChange,
  options,
  className,
  size = 'md',
  'aria-label': ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  options: SelectOption[];
  className?: string;
  size?: 'sm' | 'md';
  'aria-label'?: string;
}) {
  const inline = useContext(InlineSelects);
  const current = options.find((o) => o.value === value);
  const label = current?.label ?? (current?.value || value || '—');
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            'flex cursor-default items-center justify-between gap-2 rounded-md bg-(--button-neutral) text-sm text-foreground shadow-field outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-50 pointer-coarse:h-9',
            size === 'sm' ? 'h-6 min-w-20 ps-2 pe-1' : 'h-7 min-w-28 ps-2.5 pe-1.5',
            className,
            inline && '-mx-2 w-auto max-w-full min-w-0 gap-1.5 bg-transparent font-medium shadow-none @lg/settings:max-w-96',
          )}
        >
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="size-4 shrink-0 text-icon-muted" />
        </button>
      </MenuTrigger>
      <MenuPopup
        align={inline ? 'end' : 'start'}
        className="max-h-[min(20rem,50vh)] min-w-[var(--radix-dropdown-menu-trigger-width)]"
      >
        {options.map((o) => (
          <MenuItem
            key={o.value}
            onSelect={() => onChange(o.value)}
            className="justify-between gap-3"
          >
            <span className="truncate">{o.label ?? (o.value || '—')}</span>
            {o.value === value && <CheckIcon className="size-4 shrink-0 text-icon" />}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
