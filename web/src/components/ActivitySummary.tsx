import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { shorterSummaries, summaryToString, type ActivityPart, type Fact } from '@/lib/toolLabels';
import { cn } from '@/lib/utils';

let ruler: CanvasRenderingContext2D | null | undefined;

function widthOf(text: string, font: string): number {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return 0;
  ruler.font = font;
  return ruler.measureText(text).width;
}

/** One digit. It turns over when it changes, not when it first appears. */
function Digit({ value }: { value: string }) {
  const first = useRef(value);
  const [turns, setTurns] = useState(false);
  if (!turns && first.current !== value) setTurns(true);
  return <span className="digit-cell"><span key={value} className={turns ? 'digit-roll' : 'block'}>{value}</span></span>;
}

/** A number at the front of a fact turns over digit by digit, and the word
 *  behind it changes with it ("1 file" → "2 files"). */
function FactText({ fact }: { fact: Fact }) {
  const digits = String(fact.count ?? '');
  const at = digits ? fact.text.indexOf(digits) : -1;
  if (at < 0) return <>{fact.text}</>;
  return (
    <>
      {fact.text.slice(0, at)}
      {[...digits].map((digit, i) => <Digit key={digits.length - i} value={digit} />)}
      {fact.text.slice(at + digits.length)}
    </>
  );
}

/** A piece of the line. One that joins while the line is on screen unrolls. */
function Piece({ joins, className, children }: { joins: boolean; className?: string; children: ReactNode }) {
  const [unrolls] = useState(joins);
  return <span className={cn('line-piece', unrolls && 'unroll', className)}><span>{children}</span></span>;
}

/** What a batch did, on one line: verbs grey, facts in the text colour. A line
 *  that has no room for all of it says less and counts what is missing ("+2"),
 *  so its end is never cut off. New parts unroll in place while the batch runs. */
export function ActivitySummary({ parts }: { parts: ActivityPart[] }) {
  const box = useRef<HTMLSpanElement>(null);
  const text = summaryToString(parts);
  const [cut, setCut] = useState(0);
  const [joins, setJoins] = useState(false);
  useEffect(() => setJoins(true), []);

  useLayoutEffect(() => {
    const el = box.current;
    const row = el?.closest<HTMLElement>('[data-activity-row]');
    if (!el || !row) return;
    const lines = shorterSummaries(parts);
    const fit = () => {
      const style = getComputedStyle(el);
      const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      // Badges and the arrow stand behind the line and keep their place.
      const beside = [...(el.parentElement?.children ?? [])].reduce((sum, c) => (c === el ? sum : sum + (c as HTMLElement).offsetWidth + 6), 0);
      const room = row.clientWidth - beside - 4;
      const at = lines.findIndex(({ parts: some, more }) =>
        widthOf(summaryToString(some) + (more ? ` · +${more}` : ''), font) * 1.02 <= room);
      setCut(at < 0 ? lines.length - 1 : at);
    };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(row);
    return () => watch.disconnect();
    // `text` stands for `parts`, which is a new array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);

  const lines = shorterSummaries(parts);
  const { parts: shown, more } = lines[Math.min(cut, lines.length - 1)];
  return (
    <span ref={box} className="fade-end -me-4 block min-w-0 pe-4 leading-5 tabular-nums" title={cut ? text : undefined}>
      {shown.map((part, i) => (
        <Piece key={part.id} joins={joins}>
          {i > 0 && ' · '}
          {part.verb}{' '}
          {part.facts.map((fact, j) => (
            <Piece key={fact.id} joins={joins} className="text-foreground">
              {j > 0 && ', '}<FactText fact={fact} />
            </Piece>
          ))}
        </Piece>
      ))}
      {more > 0 && <> · +{more}</>}
    </span>
  );
}
