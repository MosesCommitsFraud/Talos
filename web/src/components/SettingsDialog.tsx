import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BarChart3Icon,
  BotIcon,
  BrainIcon,
  ChevronRightIcon,
  DatabaseIcon,
  DownloadIcon,
  FileTextIcon,
  GlobeIcon,
  HardDriveIcon,
  KeyboardIcon,
  Link2Icon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  NetworkIcon,
  PaletteIcon,
  PlugIcon,
  PlugZapIcon,
  PlusIcon,
  ServerIcon,
  SettingsIcon,
  SparklesIcon,
  SunIcon,
  TicketIcon,
  Trash2Icon,
  UserIcon,
  UsersIcon,
  WrenchIcon,
  XIcon,
} from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  addModelEndpoint,
  updateModelEndpoint,
  deleteModelEndpoint,
  fetchAdminModelEndpoints,
  fetchModelEndpointDependents,
  type AdminModelEndpoint,
  type DiscoveredEndpoint,
  type DiscoveredModel,
  fetchAssistants,
  createAssistant,
  updateAssistant,
  deleteAssistant,
  changePassword,
  fetchBuildInfo,
  fetchVersionUpdates,
  setDisplayName,
  createIntegration,
  deleteIntegration,
  discoverEndpoints,
  fetchAppSettings,
  fetchSearchProviders,
  type SearchProvider,
  fetchBuiltinTools,
  fetchIntegrationPresets,
  fetchIntegrations,
  fetchModels,
  fetchSqlConfig,
  fetchTotpStatus,
  importData,
  logout,
  saveAppSettings,
  saveDisabledTools,
  saveSqlConfig,
  testSqlConfig,
  testModelEndpoint,
  totpConfirm,
  totpDisable,
  totpSetup,
  updateIntegration,
  wipeData,
  fetchUserPref,
  saveUserPref,
  fetchSharedSkills,
  fetchRagBases,
  uploadSharedSkill,
  uploadSharedSkillBundle,
  deleteSharedSkill,
  downloadSharedSkill,
  setSharedSkillEnabled,
  type SharedSkill,
  type AppSettings,
  type SqlConfig,
} from '@/api/client';
import type { AssistantEndpoint } from '@/api/types';
import type { GitRepoConfig } from '@/api/client';
import { applyDensity, applyLang, applyTheme, usePrefs, type Density, type Lang, type LlmLang, type Theme, type Visibility } from '@/state/prefs';
import { openRagBase } from '@/state/ui';
import { LANGUAGES } from '@/i18n';
import { cn } from '@/lib/utils';
import { Button } from './ui/button';
import { Dialog, DialogClose, DialogContent } from './ui/dialog';
import { Field, FormGrid, Input, Switch, Textarea } from './ui/misc';
import { Select } from './ui/select';
import { KeybindingPill } from './ui/kbd';
import { SearchInput } from './ui/search';
import { useAuth } from './auth/AuthGate';
import { UsersPanel } from './settings/UsersPanel';
import { AgentTypesSection } from './settings/AgentTypesSection';
import { SandboxesPanel } from './settings/SandboxesPanel';
import { Segmented, useActiveBox } from './ui/segmented';
import { toast, toastSaved, toastText } from './ui/toast';
import { UsagePanel } from './settings/UsagePanel';
import { McpServersPanel } from './settings/McpServersPanel';
import { GitSyncSection } from './settings/GitSyncSection';
import { ApiTokensSection } from './settings/ApiTokensSection';
import { MemoryPanel } from './settings/MemoryPanel';
import { ModelCapabilitiesSection, type CapabilityMap } from './settings/ModelCapabilitiesSection';
import { effortName } from './EffortPicker';

export type Panel =
  | 'appearance' | 'personalization' | 'memory' | 'shortcuts' | 'account' | 'usage'
  | 'models' | 'ai' | 'assistants' | 'integrations' | 'web' | 'mcp' | 'mcpServers' | 'tools' | 'skills' | 'sandboxes'
  | 'rag' | 'users' | 'tickets' | 'memories' | 'system';

/* ── Shared layout (Claude settings design) ──
   Flat and dense: a bold section heading over a hairline-divided list of rows,
   no cards. The dialog's content column is the only scroll container. */

/** The title the dialog shows over the open panel, for sections to compare
 *  their own heading against. Empty outside the dialog. */
const PanelTitleContext = createContext('');

/** Page body: stacks sections. Padding leaves room for the dialog's close
 *  button in the top-right corner. */
export function Page({ children, className }: { children: React.ReactNode; className?: string }) {
  // A container: rows lay out by the width this page really has, which in the
  // dialog is the window minus its navigation, and elsewhere a page column.
  return <div className={cn('@container/settings flex flex-col gap-8 px-6 pt-0 pb-8 sm:px-10', className)}>{children}</div>;
}

/** A titled group. Rows go inside as direct children (self-dividing);
 *  free-form content can opt into a little breathing room with `padded`. */
export function Section({ title, action, padded, children }: { title: string; action?: React.ReactNode; padded?: boolean; children: React.ReactNode }) {
  // A panel's first section is often named after the panel, which the dialog
  // already prints as the page title: the heading is then left out (the row
  // stays if it carries an action).
  const repeatsPageTitle = useContext(PanelTitleContext) === title;
  return (
    <section>
      {(!repeatsPageTitle || action) && (
        <header className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1 pb-1">
          <h2 className={cn('text-[15px] font-semibold tracking-[-0.01em] text-foreground', repeatsPageTitle && 'sr-only')}>{title}</h2>
          {action && <div className="ml-auto flex items-center">{action}</div>}
        </header>
      )}
      <div className={cn('text-card-foreground', padded && 'pt-2 pb-1')}>
        {children}
      </div>
    </section>
  );
}

/** Just the section heading, for panels that lay out their own lists. */
function SectionHeader({ children }: { children: React.ReactNode }) {
  return <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">{children}</h2>;
}

/** A single setting row: title + description on the left, control on the right.
 *  Rows separate themselves with a hairline so they read as a grouped list. */
export function Row({ label, hint, children, stacked }: { label: React.ReactNode; hint?: React.ReactNode; children?: React.ReactNode; stacked?: boolean }) {
  return (
    <div className={cn(
      'flex flex-col gap-2 border-t border-border/60 py-3 first:border-t-0',
      stacked
        ? '@3xl/settings:flex-row @3xl/settings:items-center @3xl/settings:justify-between @3xl/settings:gap-6'
        : '@lg/settings:flex-row @lg/settings:items-center @lg/settings:justify-between @lg/settings:gap-6',
    )}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-sm text-foreground">{label}</div>
        {hint && <p className="settings-row-hint text-[13px] leading-snug text-muted-foreground">{hint}</p>}
      </div>
      {children && <div className={cn(
        'flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2',
        stacked ? '@3xl/settings:w-auto @3xl/settings:justify-end' : '@lg/settings:w-auto @lg/settings:justify-end',
      )}>{children}</div>}
    </div>
  );
}

// The segmented control lives in ui/segmented so pages outside the dialog can
// use it; re-exported here for the panels that import it from this module.
export { Segmented };

function SaveBar({ dirty, saving, error, onSave }: { dirty: boolean; saving: boolean; error?: string; onSave: () => void }) {
  const { t } = useTranslation();
  if (!dirty && !error) return null;
  return (
    <div className="sticky bottom-0 -mx-6 -mb-8 mt-1 flex items-center justify-end gap-3 border-t bg-popover/95 px-6 py-3 backdrop-blur-sm sm:-mx-10 sm:px-10">
      {error && <span className="min-w-0 flex-1 truncate text-xs text-destructive-foreground">{error}</span>}
      <Button size="sm" disabled={saving || !dirty} onClick={onSave}>
        {saving ? t('common.saving') : t('settings.saveChanges')}
      </Button>
    </div>
  );
}

/** Draft editing over the flat /api/auth/settings dict; Save POSTs changed keys. */
function useSettingsDraft() {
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
  return { ready: !!data, value, setValue, dirty, save };
}
type Draft = ReturnType<typeof useSettingsDraft>;

function BoolRow({ s, k, label, hint }: { s: Draft; k: string; label: string; hint?: string }) {
  return (
    <Row label={label} hint={hint}>
      <Switch checked={!!s.value(k)} onCheckedChange={(v) => s.setValue(k, v)} />
    </Row>
  );
}

