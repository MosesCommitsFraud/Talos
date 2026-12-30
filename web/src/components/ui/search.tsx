import { SearchIcon } from '@/lib/icons';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/** Search field: a leading glass and a filled shell that lifts on focus. `bare`
 *  drops the shell for use inside a surface that already provides one (the
 *  command palette's header). */
export function SearchInput({
  className,
  wrapperClassName,
  size = 'default',
  bare = false,
  ref,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  wrapperClassName?: string;
  size?: 'default' | 'lg';
  bare?: boolean;
  ref?: React.Ref<HTMLInputElement>;
}) {
  return (
    <div
      className={cn(
        'relative inline-flex w-full text-foreground',
        !bare &&
          'rounded-md bg-layer-2/60 hover:bg-layer-2 focus-within:bg-layer-2',
        wrapperClassName,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-y-0 start-0 flex items-center ps-2 text-icon-muted [&_svg]:size-4',
        )}
      >
        <SearchIcon />
      </span>
      <input
        ref={ref}
        type="search"
        className={cn(
          'w-full min-w-0 rounded-[inherit] bg-transparent pe-2 text-sm outline-none placeholder:text-faint pointer-coarse:text-[16px] [&::-webkit-search-cancel-button]:hidden',
          size === 'lg' ? 'h-9 ps-8' : 'h-7 ps-7.5 pointer-coarse:h-9',
          className,
        )}
        {...props}
      />
    </div>
  );
}
