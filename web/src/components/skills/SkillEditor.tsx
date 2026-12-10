import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangleIcon, InfoIcon, MessageSquareIcon, XCircleIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePrefs } from '@/state/prefs';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { Field, Textarea } from '../ui/misc';
import { skillChatMessage } from './skillTemplate';
import { startSkillChat } from './startSkillChat';

/** What the editor is opened for: a new skill, or an existing one by name.
 *  The editor itself is a page: SkillEditorPage. */
export type SkillEditorTarget = { mode: 'new' } | { mode: 'edit'; name: string };

export const CHECK_ICON = {
  error: <XCircleIcon className="size-3.5 shrink-0 text-destructive-foreground" />,
  warn: <AlertTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />,
  info: <InfoIcon className="size-3.5 shrink-0 text-muted-foreground" />,
};

/** A short first step for building a skill in a chat: what it should be
 *  about, in a sentence or two — the assistant asks for the rest. */
export function SkillChatStart({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const uiLang = usePrefs((s) => s.lang);
  const [idea, setIdea] = useState('');
  useEffect(() => { if (open) setIdea(''); }, [open]);

  const start = async () => {
    const message = skillChatMessage(uiLang === 'en' ? 'en' : 'de', { idea });
    onClose();
    await startSkillChat(message, qc);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent title={t('skillEditor.chatTitle')} description={t('skillEditor.chatIntro')}>
        <div className="space-y-3 px-5 py-4">
          <Field label={t('skillEditor.chatIdea')} hint={t('skillEditor.chatIdeaHint')}>
            <Textarea
              autoFocus
              value={idea}
              rows={4}
              onChange={(e) => setIdea(e.target.value)}
              placeholder={t('skillEditor.chatPlaceholder')}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start(); }}
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
            <Button onClick={() => void start()}>
              <MessageSquareIcon /> {t('skillEditor.chatStart')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
