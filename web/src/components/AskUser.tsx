import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, XIcon } from '@/lib/icons';
import { selectPendingQuestion, useChat, type AskAnswer, type AskQuestion, type UiMessage } from '@/state/chat';
import { cn } from '@/lib/utils';
import { ActivityRow } from './ActivityRow';
import { Button } from './ui/button';

/** The foot of the chat: the composer, or while the model waits for an answer
 *  the question in its place. The composer stays mounted behind it with
 *  whatever was typed, and comes back when the question is put off. */
export function ComposerDock({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const pending = useChat((s) => (s.streaming ? null : selectPendingQuestion(s)));
  const [putOff, setPutOff] = useState<string | null>(null);
  const asking = !!pending && putOff !== pending.id;
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking) document.querySelector<HTMLTextAreaElement>('[data-composer-input]')?.focus();
    wasAsking.current = asking;
  }, [asking]);
  return (
    <>
      {asking && (
        <div className="mx-auto w-full max-w-[744px] px-3 pb-3">
          {/* Keyed by message so a new question starts with a fresh draft. */}
          <QuestionDock key={pending.id} msg={pending} onDismiss={() => setPutOff(pending.id)} />
        </div>
      )}
      <div hidden={asking}>
        {pending && !asking && (
          <div className="mx-auto mb-2 flex w-full max-w-[744px] px-3.5">
            <button
              type="button"
              onClick={() => setPutOff(null)}
              className="flex h-8 max-w-full cursor-default items-center gap-2 rounded-lg bg-(--composer) px-2.5 text-sm shadow-raised"
            >
              <span aria-hidden className="size-[7px] shrink-0 rounded-full bg-warning" />
              <span className="shrink-0 text-muted-foreground">{t('askUser.reopen')}</span>
              <span className="max-w-80 min-w-0 truncate">{pending.pendingQuestion?.questions[0]?.question}</span>
            </button>
          </div>
        )}
        {children}
      </div>
    </>
  );
}

/** One question's draft: the options ticked, plus the "Other" free text. */
interface Draft {
  picked: string[];
  other: boolean;
  text: string;
}

const emptyDraft = (): Draft => ({ picked: [], other: false, text: '' });

function draftAnswer(q: AskQuestion, d: Draft): string {
  const typed = d.text.trim();
  if (q.options.length === 0) return typed;
  const parts = [...d.picked];
  if (d.other && typed) parts.push(typed);
  return parts.join(', ');
}

/** Keys that would answer are ignored for this long after a question appears:
 *  it takes the composer's place, and an Enter meant for the message being typed
 *  must not answer it. */
const SETTLE_MS = 800;
/** A picked answer is seen for this long before the next question comes. */
const ADVANCE_MS = 120;

/** The questions of an `ask_user` turn, one at a time, in the composer's place:
 *  the question with its options on one card, a field for an answer of one's own
 *  on a second one under it. Options are picked with the pointer, the arrow keys
 *  or their number; anything typed goes into the field. Sending the last one
 *  sends all answers as one message, and attaches the question/answer pairs so
 *  the transcript can show them. */
