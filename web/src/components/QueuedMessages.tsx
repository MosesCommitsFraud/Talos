import { PaperclipIcon, XIcon } from '@/lib/icons';
import { useTranslation } from 'react-i18next';
import { useChat } from '@/state/chat';
import { ActionIcon } from './Messages';

/** Messages typed during a turn, on a tray that looks out from behind the
 *  composer. The turn takes them in at its next round boundary; "Send now"
 *  interrupts it instead, the X takes the message back. */
export function QueuedMessages() {
  const { t } = useTranslation();
  const queued = useChat((s) => (s.sessionId ? s.runtimes[s.sessionId]?.queued : undefined));
  const sendNow = useChat((s) => s.sendQueuedNow);
  const remove = useChat((s) => s.removeQueued);
  if (!queued?.length) return null;
  return (
    <ul
      aria-label={t('composer.queuedMessages')}
      // The last 12 px lie under the composer, so the two read as one piece.
      className="mx-2 -mb-3 max-h-40 overflow-y-auto rounded-t-xl bg-deep px-1.5 pt-1 pb-4 shadow-hairline dark:bg-background"
    >
      {queued.map((item) => (
        <li key={item.id} className="attachment-tile-in group/queued flex h-8 items-center gap-1 rounded-md ps-2 pe-1.5 text-sm">
          <span className="min-w-0 flex-1 truncate text-foreground" title={item.text}>
            {item.text || item.attachments.map((file) => file.name || file.id).join(', ')}
          </span>
          {item.attachments.length > 0 && (
            <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground tabular-nums">
              <PaperclipIcon className="size-3.5" />{item.attachments.length}
            </span>
          )}
          <button
            type="button"
            onClick={() => sendNow(item.id)}
            className="h-6 shrink-0 cursor-default rounded-sm px-1.5 text-xs font-medium text-muted-foreground hover:bg-hover hover:text-foreground"
          >
            {t('composer.sendNow')}
          </button>
          <ActionIcon label={t('composer.removeQueued')} onClick={() => remove(item.id)}>
            <XIcon />
          </ActionIcon>
        </li>
      ))}
    </ul>
  );
}
