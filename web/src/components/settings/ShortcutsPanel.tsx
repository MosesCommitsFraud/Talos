import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchUserPref, saveUserPref } from '@/api/client';
import { KeybindingPill } from '../ui/kbd';
import { toast } from '../ui/toast';
import { Page, Row, Section } from './parts';
import { Loading } from '../ui/spinner';

const KEYBIND_KEYS = [
  'search', 'toggle_sidebar', 'new_session', 'dictate', 'star_session',
  'delete_session', 'admin_panel', 'cancel',
];

/** Build a "ctrl+meta+alt+shift+key" binding string from a keyboard event. */
function bindingFromEvent(e: React.KeyboardEvent): string | null {
  const k = e.key.toLowerCase();
  if (['control', 'meta', 'alt', 'shift'].includes(k)) return null;
  const parts = [
    e.ctrlKey && 'ctrl', e.metaKey && 'meta', e.altKey && 'alt', e.shiftKey && 'shift',
  ].filter(Boolean) as string[];
  parts.push(k === ' ' ? 'space' : k);
  return parts.join('+');
}

/** t3code-style keybind control: shows the binding as keycap pills; click to
 *  re-record, then capture the next combination pressed. */
function KeybindRecorder({ value, onChange }: { value?: string; onChange: (next: string) => void }) {
  const { t } = useTranslation();
  const [recording, setRecording] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  if (recording) {
    return (
      <input
        ref={inputRef}
        autoFocus
        readOnly
        value=""
        placeholder={t('settings.shortcuts.recording')}
        aria-label={t('settings.shortcuts.recording')}
        className="h-7 w-44 rounded-md bg-background shadow-[0_0_0_1px_var(--ring)] px-2 text-center font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
        onBlur={() => setRecording(false)}
        onKeyDown={(e) => {
          if (e.key === 'Tab') return;
          e.preventDefault();
          // Stop the combo from reaching window-level shortcut handlers (e.g. ⌘K).
          e.stopPropagation();
          if (e.key === 'Escape') { setRecording(false); return; }
          const next = bindingFromEvent(e);
          if (!next) return;
          onChange(next);
          setRecording(false);
        }}
      />
    );
  }

  return (
    <button
      type="button"
      onClick={() => setRecording(true)}
      aria-label={t('settings.shortcuts.edit')}
      className="group inline-flex h-7 -mr-2 min-w-44 items-center justify-end gap-2 rounded-md px-2 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className="text-xs text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
        {t('settings.shortcuts.edit')}
      </span>
      {value
        ? <KeybindingPill value={value} />
        : <span className="text-sm text-faint">{t('settings.shortcuts.unset')}</span>}
    </button>
  );
}

/** Shortcuts, recorded per user (settings.keybinds). */
export function ShortcutsPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  // Per-user storage: each user records their own bindings (was a single
  // global settings.json entry shared by everyone).
  const { data, isSuccess } = useQuery({
    queryKey: ['userPref', 'keybinds'],
    queryFn: () => fetchUserPref<Record<string, string>>('keybinds'),
  });
  const binds = data ?? {};
  const save = useMutation({
    mutationFn: (next: Record<string, string>) => saveUserPref('keybinds', next),
    onSuccess: () => toast('toasts.shortcutSaved'),
    onSettled: () => qc.invalidateQueries({ queryKey: ['userPref', 'keybinds'] }),
  });
  if (!isSuccess) return <Page><Loading className="min-h-60" /></Page>;
  return (
    <Page>
      <Section title={t('settings.shortcuts.title')}>
        {KEYBIND_KEYS.map((key) => (
          <Row key={key} label={t(`settings.shortcuts.labels.${key}`)}>
            <KeybindRecorder
              value={binds[key]}
              onChange={(next) => save.mutate({ ...binds, [key]: next })}
            />
          </Row>
        ))}
      </Section>
      {save.isError && <p className="px-1 text-xs text-destructive">{(save.error as Error).message}</p>}
    </Page>
  );
}
