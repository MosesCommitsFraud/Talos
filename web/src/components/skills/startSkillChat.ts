import type { QueryClient } from '@tanstack/react-query';
import { useChat } from '@/state/chat';
import { useUi } from '@/state/ui';

/** Open a fresh chat that starts building a skill with the assistant. The
 *  message goes out at once when a model is already chosen; otherwise (the
 *  model picker has not run yet in this tab) it waits in the composer and the
 *  user sends it with Enter. */
export async function startSkillChat(message: string, qc: QueryClient): Promise<void> {
  const chat = useChat.getState();
  chat.newChat();
  useUi.getState().setView('chat');
  if (!useChat.getState().pendingModel) {
    useChat.setState({ composerPrefill: { text: message, attachments: [] } });
    return;
  }
  try {
    await useChat.getState().send(message, {
      onSessionCreated: () => {
        void qc.refetchQueries({ queryKey: ['sessions'], type: 'active' });
      },
    });
  } catch {
    useChat.setState({ composerPrefill: { text: message, attachments: [] } });
  }
}
