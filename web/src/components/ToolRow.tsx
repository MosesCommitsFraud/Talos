import { CheckIcon, CopyIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolCall } from '@/api/types';
import { callSubject, describeCall, diffStat, partsToString, toolFamily } from '@/lib/toolLabels';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { ActivityRow, FailBadge } from './ActivityRow';
import { TOOL_FAIL_CLASS, TOOL_PASS_CLASS, ToolLabel } from './ToolLabel';

export interface ToolImage {
  src: string;
  label?: string;
}

/** Responsive grid of clickable image thumbnails. Clicking opens the shared
 *  full-screen lightbox (zoom + download). Labels render centered under each
 *  image to match the centered thumbnail; pass `showLabels={false}` for the
 *  end-of-turn recap where the subtitle would just be noise. */
export function ImageGallery({ images, showLabels = true }: { images: ToolImage[]; showLabels?: boolean }) {
  const { t } = useTranslation();
  const openLightbox = useUi((s) => s.openLightbox);
  if (images.length === 0) return null;
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-2">
      {images.map((image, i) => (
        <figure key={`${image.src.slice(0, 48)}-${i}`} className="m-0 min-w-0">
          <button
            type="button"
            onClick={() => openLightbox(image)}
            aria-label={image.label || t('messages.toolImage', { n: i + 1 })}
            className="block w-full cursor-zoom-in rounded-md shadow-hairline"
          >
            <img
              src={image.src}
              alt={image.label || t('messages.toolImage', { n: i + 1 })}
              className="max-h-80 w-full rounded-md object-contain"
            />
          </button>
          {showLabels && image.label && (
            <figcaption className="mt-1 break-words text-center text-xs text-muted-foreground">{image.label}</figcaption>
          )}
        </figure>
      ))}
    </div>
  );
}

export function toolImages(call: ToolCall): ToolImage[] {
  const images: ToolImage[] = [];
  if (call.image_url) images.push({ src: call.image_url, label: call.image_prompt || 'Generated image' });
  if (call.screenshot) images.push({ src: call.screenshot, label: 'Screenshot' });
  for (const image of call.created_images ?? []) {
    const src = image.data_url || image.url;
    if (src) images.push({ src, label: image.caption || image.name });
  }
  return images.filter((image, i, all) => all.findIndex((other) => other.src === image.src) === i);
}

/** Line-coloured unified diff, the format `_unified_diff` emits on the backend
 *  for edit_file / write_file. Shown instead of the raw tool output so a code
 *  edit reads as a change rather than as a log line. The sign sits in its own
 *  gutter so the code lines up down the column; file headers are dropped (the
 *  card's head names the file) and hunk markers become quiet dividers. */