function TextRow({ s, k, label, hint, placeholder, type, width }: { s: Draft; k: string; label: string; hint?: string; placeholder?: string; type?: string; width?: string }) {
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
function SelectRow({ s, k, label, hint, options }: { s: Draft; k: string; label: string; hint?: string; options: { value: string; label: string }[] }) {
  return (
    <Row label={label} hint={hint}>
      <Select className="w-56" value={String(s.value(k) ?? options[0]?.value ?? '')} onChange={(v) => s.setValue(k, v)} options={options} />
    </Row>
  );
}

/* ── Endpoint + model pickers (Default/Utility models) ── */

function useEndpoints() {
  const { data } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  return (data ?? []).filter((e) => e.is_enabled && e.model_type !== 'embedding');
}

function EndpointModelRows({ s, epKey, modelKey, label }: { s: Draft; epKey: string; modelKey: string; label: string }) {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  // Unreachable endpoints stay listed (marked offline) instead of vanishing:
  // a server that is still starting, or one whose model list has not been
  // fetched yet, must remain selectable — otherwise the picker looks as if
  // the endpoint was never added.
  const endpoints = (data ?? []).filter((e) => e.model_type !== 'embedding');
  const epId = String(s.value(epKey) ?? '');
  const current = String(s.value(modelKey) ?? '');
  const selected = endpoints.find((e) => e.id === epId);
  const listed = selected ? selected.models : endpoints.filter((e) => e.is_enabled).flatMap((e) => e.models);
  // Keep the saved model selectable even while its endpoint reports none.
  const models = current && !listed.includes(current) ? [current, ...listed] : listed;
  return (
    <>
      <Row label={t('settings.ai.endpoint', { label })}>
        <Select
          className="w-56"
          value={epId}
          onChange={(v) => s.setValue(epKey, v)}
          options={[
            { value: '', label: '—' },
            ...endpoints.map((e) => ({
              value: e.id,
              label: e.is_enabled ? e.name : `${e.name} (${t('settings.ai.endpointOffline')})`,
            })),
          ]}
        />
      </Row>
      <Row
        label={t('settings.ai.model', { label })}
        hint={selected && !selected.is_enabled ? t('settings.ai.endpointOfflineHint') : undefined}
      >
        <Select
          className="w-56"
          value={current}
          onChange={(v) => s.setValue(modelKey, v)}
          // Automatic stores no model name, so switching the endpoint's
          // container to another model never leaves a stale name behind.
          options={[
            { value: '', label: epId ? t('settings.ai.modelAuto') : '—' },
            ...models.map((m) => ({ value: m })),
          ]}
        />
      </Row>
    </>
  );
}

/** Vision model — legacy offers "Auto-detect" ('' value) plus every model. */
function VisionModelRow({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const models = endpoints.flatMap((e) => e.models);
  return (
    <Row label={t('settings.ai.visionModel')}>
      <Select
        className="w-56"
        value={String(s.value('vision_model') ?? '')}
        onChange={(v) => s.setValue('vision_model', v)}
        options={[{ value: '', label: t('settings.ai.autoDetect') }, ...models.map((m) => ({ value: m }))]}
      />
    </Row>
  );
}

interface Fallback { endpoint_id: string; model: string }

function FallbacksEditor({ s, k }: { s: Draft; k: string }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const list: Fallback[] = Array.isArray(s.value(k)) ? (s.value(k) as Fallback[]) : [];
  const allModels = endpoints.flatMap((e) => e.models.map((model) => ({ endpoint_id: e.id, model, name: e.name })));
  return (
    <div className="space-y-1.5 border-t border-border/60 py-3 first:border-t-0">
      <div className="text-xs text-muted-foreground">{t('settings.ai.fallbacks')}</div>
      {list.map((f, i) => (
        <div key={`${f.endpoint_id}:${f.model}:${i}`} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate rounded-lg border bg-card px-2.5 py-1 text-xs">
            {f.model} <span className="text-muted-foreground">· {endpoints.find((e) => e.id === f.endpoint_id)?.name ?? f.endpoint_id}</span>
          </span>
          <button
            type="button"
            aria-label={t('settings.ai.removeFallback')}
            onClick={() => s.setValue(k, list.filter((_, j) => j !== i))}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      ))}
      <Select
        className="w-full"
        value=""
        onChange={(v) => {
          const found = allModels.find((m) => `${m.endpoint_id}:${m.model}` === v);
          if (found) s.setValue(k, [...list, { endpoint_id: found.endpoint_id, model: found.model }]);
        }}
        options={[
          { value: '', label: t('settings.ai.addFallback') },
          ...allModels.map((m) => ({ value: `${m.endpoint_id}:${m.model}`, label: `${m.model} · ${m.name}` })),
        ]}
      />
    </div>
  );
}

/* ── Appearance (theme/density + UI visibility, mirrors legacy sections) ── */

/** Visibility toggles keyed for i18n: secKey → settings.appearance.sec.*,
 *  item key → settings.appearance.vis.<key> (+ "<key>Hint" when present). */
const VISIBILITY_SECTIONS: Array<{ secKey: string; items: Array<{ key: keyof Visibility; hint?: boolean }> }> = [
  {
    secKey: 'sidebar',
    items: [
      { key: 'sidebarUserBar', hint: true },
      { key: 'sidebarSettingsBtn', hint: true },
    ],
  },
  {
    secKey: 'chatArea',
    items: [
      { key: 'chatHeader', hint: true },
      { key: 'welcomeText', hint: true },
      { key: 'showThinking', hint: true },
      { key: 'incognitoBtn', hint: true },
      { key: 'messageMetrics', hint: true },
    ],
  },
  {
    secKey: 'chatBar',
    items: [
      { key: 'composerAttach' },
      { key: 'composerModelPicker' },
      { key: 'contextMeter' },
    ],
  },
];

function AppearancePanel() {
  const { t } = useTranslation();
  const prefs = usePrefs();
  return (
    <Page>
      {/* Theme / language / density as compact dropdown rows (t3code General
          settings style) rather than three stacked cards of giant buttons. */}
      <Section title={t('settings.appearance.title')}>
        <Row label={t('settings.appearance.theme')} hint={t('settings.appearance.themeHint')}>
          <Segmented<Theme>
            label={t('settings.appearance.theme')}
            value={prefs.theme}
            onChange={(v) => { prefs.setTheme(v); applyTheme(v); toastSaved(); }}
            options={[
              { value: 'system', label: <MonitorIcon />, title: t('settings.appearance.system') },
              { value: 'light', label: <SunIcon />, title: t('settings.appearance.light') },
              { value: 'dark', label: <MoonIcon />, title: t('settings.appearance.dark') },
            ]}
          />
        </Row>
        <Row label={t('settings.appearance.language')} hint={t('settings.appearance.languageHint')}>
          <Select
            className="w-44"
            value={prefs.lang}
            onChange={(v) => { prefs.setLang(v as Lang); applyLang(v as Lang); toastSaved(); }}
            options={LANGUAGES.map((l) => ({ value: l.value, label: l.label }))}
          />
        </Row>
        <Row label={t('settings.appearance.llmLanguage')} hint={t('settings.appearance.llmLanguageHint')}>
          <Select
            className="w-44"
            value={prefs.llmLang}
            onChange={(v) => { prefs.setLlmLang(v as LlmLang); toastSaved(); }}
            options={[
              { value: 'auto', label: t('settings.appearance.languageAuto') },
              ...LANGUAGES.map((l) => ({ value: l.value, label: l.label })),
            ]}
          />
        </Row>
        <Row label={t('settings.appearance.density')} hint={t('settings.appearance.densityHint')}>
          <Segmented<Density>
            label={t('settings.appearance.density')}
            value={prefs.density}
            onChange={(v) => { prefs.setDensity(v); applyDensity(v); toastSaved(); }}
            options={[
              { value: 'compact', label: t('settings.appearance.compact') },
              { value: 'comfortable', label: t('settings.appearance.comfortable') },
              { value: 'spacious', label: t('settings.appearance.spacious') },
            ]}
          />
        </Row>
        <Row label={t('settings.appearance.workingAnimation')} hint={t('settings.appearance.workingAnimationHint')}>
          <Switch
            checked={prefs.workingAnimation === 'legacy'}
            onCheckedChange={(v) => { prefs.setWorkingAnimation(v ? 'legacy' : 'orb'); toastSaved(); }}
          />
        </Row>
      </Section>
      {VISIBILITY_SECTIONS.map((sec) => (
        <Section key={sec.secKey} title={t(`settings.appearance.sec.${sec.secKey}`)}>
          {sec.items.map((it) => (
            <Row
              key={it.key}
              label={t(`settings.appearance.vis.${it.key}`)}
              hint={it.hint ? t(`settings.appearance.vis.${it.key}Hint`) : undefined}
            >
              <Switch
                checked={prefs.visibility[it.key]}
                onCheckedChange={(v) => {
                  prefs.setVisibility(it.key, v);
                  // The thinking switch announces itself (state/prefs.ts).
                  if (it.key !== 'showThinking') toastSaved();
                }}
              />
            </Row>
          ))}
        </Section>
      ))}
      <div>
        <Button variant="outline" size="sm" onClick={() => { prefs.resetVisibility(); toast('toasts.reset'); }}>{t('settings.appearance.resetVisibility')}</Button>
      </div>
    </Page>
  );
}

/* ── Shortcuts (editable keybinds from settings.keybinds) ── */

const KEYBIND_KEYS = [
  'search', 'toggle_sidebar', 'new_session', 'star_session',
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
        className="h-7 w-44 rounded-md border border-primary/70 bg-primary/5 px-2 text-center font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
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
      className="group inline-flex h-7 min-w-44 items-center justify-center gap-2 rounded-md border border-transparent px-2 outline-none transition-colors hover:border-border hover:bg-accent focus-visible:border-ring"
    >
      {value
        ? <KeybindingPill value={value} />
        : <span className="font-mono text-xs text-muted-foreground">{t('settings.shortcuts.unset')}</span>}
      <span className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground/0 transition-colors group-hover:text-muted-foreground/70">
        {t('settings.shortcuts.edit')}
      </span>
    </button>
  );
}

function ShortcutsPanel() {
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
  if (!isSuccess) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;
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

/* ── Account: password change + 2FA + logout ── */

/* ── Personalization: the user's own standing instructions ── */

const USER_INSTRUCTIONS_MAX = 4000;

interface UserInstructions { enabled: boolean; text: string }

function PersonalizationPanel() {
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
          <Switch
            checked={current.enabled}
            disabled={isLoading}
            onCheckedChange={(enabled: boolean) => setDraft({ ...current, enabled })}
          />
        </Row>
        <div className="space-y-2 border-t border-border/60 py-3">
          <div className="space-y-0.5">
            <div className="text-[13px] font-semibold tracking-[-0.01em]">{t('settings.personalization.instructions')}</div>
          </div>
          <Textarea
            className="min-h-[220px] w-full text-[13px] leading-relaxed"
            value={current.text}
            maxLength={USER_INSTRUCTIONS_MAX}
            disabled={isLoading || !current.enabled}
            placeholder={t('settings.personalization.placeholder')}
            onChange={(e) => setDraft({ ...current, text: e.target.value })}
          />
          <div className="text-right text-[11px] text-muted-foreground tabular-nums">
            {current.text.length} / {USER_INSTRUCTIONS_MAX}
          </div>
        </div>
      </Section>
      <SaveBar
        dirty={dirty}
        saving={save.isPending}
        error={save.error ? (save.error as Error).message : undefined}
        onSave={() => save.mutate(current)}
      />
    </Page>
  );
}

function AccountPanel() {
  const { t } = useTranslation();
  const auth = useAuth();
  const qc = useQueryClient();
  const { data: totp, refetch: refetchTotp } = useQuery({ queryKey: ['totp'], queryFn: fetchTotpStatus });
  const [name, setName] = useState(auth?.display_name ?? '');
  const [nameMsg, setNameMsg] = useState('');
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [setup, setSetup] = useState<{ secret: string; qr_code: string } | null>(null);
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [disablePw, setDisablePw] = useState('');
  const [totpMsg, setTotpMsg] = useState('');

  const savePassword = async () => {
    setPwMsg('');
    if (!pw.next || pw.next !== pw.confirm) { setPwMsg(t('settings.account.passwordMismatch')); return; }
    try {
      await changePassword(pw.current, pw.next);
      setPw({ current: '', next: '', confirm: '' });
      setPwMsg(t('settings.account.passwordChanged'));
      toast('settings.account.passwordChanged');
    } catch (e) { setPwMsg((e as Error).message); }
  };

  const saveName = async () => {
    setNameMsg('');
    try {
      await setDisplayName(name.trim());
      await qc.invalidateQueries({ queryKey: ['auth'] });
      setNameMsg(t('settings.account.nameSaved'));
      toast('settings.account.nameSaved');
    } catch (e) { setNameMsg((e as Error).message); }
  };

  return (
    <Page>
      <Section title={t('settings.account.title')} padded>
      <div className="flex items-center gap-3">
        <div className="flex size-10 items-center justify-center rounded-full bg-primary/15 text-sm font-semibold text-primary">
          {(auth?.display_name || auth?.username || 'U').slice(0, 1).toUpperCase()}
        </div>
        <div className="flex-1">
          <div className="text-sm font-medium">{auth?.display_name || (auth?.username ?? t('sidebar.user'))}</div>
          <div className="text-xs text-muted-foreground">
            {auth?.display_name ? `${auth.username} · ` : ''}
            {auth?.is_admin ? t('settings.account.administrator') : t('settings.account.member')}
            {auth?.auth_enabled === false && ` · ${t('settings.account.authDisabled')}`}
          </div>
        </div>
        {auth?.auth_enabled !== false && (
          <Button variant="outline" size="sm" onClick={() => void logout()}>
            <LogOutIcon /> {t('settings.account.logOut')}
          </Button>
        )}
      </div>
      {auth?.auth_enabled !== false && (
        <div className="pt-3">
          <div className="pb-1 text-xs text-muted-foreground">{t('settings.account.displayName')}</div>
          <div className="flex items-center gap-2">
            <Input placeholder={t('settings.account.displayNamePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} className="max-w-64" />
            <Button size="sm" variant="outline" disabled={(name.trim() || '') === (auth?.display_name ?? '')} onClick={() => void saveName()}>
              {t('common.save')}
            </Button>
            {nameMsg && <span className={cn('text-xs', nameMsg === t('settings.account.nameSaved') ? 'text-success' : 'text-destructive-foreground')}>{nameMsg}</span>}
          </div>
        </div>
      )}
      </Section>

      <Section title={t('settings.account.changePassword')} padded>
      <FormGrid>
        <Field label={t('settings.account.currentPassword')} className="@lg/form:col-span-2 @lg/form:max-w-[calc(50%-0.5rem)]">
          <Input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        </Field>
        <Field label={t('settings.account.newPassword')}>
          <Input type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
        </Field>
        <Field label={t('settings.account.confirmPassword')}>
          <Input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
        </Field>
      </FormGrid>
      <div className="mt-3 flex items-center gap-3">
        <Button size="sm" disabled={!pw.current || !pw.next} onClick={() => void savePassword()}>{t('settings.account.changeBtn')}</Button>
        {pwMsg && <span className={cn('text-xs', pwMsg === t('settings.account.passwordChanged') ? 'text-success' : 'text-destructive-foreground')}>{pwMsg}</span>}
      </div>
      </Section>

      <Section title={t('settings.account.twoFactor')} padded>
      {totp?.enabled ? (
        <div className="space-y-2">
          <p className="text-xs text-success">{t('settings.account.twoFactorEnabled')}</p>
          <div className="flex items-center gap-2">
            <Input type="password" placeholder={t('settings.account.passwordToDisable')} className="w-56" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} />
            <Button size="sm" variant="destructive" disabled={!disablePw} onClick={() => {
              void totpDisable(disablePw).then(() => { setDisablePw(''); setTotpMsg(''); void refetchTotp(); }).catch((e) => setTotpMsg((e as Error).message));
            }}>{t('settings.account.disable')}</Button>
          </div>
        </div>
      ) : setup ? (
        <div className="space-y-2">
          <img src={setup.qr_code} alt={t('settings.account.qrAlt')} className="size-40 rounded-lg border bg-white p-1.5" />
          <p className="text-xs text-muted-foreground">{t('settings.account.scanHint')} <code className="font-mono">{setup.secret}</code></p>
          <div className="flex items-center gap-2">
            <Input placeholder={t('settings.account.sixDigit')} className="w-32" value={code} onChange={(e) => setCode(e.target.value)} />
            <Button size="sm" disabled={code.length < 6} onClick={() => {
              void totpConfirm(code).then((r) => { setBackupCodes(r.backup_codes); setSetup(null); setCode(''); void refetchTotp(); }).catch((e) => setTotpMsg((e as Error).message));
            }}>{t('common.confirm')}</Button>
          </div>
        </div>
      ) : backupCodes ? (
        <div className="space-y-1.5">
          <p className="text-xs text-success">{t('settings.account.enableSaveCodes')}</p>
          <pre className="rounded-lg border bg-muted px-3 py-2 font-mono text-xs">{backupCodes.join('\n')}</pre>
          <Button size="sm" variant="outline" onClick={() => setBackupCodes(null)}>{t('common.done')}</Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" onClick={() => { void totpSetup().then(setSetup).catch((e) => setTotpMsg((e as Error).message)); }}>
          {t('settings.account.enable2fa')}
        </Button>
      )}
      {totpMsg && <p className="pt-1 text-xs text-destructive-foreground">{totpMsg}</p>}
      </Section>
    </Page>
  );
}

/* ── Add Models (legacy "services") ── */

function AddModelsPanel() {
  const { t } = useTranslation();
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState('llm');
  const [apiKey, setApiKey] = useState('');
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const queryClient = useQueryClient();
  // The admin list, not /api/models: that one drops disabled endpoints, so
  // switching one off would make it vanish with no way to turn it back on.
  const { data: endpoints } = useQuery({ queryKey: ['adminModelEndpoints'], queryFn: fetchAdminModelEndpoints });
  const [editingId, setEditingId] = useState<string | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['models'] });
    void queryClient.invalidateQueries({ queryKey: ['adminModelEndpoints'] });
    // Pinned effort levels change what the composer's picker offers.
    void queryClient.invalidateQueries({ queryKey: ['reasoning-efforts'] });
  };

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    try { await fn(); setMsg({ text: ok, ok: true }); toastText(ok); refresh(); } catch (e) { setMsg({ text: (e as Error).message, ok: false }); }
  };

  // Deleting also resets every setting that points at this endpoint (default
  // model, fallback chains, speech), so name those in the confirmation.
  const removeEndpoint = async (e: AdminModelEndpoint) => {
    const { dependents } = await fetchModelEndpointDependents(e.id).catch(() => ({ dependents: [] as string[] }));
    const question = dependents.length
      ? t('settings.models.deleteConfirmDeps', { name: e.name, deps: dependents.join(', ') })
      : t('settings.models.deleteConfirm', { name: e.name });
    if (!window.confirm(question)) return;
    if (editingId === e.id) setEditingId(null);
    await run(() => deleteModelEndpoint(e.id), t('settings.models.endpointDeleted'));
  };

  // "Lokale suchen" finds model servers on this machine without any IP: the
  // backend scans the Docker host on every port (other containers included)
  // plus known other hosts, and describes each model — chat or not, images,
  // effort levels, context length. Servers that are already configured are
  // left out; the rest can be added with one click.
  const [found, setFound] = useState<Array<{ base: string; item: DiscoveredEndpoint }> | null>(null);
  const [searching, setSearching] = useState(false);
  const baseOf = (u: string) => u.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '');
  const discover = async () => {
    setMsg(null);
    setSearching(true);
    try {
      const data = await discoverEndpoints(true);
      const known = new Set((endpoints ?? []).map((e) => baseOf(e.base_url)));
      setFound(
        (data.items ?? [])
          .filter((it) => typeof it.url === 'string')
          .map((it) => ({ base: baseOf(it.url), item: it }))
          .filter((it) => !known.has(it.base)),
      );
    } catch (e) {
      setMsg({ text: (e as Error).message, ok: false });
    } finally {
      setSearching(false);
    }
  };
  const contextLabel = (n?: number | null) => (n ? `${Math.round(n / 1024)}k` : '');
  const modelSummary = (m: DiscoveredModel) => {
    if (m.chat === false) return t('settings.models.found.notChat');
    const parts: string[] = [];
    const ctx = contextLabel(m.context_length);
    if (ctx) parts.push(t('settings.models.found.context', { ctx }));
    if (m.vision) parts.push(t('settings.models.found.vision'));
    if (m.efforts?.length) parts.push(m.efforts.map((l) => effortName(t, l)).join('/'));
    return parts.join(' · ');
  };

  return (
    <Page>
      <Section title={t('settings.models.addEndpoint')} padded>
        <div className="space-y-3">
          <FormGrid>
            <Field label={t('settings.models.baseUrl')} hint={t('settings.models.baseUrlHint')}>
              <Input placeholder={t('settings.models.baseUrlPlaceholder')} value={url} onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Field label={t('settings.models.type')} hint={t('settings.models.typeHint')}>
              <Select className="w-full" value={kind} onChange={setKind} options={[{ value: 'llm', label: t('settings.models.llm') }, { value: 'image', label: t('settings.models.image') }]} />
            </Field>
            <Field label={t('settings.models.apiKeyOptional')} hint={t('settings.models.apiKeyHint')} className="@lg/form:col-span-2">
              <Input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            </Field>
          </FormGrid>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!url.trim()} onClick={() => void run(() => addModelEndpoint({ baseUrl: url, apiKey: apiKey || undefined, modelType: kind }), t('settings.models.endpointAdded'))}>
              <PlusIcon /> {t('common.add')}
            </Button>
            <Button size="sm" variant="outline" disabled={!url.trim()} onClick={() => void run(() => testModelEndpoint(url, apiKey || undefined), t('settings.models.connectionOk'))}>
              {t('common.test')}
            </Button>
            <Button size="sm" variant="outline" disabled={searching} onClick={() => void discover()}>
              {searching ? t('settings.models.searching') : t('settings.models.discover')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => { setUrl('http://localhost:11434'); setKind('llm'); }}>
              {t('settings.models.ollamaPreset')}
            </Button>
          </div>
          {msg && <p className={cn('text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</p>}
          {found && (
            <div className="space-y-1.5 pt-1">
              <p className="text-xs text-muted-foreground">
                {found.length ? t('settings.models.foundNew', { count: found.length }) : t('settings.models.foundNone')}
              </p>
              {found.map(({ base, item }) => {
                const infos = item.model_info?.length ? item.model_info : item.models.map((id) => ({ id }) as DiscoveredModel);
                const chatCapable = infos.some((m) => m.chat !== false);
                return (
                  <div key={base} className="flex items-start justify-between gap-2 rounded-lg border bg-background px-3 py-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm">{base}</span>
                        {item.server && item.server !== 'unknown' && (
                          <span className="shrink-0 rounded border px-1 text-[10px] text-muted-foreground">
                            <span className="uppercase tracking-wide">{item.server}</span>
                            {item.version ? ` ${item.version.split('+')[0]}` : ''}
                          </span>
                        )}
                        {item.own_host && (
                          <span className="shrink-0 text-[11px] text-muted-foreground">{t('settings.models.found.ownHost')}</span>
                        )}
                      </div>
                      {infos.map((m) => (
                        <div key={m.id} className="truncate text-xs text-muted-foreground">
                          <span className="text-foreground/80">{m.id}</span>
                          {modelSummary(m) && <> · {modelSummary(m)}</>}
                        </div>
                      ))}
                    </div>
                    {chatCapable ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void run(async () => {
                            await addModelEndpoint({ baseUrl: base, modelType: 'llm' });
                            setFound((cur) => (cur ?? []).filter((x) => x.base !== base));
                          }, t('settings.models.endpointAdded'))
                        }
                      >
                        <PlusIcon /> {t('common.add')}
                      </Button>
                    ) : (
                      <span className="shrink-0 pt-1 text-[11px] text-muted-foreground">{t('settings.models.found.noChatModels')}</span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Section>

      <Section title={t('settings.models.configured')} padded>
        <div className="space-y-1.5">
          {(endpoints ?? []).map((e) =>
            editingId === e.id ? (
              <EndpointEditor key={e.id} endpoint={e} onDone={() => { setEditingId(null); refresh(); }} onCancel={() => setEditingId(null)} />
            ) : (
              <div key={e.id} className="flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm">{e.name}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {e.base_url} · {t('settings.models.models', { count: e.models.length })}
                    {e.is_enabled && e.status === 'offline' && ' · ' + t('settings.models.offline')}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Switch
                    checked={!!e.is_enabled}
                    onCheckedChange={(v) => void run(() => updateModelEndpoint(e.id, { is_enabled: v }), v ? t('settings.models.endpointEnabled') : t('settings.models.endpointDisabled'))}
                    aria-label={e.is_enabled ? t('settings.models.enabled') : t('settings.models.disabled')}
                  />
                  <Button size="icon-sm" variant="ghost" onClick={() => { setMsg(null); setEditingId(e.id); }} aria-label={t('common.edit')}><WrenchIcon /></Button>
                  <Button size="icon-sm" variant="ghost" onClick={() => void removeEndpoint(e)} aria-label={t('common.delete')}><Trash2Icon /></Button>
                </div>
              </div>
            ),
          )}
          {(endpoints ?? []).length === 0 && <p className="text-xs text-muted-foreground">{t('settings.models.noEndpoints')}</p>}
        </div>
      </Section>

      <ModelDisplayNamesSection />
    </Page>
  );
}

/** Inline edit form for one configured model endpoint. The API key is never
 *  sent back to the browser, so an empty key field means "keep the current one". */
function EndpointEditor({ endpoint, onDone, onCancel }: { endpoint: AdminModelEndpoint; onDone: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(endpoint.name);
  const [baseUrl, setBaseUrl] = useState(endpoint.base_url);
  const [kind, setKind] = useState(endpoint.model_type || 'llm');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [caps, setCaps] = useState<CapabilityMap>(endpoint.model_capabilities ?? {});
  const kinds = [{ value: 'llm', label: t('settings.models.llm') }, { value: 'image', label: t('settings.models.image') }];
  if (!kinds.some((k) => k.value === kind)) kinds.push({ value: kind, label: kind });

  const save = async () => {
    setErr(''); setSaving(true);
    try {
      const body: Parameters<typeof updateModelEndpoint>[1] = {
        name: name.trim(),
        base_url: baseUrl.trim(),
        model_type: kind,
        model_capabilities: caps,
      };
      if (clearKey) body.api_key = '';
      else if (apiKey.trim()) body.api_key = apiKey.trim();
      await updateModelEndpoint(endpoint.id, body);
      toastSaved();
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  };

  return (
    <div className="space-y-3 rounded-md border bg-card p-4">
      <Row label={t('settings.models.name')}>
        <Input className="w-64" value={name} onChange={(e) => setName(e.target.value)} />
      </Row>
      <Row label={t('settings.models.baseUrl')}>
        <Input className="w-64" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={t('settings.models.baseUrlPlaceholder')} />
      </Row>
      <Row label={t('settings.models.type')}>
        <Select className="w-64" value={kind} onChange={setKind} options={kinds} />
      </Row>
      <Row label={t('settings.models.apiKey')} hint={endpoint.has_key ? t('settings.models.apiKeyKeepHint') : undefined}>
        <Input className="w-64" type="password" value={apiKey} disabled={clearKey} onChange={(e) => setApiKey(e.target.value)}
          placeholder={endpoint.has_key ? t('settings.models.apiKeyUnchanged') : t('settings.models.apiKeyOptional')} />
      </Row>
      {endpoint.has_key && (
        <Row label={t('settings.models.removeKey')}>
          <Switch checked={clearKey} onCheckedChange={setClearKey} />
        </Row>
      )}
      <div className="space-y-2 border-t border-border/60 pt-3">
        <div className="space-y-0.5">
          <div className="text-sm text-foreground">{t('settings.models.caps.title')}</div>
          <p className="text-[13px] leading-snug text-muted-foreground">{t('settings.models.caps.hint')}</p>
        </div>
        <ModelCapabilitiesSection
          endpointId={endpoint.id}
          models={endpoint.models}
          value={caps}
          onChange={setCaps}
          measured={endpoint.measured_capabilities}
        />
      </div>
      {err && <p className="px-1 text-xs text-destructive-foreground">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={saving || !baseUrl.trim()} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.saveChanges')}
        </Button>
      </div>
    </div>
  );
}

/** Admin-set, global custom display names for models. Persisted in app
 *  settings (model_display_names), so it applies for every user. */
function ModelDisplayNamesSection() {
  const { t } = useTranslation();
  const s = useSettingsDraft();
  const { data: endpoints } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const names = (s.value('model_display_names') ?? {}) as Record<string, string>;
  const models = Array.from(
    new Set(
      (endpoints ?? [])
        .filter((e) => e.is_enabled && e.model_type !== 'embedding')
        .flatMap((e) => e.models),
    ),
  );
  const setName = (model: string, v: string) => {
    const next = { ...names };
    if (v.trim()) next[model] = v;
    else delete next[model];
    s.setValue('model_display_names', next);
  };

  return (
    <>
      <Section title={t('settings.models.displayNames')}>
        {models.length === 0 && <Row label={<span className="font-normal text-muted-foreground">{t('settings.models.noModels')}</span>} />}
        {models.map((model) => (
          <Row key={model} label={model}>
            <Input
              className="w-56"
              placeholder={model}
              value={names[model] ?? ''}
              onChange={(e) => setName(model, e.target.value)}
            />
          </Row>
        ))}
      </Section>
      <p className="-mt-3 px-1 text-xs text-muted-foreground">
        {t('settings.models.displayNamesHintPre')}<span className="font-medium text-foreground/80">{t('settings.models.displayNamesHintEm')}</span>{t('settings.models.displayNamesHintPost')}
      </p>
      <SaveBar dirty={s.dirty} saving={s.save.isPending} error={s.save.isError ? (s.save.error as Error).message : undefined} onSave={() => s.save.mutate()} />
    </>
  );
}

/* ── AI Defaults (full legacy AI tab) ── */

function AiDefaultsPanel() {
  const { t } = useTranslation();
  const s = useSettingsDraft();
  if (!s.ready) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;
  return (
    <Page>
      <Section title={t('settings.ai.systemPrompt')} padded>
        <p className="mb-2.5 text-xs text-muted-foreground/80">
          {t('settings.ai.systemPromptHint')}
        </p>
        <Textarea
          className="min-h-[140px] font-mono text-[13px]"
          placeholder={t('settings.ai.systemPromptPlaceholder')}
          value={String(s.value('custom_system_prompt') ?? '')}
          onChange={(e) => s.setValue('custom_system_prompt', e.target.value)}
        />
      </Section>

      <Section title={t('settings.ai.defaultModel')}>
        <EndpointModelRows s={s} epKey="default_endpoint_id" modelKey="default_model" label={t('settings.ai.defaultLabel')} />
        <FallbacksEditor s={s} k="default_model_fallbacks" />
      </Section>

      <Section title={t('settings.ai.utilityModel')}>
        <Row label={t('settings.ai.utilityRow')} hint={t('settings.ai.utilityHint')} />
        <EndpointModelRows s={s} epKey="utility_endpoint_id" modelKey="utility_model" label={t('settings.ai.utilityLabel')} />
        <FallbacksEditor s={s} k="utility_model_fallbacks" />
      </Section>

      <Section title={t('settings.ai.contextMgmt')}>
        <TextRow s={s} k="compact_threshold" label={t('settings.ai.autoCompact')} hint={t('settings.ai.autoCompactHint')} width="w-24" />
        <SelectRow
          s={s}
          k="compaction_model"
          label={t('settings.ai.compactionModel')}
          hint={t('settings.ai.compactionModelHint')}
          options={[
            { value: 'main', label: t('settings.ai.compactionModelMain') },
            { value: 'utility', label: t('settings.ai.compactionModelUtility') },
          ]}
        />
        <BoolRow s={s} k="context_compression" label={t('settings.ai.toolCompression')} hint={t('settings.ai.toolCompressionHint')} />
      </Section>

      <Section title={t('settings.ai.vision')}>
        <BoolRow s={s} k="vision_enabled" label={t('settings.ai.visionEnabled')} />
        <VisionModelRow s={s} />
        <FallbacksEditor s={s} k="vision_model_fallbacks" />
      </Section>

      <Section title={t('settings.ai.agent')}>
        <TextRow s={s} k="agent_max_tool_calls" label={t('settings.ai.toolCallLimit')} hint={t('settings.ai.toolCallLimitHint')} type="number" width="w-24" />
        <TextRow s={s} k="agent_max_rounds" label={t('settings.ai.maxSteps')} hint={t('settings.ai.toolCallLimitHint')} type="number" width="w-24" />
        <TextRow s={s} k="agent_tool_parallelism" label={t('settings.ai.toolParallelism')} hint={t('settings.ai.toolParallelismHint')} type="number" width="w-24" />
        <SelectRow
          s={s}
          k="agent_prompt_style"
          label={t('settings.ai.promptStyle')}
          hint={t('settings.ai.promptStyleHint')}
          options={[
            { value: 'lean', label: t('settings.ai.promptStyleLean') },
            { value: 'classic', label: t('settings.ai.promptStyleClassic') },
          ]}
        />
        <BoolRow s={s} k="reasoning_passback" label={t('settings.ai.reasoningPassback')} hint={t('settings.ai.reasoningPassbackHint')} />
        <BoolRow s={s} k="tool_scripts_enabled" label={t('settings.ai.toolScripts')} hint={t('settings.ai.toolScriptsHint')} />
        <TextRow s={s} k="goal_max_rounds" label={t('settings.ai.goalMaxRounds')} hint={t('settings.ai.toolCallLimitHint')} type="number" width="w-24" />
        <BoolRow s={s} k="interactive_answers_enabled" label={t('settings.ai.interactiveAnswers')} hint={t('settings.ai.interactiveAnswersHint')} />
        <BoolRow s={s} k="ui_maps_enabled" label={t('settings.ai.uiMaps')} hint={t('settings.ai.uiMapsHint')} />
        <TextRow s={s} k="ui_map_tile_url" label={t('settings.ai.uiMapTiles')} hint={t('settings.ai.uiMapTilesHint')} width="w-80" />
        <TextRow s={s} k="ui_map_attribution" label={t('settings.ai.uiMapAttribution')} hint={t('settings.ai.uiMapAttributionHint')} width="w-80" />
        <TextRow s={s} k="ui_map_contact" label={t('settings.ai.uiMapContact')} hint={t('settings.ai.uiMapContactHint')} width="w-80" />
        <TextRow s={s} k="ui_map_cache_mb" label={t('settings.ai.uiMapCache')} hint={t('settings.ai.uiMapCacheHint')} type="number" width="w-24" />
      </Section>

      <Section title={t('settings.ai.subagents')}>
        <BoolRow s={s} k="subagents_enabled" label={t('settings.ai.subagentsEnabled')} hint={t('settings.ai.subagentsEnabledHint')} />
        <EndpointModelRows s={s} epKey="subagent_endpoint_id" modelKey="subagent_model" label={t('settings.ai.subagentLabel')} />
        <Row label={t('settings.ai.subagentReasoning')} hint={t('settings.ai.subagentReasoningHint')}>
          <Select
            className="w-40"
            value={String(s.value('subagent_reasoning') ?? 'off')}
            onChange={(v) => s.setValue('subagent_reasoning', v)}
            options={['off', 'low', 'medium', 'high'].map((v) => ({ value: v, label: t(`settings.ai.subagentReasoning_${v}`) }))}
          />
        </Row>
        <TextRow s={s} k="subagent_parallelism" label={t('settings.ai.subagentParallelism')} hint={t('settings.ai.subagentParallelismHint')} type="number" width="w-24" />
        <TextRow s={s} k="subagent_max_rounds" label={t('settings.ai.subagentMaxRounds')} hint={t('settings.ai.toolCallLimitHint')} type="number" width="w-24" />
        <TextRow s={s} k="deep_research_subagent_max_rounds" label={t('settings.ai.deepResearchMaxRounds')} hint={t('settings.ai.deepResearchMaxRoundsHint')} type="number" width="w-24" />
      </Section>

      <Section title={t('settings.ai.agentTypes.title')}>
        <AgentTypesSection />
      </Section>

      <SaveBar dirty={s.dirty} saving={s.save.isPending} error={s.save.isError ? (s.save.error as Error).message : undefined} onSave={() => s.save.mutate()} />
    </Page>
  );
}

/* ── Integrations (web search + integration CRUD) ── */

function IntegrationsPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { data: integrations } = useQuery({ queryKey: ['integrations'], queryFn: fetchIntegrations });
  const { data: presets } = useQuery({ queryKey: ['intg-presets'], queryFn: fetchIntegrationPresets });
  const [preset, setPreset] = useState('');
  const [form, setForm] = useState({ name: '', base_url: '', api_key: '' });
  const [msg, setMsg] = useState('');
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['integrations'] });

  const presetEntries = Object.entries(presets ?? {});

  const add = async () => {
    setMsg('');
    try {
      await createIntegration({ ...(preset ? { preset } : {}), ...form });
      setForm({ name: '', base_url: '', api_key: '' });
      setPreset('');
      toast('toasts.added');
      refresh();
    } catch (e) { setMsg((e as Error).message); }
  };

  return (
    <Page>
      <Section title={t('settings.integrations.title')} padded>
        <div className="space-y-1.5">
          {(integrations ?? []).map((it, i) => {
            const id = String(it.id ?? i);
            return (
              <div key={id} className="flex items-center gap-3 rounded-lg border bg-background px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{String(it.name ?? id)}</div>
                  {typeof it.base_url === 'string' && it.base_url && <div className="truncate text-xs text-muted-foreground">{it.base_url}</div>}
                </div>
                <Switch
                  checked={!!it.enabled}
                  onCheckedChange={(v) => void updateIntegration(id, { enabled: v }).then(refresh).catch((e) => setMsg((e as Error).message))}
                />
                <button
                  type="button"
                  aria-label={t('settings.integrations.deleteItem', { name: String(it.name ?? id) })}
                  onClick={() => void deleteIntegration(id).then(refresh).catch((e) => setMsg((e as Error).message))}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-destructive-foreground"
                >
                  <Trash2Icon className="size-3.5" />
                </button>
              </div>
            );
          })}
          {(integrations ?? []).length === 0 && <p className="text-xs text-muted-foreground">{t('settings.integrations.none')}</p>}
        </div>

        <div className="space-y-3 border-t border-border/60 pt-3 mt-3">
          <div className="text-sm font-medium">{t('settings.integrations.addIntegration')}</div>
          <FormGrid>
          {presetEntries.length > 0 && (
            <Field label={t('settings.integrations.preset')} hint={t('settings.integrations.presetHint')}>
            <Select
              className="w-full"
              value={preset}
              onChange={(v) => {
                setPreset(v);
                const p = (presets ?? {})[v];
                if (p) setForm((f) => ({ ...f, name: String(p.name ?? v), base_url: String(p.base_url ?? '') }));
              }}
              options={[{ value: '', label: t('settings.integrations.custom') }, ...presetEntries.map(([k, p]) => ({ value: k, label: String(p.name ?? k) }))]}
            />
            </Field>
          )}
          <Field label={t('settings.integrations.name')} hint={t('settings.integrations.nameHint')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label={t('settings.integrations.baseUrl')} hint={t('settings.integrations.baseUrlHint')}>
            <Input placeholder="https://" value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
          </Field>
          <Field label={t('settings.integrations.apiKey')} hint={t('settings.integrations.apiKeyHint')}>
            <Input type="password" autoComplete="off" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} />
          </Field>
          </FormGrid>
          <Button size="sm" disabled={!form.name.trim()} onClick={() => void add()}><PlusIcon /> {t('common.add')}</Button>
          {msg && <p className="text-xs text-destructive-foreground">{msg}</p>}
        </div>
      </Section>

      <SqlDatabaseSection />
      <SqlMiniRagSection onClose={onClose} />
    </Page>
  );
}

/** Every database has its own mini RAG for schema and navigation files. Whenever
 *  the SQL source is on in chat, the chunks most relevant to the question are
 *  retrieved so the model can navigate that database. It is managed like any
 *  knowledge base, so this only points there. */
function SqlMiniRagSection({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases });
  const minis = (data?.bases ?? []).filter((b) => b.kind === 'mini' && b.connection);
  return (
    <Section title={t('settings.sql.contextTitle')} padded>
      <p className="mb-3 text-xs text-muted-foreground/80">{t('settings.sql.contextHint')}</p>
      <div className="space-y-1.5">
        {minis.length === 0 && <p className="text-xs text-muted-foreground">{t('settings.sql.knowledgeEmpty')}</p>}
        {minis.map((m) => (
          <div key={m.id} className="flex items-center gap-3 rounded-lg border bg-background px-3 py-2">
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm">{m.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {t('rag.bases.counts', { docs: m.content_count ?? 0, chunks: m.chunk_count ?? 0 })}
              </div>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                onClose();
                openRagBase(m.id);
              }}
            >
              {t('settings.sql.knowledgeOpen')}
            </Button>
          </div>
        ))}
      </div>
    </Section>
  );
}

const SQL_DEFAULT_PORTS: Record<string, string> = { mssql: '1433', postgresql: '5432', mysql: '3306', sqlite: '' };

let _sqlRowSeq = 0;
const newSqlRow = (): SqlConfig => ({
  id: `new-${++_sqlRowSeq}`,
  name: '',
  enabled: true,
  db_type: 'mssql',
  host: '',
  port: '',
  database: '',
  username: '',
  password: '',
  odbc_driver: '',
});

/** Stacked label-above-control field. Full-width controls below the label
 *  stay readable when translations (e.g. German) run long, unlike a
 *  fixed-width control crammed beside the label. */
function SqlField({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function SqlDatabaseSection() {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['sql-config'], queryFn: fetchSqlConfig });
  const [draft, setDraft] = useState<SqlConfig[] | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (data && !draft) setDraft(data.map((c) => ({ ...c, db_type: c.db_type || 'mssql', password: '' })));
  }, [data, draft]);
  if (!draft) return <Section title={t('settings.sql.title')} padded><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Section>;

  const setRow = (i: number, k: keyof SqlConfig, v: unknown) =>
    setDraft(draft.map((row, idx) => (idx === i ? ({ ...row, [k]: v } as SqlConfig) : row)));
  const run = (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null);
    fn()
      .then(() => {
        setMsg({ text: ok, ok: true });
        toastText(ok);
        void queryClient.invalidateQueries({ queryKey: ['sql-config'] });
        // Each database has a mini RAG, so the list of those just changed too.
        void queryClient.invalidateQueries({ queryKey: ['rag-bases'] });
      })
      .catch((e) => setMsg({ text: (e as Error).message, ok: false }));
  };
  const save = () => run(async () => {
    await saveSqlConfig(draft);
    setDraft(null); // re-seed from the refetched server state (resolves ids, password_set)
  }, t('settings.sql.saved'));

  return (
    <Section title={t('settings.sql.title')}>
      <div className="flex flex-col gap-3 py-3">
        {draft.length === 0 && <p className="text-sm text-muted-foreground">{t('settings.sql.empty')}</p>}
        {draft.map((row, i) => {
          const saved = data?.find((d) => d.id === row.id);
          return (
            <div key={row.id ?? i} className="rounded-lg border border-border/60 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="min-w-[10rem] flex-1" placeholder={t('settings.sql.namePlaceholder')}
                  value={row.name} onChange={(e) => setRow(i, 'name', e.target.value)}
                />
                <Switch checked={row.enabled} onCheckedChange={(v) => setRow(i, 'enabled', v)} />
                <Button
                  size="sm" variant="outline"
                  onClick={() => run(
                    // /api/sql/test reports failures as HTTP 200 + {ok:false, error}.
                    () => testSqlConfig(row.id).then((r) => { if (!r.ok) throw new Error(r.error || t('settings.sql.connectionFailed')); }),
                    t('settings.sql.connectionOk'),
                  )}
                >{t('common.test')}</Button>
                <Button
                  size="sm" variant="destructive-outline"
                  onClick={() => setDraft(draft.filter((_, idx) => idx !== i))}
                >{t('common.remove')}</Button>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                <SqlField label={t('settings.sql.type')}>
                  <Select
                    className="w-full" value={row.db_type} onChange={(v) => setRow(i, 'db_type', v)}
                    options={[
                      { value: 'mssql', label: 'MSSQL' },
                      { value: 'postgresql', label: 'PostgreSQL' },
                      { value: 'mysql', label: 'MySQL/MariaDB' },
                      { value: 'sqlite', label: 'SQLite' },
                    ]}
                  />
                </SqlField>
                <SqlField label={t('settings.sql.host')}>
                  <Input placeholder="db.example.local" value={row.host} onChange={(e) => setRow(i, 'host', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.port')}>
                  <Input placeholder={SQL_DEFAULT_PORTS[row.db_type] ?? ''} value={row.port} onChange={(e) => setRow(i, 'port', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.database')}>
                  <Input placeholder={t('settings.sql.databasePlaceholder')} value={row.database} onChange={(e) => setRow(i, 'database', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.readonlyUser')}>
                  <Input autoComplete="off" value={row.username} onChange={(e) => setRow(i, 'username', e.target.value)} />
                </SqlField>
                <SqlField label={t('settings.sql.password')}>
                  <Input
                    type="password" autoComplete="new-password"
                    placeholder={saved?.password_set ? t('settings.sql.passwordSaved') : ''}
                    value={row.password ?? ''} onChange={(e) => setRow(i, 'password', e.target.value)}
                  />
                </SqlField>
                <SqlField label={t('settings.sql.odbcDriver')} className="sm:col-span-2">
                  <Input placeholder="ODBC Driver 18 for SQL Server" value={row.odbc_driver} onChange={(e) => setRow(i, 'odbc_driver', e.target.value)} />
                </SqlField>
              </div>
            </div>
          );
        })}
        <div>
          <Button size="sm" variant="outline" onClick={() => setDraft([...draft, newSqlRow()])}><PlusIcon /> {t('settings.sql.addDatabase')}</Button>
        </div>
      </div>
      <div className="flex items-center gap-2 border-t border-border/60 py-3">
        <Button size="sm" onClick={save}>{t('common.save')}</Button>
        {msg && <span className={cn('text-xs', msg.ok ? 'text-success' : 'text-destructive-foreground')}>{msg.text}</span>}
      </div>
    </Section>
  );
}

/* ── Web access (search provider, leak guard, domain policy) ── */

function WebPanel() {
  const { t } = useTranslation();
  const s = useSettingsDraft();
  // The providers and their fields come from the backend registry
  // (src/search_providers.py), so a new provider needs no change here.
  const { data: providers = [] } = useQuery({ queryKey: ['search-providers'], queryFn: fetchSearchProviders });
  if (!s.ready) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;
  const providerId = String(s.value('web_search_provider') || 'searxng');
  const provider = providers.find((p) => p.id === providerId);
  const providerLabel = (p: SearchProvider) =>
    p.id === 'searxng' ? t('settings.web.providerSearxng') : p.paid ? `${p.label} · ${t('settings.web.paid')}` : p.label;
  const missing = !!provider && provider.fields.some((f) => f.required && !s.value(f.setting));

  // Both lists are stored as string arrays but edited as one-per-line text —
  // admins paste domains, they don't manage rows.
  const asText = (k: string) => {
    const v = s.value(k);
    return Array.isArray(v) ? v.join('\n') : String(v ?? '');
  };
  const setFromText = (k: string, text: string) =>
    s.setValue(k, text.split('\n').map((l) => l.trim()).filter(Boolean));

  return (
    <Page>
      <Section title={t('settings.web.backend')}>
        <SelectRow
          s={s} k="web_search_provider"
          label={t('settings.web.provider')}
          hint={t('settings.web.providerHint')}
          options={(providers.length ? providers : [{ id: 'searxng', label: 'SearxNG', paid: false, fields: [] }]).map((p) => ({ value: p.id, label: providerLabel(p) }))}
        />
        {provider?.fields.map((f) => (
          <TextRow
            key={f.setting}
            s={s} k={f.setting}
            type={f.secret ? 'password' : undefined}
            label={t(`settings.web.field.${f.kind}`) + (f.required ? ' *' : '')}
            hint={f.secret ? t('settings.web.apiKeyHint') : undefined}
            placeholder={f.placeholder}
            width="w-72"
          />
        ))}
        {missing && provider && (
          <p className="text-xs text-amber-600">{t('settings.web.providerIncomplete', { provider: provider.label })}</p>
        )}
        <TextRow
          s={s} k="searxng_url"
          label={t('settings.web.instance')}
          hint={t('settings.web.instanceHint')}
          placeholder="http://searxng:8080"
          width="w-72"
        />
      </Section>

      <Section title={t('settings.web.privacy')}>
        <BoolRow
          s={s} k="web_leak_guard"
          label={t('settings.web.leakGuard')}
          hint={t('settings.web.leakGuardHint')}
        />
      </Section>

      <Section title={t('settings.web.allowlist')} padded>
        <Textarea
          className="min-h-[110px] font-mono text-[13px]"
          placeholder={'wikipedia.org\ndocs.python.org\nheise.de'}
          value={asText('web_domain_allowlist')}
          onChange={(e) => setFromText('web_domain_allowlist', e.target.value)}
        />
      </Section>

      <Section title={t('settings.web.blocklist')} padded>
        <Textarea
          className="min-h-[110px] font-mono text-[13px]"
          placeholder={'facebook.com\npastebin.com'}
          value={asText('web_domain_blocklist')}
          onChange={(e) => setFromText('web_domain_blocklist', e.target.value)}
        />
      </Section>

      <SaveBar dirty={s.dirty} saving={s.save.isPending} error={s.save.isError ? (s.save.error as Error).message : undefined} onSave={() => s.save.mutate()} />
    </Page>
  );
}

/* ── MCP (Talos's own outward server at /mcp) ──
 * What an external client — Claude Desktop, MACS, another agent — reaches with
 * an API token. Separate from the Web panel above on purpose: same tools, but a
 * long-lived bearer token on someone else's machine is not the same trust level
 * as a logged-in browser session, so it gets its own domain policy.
 *
 * Skills and knowledge bases are NOT duplicated here. There is one library
 * (Settings → Skills) and one registry (Settings → RAG); this page only decides
 * which of them leaves the instance, and through which tools. */

/** The tools each family can offer over /mcp. Mirrors RAG_TOOLS / WEB_TOOLS /
 *  SKILLS_TOOLS in src/mcp_settings.py — a name missing from one is
 *  unreachable, and a name here that the backend doesn't know is ignored. */
const RAG_MCP_TOOLS = ['rag_query', 'rag_list_collections', 'rag_list_documents', 'rag_get_document'];
const WEB_MCP_TOOLS = ['web_search', 'web_fetch'];
const SKILLS_MCP_TOOLS = ['skills_list', 'skills_search', 'skills_get', 'skills_read_reference'];

/** Namespaces a caller could ask for by name. Mirrors SCOPE_IDS in
 *  src/rag_scopes.py. `sql` reaches the mini RAGs of the databases. */
const RAG_MCP_SCOPES = ['sql'];

/** Tick-list over one family's tools. An unset setting means every tool, the
 *  same fallback src/mcp_settings.py applies to a pre-upgrade settings file. */
function ToolRows({ s, k, tools }: { s: Draft; k: string; tools: string[] }) {
  const { t } = useTranslation();
  const on: string[] = Array.isArray(s.value(k)) ? (s.value(k) as string[]) : tools;
  return (
    <>
      {tools.map((name) => (
        <Row key={name} label={name} hint={t(`settings.mcp.toolHints.${name}`)}>
          <Switch
            checked={on.includes(name)}
            onCheckedChange={(v) => s.setValue(k, v ? [...on, name] : on.filter((n) => n !== name))}
          />
        </Row>
      ))}
    </>
  );
}

function McpPanel() {
  const { t } = useTranslation();
  const s = useSettingsDraft();
  // Same query key the Skills panel uses, so the library is served from the
  // react-query cache instead of being fetched a second time.
  const { data: skillData } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  // Same key the RAG pages use, so the base list comes from the cache.
  const { data: baseData } = useQuery({ queryKey: ['rag-bases'], queryFn: fetchRagBases });
  if (!s.ready) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;

  const asText = (k: string) => {
    const v = s.value(k);
    return Array.isArray(v) ? v.join('\n') : String(v ?? '');
  };
  const setFromText = (k: string, text: string) =>
    s.setValue(k, text.split('\n').map((l) => l.trim()).filter(Boolean));

  const webOn = !!s.value('mcp_web_enabled');
  const webInherit = !!s.value('mcp_web_inherit');
  const skillsOn = !!s.value('mcp_skills_enabled');
  const skillsInherit = !!s.value('mcp_skills_inherit');
  const ragOn = !!s.value('mcp_rag_enabled');
  const ragInherit = !!s.value('mcp_rag_inherit');

  // Mini RAGs aren't reachable over MCP as bases; the scopes below open them.
  const bases = (baseData?.bases ?? []).filter((b) => b.kind !== 'mini');
  const ragAllowed: string[] = Array.isArray(s.value('mcp_rag_allowed'))
    ? (s.value('mcp_rag_allowed') as string[])
    : [];
  const toggleBase = (id: string, on: boolean) =>
    s.setValue('mcp_rag_allowed', on ? [...ragAllowed, id] : ragAllowed.filter((b) => b !== id));

  const ragScopes: string[] = Array.isArray(s.value('mcp_rag_allowed_scopes'))
    ? (s.value('mcp_rag_allowed_scopes') as string[])
    : [];

  // Library skills that are switched on for the agent — the only ones worth
  // offering here, since a disabled skill never reaches any caller.
  const library = (skillData?.skills ?? []).filter((sk) => sk.enabled);
  const allowed: string[] = Array.isArray(s.value('mcp_skills_allowed'))
    ? (s.value('mcp_skills_allowed') as string[])
    : [];
  const isAllowed = (name: string) => allowed.some((n) => n.toLowerCase() === name.toLowerCase());
  const toggleSkill = (name: string, on: boolean) =>
    s.setValue(
      'mcp_skills_allowed',
      on ? [...allowed, name] : allowed.filter((n) => n.toLowerCase() !== name.toLowerCase()),
    );

  return (
    <Page>
      <Section title={t('settings.mcp.endpoint')} padded>
        <code className="mt-2 block w-fit rounded border bg-muted/40 px-2 py-1 font-mono text-[13px]">
          POST {window.location.origin}/mcp
        </code>
      </Section>

      <Section title={t('settings.mcp.sql')}>
        <BoolRow s={s} k="mcp_sql_enabled" label={t('settings.mcp.sqlEnabled')} hint={t('settings.mcp.sqlEnabledHint')} />
        {!!s.value('mcp_sql_enabled') && (
          <TextRow s={s} k="mcp_sql_dns_search" label={t('settings.mcp.sqlDnsSearch')} hint={t('settings.mcp.sqlDnsSearchHint')} placeholder="corp.example" width="w-72" />
        )}
      </Section>

      <Section title={t('settings.mcp.sandbox')}>
        <BoolRow s={s} k="mcp_sandbox_enabled" label={t('settings.mcp.sandboxEnabled')} hint={t('settings.mcp.sandboxEnabledHint')} />
      </Section>

      <Section title={t('settings.mcp.web')}>
        <BoolRow s={s} k="mcp_web_enabled" label={t('settings.mcp.webEnabled')} hint={t('settings.mcp.webEnabledHint')} />
        {webOn && (
          <BoolRow s={s} k="mcp_web_inherit" label={t('settings.mcp.webInherit')} hint={t('settings.mcp.webInheritHint')} />
        )}
        {webOn && !webInherit && (
          <>
            <TextRow s={s} k="mcp_web_searxng_url" label={t('settings.mcp.searxng')} hint={t('settings.mcp.searxngHint')} placeholder="http://searxng:8080" width="w-72" />
            <TextRow s={s} k="mcp_web_max_results" label={t('settings.mcp.maxResults')} hint={t('settings.mcp.maxResultsHint')} type="number" width="w-24" />
            <TextRow s={s} k="mcp_web_max_fetch_chars" label={t('settings.mcp.maxChars')} hint={t('settings.mcp.maxCharsHint')} type="number" width="w-28" />
          </>
        )}
        {webOn && (
          <Row label={t('settings.mcp.safesearch')} hint={t('settings.mcp.safesearchHint')}>
            <Select
              className="w-40"
              value={String(s.value('mcp_web_safesearch') ?? 0)}
              onChange={(v) => s.setValue('mcp_web_safesearch', Number(v))}
              options={[
                { value: '0', label: t('settings.mcp.safesearchOff') },
                { value: '1', label: t('settings.mcp.safesearchModerate') },
                { value: '2', label: t('settings.mcp.safesearchStrict') },
              ]}
            />
          </Row>
        )}
      </Section>

      {webOn && (
        <Section title={t('settings.mcp.webTools')}>
          <ToolRows s={s} k="mcp_web_tools" tools={WEB_MCP_TOOLS} />
        </Section>
      )}

      {webOn && !webInherit && (
        <>
          <Section title={t('settings.mcp.allowlist')} padded>
            <Textarea
              className="min-h-[110px] font-mono text-[13px]"
              placeholder={'wikipedia.org\ndocs.python.org'}
              value={asText('mcp_web_domain_allowlist')}
              onChange={(e) => setFromText('mcp_web_domain_allowlist', e.target.value)}
            />
          </Section>
          <Section title={t('settings.mcp.blocklist')} padded>
            <Textarea
              className="min-h-[110px] font-mono text-[13px]"
              placeholder={'facebook.com\npastebin.com'}
              value={asText('mcp_web_domain_blocklist')}
              onChange={(e) => setFromText('mcp_web_domain_blocklist', e.target.value)}
            />
          </Section>
        </>
      )}

      <Section
        title={t('settings.mcp.rag')}
        action={ragOn && !ragInherit && bases.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_rag_allowed', bases.map((b) => b.id))}>
            {t('settings.mcp.skillsSelectAll')}
          </Button>
        ) : undefined}
      >
        <BoolRow s={s} k="mcp_rag_enabled" label={t('settings.mcp.ragEnabled')} hint={t('settings.mcp.ragEnabledHint')} />
        {ragOn && (
          <>
            <BoolRow s={s} k="mcp_rag_inherit" label={t('settings.mcp.ragInherit')} hint={t('settings.mcp.ragInheritHint')} />
            {!ragInherit && (
              bases.length === 0 ? (
                <Row label={t('settings.mcp.ragEmpty')} />
              ) : (
                bases.map((b) => (
                  <Row key={b.id} label={b.name || b.id} hint={b.description || b.id}>
                    <Switch checked={ragAllowed.includes(b.id)} onCheckedChange={(v) => toggleBase(b.id, v)} />
                  </Row>
                ))
              )
            )}
            <TextRow s={s} k="mcp_rag_max_results" label={t('settings.mcp.ragMaxResults')} hint={t('settings.mcp.ragMaxResultsHint')} type="number" width="w-24" />
          </>
        )}
      </Section>

      {ragOn && (
        <Section title={t('settings.mcp.ragTools')}>
          <ToolRows s={s} k="mcp_rag_tools" tools={RAG_MCP_TOOLS} />
          {RAG_MCP_SCOPES.map((id) => (
            <Row key={id} label={t(`settings.mcp.ragScopes.${id}`)} hint={t('settings.mcp.ragScopesHint')}>
              <Switch
                checked={ragScopes.includes(id)}
                onCheckedChange={(v) =>
                  s.setValue(
                    'mcp_rag_allowed_scopes',
                    v ? [...ragScopes, id] : ragScopes.filter((x) => x !== id),
                  )
                }
              />
            </Row>
          ))}
        </Section>
      )}

      <GitSyncSection
        repos={Array.isArray(s.value('rag_git_repos')) ? (s.value('rag_git_repos') as GitRepoConfig[]) : []}
        bases={baseData?.bases ?? []}
        dirty={s.dirty}
        onChange={(repos) => s.setValue('rag_git_repos', repos)}
      >
        <BoolRow s={s} k="mcp_update_rag_open" label={t('settings.mcp.git.openOnLan')} />
      </GitSyncSection>

      <ApiTokensSection />

      <Section
        title={t('settings.mcp.skills')}
        action={skillsOn && !skillsInherit && library.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={() => s.setValue('mcp_skills_allowed', library.map((sk) => sk.name))}>
            {t('settings.mcp.skillsSelectAll')}
          </Button>
        ) : undefined}
      >
        <BoolRow s={s} k="mcp_skills_enabled" label={t('settings.mcp.skillsEnabled')} hint={t('settings.mcp.skillsEnabledHint')} />
        {skillsOn && (
          <BoolRow s={s} k="mcp_skills_inherit" label={t('settings.mcp.skillsInherit')} hint={t('settings.mcp.skillsInheritHint')} />
        )}
        {skillsOn && !skillsInherit && (
          library.length === 0 ? (
            <Row label={t('settings.mcp.skillsEmpty')} />
          ) : (
            library.map((sk) => (
              <Row key={sk.name} label={sk.name} hint={sk.description}>
                <Switch checked={isAllowed(sk.name)} onCheckedChange={(v) => toggleSkill(sk.name, v)} />
              </Row>
            ))
          )
        )}
      </Section>

      {skillsOn && (
        <Section title={t('settings.mcp.skillsTools')}>
          <ToolRows s={s} k="mcp_skills_tools" tools={SKILLS_MCP_TOOLS} />
          <BoolRow s={s} k="mcp_skills_per_skill_tools" label={t('settings.mcp.perSkillTools')} hint={t('settings.mcp.perSkillToolsHint')} />
        </Section>
      )}

      <Section title={t('settings.mcp.limits')}>
        <TextRow s={s} k="mcp_rate_limit_per_minute" label={t('settings.mcp.rateLimit')} hint={t('settings.mcp.rateLimitHint')} type="number" width="w-24" />
      </Section>

      <SaveBar dirty={s.dirty} saving={s.save.isPending} error={s.save.isError ? (s.save.error as Error).message : undefined} onSave={() => s.save.mutate()} />
    </Page>
  );
}

/* ── Agent Tools (built-in tool toggles, grouped by category like legacy) ── */

/** Category + approximate context cost per tool. Display name & description
 *  come from i18n (settings.toolMeta.<id>.name/desc). */
const TOOL_META: Record<string, { cat: string; ctx: string }> = {
  bash: { cat: 'Code', ctx: '~200' },
  python: { cat: 'Code', ctx: '~200' },
  read_file: { cat: 'Code', ctx: '~150' },
  write_file: { cat: 'Code', ctx: '~150' },
  search_chats: { cat: 'Search', ctx: '~150' },
  web_search: { cat: 'Search', ctx: '~250' },
  web_fetch: { cat: 'Search', ctx: '~150' },
  create_document: { cat: 'Documents', ctx: '~200' },
  update_document: { cat: 'Documents', ctx: '~200' },
  edit_document: { cat: 'Documents', ctx: '~200' },
  suggest_document: { cat: 'Documents', ctx: '~200' },
  manage_documents: { cat: 'Documents', ctx: '~150' },
  generate_image: { cat: 'Media', ctx: '~150' },
  manage_skills: { cat: 'Knowledge', ctx: '~200' },
  manage_rag: { cat: 'Knowledge', ctx: '~150' },
  query_sql: { cat: 'Knowledge', ctx: '~200' },
  db_memory: { cat: 'Knowledge', ctx: '~200' },
  memory: { cat: 'Knowledge', ctx: '~200' },
  background_task: { cat: 'Sessions', ctx: '~200' },
  send_to_session: { cat: 'Sessions', ctx: '~100' },
  create_session: { cat: 'Sessions', ctx: '~100' },
  list_sessions: { cat: 'Sessions', ctx: '~100' },
  manage_session: { cat: 'Sessions', ctx: '~100' },
  list_models: { cat: 'System', ctx: '~100' },
  api_call: { cat: 'System', ctx: '~200' },
  manage_endpoints: { cat: 'System', ctx: '~100' },
  manage_mcp: { cat: 'System', ctx: '~100' },
  manage_tokens: { cat: 'System', ctx: '~100' },
  manage_settings: { cat: 'System', ctx: '~100' },
};
const TOOL_CAT_ORDER = ['Code', 'Search', 'Documents', 'Media', 'Knowledge', 'Sessions', 'System', 'Other'];

function ToolsPanel() {
  const { t } = useTranslation();
  const { data: tools } = useQuery({ queryKey: ['builtin-tools'], queryFn: fetchBuiltinTools });
  const [openCats, setOpenCats] = useState<Record<string, boolean>>({});
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: saveDisabledTools,
    onSuccess: () => {
      toastSaved();
      void queryClient.invalidateQueries({ queryKey: ['builtin-tools'] });
    },
  });

  if (!tools) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;
  if (tools.length === 0) return <Page><p className="text-sm text-muted-foreground">{t('settings.tools.noTools')}</p></Page>;

  // Resolve display name/desc from i18n; fall back to the raw id for unknowns.
  const toolName = (id: string) => TOOL_META[id] ? t(`settings.toolMeta.${id}.name`) : id;
  const toolDesc = (id: string) => TOOL_META[id] ? t(`settings.toolMeta.${id}.desc`) : '';

  const setEnabled = (changes: Record<string, boolean>) => {
    const disabled = tools
      .filter((tool) => !(changes[tool.id] ?? tool.enabled))
      .map((tool) => tool.id);
    save.mutate(disabled);
  };

  const groups = new Map<string, Array<{ id: string; enabled: boolean; ctx: string }>>();
  for (const tool of tools) {
    const meta = TOOL_META[tool.id] ?? { cat: 'Other', ctx: '?' };
    if (!groups.has(meta.cat)) groups.set(meta.cat, []);
    groups.get(meta.cat)!.push({ id: tool.id, enabled: tool.enabled, ctx: meta.ctx });
  }

  return (
    <Page className="gap-0">
      <SectionHeader>{t('settings.tools.title')}</SectionHeader>
      {TOOL_CAT_ORDER.filter((c) => groups.has(c)).map((cat) => {
        const items = groups.get(cat)!;
        const enabledCount = items.filter((i) => i.enabled).length;
        const open = !!openCats[cat];
        return (
          <div key={cat} className="border-t border-border/60 first-of-type:border-t-0">
            <div className="flex w-full items-center gap-2 py-2.5">
              <button
                type="button"
                onClick={() => setOpenCats((o) => ({ ...o, [cat]: !o[cat] }))}
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium"
              >
                <ChevronRightIcon className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
                {t(`settings.tools.cats.${cat}`)}
                <span className="text-[11px] text-muted-foreground">{enabledCount}/{items.length}</span>
              </button>
              <Switch
                checked={enabledCount === items.length}
                onCheckedChange={(v) => setEnabled(Object.fromEntries(items.map((i) => [i.id, v])))}
              />
            </div>
            {open && (
              <div className="pb-1.5 pl-5.5">
                {items.map((item) => (
                  <div key={item.id} className="flex items-center gap-3 border-t border-border/40 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm">{toolName(item.id)}</div>
                      <div className="truncate text-xs text-muted-foreground">{toolDesc(item.id)}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground" title={t('settings.tools.ctxTitle')}>{item.ctx}</span>
                    <Switch checked={item.enabled} onCheckedChange={(v) => setEnabled({ [item.id]: v })} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </Page>
  );
}


/* ── System (backup + danger zone) ── */

const WIPE_KINDS = ['chats', 'skills', 'notes', 'documents', 'gallery', 'calendar'];

/** Version + update status.
 *
 *  Both queries are deliberately quiet: /api/version/updates answers
 *  latest === current whenever the check is off or GitHub is unreachable, so
 *  there is no error branch to render — the row just reads "up to date". */
function AboutSection() {
  const { t } = useTranslation();
  const build = useQuery({ queryKey: ['build-info'], queryFn: fetchBuildInfo });
  const updates = useQuery({
    queryKey: ['version-updates'],
    queryFn: fetchVersionUpdates,
    // The answer changes at most a few times a week; don't re-hit GitHub every
    // time the dialog is reopened.
    staleTime: 60 * 60 * 1000,
  });

  const current = build.data?.version ?? updates.data?.current ?? '';
  // Anything not built from a release tag: main builds, local builds, running
  // from source. There's no release to compare against, so don't pretend.
  const isDev = updates.data?.dev ?? !current.startsWith('v');
  const latest = updates.data?.latest ?? '';
  const outdated = !isDev && Boolean(latest && current && latest !== current);
  // "dev-build" means a locally built image rather than one CI published, so
  // the sha would be noise.
  const sha = build.data?.build && build.data.build !== 'dev-build' ? build.data.build.slice(0, 7) : '';

  return (
    <Section title={t('settings.system.about')}>
      <Row label={t('settings.system.version')} hint={sha ? t('settings.system.buildHint', { sha }) : undefined}>
        <span className="font-mono text-sm tabular-nums">
          {isDev ? t('settings.system.devBuild') : current || '—'}
        </span>
      </Row>
      <Row label={t('settings.system.updates')} hint={outdated ? t('settings.system.updateHint') : undefined}>
        {outdated ? (
          <a
            href={`https://github.com/MosesCommitsFraud/Talos/releases/tag/${latest}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md px-2 py-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {t('settings.system.updateAvailable', { version: latest })}
          </a>
        ) : (
          <span className="text-sm text-muted-foreground">
            {updates.isPending
              ? t('settings.system.checking')
              : isDev
                ? t('settings.system.devHint')
                : t('settings.system.upToDate')}
          </span>
        )}
      </Row>
    </Section>
  );
}

function SystemPanel() {
  const { t } = useTranslation();
  const [msg, setMsg] = useState('');
  return (
    <Page>
      <AboutSection />

      <Section title={t('settings.system.dataBackup')} padded>
        <p className="pb-2 text-xs text-muted-foreground">
          {t('settings.system.backupHint')}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => { window.location.href = '/api/export'; }}>{t('settings.system.exportData')}</Button>
          <Button variant="outline" size="sm" onClick={() => document.getElementById('sys-import-input')?.click()}>{t('settings.system.importData')}</Button>
          <input
            id="sys-import-input" type="file" accept=".json" hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              void file.text()
                .then((txt) => importData(JSON.parse(txt)))
                .then((r) => setMsg(r.message ?? t('settings.system.importSuccess')))
                .catch((err) => setMsg((err as Error).message));
            }}
          />
        </div>
      </Section>

      <Section title={t('settings.system.dangerZone')}>
        <div className="pt-3.5 text-xs text-muted-foreground">
          {t('settings.system.dangerHint')}
        </div>
        {WIPE_KINDS.map((kind) => {
          const label = t(`settings.system.rows.${kind}.label`);
          return (
            <Row key={kind} label={label} hint={t(`settings.system.rows.${kind}.sub`)}>
              <Button
                variant="destructive-outline"
                size="sm"
                className="shrink-0"
                onClick={() => {
                  if (window.confirm(t('settings.system.wipeConfirm', { label }))) {
                    void wipeData(kind).then(() => setMsg(t('settings.system.wiped', { kind }))).catch((e) => setMsg((e as Error).message));
                  }
                }}
              >
                {t('settings.system.wipe')}
              </Button>
            </Row>
          );
        })}
      </Section>
      {msg && <p className="px-1 text-xs text-muted-foreground">{msg}</p>}
    </Page>
  );
}

/* ── Named AI endpoints (assistant profiles) ── */

const EMPTY_ASSISTANT: Partial<AssistantEndpoint> = {
  name: '', endpoint_id: '', model: '', system_prompt: '',
  temperature: 0.3, max_tokens: 4096,
  use_rag: false, use_sql: false, reasoning: true, require_auth: true, is_enabled: true,
};

/** Create/edit form for a single named endpoint. */
function AssistantEditor({ initial, onDone, onCancel }: { initial: Partial<AssistantEndpoint>; onDone: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const [draft, setDraft] = useState<Partial<AssistantEndpoint>>(initial);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k: keyof AssistantEndpoint, v: unknown) => setDraft((d) => ({ ...d, [k]: v }));
  const models = endpoints.find((e) => e.id === draft.endpoint_id)?.models ?? [];

  const save = async () => {
    setErr(''); setSaving(true);
    try {
      if (initial.id) await updateAssistant(initial.id, draft);
      else await createAssistant(draft);
      toastSaved();
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  };

  return (
    <div className="space-y-3 rounded-md border bg-card p-4">
      <Row label={t('settings.assistants.enabled')}>
        <Switch checked={draft.is_enabled !== false} onCheckedChange={(v) => set('is_enabled', v)} />
      </Row>
      <Row label={t('settings.assistants.name')}>
        <Input className="w-56" value={String(draft.name ?? '')} onChange={(e) => set('name', e.target.value)} placeholder={t('settings.assistants.namePlaceholder')} />
      </Row>
      <Row label={t('settings.assistants.endpoint')}>
        <Select className="w-56" value={String(draft.endpoint_id ?? '')} onChange={(v) => { set('endpoint_id', v); set('model', ''); }}
          options={[{ value: '', label: '—' }, ...endpoints.map((e) => ({ value: e.id, label: e.name }))]} />
      </Row>
      <Row label={t('settings.assistants.model')} hint={t('settings.assistants.modelHint')}>
        <Select className="w-56" value={String(draft.model ?? '')} onChange={(v) => set('model', v)}
          options={[{ value: '', label: t('settings.assistants.autoModel') }, ...models.map((m) => ({ value: m }))]} />
      </Row>
      <Row label={t('settings.assistants.systemPrompt')}>
        <Textarea className="w-full" rows={3} value={String(draft.system_prompt ?? '')} onChange={(e) => set('system_prompt', e.target.value)} placeholder={t('settings.assistants.systemPromptPlaceholder')} />
      </Row>
      <Row label={t('settings.assistants.temperature')}>
        <Input type="number" step="0.1" min="0" max="2" className="w-24" value={String(draft.temperature ?? 0.3)} onChange={(e) => set('temperature', Number(e.target.value))} />
      </Row>
      <Row label={t('settings.assistants.maxTokens')}>
        <Input type="number" min="1" className="w-28" value={String(draft.max_tokens ?? 4096)} onChange={(e) => set('max_tokens', Number(e.target.value))} />
      </Row>
      <Row label={t('settings.assistants.useRag')} hint={t('settings.assistants.useRagHint')}>
        <Switch checked={!!draft.use_rag} onCheckedChange={(v) => set('use_rag', v)} />
      </Row>
      <Row label={t('settings.assistants.useSql')} hint={t('settings.assistants.useSqlHint')}>
        <Switch checked={!!draft.use_sql} onCheckedChange={(v) => set('use_sql', v)} />
      </Row>
      <Row label={t('settings.assistants.reasoning')} hint={t('settings.assistants.reasoningHint')}>
        <Switch checked={!!draft.reasoning} onCheckedChange={(v) => set('reasoning', v)} />
      </Row>
      <Row label={t('settings.assistants.requireAuth')} hint={t('settings.assistants.requireAuthHint')}>
        <Switch checked={draft.require_auth !== false} onCheckedChange={(v) => set('require_auth', v)} />
      </Row>
      {draft.require_auth === false && (
        <p className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive-foreground">
          {t('settings.assistants.openWarning')}
        </p>
      )}
      {err && <p className="px-1 text-xs text-destructive-foreground">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={saving || !draft.name?.trim() || !draft.endpoint_id} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.saveChanges')}
        </Button>
      </div>
    </div>
  );
}

function AssistantsPanel() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: assistants } = useQuery({ queryKey: ['assistants'], queryFn: fetchAssistants });
  const [editing, setEditing] = useState<Partial<AssistantEndpoint> | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['assistants'] });
  const done = () => { setEditing(null); refresh(); };
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://<lan-ip>:7000';

  return (
    <Page>
      <Section
        title={t('settings.assistants.title')}
        action={!editing && <Button size="sm" onClick={() => setEditing({ ...EMPTY_ASSISTANT })}><PlusIcon /> {t('settings.assistants.new')}</Button>}
        padded
      >
        {editing && <AssistantEditor initial={editing} onDone={done} onCancel={() => setEditing(null)} />}
        {!editing && (
          <div className="space-y-1.5">
            {(assistants ?? []).map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 truncate text-sm">
                    {a.name}
                    <code className="rounded bg-muted px-1 text-[11px] text-muted-foreground">{a.slug}</code>
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {a.endpoint_name ?? a.endpoint_id} · {a.model || t('settings.assistants.autoModel')}
                    {a.use_rag && ' · RAG'}{a.use_sql && ' · SQL'}{a.reasoning && ' · ' + t('settings.assistants.reasoning')}{!a.require_auth && ' · ' + t('settings.assistants.openBadge')}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Switch
                    checked={!!a.is_enabled}
                    onCheckedChange={(v) => void updateAssistant(a.id, { is_enabled: v }).then(refresh)}
                    aria-label={a.is_enabled ? t('settings.models.enabled') : t('settings.models.disabled')}
                  />
                  <Button size="icon-sm" variant="ghost" onClick={() => setEditing(a)} aria-label={t('common.edit')}><WrenchIcon /></Button>
                  <Button size="icon-sm" variant="ghost" onClick={() => { if (window.confirm(t('settings.assistants.deleteConfirm', { name: a.name }))) void deleteAssistant(a.id).then(refresh); }} aria-label={t('common.delete')}><Trash2Icon /></Button>
                </div>
              </div>
            ))}
            {(assistants ?? []).length === 0 && <p className="text-xs text-muted-foreground">{t('settings.assistants.empty')}</p>}
          </div>
        )}
      </Section>

      <Section title={t('settings.assistants.usageTitle')} padded>
        <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 text-[11px] leading-relaxed">{`curl ${origin}/v1/chat/completions \\
  -H "Authorization: Bearer ody_..." \\
  -H "Content-Type: application/json" \\
  -d '{"model": "<slug>", "messages": [{"role":"user","content":"hi"}]}'`}</pre>
        <p className="mt-2 text-xs text-muted-foreground">{t('settings.assistants.usageModels', { origin })}</p>
      </Section>
    </Page>
  );
}

/* ── Shared skills (Claude-style SKILL.md library) ──
 * Admin surface: the library is curated centrally and a skill's switch is
 * global — flipping it on hands that skill to every user's agent. */

function SharedSkillsPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState('');
  const { data } = useQuery({ queryKey: ['sharedSkills'], queryFn: fetchSharedSkills });
  const skills = data?.skills ?? [];
  const invalidate = () => qc.invalidateQueries({ queryKey: ['sharedSkills'] });

  const toggle = useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      setSharedSkillEnabled(name, enabled),
    onSuccess: (_result, { name, enabled }) => toast(enabled ? 'toasts.skillOn' : 'toasts.skillOff', { name }),
    onSettled: invalidate,
  });

  const onUpload = async (file: File) => {
    setMsg('');
    try {
      if (file.name.toLowerCase().endsWith('.zip')) {
        await uploadSharedSkillBundle(file);
      } else {
        await uploadSharedSkill(await file.text());
      }
      setMsg(t('settings.skills.uploaded'));
      toast('settings.skills.uploaded');
      invalidate();
    } catch (e) { setMsg((e as Error).message); }
  };

  const onDelete = async (s: SharedSkill) => {
    setMsg('');
    try {
      await deleteSharedSkill(s.name);
      toast('toasts.skillDeleted', { name: s.name });
      invalidate();
    } catch (e) { setMsg((e as Error).message); }
  };

  return (
    <Page>
      <Section
        title={t('settings.skills.title')}
        action={
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.zip,text/markdown,application/zip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void onUpload(f);
                e.target.value = '';
              }}
            />
            <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
              <PlusIcon /> {t('settings.skills.upload')}
            </Button>
          </>
        }
      >
        {msg && <div className="pt-2 text-xs text-muted-foreground">{msg}</div>}
        {skills.length === 0 && (
          <div className="py-6 text-center text-xs text-muted-foreground">
            {t('settings.skills.empty')}
          </div>
        )}
        {skills.map((s) => (
          <Row
            key={s.name}
            label={
              <span className="inline-flex items-center gap-1.5">
                <span className="font-mono text-[13px]">{s.name}</span>
                {s.bundled && (
                  <span className="rounded-full border px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                    {t('settings.skills.bundled')}
                  </span>
                )}
              </span>
            }
            hint={
              <>
                {s.description}
                {s.uploaded_by && (
                  <span className="opacity-70"> · {t('settings.skills.by', { user: s.uploaded_by })}</span>
                )}
                {s.files > 0 && (
                  <span className="opacity-70"> · {t('settings.skills.files', { count: s.files })}</span>
                )}
              </>
            }
          >
            <Button
              size="icon-sm"
              variant="ghost"
              title={t('settings.skills.download')}
              onClick={() => downloadSharedSkill(s.name)}
            >
              <DownloadIcon />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              title={t('settings.skills.delete')}
              onClick={() => void onDelete(s)}
            >
              <Trash2Icon />
            </Button>
            <Switch
              checked={s.enabled}
              onCheckedChange={(v: boolean) => toggle.mutate({ name: s.name, enabled: v })}
            />
          </Row>
        ))}
      </Section>
    </Page>
  );
}

/* ── Dialog shell ── */

/** Scope controls which settings groups are shown. 'user' hides every admin
 *  panel (the "Settings" menu entry); 'admin' shows only admin panels (the
 *  "Admin panel" entry); undefined shows both. */
export type SettingsScope = 'user' | 'admin';

export function SettingsDialog({
  open,
  onClose,
  initialPanel,
  scope,
  onOpenRag,
  onOpenUsers,
  onOpenTickets,
  onOpenMemories,
}: {
  open: boolean;
  onClose: () => void;
  initialPanel?: Panel;
  scope?: SettingsScope;
  /** Route the user to the dedicated `/rag` workspace instead of rendering the
   *  RAG panel inline (Advanced settings → `/rag`). */
  onOpenRag?: () => void;
  /** Same idea for Users: the panel outgrew the dialog once it grew usage
   *  analytics and storage management, so it lives at `/users`. */
  onOpenUsers?: () => void;
  onOpenTickets?: () => void;
  onOpenMemories?: () => void;
}) {
  const { t } = useTranslation();
  const [panel, setPanel] = useState<Panel>(initialPanel ?? 'appearance');
  const auth = useAuth();

  // Each time the dialog opens, jump to the requested panel (or the first one
  // available in the active scope) so menu entries land where they should.
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (open) {
      setPanel(initialPanel ?? (scope === 'admin' ? 'models' : 'appearance'));
      setQuery('');
    }
  }, [open, initialPanel, scope]);

  const userNav: Array<{ id: Panel; label: string; icon: React.ReactNode }> = [
    { id: 'appearance', label: t('settings.nav.appearance'), icon: <PaletteIcon /> },
    { id: 'personalization', label: t('settings.nav.personalization'), icon: <SparklesIcon /> },
    { id: 'memory', label: t('settings.nav.memory'), icon: <BrainIcon /> },
    { id: 'shortcuts', label: t('settings.nav.shortcuts'), icon: <KeyboardIcon /> },
    { id: 'account', label: t('settings.nav.account'), icon: <UserIcon /> },
    { id: 'usage', label: t('settings.nav.usage'), icon: <BarChart3Icon /> },
  ];
  const adminNav: Array<{ id: Panel; label: string; icon: React.ReactNode }> = [
    { id: 'models', label: t('settings.nav.models'), icon: <ServerIcon /> },
    { id: 'ai', label: t('settings.nav.ai'), icon: <BotIcon /> },
    { id: 'assistants', label: t('settings.nav.assistants'), icon: <PlugIcon /> },
    { id: 'integrations', label: t('settings.nav.integrations'), icon: <Link2Icon /> },
    { id: 'web', label: t('settings.nav.web'), icon: <GlobeIcon /> },
    { id: 'mcpServers', label: t('settings.nav.mcpServers'), icon: <PlugZapIcon /> },
    { id: 'mcp', label: t('settings.nav.mcp'), icon: <NetworkIcon /> },
    { id: 'tools', label: t('settings.nav.tools'), icon: <WrenchIcon /> },
    { id: 'skills', label: t('settings.nav.skills'), icon: <FileTextIcon /> },
    { id: 'sandboxes', label: t('settings.nav.sandboxes'), icon: <HardDriveIcon /> },
    { id: 'system', label: t('settings.nav.system'), icon: <SettingsIcon /> },
  ];
  // Advanced — entries that open a dedicated surface rather than an in-dialog
  // panel. Both route to full-screen workspaces (no in-dialog panel).
  const advancedNav: Array<{ id: Panel; label: string; icon: React.ReactNode }> = [
    { id: 'rag', label: t('settings.nav.rag'), icon: <DatabaseIcon /> },
    { id: 'users', label: t('settings.nav.users'), icon: <UsersIcon /> },
    { id: 'tickets', label: t('settings.nav.tickets'), icon: <TicketIcon /> },
    { id: 'memories', label: t('settings.nav.memories'), icon: <BrainIcon /> },
  ];

  // These two entries route to their dedicated workspaces instead of swapping
  // an in-dialog panel; everything else selects a panel as before.
  const navClick = (id: Panel) => {
    if (id === 'rag' && onOpenRag) {
      onOpenRag();
      onClose();
    } else if (id === 'users' && onOpenUsers) {
      onOpenUsers();
      onClose();
    } else if (id === 'tickets' && onOpenTickets) {
      onOpenTickets();
      onClose();
    } else if (id === 'memories' && onOpenMemories) {
      onOpenMemories();
      onClose();
    } else {
      setPanel(id);
    }
  };
  // A plain render function, not a component: a component declared in here
  // would remount every row on each render and detach the measured active row.
  const navButton = (n: { id: Panel; label: string; icon: React.ReactNode }) => (
    <button
      key={n.id}
      type="button"
      onClick={() => navClick(n.id)}
      title={n.label}
      data-nav-id={n.id}
      aria-current={panel === n.id ? 'page' : undefined}
      className={cn(
        'relative flex h-8 w-full items-center gap-2.5 rounded-lg pr-4 pl-2.5 text-sm whitespace-nowrap transition-colors duration-150 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:transition-transform [&_svg]:duration-200 active:[&_svg]:scale-90',
        panel === n.id
          ? 'font-medium text-foreground [&_svg]:text-foreground'
          : 'text-foreground/80 hover:bg-accent/60 hover:text-foreground [&_svg]:text-muted-foreground',
      )}
    >
      {n.icon}
      <span className="min-w-0 truncate max-md:hidden">{n.label}</span>
    </button>
  );
  const GroupLabel = ({ children }: { children: React.ReactNode }) => (
    <div className="px-2.5 pt-4 pb-1 text-xs text-muted-foreground first:pt-1 max-md:invisible max-md:h-0 max-md:overflow-hidden max-md:border-t max-md:p-0 max-md:pt-2 max-md:first:border-t-0">
      {children}
    </div>
  );

  // Filter the nav by the search box; group headers hide when their group is empty.
  const q = query.trim().toLowerCase();
  const matches = (n: { label: string }) => !q || n.label.toLowerCase().includes(q);
  const userItems = scope === 'admin' ? [] : userNav.filter(matches);
  const adminItems = auth?.is_admin && scope !== 'user' ? adminNav.filter(matches) : [];
  const advancedItems = auth?.is_admin && scope !== 'user' ? advancedNav.filter(matches) : [];
  const noResults = userItems.length === 0 && adminItems.length === 0 && advancedItems.length === 0;

  // The active-row highlight is one element that slides between rows. It is
  // re-measured whenever the list can reflow (filtering, scope, reopening).
  // The list is held in state (callback ref) because the dialog portal mounts
  // it a render after `open` flips, when a plain ref would still be empty.
  const [navList, setNavList] = useState<HTMLDivElement | null>(null);
  const navKey = [...userItems, ...adminItems, ...advancedItems].map((n) => n.id).join(',');
  const navPill = useActiveBox(navList, `[data-nav-id="${panel}"]`, navKey);

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        bare
        title={t('settings.title')}
        className="h-[80vh] max-h-none min-h-[min(560px,calc(100vh-2rem))] w-[80vw] max-w-[1600px] min-w-[min(860px,calc(100vw-1rem))] rounded-xl"
      >
        <div className="flex min-h-0 flex-1">
          {/* Below `md` the navigation keeps its icons only (the label is the
              row's tooltip), so the settings themselves get the width. */}
          <nav className="flex w-max shrink-0 flex-col border-r bg-sidebar md:min-w-48">
            <div className="w-0 min-w-full p-3 pb-2 max-md:hidden">
              <SearchInput
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('settings.searchPlaceholder')}
                aria-label={t('settings.searchPlaceholder')}
              />
            </div>
            <div ref={setNavList} className="relative min-h-0 flex-1 space-y-px overflow-y-auto px-3 pb-3 max-md:px-2 max-md:pt-3 md:[scrollbar-gutter:stable]">
              {navPill && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute right-3 left-3 rounded-lg bg-accent max-md:right-2 max-md:left-2 transition-[top] duration-250 ease-[cubic-bezier(0.34,1.2,0.64,1)] motion-reduce:transition-none"
                  style={{ top: navPill.top, height: navPill.height }}
                />
              )}
              {userItems.length > 0 && (
                <>
                  <GroupLabel>{t('settings.title')}</GroupLabel>
                  {userItems.map(navButton)}
                </>
              )}
              {adminItems.length > 0 && (
                <>
                  <GroupLabel>{t('settings.admin')}</GroupLabel>
                  {adminItems.map(navButton)}
                </>
              )}
              {advancedItems.length > 0 && (
                <>
                  <GroupLabel>{t('settings.advanced')}</GroupLabel>
                  {advancedItems.map(navButton)}
                </>
              )}
              {noResults && (
                <div className="px-2.5 py-8 text-center text-xs text-muted-foreground">{t('settings.noResults')}</div>
              )}
              {/* Zero-height copy of the unfiltered nav: keeps the sidebar at
                  its full width while the search filters out the long labels. */}
              <div aria-hidden className="invisible h-0 overflow-hidden max-md:hidden">
                {[
                  ...(scope === 'admin' ? [] : userNav),
                  ...(auth?.is_admin && scope !== 'user' ? [...adminNav, ...advancedNav] : []),
                ].map((n) => (
                  <div key={n.id} className="flex items-center gap-2.5 pr-4 pl-2.5 text-sm font-medium whitespace-nowrap [&_svg]:size-4 [&_svg]:shrink-0">
                    {n.icon}
                    <span>{n.label}</span>
                  </div>
                ))}
              </div>
            </div>
          </nav>
          {/* The only scroll container for panel content: panels must not
              add their own outer overflow, or the modal grows a second bar.
              It is inset from the top (below the close button) and bottom so
              the scrollbar has a fixed track instead of running edge to edge;
              `scrollbar-gutter` keeps that track reserved on short panels too. */}
          <div className="relative flex min-w-0 flex-1 flex-col">
            <DialogClose
              aria-label={t('common.close')}
              className="absolute top-3 right-3 z-10 flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-4" />
            </DialogClose>
            {/* What this page is and what it is for, in the strip beside the
                close button: every panel opens with its name and one line of
                explanation, so a setting is never met without its context. */}
            <header className="shrink-0 px-6 pt-5 pr-14 pb-4 sm:px-10 sm:pr-16">
              <h1 className="text-lg leading-tight font-semibold tracking-tight text-strong">{t(`settings.nav.${panel}`)}</h1>
              <p className="mt-1 max-w-[70ch] text-[13px] leading-snug text-muted-foreground">{t(`settings.intro.${panel}`)}</p>
            </header>
            <div className="mb-3 min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
            <PanelTitleContext.Provider value={t(`settings.nav.${panel}`)}>
            <div key={panel} className="settings-panel-in mx-auto max-w-[1100px]">
              {panel === 'appearance' && <AppearancePanel />}
              {panel === 'shortcuts' && <ShortcutsPanel />}
              {panel === 'personalization' && <PersonalizationPanel />}
              {panel === 'memory' && <MemoryPanel />}
              {panel === 'account' && <AccountPanel />}
              {panel === 'usage' && <UsagePanel />}
              {panel === 'skills' && <SharedSkillsPanel />}
              {panel === 'models' && <AddModelsPanel />}
              {panel === 'ai' && <AiDefaultsPanel />}
              {panel === 'assistants' && <AssistantsPanel />}
              {panel === 'integrations' && <IntegrationsPanel onClose={onClose} />}
              {panel === 'web' && <WebPanel />}
              {panel === 'mcp' && <McpPanel />}
              {panel === 'mcpServers' && <McpServersPanel />}
              {panel === 'tools' && <ToolsPanel />}
              {panel === 'sandboxes' && <SandboxesPanel />}
              {panel === 'users' && <UsersPanel currentUser={auth?.username} />}
              {panel === 'system' && <SystemPanel />}
            </div>
            </PanelTitleContext.Provider>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
