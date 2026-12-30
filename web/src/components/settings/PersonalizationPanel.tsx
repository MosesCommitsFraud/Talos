import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchUserPref, saveUserPref } from '@/api/client';
import { OnOff, Textarea } from '../ui/misc';
import { toastSaved } from '../ui/toast';
import { Page, Row, SaveBar, Section } from './parts';

const USER_INSTRUCTIONS_MAX = 4000;

interface UserInstructions { enabled: boolean; text: string }

/** The user's own standing instructions. */
export function PersonalizationPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['userInstructions'],
    queryFn: () => fetchUserPref<UserInstructions>('custom_instructions'),
  });
  const saved: UserInstructions = { enabled: data?.enabled !== false, text: data?.text ?? '' };
  const [draft, setDraft] = useState<UserInstructions | null>(null);
  const current = draft ?? saved;
  const dirty = draft !== null && (draft.enabled !== saved.enabled || draft.text !== saved.text);
  const save = useMutation({
    mutationFn: (next: UserInstructions) => saveUserPref('custom_instructions', { ...next, text: next.text.trim() }),
    onSuccess: async () => {
      toastSaved();
      await qc.invalidateQueries({ queryKey: ['userInstructions'] });
      setDraft(null);
    },
  });

  return (
    <Page>
      <Section title={t('settings.personalization.title')}>
        <Row label={t('settings.personalization.enabled')} hint={t('settings.personalization.enabledHint')}>
          <OnOff
            checked={current.enabled}
            disabled={isLoading}
            onCheckedChange={(enabled: boolean) => setDraft({ ...current, enabled })}
          />
        </Row>
        <div className="space-y-2 border-t-[0.5px] border-border py-3">
          <div className="space-y-0.5">
            <div className="text-sm font-semibold tracking-[-0.01em]">{t('settings.personalization.instructions')}</div>
          </div>
          <Textarea
            className="min-h-[220px] w-full text-sm leading-relaxed"
            value={current.text}
            maxLength={USER_INSTRUCTIONS_MAX}
            disabled={isLoading || !current.enabled}
            placeholder={t('settings.personalization.placeholder')}
            onChange={(e) => setDraft({ ...current, text: e.target.value })}
          />
          <div className="text-right text-2xs text-muted-foreground tabular-nums">
            {current.text.length} / {USER_INSTRUCTIONS_MAX}
          </div>
        </div>
      </Section>
      <SaveBar
        dirty={dirty}
        saving={save.isPending}
        error={save.error ? (save.error as Error).message : undefined}
        onSave={() => save.mutate(current)}
        onDiscard={() => { setDraft(null); save.reset(); }}
      />
    </Page>
  );
}
