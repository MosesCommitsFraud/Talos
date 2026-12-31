import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, CopyIcon } from '@/lib/icons';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { PaneEmpty } from './PaneEmpty';

export interface Sheet {
  name: string;
  rows: string[][];
  /** Where its first cell stands, both from 0. */
  startRow: number;
  startCol: number;
}

/** Spreadsheet column label for a 0-based index: 0→A, 25→Z, 26→AA, … */
function columnLabel(index: number): string {
  let label = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

/** Figures and dates stand at the end of their cell, as in any spreadsheet. */
const FIGURE = /^[-+(]?\s*[€$£]?\s*\d[\d.,:/\s-]*\)?\s*[%€$£]?$/;

const width = (rows: string[][]) => rows.reduce((n, r) => Math.max(n, r.length), 0);

/** Rows drawn at once. A sheet of thousands comes in as it is scrolled to. */
const STEP = 300;

/** How many rows are drawn, and the element whose sight draws the next. */
function useMoreRows(total: number) {
  const [shown, setShown] = useState(STEP);
  const end = useRef<HTMLDivElement>(null);
  const more = shown < total;
  useEffect(() => {
    if (!more || !end.current) return;
    const watch = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) setShown((n) => n + STEP); },
      { rootMargin: '1200px 0px' },
    );
    watch.observe(end.current);
    return () => watch.disconnect();
  }, [more, shown]);
  return { shown, tail: more && <div ref={end} className="h-px" /> };
}

/** What points at a cell when the user marks it for the model. */
const cellRef = (sheet: string, cell: string) => ({
  'data-sheet': sheet, 'data-cell': cell, 'data-artifact-element': `${sheet}!${cell}`,
});

/** A sheet from edge to edge: lettered columns and numbered rows that stay in
 *  sight. A click picks a cell and lights its row and column. */
function SheetGrid({ sheet }: { sheet: Sheet }) {
  const { name, rows, startRow, startCol } = sheet;
  const picked = useRef<Element[]>([]);
  const { shown, tail } = useMoreRows(rows.length);
  const cols = useMemo(() => Array.from({ length: width(rows) }, (_, i) => i), [rows]);

  // By hand: a click must not draw thousands of cells again.
  const pick = (e: React.MouseEvent<HTMLTableElement>) => {
    const cell = (e.target as Element).closest('td');
    if (!cell) return;
    const table = e.currentTarget;
    for (const el of picked.current) el.classList.remove('is-picked');
    const row = cell.parentElement as HTMLTableRowElement;
    picked.current = [cell, row.cells[0], table.tHead!.rows[0].cells[cell.cellIndex]];
    for (const el of picked.current) el.classList.add('is-picked');
  };

  return (
    <>
      <table data-sheet={name} data-artifact-element={`table-${name}`} onClick={pick} className="sheet-grid selectable">
        <thead>
          <tr>
            <th className="sheet-corner" />
            {cols.map((i) => <th key={i}>{columnLabel(i + startCol)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((r, ri) => (
            <tr key={ri}>
              <th>{ri + startRow + 1}</th>
              {cols.map((ci) => {
                const value = r[ci] ?? '';
                return (
                  <td key={ci} {...cellRef(name, `${columnLabel(ci + startCol)}${ri + startRow + 1}`)} title={value.length > 24 ? value : undefined} className={FIGURE.test(value) ? 'is-figure' : undefined}>
                    {value}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {tail}
    </>
  );
}

/** A workbook: the sheet, and under it the tabs when there is more than one. */
export function WorkbookView({ sheets }: { sheets: Sheet[] }) {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const sheet = sheets[active];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div key={active} className="min-h-0 flex-1 overflow-auto">
        {sheet?.rows.length ? <SheetGrid sheet={sheet} /> : <PaneEmpty>{t('preview.emptySheet')}</PaneEmpty>}
      </div>
      {sheets.length > 1 && (
        <div role="tablist" className="scroll-x flex h-9 shrink-0 items-center gap-1 border-t border-border-muted bg-layer-1 px-2 [scrollbar-width:none]">
          {sheets.map((s, i) => (
            <button
              key={s.name}
              type="button"
              role="tab"
              aria-selected={i === active}
              onClick={() => setActive(i)}
              className={cn('h-7 shrink-0 rounded-md px-2.5 text-sm outline-none hover:bg-layer-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring', i === active ? 'bg-layer-2 text-foreground' : 'text-muted-foreground')}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A CSV file from edge to edge. Its first row is the head; the cell under the
 *  pointer offers its text to copy. */
export function CsvView({ rows }: { rows: string[][] }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState<{ x: number; y: number; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const { shown, tail } = useMoreRows(rows.length);
  const cols = useMemo(() => Array.from({ length: width(rows) }, (_, i) => i), [rows]);
  if (rows.length === 0) return <PaneEmpty>{t('preview.emptySheet')}</PaneEmpty>;

  const track = (e: React.PointerEvent) => {
    const cell = (e.target as Element).closest('td');
    if (!cell || !box.current) return;
    const text = cell.textContent ?? '';
    const [a, b] = [cell.getBoundingClientRect(), box.current.getBoundingClientRect()];
    setCopied(false);
    setOver(text ? { x: a.right - b.left - 26, y: a.top - b.top + 2, text } : null);
  };
  return (
    <div ref={box} className="relative w-max min-w-full" onPointerOver={track} onPointerLeave={() => setOver(null)}>
      <table data-sheet="CSV" data-artifact-element="table-CSV" className="csv-grid selectable">
        <thead>
          <tr>{cols.map((ci) => <th key={ci} {...cellRef('CSV', `${columnLabel(ci)}1`)} title={rows[0][ci]}>{rows[0][ci]}</th>)}</tr>
        </thead>
        <tbody>
          {rows.slice(1, shown).map((r, ri) => (
            <tr key={ri}>
              {cols.map((ci) => <td key={ci} {...cellRef('CSV', `${columnLabel(ci)}${ri + 2}`)} title={(r[ci] ?? '').length > 24 ? r[ci] : undefined}>{r[ci]}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {tail}
      {over && (
        <button
          type="button"
          aria-label={t('messages.copy')}
          title={t('messages.copy')}
          onClick={() => { void copyTextToClipboard(over.text); setCopied(true); }}
          style={{ left: over.x, top: over.y }}
          className="absolute flex size-6 items-center justify-center rounded-sm bg-background text-icon-muted hover:bg-layer-2 hover:text-icon"
        >
          {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </button>
      )}
    </div>
  );
}
