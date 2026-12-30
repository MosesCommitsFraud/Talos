import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';
import { Button } from './button';
import { DialogFooter, scrimClass } from './dialog';
import { Input } from './misc';

/* The app's own confirm and prompt, in place of the browser's. Both are plain
   functions that resolve once the person has answered, so any handler can wait
   for them:

     if (!(await askConfirm(t('…')))) return;
     const name = await askText(t('…'), { initial: old });   // null = cancelled */

interface Question {
  message: string;
  /** The line under the question, where one sentence is not enough. */
  detail?: string;
  /** Label of the button that says yes. */
  action?: string;
  /** The yes button is red: it deletes or removes something. */
  danger?: boolean;
  /** Set for a text question: what the field starts with. */
  initial?: string;
  password?: boolean;
  resolve: (answer: string | null) => void;
}

const useQuestions = create<{ queue: Question[] }>(() => ({ queue: [] }));

const ask = (q: Omit<Question, 'resolve'>) =>
  new Promise<string | null>((resolve) => {
    useQuestions.setState((s) => ({ queue: [...s.queue, { ...q, resolve }] }));
  });

export const askConfirm = async (message: string, options: Pick<Question, 'detail' | 'action' | 'danger'> = {}) =>
  (await ask({ message, ...options })) !== null;

export const askText = (message: string, options: Pick<Question, 'detail' | 'action' | 'initial' | 'password'> = {}) =>
  ask({ message, ...options, initial: options.initial ?? '' });

/** Mounted once, in App. Several questions wait for each other. */
export function QuestionHost() {
  const { t } = useTranslation();
  const question = useQuestions((s) => s.queue[0]);
  // The closing dialog keeps its words while it fades.
  const [shown, setShown] = useState(question);
  const [text, setText] = useState('');
  useEffect(() => {
    if (!question) return;
    setShown(question);
    setText(question.initial ?? '');
  }, [question]);

  const answer = (value: string | null) => {
    if (!question) return;
    useQuestions.setState((s) => ({ queue: s.queue.slice(1) }));
    question.resolve(value);
  };
  const wantsText = shown?.initial !== undefined;

  return (
    <DialogPrimitive.Root open={!!question} onOpenChange={(open) => !open && answer(null)}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={`${scrimClass} z-[80]`} />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="dialog-in fixed top-1/2 left-1/2 z-[80] w-[min(25rem,calc(100vw-1.5rem))] -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-layer-1 text-foreground shadow-overlay outline-none"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              answer(text);
            }}
          >
            <div className="flex flex-col gap-3 px-4 pt-4">
              <DialogPrimitive.Title className="whitespace-pre-line text-sm font-medium">{shown?.message}</DialogPrimitive.Title>
              {shown?.detail && <p className="whitespace-pre-line text-sm text-muted-foreground">{shown.detail}</p>}
              {wantsText && (
                <Input
                  autoFocus
                  type={shown?.password ? 'password' : 'text'}
                  autoComplete={shown?.password ? 'new-password' : 'off'}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => answer(null)}>{t('common.cancel')}</Button>
              <Button type="submit" autoFocus={!wantsText} variant={shown?.danger ? 'destructive' : 'default'}>
                {shown?.action ?? t(shown?.danger ? 'common.delete' : 'common.ok')}
              </Button>
            </DialogFooter>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
