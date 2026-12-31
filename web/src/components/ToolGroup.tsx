import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolCall } from '@/api/types';
import { XIcon } from '@/lib/icons';
import { groupDiffStat, summarizeCalls, summaryToString } from '@/lib/toolLabels';
import { ActivityRow, FailBadge } from './ActivityRow';
import { ActivitySummary } from './ActivitySummary';
import { ThinkingRow, ThoughtText, thoughtHeading } from './Thinking';
import { CallDetails, CallImages, DiffStatBadge, hasDetails, ToolRow } from './ToolRow';
import { staysInFold, WidgetView } from './widgets/registry';

/** One item on a group's timeline: a call, or a stretch of reasoning. `live`
 *  while its words are still arriving. */
export type GroupEntry =
  | { kind: 'call'; call: ToolCall }
  | { kind: 'thought'; id: string; text: string; live?: boolean };

/** What came of a batch, behind its summary: changed lines, failed steps. */
export function GroupOutcome({ calls, failed, failedLabel }: { calls: ToolCall[]; failed: number; failedLabel?: string }) {
  const { t } = useTranslation();
  const stat = groupDiffStat(calls);
  return (
    <>
      {/* In a narrow chat the room goes to what was done. */}
      {stat && <span className="flex shrink-0 @max-2xl/chat:hidden"><DiffStatBadge added={stat.added} removed={stat.removed} /></span>}
      {failed > 0 && (
        <FailBadge>
          <span className="@max-sm/chat:sr-only">{failedLabel ?? `${failed} ${t('toolGroup.failed')}`}</span>
          <XIcon className="size-3 @sm/chat:hidden" />
        </FailBadge>
      )}
    </>
  );
}

/** Everything the agent did between two pieces of assistant text, behind one
 *  line.
 *
 *  The line counts what was done ("Ran 16 commands · Read 29 files") and grows
 *  while the group runs; what is happening right now is the status line's to
 *  say. Clicking opens the steps; each step opens further into its command,
 *  output or change.
 *
 *  A group that holds a single call or a single thought skips the list and
 *  opens straight into it.
 *
 *  Widgets are the exception to the fold: a weather card is the answer, not a
 *  log line, so it sits under the header where it needs no click. `settled` is
 *  set by the one caller that re-surfaces most of them itself — a settled turn
 *  shows the cards under the answer, and drawing them again inside the reopened
 *  fold would show the same card twice on one screen. Only the widgets that stay
 *  in the fold (result tables) are drawn here then, in their compact form. */
export function ToolGroup({ entries, settled = false }: { entries: GroupEntry[]; settled?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;

  const calls = entries.flatMap((e) => (e.kind === 'call' ? [e.call] : []));
  const newest = entries[entries.length - 1];
  const running = calls.some((c) => c.status === 'running');
  const thinking = calls.length === 0 && newest.kind === 'thought' && !!newest.live;
  const only = entries.length === 1 ? entries[0] : null;

  const summary = summarizeCalls(calls, t);
  let label: ReactNode;
  let labelText: string;
  if (summary.length > 0) {
    labelText = summaryToString(summary);
    label = <ActivitySummary parts={summary} />;
  } else if (thinking) {
    labelText = t('thinking.now');
    label = labelText;
  } else {
    const heading = only?.kind === 'thought' ? thoughtHeading(only.text) : '';
    labelText = [t('thinking.done'), heading].filter(Boolean).join(' ');
    label = heading ? <>{t('thinking.done')} <span className="text-foreground">{heading}</span></> : labelText;
  }

  const failed = running ? 0 : calls.filter((c) => c.status === 'error').length;

  let body: ReactNode = null;
  if (only?.kind === 'call') {
    body = hasDetails(only.call) ? <div className="pt-1 pb-1.5"><CallDetails call={only.call} /></div> : null;
  } else if (only?.kind === 'thought') {
    body = <ThoughtText text={only.text} live={thinking} />;
  } else {
    body = (
      <div className="flex flex-col gap-1">
        {entries.map((entry, i) =>
          entry.kind === 'call' ? (
            <ToolRow key={i} call={entry.call} />
          ) : (
            <ThinkingRow key={i} text={entry.text} live={!!entry.live} />
          ),
        )}
      </div>
    );
  }

  return (
    <div data-seg="activity">
      <ActivityRow
        label={label}
        labelId={summary.length > 0 ? undefined : labelText}
        live={thinking}
        open={open}
        onOpenChange={setOpen}
        rail={only?.kind !== 'call'}
        ariaLabel={`${labelText}${failed ? `, ${t('toolGroup.failed')}` : ''}`}
        after={
          <GroupOutcome
            calls={calls}
            failed={failed}
            failedLabel={only?.kind === 'call' && only.call.exitCode ? t('tasks.exitCode', { code: only.call.exitCode }) : only ? t('toolGroup.failedN', { count: failed }) : undefined}
          />
        }
      >
        {body}
      </ActivityRow>
      {/* A lone call has no row of its own to carry its pictures. */}
      {only?.kind === 'call' && <CallImages call={only.call} compact={settled} />}
      {calls.map(
        (call, i) =>
          call.widget &&
          // A streamed interactive answer is already drawn at its place in
          // the message (UiDraftView), so the row does not add a copy.
          !call.uiDraftId &&
          // Settled, the turn re-surfaces its answer cards above the answer;
          // result tables keep their place here, between the reasoning.
          (!settled || staysInFold(call.widget)) && (
            <WidgetView key={`w-${i}`} widget={call.widget} settled={settled} />
          ),
      )}
    </div>
  );
}
