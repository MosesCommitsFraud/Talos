import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolCall } from '@/api/types';
import { describeCall, groupDiffStat, joinClauses, partsToString, summarizeCalls } from '@/lib/toolLabels';
import { ActivityRow, FailBadge } from './ActivityRow';
import { ThinkingRow, ThoughtText, thoughtHeading } from './Thinking';
import { ToolLabel } from './ToolLabel';
import { CallDetails, CallImages, DiffStatBadge, hasDetails, ToolRow } from './ToolRow';
import { staysInFold, WidgetView } from './widgets/registry';

/** One item on a group's timeline: a call, or a stretch of reasoning. `live`
 *  while its words are still arriving. */
export type GroupEntry =
  | { kind: 'call'; call: ToolCall }
  | { kind: 'thought'; id: string; text: string; live?: boolean };

/** Everything the agent did between two pieces of assistant text, behind one
 *  line.
 *
 *  While the group runs the line tracks what is happening RIGHT NOW ("Running a
 *  command" → "Querying SQL"), shimmering, and rolls over as it changes. Once
 *  the group settles it turns into a past-tense recap of the batch ("Ran 2
 *  commands, queried SQL twice"). Clicking opens the steps; each step opens
 *  further into its command, output or change.
 *
 *  A group that holds a single call or a single thought skips the list: the
 *  line is that step, and opens straight into it.
 *
 *  Widgets are the exception to the fold: a weather card is the answer, not a
 *  log line, so it sits under the header where it needs no click. `settled` is
 *  set by the one caller that re-surfaces most of them itself — a settled turn
 *  shows the cards under the answer, and drawing them again inside the reopened
 *  fold would show the same card twice on one screen. Only the widgets that stay
 *  in the fold (result tables) are drawn here then, in their compact form. */
export function ToolGroup({ entries, settled = false }: { entries: GroupEntry[]; settled?: boolean }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;

  const calls = entries.flatMap((e) => (e.kind === 'call' ? [e.call] : []));
  const newest = entries[entries.length - 1];
  // Several calls can be in flight at once (the loop runs tool blocks in
  // parallel), so the header follows the most recently started one.
  const active = [...calls].reverse().find((c) => c.status === 'running');
  const thinking = !active && newest.kind === 'thought' && !!newest.live;
  const only = entries.length === 1 ? entries[0] : null;

  let label: ReactNode;
  let labelText: string;
  if (active) {
    const parts = describeCall(active, t, 'running');
    labelText = partsToString(parts);
    label = <ToolLabel parts={parts} running />;
  } else if (thinking) {
    labelText = t('thinking.now');
    label = labelText;
  } else if (only?.kind === 'thought') {
    const heading = thoughtHeading(only.text);
    labelText = [t('thinking.done'), heading].filter(Boolean).join(' ');
    label = (
      <>
        <span className="text-foreground">{t('thinking.done')}</span>
        {heading && ` ${heading}`}
      </>
    );
  } else if (only?.kind === 'call') {
    // The step itself, in full: there is no list under it to say more.
    const parts = describeCall(only.call, t, 'past');
    labelText = partsToString(parts);
    label = <ToolLabel parts={parts} />;
  } else {
    // Lower-casing the joins is an English convention; German clauses open
    // with a noun that keeps its capital.
    const clauses = joinClauses(summarizeCalls(calls, t), i18n.language.startsWith('en'));
    labelText = clauses.map((c) => partsToString(c.segments)).join(', ') || t('thinking.done');
    label = clauses.length
      ? clauses.map((clause, i) => (
          <span key={i}>
            {i > 0 && ', '}
            <ToolLabel parts={clause.segments} />
          </span>
        ))
      : <span className="text-foreground">{t('thinking.done')}</span>;
  }

  const running = !!active || thinking;
  const stat = groupDiffStat(calls);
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
        labelId={labelText}
        live={running}
        open={open}
        onOpenChange={setOpen}
        rail={only?.kind !== 'call'}
        ariaLabel={`${labelText}${failed ? `, ${t('toolGroup.failed')}` : ''}`}
        after={
          <>
            {stat && <DiffStatBadge added={stat.added} removed={stat.removed} />}
            {failed > 0 && (
              <FailBadge>
                {only?.kind === 'call' && only.call.exitCode ? t('tasks.exitCode', { code: only.call.exitCode }) : t('toolGroup.failedN', { count: failed })}
              </FailBadge>
            )}
          </>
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
