import type { LabelParts } from '@/lib/toolLabels';

/** A settled call reads in two voices: what was done in grey, what it was done
 *  to in the text colour. While it runs the line shimmers as a whole, so there
 *  every piece keeps the row's own colour.
 *
 *  `failed` turns the verb red. The rows of the chat carry a badge instead;
 *  this is for the places that have no room for one. */
export const TOOL_PASS_CLASS = 'text-success';
export const TOOL_FAIL_CLASS = 'text-tool-fail';

export function ToolLabel({ parts, failed, running }: { parts: LabelParts; failed?: boolean; running?: boolean }) {
  return (
    <>
      {parts.map((seg, i) => (
        <span
          key={i}
          className={
            running ? undefined : seg.kind === 'verb' ? (failed ? TOOL_FAIL_CLASS : undefined) : 'text-foreground'
          }
        >
          {seg.text}
        </span>
      ))}
    </>
  );
}
