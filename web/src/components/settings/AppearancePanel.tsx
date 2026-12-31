import { useTranslation } from 'react-i18next';
import { LANGUAGES } from '@/i18n';
import { applyDensity, applyLang, applyTheme, usePrefs, type Density, type Lang, type LlmLang, type Theme, type TurnSummary, type Visibility } from '@/state/prefs';
import { Button } from '../ui/button';
import { OnOff } from '../ui/misc';
import { Select } from '../ui/select';
import { toast, toastSaved } from '../ui/toast';
import { Page, Row, Section } from './parts';

/** What can be hidden: secKey → settings.appearance.sec.*, item key →
 *  settings.appearance.vis.<key> (+ "<key>Hint" when present). */
export const VISIBILITY_SECTIONS: Array<{ secKey: string; items: Array<{ key: keyof Visibility; hint?: boolean }> }> = [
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

/** Theme, languages, density, and what the interface shows. */
export function AppearancePanel() {
  const { t } = useTranslation();
  const prefs = usePrefs();
  const a = (k: string) => t(`settings.appearance.${k}`);
  return (
    <Page>
      <Section title={a('title')}>
        <Row label={a('theme')} hint={a('themeHint')}>
          <Select
            aria-label={a('theme')}
            value={prefs.theme}
            onChange={(v) => { prefs.setTheme(v as Theme); applyTheme(v as Theme); toastSaved(); }}
            options={(['system', 'light', 'dark'] as const).map((value) => ({ value, label: a(value) }))}
          />
        </Row>
        <Row label={a('language')} hint={a('languageHint')}>
          <Select
            aria-label={a('language')}
            value={prefs.lang}
            onChange={(v) => { prefs.setLang(v as Lang); applyLang(v as Lang); toastSaved(); }}
            options={LANGUAGES.map((l) => ({ value: l.value, label: l.label }))}
          />
        </Row>
        <Row label={a('llmLanguage')} hint={a('llmLanguageHint')}>
          <Select
            aria-label={a('llmLanguage')}
            value={prefs.llmLang}
            onChange={(v) => { prefs.setLlmLang(v as LlmLang); toastSaved(); }}
            options={[
              { value: 'auto', label: a('languageAuto') },
              ...LANGUAGES.map((l) => ({ value: l.value, label: l.label })),
            ]}
          />
        </Row>
        <Row label={a('density')} hint={a('densityHint')}>
          <Select
            aria-label={a('density')}
            value={prefs.density}
            onChange={(v) => { prefs.setDensity(v as Density); applyDensity(v as Density); toastSaved(); }}
            options={(['compact', 'comfortable', 'spacious'] as const).map((value) => ({ value, label: a(value) }))}
          />
        </Row>
        <Row label={a('workingAnimation')} hint={a('workingAnimationHint')}>
          <OnOff
            checked={prefs.workingAnimation === 'legacy'}
            onCheckedChange={(v) => { prefs.setWorkingAnimation(v ? 'legacy' : 'orb'); toastSaved(); }}
          />
        </Row>
      </Section>
      {VISIBILITY_SECTIONS.map((sec) => (
        <Section key={sec.secKey} title={a(`sec.${sec.secKey}`)}>
          {sec.secKey === 'chatArea' && (
            <Row label={a('turnSummary')} hint={a('turnSummaryHint')}>
              <Select
                aria-label={a('turnSummary')}
                value={prefs.turnSummary}
                onChange={(v) => { prefs.setTurnSummary(v as TurnSummary); toastSaved(); }}
                options={(['steps', 'duration'] as const).map((value) => ({ value, label: a(`turnSummaryOptions.${value}`) }))}
              />
            </Row>
          )}
          {sec.items.map((it) => (
            <Row key={it.key} label={a(`vis.${it.key}`)} hint={it.hint ? a(`vis.${it.key}Hint`) : undefined}>
              <OnOff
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
        <Button variant="outline" size="sm" onClick={() => { prefs.resetVisibility(); toast('toasts.reset'); }}>{a('resetVisibility')}</Button>
      </div>
    </Page>
  );
}
