import { createContext, useContext } from 'react';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/* A table of figures that fits the space it gets. Wide enough, it is rows
 * under column heads. Narrower, the heads go and every figure carries its own
 * head as a small label, wrapping onto as many lines as it takes; nothing is
 * cut off and nothing scrolls sideways. */

/** From which width of its own the table shows columns. Spelled out, since
 *  Tailwind only finds whole class names. */
const AT = {
  xl: { head: '@xl/table:grid', hide: '@xl/table:hidden', cell: '@xl/table:block', right: '@xl/table:text-right', lead: '@xl/table:col-span-1', mid: '@xl/table:items-center' },
  '3xl': { head: '@3xl/table:grid', hide: '@3xl/table:hidden', cell: '@3xl/table:block', right: '@3xl/table:text-right', lead: '@3xl/table:col-span-1', mid: '@3xl/table:items-center' },
  '4xl': { head: '@4xl/table:grid', hide: '@4xl/table:hidden', cell: '@4xl/table:block', right: '@4xl/table:text-right', lead: '@4xl/table:col-span-1', mid: '@4xl/table:items-center' },
} as const;

type Head = { label: string; left?: boolean };
const TableContext = createContext<{ at: keyof typeof AT; cols: string; heads: Head[]; inset: string }>({
  at: 'xl', cols: '', heads: [], inset: '',
});

export function FigureTable({ at, cols, heads, inset = 'px-4', children }: {
  at: keyof typeof AT;
  /** The columns, with the same width: `@xl/table:grid-cols-[…]`. */
  cols: string;
  heads: Head[];
  /** Side padding of each row. */
  inset?: string;
  children: React.ReactNode;
}) {
  return (
    <TableContext.Provider value={{ at, cols, heads, inset }}>
      <div className="@container/table rounded-md bg-(--table-tray) p-[3px] text-xs">
        <div className={cn('hidden items-end gap-x-4 pt-1.5 pb-2 text-2xs font-medium text-(--table-head)', AT[at].head, cols, inset)}>
          {heads.map((h, i) => (
            <span key={i} title={h.label} className={cn('truncate', !h.left && 'text-right')}>{h.label}</span>
          ))}
        </div>
        <div className="table-plate overflow-hidden *:last:border-b-0">{children}</div>
      </div>
    </TableContext.Provider>
  );
}

export function FigureRow({ onClick, open, className, children }: {
  onClick?: () => void;
  open?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const { at, cols, inset } = useContext(TableContext);
  const look = cn(
    'grid w-full grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] items-start gap-x-4 gap-y-2.5 border-b-[0.5px] border-border-muted py-3 text-left tabular-nums',
    cols, AT[at].mid, inset, onClick && 'cursor-default hover:bg-hover', className,
  );
  return onClick
    ? <button type="button" aria-expanded={open} onClick={onClick} className={look}>{children}</button>
    : <div className={look}>{children}</div>;
}

/** What the row is about: the first column, or a line of its own. */
export function FigureLead({ children, className }: { children: React.ReactNode; className?: string }) {
  const { at } = useContext(TableContext);
  return <span className={cn('col-span-full min-w-0', AT[at].lead, className)}>{children}</span>;
}

/** One figure under head number `col`. */
export function Figure({ col, className, title, children }: { col: number; className?: string; title?: string; children: React.ReactNode }) {
  const { at, heads } = useContext(TableContext);
  const head = heads[col];
  return (
    <span title={title} className={cn('min-w-0', !head.left && AT[at].right, className)}>
      <span className={cn('block truncate text-2xs font-normal text-muted-foreground not-italic', AT[at].hide)}>{head.label}</span>
      {children}
    </span>
  );
}
