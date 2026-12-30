import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useChat, type UiMessage } from '@/state/chat';
import { ChevronDownIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { ActivityRow } from './ActivityRow';
import { Menu, MenuPopup, MenuTrigger } from './ui/menu';

export interface Step {
  text: string;
  done: boolean;
}

/** Pull GitHub-style checklist lines (`- [ ]` / `- [x]`) out of markdown. */
export function parseChecklist(markdown: string): Step[] {
  const steps: Step[] = [];
  for (const line of markdown.split('\n')) {
    const m = /^\s*[-*]\s*\[([ xX])\]\s*(.+)$/.exec(line);
    if (m) steps.push({ done: m[1].toLowerCase() === 'x', text: m[2].trim() });
  }
  return steps;
}

/** The mark of one step: an empty ring ahead, a half-filled one for the step in
 *  work, a tick once it is behind. */
function StepMark({ state }: { state: 'done' | 'current' | 'ahead' }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn('mt-0.5 size-4 shrink-0', state === 'current' ? 'text-foreground' : 'text-icon-muted')} fill="none" stroke="currentColor">
      <circle cx="8" cy="8" r="5.5" />
      {state === 'current' && <path d="M8 5a3 3 0 0 1 0 6z" fill="currentColor" stroke="none" />}
      {state === 'done' && <path d="M5.75 8.2 7.4 9.8l3-3.4" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

/** The steps to read down. The one in work is the first still open, and only
 *  while the turn runs: a settled turn works on nothing. */
function StepList({ steps, live }: { steps: Step[]; live: boolean }) {
  const current = live ? steps.findIndex((s) => !s.done) : -1;
  return (
    <ol className="flex flex-col gap-0.5">
      {steps.map((step, i) => {
        const state = step.done ? 'done' : i === current ? 'current' : 'ahead';
        return (
          <li key={i} className="flex items-start gap-2 py-1 text-sm">
            <StepMark state={state} />
            <span className={cn('min-w-0 break-words', state === 'current' ? 'text-foreground' : 'text-muted-foreground')}>
              {/* The line is drawn through word by word as the step is ticked. */}
              <span className={cn('strike', step.done && 'is-done')}>{step.text}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** The plan of the running turn, over the composer: the step in work and how
 *  far along the list is. It stays there while the chat scrolls under it, and
 *  opens the whole list. */
export function PlanPill() {
  const { t } = useTranslation();
  const plan = useChat((s) => {
    if (!s.streaming) return undefined;
    for (let i = s.messages.length - 1; i >= 0; i -= 1) {
      if (s.messages[i].role === 'user' && !s.messages[i].queuedMidTurn) return undefined;
      if (s.messages[i].plan) return s.messages[i].plan;
    }
    return undefined;
  });
  const steps = useMemo(() => parseChecklist(plan ?? ''), [plan]);
  if (steps.length === 0) return null;
  const done = steps.filter((s) => s.done).length;
  const current = steps.find((s) => !s.done);
  return (
    <div className="mb-2 flex px-0.5">
      <Menu modal={false}>
        <MenuTrigger
          aria-label={`${t('plan.title')}, ${t('plan.progress', { done, total: steps.length })}`}
          className="group/pill flex h-8 max-w-full cursor-default items-center gap-2 rounded-lg bg-(--composer) px-2.5 text-sm shadow-raised data-[state=open]:bg-layer-2"
        >
          <span className="text-muted-foreground tabular-nums">{done}/{steps.length}</span>
          <span className="max-w-65 min-w-0 truncate text-foreground">{current?.text ?? t('plan.allDone')}</span>
          <ChevronDownIcon className="size-4 shrink-0 rotate-180 text-icon-muted group-data-[state=open]/pill:rotate-0" />
        </MenuTrigger>
        <MenuPopup side="top" align="start" className="max-h-58 w-100 max-w-[calc(100vw-2rem)] rounded-lg" listClassName="px-3 py-2 [--fade:16px]">
          <StepList steps={steps} live />
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** The plan of a settled turn, as one more line of what it did. */
export function PlanRow({ msg }: { msg: UiMessage }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const steps = parseChecklist(msg.plan ?? '');
  if (steps.length === 0) return null;
  const done = steps.filter((s) => s.done).length;
  return (
    <div data-seg="activity">
      <ActivityRow
        labelId="plan"
        label={<><span className="text-foreground">{t('plan.title')}</span> {t('plan.progress', { done, total: steps.length })}</>}
        open={open}
        onOpenChange={setOpen}
        rail
      >
        <div className="py-0.5"><StepList steps={steps} live={false} /></div>
      </ActivityRow>
    </div>
  );
}