export function QuestionDock({ msg, onDismiss }: { msg: UiMessage; onDismiss: () => void }) {
  const { t } = useTranslation();
  const send = useChat((s) => s.send);
  const questions = msg.pendingQuestion?.questions ?? [];
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(emptyDraft));
  const [cursor, setCursor] = useState(-1);
  const dock = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const since = useRef(0);
  const advancing = useRef<number | undefined>(undefined);

  const q = questions[page];
  const d = drafts[page] ?? emptyDraft();
  const last = page === questions.length - 1;
  const answer = q ? draftAnswer(q, d) : '';

  // A free question is answered in the field; one with options from the list.
  useEffect(() => {
    since.current = Date.now();
    setCursor(-1);
    if (q?.options.length) dock.current?.focus();
    else field.current?.focus();
  }, [page, q]);
  useEffect(() => () => window.clearTimeout(advancing.current), []);
  // The field grows with what is written, up to a few lines.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [d.text, page]);

  if (!q) return null;

  const withDraft = (next: Partial<Draft>) => drafts.map((x, i) => (i === page ? { ...x, ...next } : x));

  const finish = (all: Draft[]) => {
    const pairs: AskAnswer[] = questions.map((one, i) => ({ question: one.question, answer: draftAnswer(one, all[i]) }));
    const none = t('askUser.noPreference');
    // What the model reads: the bare answer for a single question, question and
    // answer lines when several were asked together.
    const text =
      pairs.length === 1
        ? pairs[0].answer || none
        : pairs.map((p) => `${p.question}\n→ ${p.answer || none}`).join('\n\n');
    void send(text, { askAnswers: pairs });
  };
  const advance = (all: Draft[]) => {
    if (last) finish(all);
    else setPage(page + 1);
  };
  const skip = () => {
    const all = withDraft(emptyDraft());
    setDrafts(all);
    advance(all);
  };
  const pick = (index: number) => {
    const label = q.options[index]?.label;
    if (!label || advancing.current) return;
    setCursor(index);
    if (q.multi) {
      setDrafts(withDraft({ picked: d.picked.includes(label) ? d.picked.filter((l) => l !== label) : [...d.picked, label] }));
      return;
    }
    const all = withDraft({ picked: [label], other: false });
    setDrafts(all);
    advancing.current = window.setTimeout(() => {
      advancing.current = undefined;
      advance(all);
    }, ADVANCE_MS);
  };

  const settling = () => Date.now() - since.current < SETTLE_MS;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (answer && !settling()) advance(drafts);
      return;
    }
    const inField = e.target === field.current;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (inField && q.options.length) dock.current?.focus();
      else onDismiss();
      return;
    }
    if (inField) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (answer && !settling()) advance(drafts);
      } else if (e.key === 'ArrowUp' && !d.text && q.options.length) {
        e.preventDefault();
        dock.current?.focus();
        setCursor(q.options.length - 1);
      }
      return;
    }
    if (e.target !== dock.current || e.ctrlKey || e.metaKey || e.altKey) return;
    const count = q.options.length;
    if (e.key === 'ArrowDown' && cursor === count - 1) {
      e.preventDefault();
      field.current?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor(cursor + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor(Math.max(0, cursor - 1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setCursor(e.key === 'Home' ? 0 : count - 1);
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      if (settling()) return;
      if (e.key === 'Enter' && q.multi && answer) advance(drafts);
      else if (cursor >= 0) pick(cursor);
    } else if (/^[1-9]$/.test(e.key) && Number(e.key) <= count) {
      e.preventDefault();
      if (!settling()) pick(Number(e.key) - 1);
    } else if (e.key.length === 1) {
      // Focus moves before the character lands, so it lands in the field.
      field.current?.focus();
    }
  };

  return (
    <div
      ref={dock}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: arrow keys and numbers need focus on the dock
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="dock-in flex max-h-[60vh] flex-col gap-2 outline-none"
    >
      <section className="flex min-h-0 flex-col rounded-xl bg-(--composer) shadow-raised">
        <header className="flex items-start gap-3 ps-4 pe-1.5 pt-1.5">
          <div className="min-w-0 flex-1 pt-1 pb-1.5">
            <h2 className="text-sm font-medium break-words text-foreground">{q.question}</h2>
            {q.multi && <p className="text-xs text-muted-foreground">{t('askUser.chooseMany')}</p>}
          </div>
          {questions.length > 1 && (
            <div className="flex h-7 items-center">
              {questions.map((one, i) => (
                <button
                  key={i}
                  type="button"
                  aria-label={t('askUser.pageOf', { n: i + 1, total: questions.length })}
                  title={one.header || one.question}
                  aria-current={i === page ? 'step' : undefined}
                  // Ahead only as far as there are answers behind.
                  disabled={i > page && !draftAnswer(q, d)}
                  onClick={() => setPage(i)}
                  className="flex h-5 cursor-default items-center px-[3px]"
                >
                  <span className={cn('h-0.5 w-3.5 rounded-full', i === page ? 'bg-foreground' : draftAnswer(one, drafts[i]) ? 'bg-icon-muted' : 'bg-layer-4')} />
                </button>
              ))}
            </div>
          )}
          <Button size="icon" variant="ghost-muted" aria-label={t('askUser.later')} title={t('askUser.later')} onClick={onDismiss}>
            <XIcon />
          </Button>
        </header>
        {q.options.length > 0 && (
          <div key={page} role={q.multi ? 'group' : 'radiogroup'} aria-label={q.question} className="scroll-fade flex min-h-0 flex-col gap-px overflow-y-auto px-1.5 pb-1.5 [--fade:12px]">
            {q.options.map((option, i) => (
              <OptionRow
                key={option.label}
                number={i + 1}
                multi={q.multi}
                on={d.picked.includes(option.label)}
                highlighted={i === cursor}
                label={option.label}
                description={option.description}
                onHover={() => setCursor(i)}
                onClick={() => pick(i)}
              />
            ))}
          </div>
        )}
      </section>
      <section className="flex items-end gap-1 rounded-xl bg-(--composer) p-2 shadow-raised">
        <textarea
          ref={field}
          rows={1}
          value={d.text}
          placeholder={t(q.options.length ? 'askUser.somethingElse' : 'askUser.placeholder')}
          aria-label={t(q.options.length ? 'askUser.other' : 'askUser.placeholder')}
          onChange={(e) => setDrafts(withDraft({ text: e.target.value, other: !!e.target.value.trim(), ...(q.multi ? {} : { picked: [] }) }))}
          className="max-h-32 min-h-7 min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-sm text-foreground outline-none placeholder:text-faint pointer-coarse:text-[16px]"
        />
        <Button variant="ghost-muted" onClick={skip}>{t('askUser.skip')}</Button>
        <Button disabled={!answer} onClick={() => advance(drafts)}>{t(last ? 'askUser.send' : 'askUser.next')}</Button>
      </section>
    </div>
  );
}

function OptionRow({ number, multi, on, highlighted, label, description, onHover, onClick }: {
  number: number;
  multi: boolean;
  on: boolean;
  highlighted: boolean;
  label: string;
  description?: string;
  onHover: () => void;
  onClick: () => void;
}) {
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (highlighted) row.current?.scrollIntoView({ block: 'nearest' });
  }, [highlighted]);
  return (
    <button
      ref={row}
      type="button"
      tabIndex={-1}
      role={multi ? 'checkbox' : 'radio'}
      aria-checked={on}
      onPointerMove={onHover}
      // Keeps the focus on the dock, where the keys are heard.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        'flex min-h-8.5 w-full shrink-0 cursor-default items-start gap-2.5 rounded-md px-2.5 py-[7px] text-start pointer-coarse:min-h-11 pointer-coarse:py-3',
        on ? 'bg-pressed' : highlighted && 'bg-hover',
      )}
    >
      {multi ? (
        <span className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm', on ? 'bg-contrast text-contrast-foreground' : 'shadow-[inset_0_0_0_1px_var(--border-strong)]')}>
          {on && <CheckIcon className="size-3.5" strokeWidth={1.5} />}
        </span>
      ) : (
        <span className="keycap flex size-5 shrink-0 items-center justify-center rounded-sm text-2xs font-medium tabular-nums">{number}</span>
      )}
      <span className="min-w-0">
        <span className="block text-sm break-words text-foreground">{label}</span>
        {description && <span className="block text-xs break-words text-muted-foreground">{description}</span>}
      </span>
    </button>
  );
}

/** A user message that answered an `ask_user` card: the questions with the
 *  answer under each, as one more line of the turn. */
export function AskAnswers({ answers }: { answers: AskAnswer[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  return (
    <ActivityRow
      labelId="answers"
      label={<><span className="me-2 font-medium text-foreground">{t('askUser.questions')}</span>{t('askUser.answeredCount', { count: answers.length })}</>}
      open={open}
      onOpenChange={setOpen}
    >
      <dl className="flex flex-col gap-3 ps-3 pt-2 pb-1 text-sm">
        {answers.map((a, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed list, questions may repeat
          <div key={i} className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">{a.question}</dt>
            <dd className={cn('selectable whitespace-pre-wrap', a.answer ? 'text-foreground' : 'text-faint')}>
              {a.answer || t('askUser.skipped')}
            </dd>
          </div>
        ))}
      </dl>
    </ActivityRow>
  );
}
