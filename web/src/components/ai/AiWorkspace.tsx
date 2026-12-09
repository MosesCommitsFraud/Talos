import {
  ArrowLeftIcon,
  BotIcon,
  CpuIcon,
  LayersIcon,
  MessageSquareTextIcon,
  NetworkIcon,
  SparklesIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { useAuth } from '../auth/AuthGate';
import {
  BoolRow,
  EndpointModelRows,
  FallbacksEditor,
  Page,
  Row,
  Section,
  SelectRow,
  TextRow,
  VisionModelRow,
  useSettingsDraft,
  type Draft,
} from '../SettingsDialog';
import { AgentTypesSection } from '../settings/AgentTypesSection';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogSection } from '../ui/dialog';
import { Textarea } from '../ui/misc';
import { Select } from '../ui/select';

/** The parts of the AI defaults, one shown at a time. The old dialog panel put
 *  all of them on one long scroll, which nobody could find anything in. */
const SECTIONS = ['models', 'prompt', 'agent', 'subagents', 'context', 'answers'] as const;
type SectionId = (typeof SECTIONS)[number];

const ICONS: Record<SectionId, React.ReactNode> = {
  models: <CpuIcon />,
  prompt: <MessageSquareTextIcon />,
  agent: <BotIcon />,
  subagents: <NetworkIcon />,
  context: <LayersIcon />,
  answers: <SparklesIcon />,
};

function sectionFromHash(): SectionId {
  if (typeof location === 'undefined') return 'models';
  const [slug, sub] = location.hash.replace(/^#\/?/, '').split('/');
  return slug === 'ai' && (SECTIONS as readonly string[]).includes(sub) ? (sub as SectionId) : 'models';
}

/** `#/ai/<section>`: admin page for the instance-wide AI settings. */
export function AiWorkspace() {
  const auth = useAuth();
  const setView = useUi((s) => s.setView);
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat');
  }, [auth, isAdmin, setView]);
  if (!isAdmin) return null;
  return <AiDefaults />;
}

