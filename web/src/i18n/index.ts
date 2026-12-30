import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { brand } from '@/lib/brand';

export const LANGUAGES = [
  { value: 'en', label: 'English' },
  { value: 'de', label: 'Deutsch' },
] as const;

export type Lang = (typeof LANGUAGES)[number]['value'];

/** Until a reader picks a language: the branding profile's (brand.json
 *  "language"), else the browser's — German for a German browser, English for
 *  everything else. */
function defaultLang(): Lang {
  if (brand.language === 'de' || brand.language === 'en') return brand.language;
  try {
    return (navigator.languages?.[0] ?? navigator.language ?? '').toLowerCase().startsWith('de') ? 'de' : 'en';
  } catch {
    return 'en';
  }
}

export const DEFAULT_LANG: Lang = defaultLang();

/* ── lang's flipped default ──
 * The UI used to default to English, so every install that predates the change
 * carries an explicit `en` — in localStorage and in the server-side prefs copy
 * — and would keep rendering English forever despite the new default. A stored
 * language therefore only counts once `langChosen` says the reader actually
 * picked one in Settings → Appearance; until then the default wins over both
 * stored copies. The flag rides along in the synced prefs rather than in a
 * browser-local key, so a chosen language survives switching devices. */
export const pickLang = (lang: unknown, chosen: unknown): Lang =>
  chosen && (lang === 'de' || lang === 'en') ? lang : DEFAULT_LANG;

/** Read the persisted language out of the zustand prefs blob so i18n is
 *  initialized with the right language before React mounts (no flash of EN). */
function initialLang(): Lang {
  try {
    const raw = localStorage.getItem('talos-prefs');
    const s = raw ? JSON.parse(raw)?.state : null;
    return pickLang(s?.lang, s?.langChosen);
  } catch { /* ignore malformed storage */ }
  return DEFAULT_LANG;
}

/** Each language is a chunk of its own; only the one in use is fetched. */
const BUNDLES: Record<Lang, () => Promise<{ default: object }>> = {
  de: () => import('./de'),
  en: () => import('./en'),
};

async function load(lang: Lang) {
  if (!i18n.hasResourceBundle(lang, 'translation')) {
    i18n.addResourceBundle(lang, 'translation', (await BUNDLES[lang]()).default);
  }
}

/** Switch the interface over, fetching the language first if it is new. The
 *  last call wins, whatever order the chunks arrive in. */
let wanted: Lang | null = null;
export async function setLanguage(lang: Lang) {
  wanted = lang;
  await load(lang);
  if (wanted === lang && i18n.language !== lang) await i18n.changeLanguage(lang);
}

/** Resolves when there are words to render with (main.tsx waits for it). No
 *  fallback language: de.ts is typed after en.ts, so neither can miss a key. */
export const i18nReady = (async () => {
  const lng = initialLang();
  await i18n.use(initReactI18next).init({
    resources: {},
    lng,
    fallbackLng: false,
    // {{brand}} is the product name — "Talos", or the deployment's TALOS_BRAND name.
    interpolation: { escapeValue: false, defaultVariables: { brand: brand.name } },
    returnNull: false,
    react: { bindI18nStore: 'added' },
  });
  await load(lng);
})();

export default i18n;