export function DiffView({ diff }: { diff: string }) {
  const lines = diff.split('\n').filter((line) => !line.startsWith('+++') && !line.startsWith('---'));
  return (
    <div className="scroll-fade max-h-80 overflow-auto py-1.5 [--fade:24px]">
      {lines.map((line, i) => {
        const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
        if (kind === 'hunk') {
          return (
            <div key={i} className="px-3 py-0.5 text-2xs text-faint">
              {line}
            </div>
          );
        }
        return (
          <div key={i} className={cn('flex min-w-0', kind === 'add' && 'bg-success-soft/60', kind === 'del' && 'bg-destructive-soft/60')}>
            <span
              aria-hidden
              className={cn(
                'w-7 shrink-0 text-center select-none',
                kind === 'add' ? 'text-success' : kind === 'del' ? 'text-destructive' : 'text-transparent',
              )}
            >
              {kind === 'add' ? '+' : kind === 'del' ? '−' : '·'}
            </span>
            <span className={cn('min-w-0 flex-1 pe-3 whitespace-pre-wrap break-words', kind === 'ctx' ? 'text-muted-foreground' : 'text-foreground')}>
              {(kind === 'ctx' ? line.replace(/^ /, '') : line.slice(1)) || ' '}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Changed-line counter — "+21 −2". Part of the label sentence, not a badge
 *  bolted onto it: it inherits the label's size and typeface so the whole line
 *  reads as one run of text. */
export function DiffStatBadge({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="ms-0.5 shrink-0 tabular-nums">
      {added > 0 && <span className={TOOL_PASS_CLASS}>+{added}</span>}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && <span className={TOOL_FAIL_CLASS}>−{removed}</span>}
    </span>
  );
}

/* ── What a call was given and what it gave back ──
   One console: the command above, its output below, a hairline between. No
   captions, the order says which is which. Arguments are laid out as a list
   instead of one line of JSON, and structured output is indented. */

/** The argument object of a call, when `command` is one. */
function parseArgs(command: string): Record<string, unknown> | null {
  const text = command.trim();
  if (!text.startsWith('{')) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Output that is JSON reads better indented; anything else is left as it is. */
function prettyOutput(output: string): string {
  const text = output.trim();
  if (!/^[[{]/.test(text)) return output;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return output;
  }
}

function CopyButton({ text, className }: { text: string; className?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={t('toolDetails.copy')}
      title={t('toolDetails.copy')}
      onClick={() => {
        void copyTextToClipboard(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2000);
        });
      }}
      className={cn(
        'flex size-6 items-center justify-center rounded-md text-icon-muted opacity-0 group-hover/console:opacity-100 hover:bg-hover hover:text-icon focus-visible:opacity-100 pointer-coarse:opacity-100',
        className,
      )}
    >
      {copied ? <CheckIcon className="copied-tick size-4" /> : <CopyIcon className="size-4" />}
    </button>
  );
}

/** Arguments as a two-column list: the name grey on the left, the value on the
 *  right. One that runs over several lines (a query, a script) takes the full
 *  width under its name. */
function ArgList({ args }: { args: Record<string, unknown> }) {
  const rows = Object.entries(args)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value, null, 2)] as const);
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4">
      {rows.map(([key, text]) => {
        const block = text.includes('\n');
        return (
          <div key={key} className="contents">
            <dt className={cn('text-muted-foreground', block && 'col-span-2')}>{key}</dt>
            <dd className={cn('min-w-0 whitespace-pre-wrap break-words text-foreground', block && 'col-span-2')}>{text}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Whether there is anything behind a call's row. */
export const hasDetails = (call: ToolCall) => !!(call.command || call.diff || call.output);

/** What stands behind a call's row: the changed file as a card, or the console
 *  with what went in and what came out. */
export function CallDetails({ call }: { call: ToolCall }) {
  const family = toolFamily(call.tool);
  const command = (call.command ?? '').replace(/\n+$/, '');
  const failed = call.status === 'error';
  const output = call.output ? prettyOutput(call.output).replace(/\n+$/, '') : '';
  const stat = diffStat(call.diff);

  if (call.diff) {
    return (
      <div className="group/console overflow-hidden rounded-lg bg-background font-mono text-xs leading-5 shadow-hairline">
        <div className="flex h-8 items-center gap-2 border-b border-border-muted ps-3 pe-1 font-sans text-sm">
          <span className="min-w-0 truncate text-foreground">{callSubject(call) || call.tool}</span>
          {stat && <DiffStatBadge added={stat.added} removed={stat.removed} />}
          <CopyButton text={call.diff} className="ms-auto" />
        </div>
        <div className="selectable">
          <DiffView diff={call.diff} />
        </div>
        {failed && output && <pre className="selectable border-t border-border-muted px-3 py-2.5 whitespace-pre-wrap break-words text-destructive">{output}</pre>}
      </div>
    );
  }

  const args = command ? parseArgs(command) : null;
  return (
    <div className="group/console relative rounded-md bg-background font-mono text-xs leading-5 shadow-hairline">
      <div className="selectable scroll-fade scroll-bare max-h-60 overflow-auto [--fade:24px]">
        {command && (
          <div className="px-3 py-2.5 pe-9">
            {args ? (
              <ArgList args={args} />
            ) : (
              <pre className="whitespace-pre-wrap break-words text-foreground">
                {family === 'command' && <span className="text-faint select-none">$ </span>}
                {command}
              </pre>
            )}
          </div>
        )}
        {output && (
          <pre
            className={cn(
              'px-3 py-2.5 whitespace-pre-wrap break-words',
              command && 'border-t border-border-muted',
              failed ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {output}
          </pre>
        )}
      </div>
      <CopyButton text={[command, call.output].filter(Boolean).join('\n\n')} className="absolute end-1 top-1 bg-background" />
    </div>
  );
}

/** Pictures a call produced, and the line it wrote about them. `compact` leaves
 *  the pictures out: a settled turn shows them once, under its answer. */
export function CallImages({ call, compact = false }: { call: ToolCall; compact?: boolean }) {
  const images = toolImages(call);
  if (!call.image_note && (compact || images.length === 0)) return null;
  return (
    <div className="space-y-1.5 pt-1 pb-1.5">
      {call.image_note && <div className="text-xs text-muted-foreground">{call.image_note}</div>}
      {!compact && <ImageGallery images={images} />}
    </div>
  );
}

/** One step inside a group: a readable line ("Read TODO.md") that opens into
 *  what the call was given and gave back. */
export function ToolRow({ call, compact = false }: { call: ToolCall; compact?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const running = call.status === 'running';
  const failed = call.status === 'error';
  const label = describeCall(call, t, running ? 'running' : 'past');
  const text = partsToString(label);
  const stat = diffStat(call.diff);
  return (
    <div className="min-w-0">
      <ActivityRow
        label={<ToolLabel parts={label} running={running} />}
        labelId={text}
        live={running}
        open={open}
        onOpenChange={setOpen}
        ariaLabel={`${text}${failed ? `, ${t('toolGroup.failed')}` : ''}`}
        after={
          <>
            {stat && <DiffStatBadge added={stat.added} removed={stat.removed} />}
            {failed && <FailBadge>{call.exitCode ? t('tasks.exitCode', { code: call.exitCode }) : t('toolGroup.failedN', { count: 1 })}</FailBadge>}
          </>
        }
      >
        {hasDetails(call) && (
          <div className="pt-1 pb-1.5">
            <CallDetails call={call} />
          </div>
        )}
      </ActivityRow>
      <CallImages call={call} compact={compact} />
    </div>
  );
}
