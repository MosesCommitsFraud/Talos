import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityRow } from './ActivityRow';

/** A heading the model gave its own thought: a first line that is nothing but
 *  bold text or a markdown title. Most models write none, and then the row says
 *  only that there was a thought. */
export function thoughtHeading(text: string): string {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  const match = /^(?:#{1,6}\s+(.+)|\*\*(.+?)\*\*:?)$/.exec(line);
  return (match?.[1] ?? match?.[2] ?? '').replace(/[*_`]/g, '').trim();
}

/** Reasoning in the voice of an aside: small, grey and plain. Marks the model
 *  set for emphasis are dropped, not rendered: nothing in here should stand out
 *  over the answer. While it is being written the box follows the last line. */
export function ThoughtText({ text, live = false }: { text: string; live?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (live && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [live, text]);
  const plain = text.trim().replace(/^#{1,6}\s+/gm, '').replace(/\*\*(.+?)\*\*/g, '$1');
  return (
    <div
      ref={box}
      className="selectable scroll-fade max-h-96 overflow-y-auto [--fade:24px] pt-0.5 pb-1.5 text-sm font-normal break-words whitespace-pre-wrap text-muted-foreground"
    >
      {plain}
    </div>
  );
}

/** One stretch of reasoning as a row of its own. */
export function ThinkingRow({ text, live = false, defaultOpen = false }: { text: string; live?: boolean; defaultOpen?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  // The setting that shows reasoning can change while the chat is open.
  useEffect(() => setOpen(defaultOpen), [defaultOpen]);
  const heading = thoughtHeading(text);
  const word = t(live ? 'thinking.now' : 'thinking.done');
  return (
    <ActivityRow
      live={live}
      labelId={`${word} ${heading}`}
      label={
        live ? (
          [word, heading].filter(Boolean).join(' ')
        ) : (
          <>
            <span className="text-foreground">{word}</span>
            {heading && ` ${heading}`}
          </>
        )
      }
      open={open}
      onOpenChange={setOpen}
      rail
    >
      <ThoughtText text={text} live={live} />
    </ActivityRow>
  );
}
