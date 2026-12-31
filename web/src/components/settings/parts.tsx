import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAppSettings, saveAppSettings, type AppSettings } from '@/api/client';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Input, OnOff } from '../ui/misc';
import { InlineSelects, Select } from '../ui/select';
import { toastSaved } from '../ui/toast';

/* What every settings page is built from: a page of sections, a section of
 * rows, a row with its name on the left and its control on the right. */

/** The title over the open page, for sections to compare their own heading
 *  against. */
export const PanelTitleContext = createContext('');

/** Page body: stacks sections in a column narrow enough that a control stays
 *  close to the name it belongs to. `wide` for lists and tables. */
export function Page({ children, wide, className }: { children: React.ReactNode; wide?: boolean; className?: string }) {
  // A container: rows lay out by the width this column really has.
  return <div className={cn('@container/settings flex flex-col gap-8', !wide && 'max-w-[728px]', className)}>{children}</div>;
}

/** A titled group: a heading (with an optional one-line hint) over a card.
 *  Rows go inside as direct children and divide themselves; free-form content
 *  opts into inner padding with `padded`, and content that brings its own frame
 *  (figures and charts, ui/metrics) goes without the card with `bare`. */
export function Section({ title, hint, action, padded, bare, children }: { title: string; hint?: string; action?: React.ReactNode; padded?: boolean; bare?: boolean; children: React.ReactNode }) {
  // A page's first section is often named after the page, whose title is
  // already on screen: the heading is then left out (the row stays if it
  // carries an action or a hint).
  const repeatsPageTitle = useContext(PanelTitleContext) === title;
  return (
    <section>
      {(!repeatsPageTitle || action || hint) && (
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-4">
          <div className="max-w-[70ch] min-w-[min(100%,15rem)] flex-1">
            <h2 className={cn('text-sm leading-4 font-medium text-foreground', repeatsPageTitle && 'sr-only')}>{title}</h2>
            {hint && <p className={cn('text-sm leading-[1.125rem] text-muted-foreground', !repeatsPageTitle && 'mt-1')}>{hint}</p>}
          </div>
          {action && <div className="ml-auto flex items-center gap-2">{action}</div>}
        </header>
      )}
      {bare ? children : (
        <div className={cn('rounded-lg bg-card text-card-foreground shadow-hairline-muted', padded ? 'p-5' : 'px-5')}>
          {children}
        </div>
      )}
    </section>
  );
}

/** A single setting: name and description on the left, control on the right.
 *  Rows separate themselves with a hairline. In a narrow column the control
 *  moves under the text; `stacked` does so earlier, for wide controls. */
export function Row({ label, hint, children, stacked }: { label: React.ReactNode; hint?: React.ReactNode; children?: React.ReactNode; stacked?: boolean }) {
  return (
    <div className={cn(
      'flex flex-col gap-3 border-t-[0.5px] border-border py-5 first:border-t-0',
      stacked
        ? '@2xl/settings:flex-row @2xl/settings:items-center @2xl/settings:justify-between @2xl/settings:gap-4'
        : '@lg/settings:flex-row @lg/settings:items-center @lg/settings:justify-between @lg/settings:gap-4',
    )}>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm leading-4 font-medium text-foreground">{label}</div>
        {hint && <p className="settings-row-hint text-sm leading-[1.125rem] text-muted-foreground">{hint}</p>}
      </div>
      {children && (
        <InlineSelects.Provider value>
          <div className={cn(
            'flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2',
            stacked ? '@2xl/settings:w-auto @2xl/settings:justify-end' : '@lg/settings:w-auto @lg/settings:justify-end',
          )}>{children}</div>
        </InlineSelects.Provider>
      )}
    </div>
  );
}

/** Rises at the foot of the page while something is unsaved. */
export function SaveBar({ dirty, saving, error, onSave, onDiscard }: { dirty: boolean; saving: boolean; error?: string; onSave: () => void; onDiscard?: () => void }) {
  const { t } = useTranslation();
  if (!dirty && !error) return null;
  return (
    <div className="pop-in sticky bottom-6 z-10 flex items-center gap-2 rounded-lg bg-popover py-2 pr-2 pl-4 shadow-overlay dark:bg-layer-3">
      <span className={cn('min-w-0 flex-1 truncate text-sm', error ? 'text-destructive-foreground' : 'text-muted-foreground')}>
        {error || t('settings.unsaved')}
      </span>
      {onDiscard && <Button size="sm" variant="ghost" disabled={saving} onClick={onDiscard}>{t('settings.discard')}</Button>}
      <Button size="sm" disabled={saving || !dirty} onClick={onSave}>
        {saving ? t('common.saving') : t('common.save')}
      </Button>
    </div>
  );
}

/** Draft editing over the flat /api/auth/settings dict; Save POSTs changed keys. */
export function useSettingsDraft() {
  const { data } = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings });
  const [draft, setDraft] = useState<AppSettings>({});
  const queryClient = useQueryClient();
  const value = (key: string) => (key in draft ? draft[key] : data?.[key]);
  const setValue = (key: string, v: unknown) => setDraft((d) => ({ ...d, [key]: v }));
  const dirty = Object.keys(draft).some((k) => JSON.stringify(draft[k]) !== JSON.stringify(data?.[k]));
  const save = useMutation({
    mutationFn: () => saveAppSettings(draft),
    onSuccess: () => {
      toastSaved();
      setDraft({});
      void queryClient.invalidateQueries({ queryKey: ['app-settings'] });
    },
  });
  const discard = () => {
    setDraft({});
    save.reset();
  };
  return { ready: !!data, value, setValue, dirty, save, discard };
}
export type Draft = ReturnType<typeof useSettingsDraft>;

export function BoolRow({ s, k, label, hint }: { s: Draft; k: string; label: string; hint?: string }) {
  return (
    <Row label={label} hint={hint}>
      <OnOff checked={!!s.value(k)} onCheckedChange={(v) => s.setValue(k, v)} />
    </Row>
  );
}

export function TextRow({ s, k, label, hint, placeholder, type, width }: { s: Draft; k: string; label: string; hint?: string; placeholder?: string; type?: string; width?: string }) {
  return (
    <Row label={label} hint={hint}>
      <Input
        type={type}
        className={width ?? 'w-56'}
        placeholder={placeholder}
        value={String(s.value(k) ?? '')}
        onChange={(e) => s.setValue(k, type === 'number' ? Number(e.target.value) : e.target.value)}
      />
    </Row>
  );
}

/** A setting with a fixed set of values. */
export function SelectRow({ s, k, label, hint, options }: { s: Draft; k: string; label: string; hint?: string; options: { value: string; label: string }[] }) {
  return (
    <Row label={label} hint={hint}>
      <Select value={String(s.value(k) ?? options[0]?.value ?? '')} onChange={(v) => s.setValue(k, v)} options={options} />
    </Row>
  );
}