function AiDefaults() {
  const { t } = useTranslation();
  const setView = useUi((s) => s.setView);
  const s = useSettingsDraft();
  const [section, setSectionState] = useState<SectionId>(sectionFromHash);
  const setSection = (next: SectionId) => {
    setSectionState(next);
    if (typeof history !== 'undefined') history.replaceState(null, '', `#/ai/${next}`);
  };

  // Unsaved changes survive switching sections (one draft for the whole page),
  // but leaving the page asks first, as the knowledge-base settings do.
  const setLeaveGuard = useUi((u) => u.setLeaveGuard);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  useEffect(() => {
    if (!s.dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', onBeforeUnload);
    setLeaveGuard((proceed) => setPendingLeave(() => proceed));
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      setLeaveGuard(null);
    };
  }, [s.dirty, setLeaveGuard]);

  const label = (id: SectionId) => t(`settings.ai.page.sections.${id}.label`);
  const hint = (id: SectionId) => t(`settings.ai.page.sections.${id}.hint`);

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="relative z-20 shrink-0">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3">
          <button
            type="button"
            onClick={() => setView('chat')}
            aria-label={t('settings.ai.page.back')}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftIcon className="size-4" />
          </button>
          <h1 className="min-w-0 truncate text-xl font-semibold tracking-tight">{t('settings.ai.page.title')}</h1>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {s.save.isError && (
              <span className="max-w-[40ch] truncate text-xs text-destructive-foreground">{(s.save.error as Error).message}</span>
            )}
            {s.dirty && (
              <>
                <span className="text-xs text-muted-foreground max-sm:hidden">{t('settings.ai.page.unsaved')}</span>
                <Button size="sm" variant="ghost" disabled={s.save.isPending} onClick={s.discard}>
                  {t('settings.ai.page.discard')}
                </Button>
              </>
            )}
            <Button size="sm" disabled={!s.dirty || s.save.isPending} onClick={() => s.save.mutate()}>
              {s.save.isPending ? t('common.saving') : t('common.save')}
            </Button>
          </div>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-5 pt-4 pb-10 md:flex-row md:gap-10">
          {/* Section list: a column beside the content, a scrolling strip on phones. */}
          <nav aria-label={t('settings.ai.page.nav')} className="shrink-0 md:sticky md:top-0 md:w-64 md:self-start">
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
            {!s.ready ? (
              <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
            ) : (
              <Page className="px-0 sm:px-0">
                {section === 'models' && <ModelsSection s={s} />}
                {section === 'prompt' && <PromptSection s={s} />}
                {section === 'agent' && <AgentSection s={s} />}
                {section === 'subagents' && <SubagentsSection s={s} />}
                {section === 'context' && <ContextSection s={s} />}
                {section === 'answers' && <AnswersSection s={s} />}
              </Page>
            )}
          </div>
        </div>
      </div>

      <Dialog
        open={!!pendingLeave}
        onOpenChange={(open) => {
          if (!open && !s.save.isPending) setPendingLeave(null);
        }}
      >
        <DialogContent
          className="w-[min(440px,92vw)]"
          title={t('settings.rag.leaveTitle')}
          description={t('settings.rag.leaveText')}
        >
          <DialogSection className="flex flex-col gap-3">
            {s.save.isError && (
              <p role="alert" className="text-xs text-destructive-foreground">
                {(s.save.error as Error).message}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button size="sm" variant="ghost" disabled={s.save.isPending} onClick={() => setPendingLeave(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={s.save.isPending}
                onClick={() => {
                  s.discard();
                  pendingLeave?.();
                  setPendingLeave(null);
                }}
              >
                {t('settings.rag.leaveDiscard')}
              </Button>
              <Button
                size="sm"
                disabled={s.save.isPending}
                onClick={() =>
                  s.save.mutate(undefined, {
                    onSuccess: () => {
                      pendingLeave?.();
                      setPendingLeave(null);
                    },
                  })
                }
              >
                {s.save.isPending ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </DialogSection>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function ModelsSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <>
      <Section title={t('settings.ai.defaultModel')}>
        <EndpointModelRows s={s} epKey="default_endpoint_id" modelKey="default_model" label={t('settings.ai.defaultLabel')} />
        <FallbacksEditor s={s} k="default_model_fallbacks" />
      </Section>
      <Section title={t('settings.ai.utilityModel')}>
        <Row label={t('settings.ai.utilityRow')} hint={t('settings.ai.utilityHint')} />
        <EndpointModelRows s={s} epKey="utility_endpoint_id" modelKey="utility_model" label={t('settings.ai.utilityLabel')} />
        <FallbacksEditor s={s} k="utility_model_fallbacks" />
      </Section>
      <Section title={t('settings.ai.vision')}>
        <BoolRow s={s} k="vision_enabled" label={t('settings.ai.visionEnabled')} />
        <VisionModelRow s={s} />
        <FallbacksEditor s={s} k="vision_model_fallbacks" />
      </Section>
    </>
  );
}

function PromptSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <>
      <Section title={t('settings.ai.systemPrompt')} padded>
        <p className="mb-2.5 text-xs text-muted-foreground/80">{t('settings.ai.systemPromptHint')}</p>
        <Textarea
          className="min-h-[180px] font-mono text-[13px]"
          placeholder={t('settings.ai.systemPromptPlaceholder')}
          value={String(s.value('custom_system_prompt') ?? '')}
          onChange={(e) => s.setValue('custom_system_prompt', e.target.value)}
        />
      </Section>
      <Section title={t('settings.ai.promptStyleSection')}>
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
      </Section>
    </>
  );
}

function AgentSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const n = 'number';
  return (
    <div>
      <TextRow s={s} k="agent_max_rounds" label={t('settings.ai.maxSteps')} hint={t('settings.ai.toolCallLimitHint')} type={n} width="w-24" />
      <TextRow s={s} k="agent_max_tool_calls" label={t('settings.ai.toolCallLimit')} hint={t('settings.ai.toolCallLimitHint')} type={n} width="w-24" />
      <TextRow s={s} k="goal_max_rounds" label={t('settings.ai.goalMaxRounds')} hint={t('settings.ai.toolCallLimitHint')} type={n} width="w-24" />
      <TextRow s={s} k="agent_tool_parallelism" label={t('settings.ai.toolParallelism')} hint={t('settings.ai.toolParallelismHint')} type={n} width="w-24" />
      <BoolRow s={s} k="tool_scripts_enabled" label={t('settings.ai.toolScripts')} hint={t('settings.ai.toolScriptsHint')} />
    </div>
  );
}

function SubagentsSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <>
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
    </>
  );
}

function ContextSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <div>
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
      <BoolRow s={s} k="reasoning_passback" label={t('settings.ai.reasoningPassback')} hint={t('settings.ai.reasoningPassbackHint')} />
    </div>
  );
}

function AnswersSection({ s }: { s: Draft }) {
  const { t } = useTranslation();
  return (
    <div>
      <BoolRow s={s} k="interactive_answers_enabled" label={t('settings.ai.interactiveAnswers')} hint={t('settings.ai.interactiveAnswersHint')} />
      <BoolRow s={s} k="ui_maps_enabled" label={t('settings.ai.uiMaps')} hint={t('settings.ai.uiMapsHint')} />
    </div>
  );
}
