import { ArrowLeftIcon, PlusIcon, ServerIcon, SlidersHorizontalIcon, TagIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import { AddEndpointSection, ConfiguredEndpointsSection, ModelDisplayNamesSection, Page } from '../SettingsDialog';
import { Button } from '../ui/button';

/** The parts of the model page, one shown at a time. */
const SECTIONS = ['endpoints', 'add', 'names'] as const;
type SectionId = (typeof SECTIONS)[number];

const ICONS: Record<SectionId, React.ReactNode> = {
  endpoints: <ServerIcon />,
  add: <PlusIcon />,
  names: <TagIcon />,
};

function sectionFromHash(): SectionId {
  if (typeof location === 'undefined') return 'endpoints';
  const [slug, sub] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'models' && (SECTIONS as readonly string[]).includes(sub) ? (sub as SectionId) : 'endpoints';
}

/** `#/models/<section>`: admin page for the model endpoints. Which model chats
 *  by default is chosen on the AI defaults page (`#/ai/models`). */
export function ModelsWorkspace() {
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <ModelsPage />;
}

function ModelsPage() {
  const { t } = useTranslation();
  const setView = useUi((s) => s.setView);
  const [section, setSectionState] = useState<SectionId>(sectionFromHash);
  const setSection = (next: SectionId) => {
    setSectionState(next);
    if (typeof history !== 'undefined') history.replaceState(null, '', `#/models/${next}`);
  };
  const label = (id: SectionId) => t(`settings.models.page.sections.${id}.label`);
  const hint = (id: SectionId) => t(`settings.models.page.sections.${id}.hint`);
  const openDefaults = () => {
    setView('ai');
    if (typeof history !== 'undefined') history.replaceState(null, '', '#/ai/models');
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="relative z-20 shrink-0">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3">
          <button
            type="button"
            onClick={() => setView('chat')}
            aria-label={t('settings.models.page.back')}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftIcon className="size-4" />
          </button>
          <h1 className="min-w-0 truncate text-xl font-semibold tracking-tight">{t('settings.models.page.title')}</h1>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button size="sm" variant="outline" onClick={openDefaults}>
              <SlidersHorizontalIcon /> {t('settings.models.page.defaultsLink')}
            </Button>
          </div>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-5 pt-4 pb-10 md:flex-row md:gap-10">
          {/* Section list: a column beside the content, a scrolling strip on phones. */}
          <nav aria-label={t('settings.models.page.nav')} className="shrink-0 md:sticky md:top-0 md:w-64 md:self-start">
            <ul className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
              {SECTIONS.map((id) => (
                <li key={id} className="shrink-0">
                  <button
                    type="button"
                    onClick={() => setSection(id)}
                    aria-current={section === id ? 'page' : undefined}
                    className={cn(
                      'flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left transition-colors [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0',
                      section === id
                        ? 'bg-accent text-foreground [&_svg]:text-foreground'
                        : 'text-foreground/80 hover:bg-accent/60 hover:text-foreground [&_svg]:text-muted-foreground',
                    )}
                  >
                    {ICONS[id]}
                    <span className="min-w-0">
                      <span className="block text-sm font-medium whitespace-nowrap">{label(id)}</span>
                      <span className="block text-xs leading-snug text-muted-foreground max-md:hidden">{hint(id)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>

          <div className="min-w-0 flex-1">
            <div className="mb-6">
              <h2 className="text-lg font-semibold tracking-tight">{label(section)}</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">{hint(section)}</p>
            </div>
            <Page className="px-0 sm:px-0">
              {section === 'endpoints' && <ConfiguredEndpointsSection />}
              {section === 'add' && <AddEndpointSection />}
              {section === 'names' && <ModelDisplayNamesSection />}
            </Page>
          </div>
        </div>
      </div>
    </main>
  );
}
