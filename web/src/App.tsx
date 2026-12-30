import { QueryClientProvider } from '@tanstack/react-query';
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { Sidebar } from './components/Sidebar';
import { IncognitoToggle } from './components/IncognitoToggle';
import { Messages } from './components/Messages';
import { Welcome } from './components/Welcome';
import { Composer } from './components/Composer';
import { OPEN_SETTINGS_EVENT } from './components/ComposerAddMenu';
import { CommandPalette } from './components/CommandPalette';
import type { Panel, SettingsScope } from './components/SettingsDialog';
import { RightDock } from './components/RightPanel';
import { Lightbox } from './components/Lightbox';
import { preloadMarkdownPlugins } from './components/Markdown';
import { PendingQuestion } from './components/AskUser';
import { AuthGate } from './components/auth/AuthGate';
import { TooltipProvider } from './components/ui/misc';
import { QuestionHost } from './components/ui/ask';
import { Toaster } from './components/ui/toast';
import { applyDensity, applyLang, applyTheme, usePrefs } from './state/prefs';
import { useChat } from './state/chat';
import { isAdminView, useUi } from './state/ui';
import { lazyNamed } from './lib/lazyNamed';
import { queryClient } from './lib/queryClient';

const RagWorkspace = lazyNamed(() => import('./components/rag/RagWorkspace'), 'RagWorkspace');
const AiWorkspace = lazyNamed(() => import('./components/ai/AiWorkspace'), 'AiWorkspace');
const McpWorkspace = lazyNamed(() => import('./components/mcp/McpWorkspace'), 'McpWorkspace');
const ModelsWorkspace = lazyNamed(() => import('./components/models/ModelsWorkspace'), 'ModelsWorkspace');
const ProjectsWorkspace = lazyNamed(() => import('./components/pages/ProjectsWorkspace'), 'ProjectsWorkspace');
const ArtifactsWorkspace = lazyNamed(() => import('./components/pages/ArtifactsWorkspace'), 'ArtifactsWorkspace');
const CustomizeWorkspace = lazyNamed(() => import('./components/pages/CustomizeWorkspace'), 'CustomizeWorkspace');
const UsersWorkspace = lazyNamed(() => import('./components/users/UsersWorkspace'), 'UsersWorkspace');
const ModelTestWorkspace = lazyNamed(() => import('./components/modeltest/ModelTestWorkspace'), 'ModelTestWorkspace');
const MonitoringWorkspace = lazyNamed(() => import('./components/monitoring/MonitoringWorkspace'), 'MonitoringWorkspace');
const TicketsWorkspace = lazyNamed(() => import('./components/tickets/TicketsWorkspace'), 'TicketsWorkspace');
const MemoriesWorkspace = lazyNamed(() => import('./components/memories/MemoriesWorkspace'), 'MemoriesWorkspace');
const ArchiveDialog = lazyNamed(() => import('./components/ArchiveDialog'), 'ArchiveDialog');
const HelpDialog = lazyNamed(() => import('./components/HelpDialog'), 'HelpDialog');
const TicketDialog = lazyNamed(() => import('./components/tickets/TicketDialog'), 'TicketDialog');
const CreateProjectDialog = lazyNamed(() => import('./components/CreateProjectDialog'), 'CreateProjectDialog');
const SettingsDialog = lazyNamed(() => import('./components/SettingsDialog'), 'SettingsDialog');
const ProjectPage = lazyNamed(() => import('./components/pages/ProjectPage'), 'ProjectPage');
const ReadOnlyChatNotice = lazyNamed(() => import('./components/pages/ProjectPage'), 'ReadOnlyChatNotice');
const AdminNav = lazyNamed(() => import('./components/admin/AdminShell'), 'AdminNav');
const AdminPanelPage = lazyNamed(() => import('./components/admin/AdminShell'), 'AdminPanelPage');

/** Mounts its content the first time it is opened, and keeps it from then on:
 *  the chunk is fetched only when wanted, and closing can still animate. */
function OnceOpen({ open, children }: { open: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return opened ? <Suspense>{children}</Suspense> : null;
}

/** Runs once, after auth resolves: reopens the chat that was on screen before
 *  the reload, then reattaches to every turn still running server-side. Without
 *  it a refresh mid-turn looks like the query died — the run keeps going on the
 *  server, but nothing in the UI is listening to it. */
function SessionRestore() {
  const restoreLastSession = useChat((s) => s.restoreLastSession);
  const hydrateActiveRuns = useChat((s) => s.hydrateActiveRuns);
  useEffect(() => {
    void (async () => {
      await restoreLastSession();
      await hydrateActiveRuns();
    })();
    // Keep checking: a stream that drops for any other reason (sleep, network
    // blip, a proxy timing the connection out) reattaches on the next tick and
    // replays what it missed, instead of leaving the chat frozen mid-answer.
    const tick = () => void hydrateActiveRuns();
    const timer = window.setInterval(tick, 15_000);
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', tick);
    };
  }, [restoreLastSession, hydrateActiveRuns]);
  return null;
}

export default function App() {
  const [palette, setPalette] = useState(false);
  // null = closed. When set, the settings dialog opens to the given panel/scope.
  const [settings, setSettings] = useState<{ panel?: Panel; scope?: SettingsScope } | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const createProjectOpen = useUi((s) => s.createProjectOpen);
  const adminPanel = useUi((s) => s.adminPanel);
  // The admin area brings its own navigation and takes the sidebar's place.
  const inAdmin = isAdminView(view);
  const openProject = useUi((s) => s.openProject);
  const readOnlyChat = useChat((s) => (s.sessionId ? s.readOnlyChats[s.sessionId] : undefined));
  const theme = usePrefs((s) => s.theme);
  const density = usePrefs((s) => s.density);
  const lang = usePrefs((s) => s.lang);
  // A cold-opened session is activated before its history request resolves.
  // Treat the session id—not the temporary message count—as the distinction
  // between a conversation and a genuinely new draft, avoiding a welcome-page
  // flash while older chat history loads.
  const hasActiveSession = useChat((s) => s.sessionId !== null);
  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => applyDensity(density), [density]);
  useEffect(() => applyLang(lang), [lang]);
  // Formula and code rendering are not part of the start bundle. Fetching them
  // once the page has settled keeps the first answer from waiting for them.
  useEffect(() => {
    const timer = window.setTimeout(preloadMarkdownPlugins, 3000);
    return () => window.clearTimeout(timer);
  }, []);

  // The settings dialog is owned here, so surfaces that only want to jump to a
  // panel (the composer's Skills menu) ask for it by event instead of threading
  // a callback through.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ panel?: Panel; scope?: SettingsScope }>).detail ?? {};
      setSettings({ panel: detail.panel, scope: detail.scope });
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthGate>
          <SessionRestore />
          <div className="flex h-full">
            {inAdmin ? (
              <Suspense fallback={<div className="w-60 shrink-0" />}><AdminNav /></Suspense>
            ) : (
              <Sidebar
                onOpenPalette={() => setPalette(true)}
                account={{
                  onOpenSettings: () => setSettings({}),
                  onOpenHelp: () => setHelpOpen(true),
                  onOpenArchive: () => setArchiveOpen(true),
                }}
                onOpenTicketDialog={() => setTicketOpen(true)}
              />
            )}
            <Suspense fallback={<div className="flex-1" />}>
            {view === 'admin' ? (
              <AdminPanelPage panel={adminPanel} />
            ) : view === 'models' ? (
              <ModelsWorkspace />
            ) : view === 'ai' ? (
              <AiWorkspace />
            ) : view === 'mcp' ? (
              <McpWorkspace />
            ) : view === 'rag' ? (
              <RagWorkspace />
            ) : view === 'users' ? (
              <UsersWorkspace />
            ) : view === 'tickets' ? (
              <TicketsWorkspace />
            ) : view === 'memories' ? (
              <MemoriesWorkspace />
            ) : view === 'projects' ? (
              // With the dock, for the files a project's page opens beside it.
              <div className="relative flex min-w-0 flex-1">
                {openProject ? <ProjectPage key={openProject} projectId={openProject} /> : <ProjectsWorkspace />}
                <RightDock />
              </div>
            ) : view === 'artifacts' ? (
              <ArtifactsWorkspace />
            ) : view === 'customize' ? (
              <CustomizeWorkspace />
            ) : view === 'modeltest' ? (
              <ModelTestWorkspace />
            ) : view === 'monitoring' ? (
              <MonitoringWorkspace />
            ) : (
              // One positioning box for chat + panels, so a full-screen preview
              // can cover exactly the chat column and leave the sidebar alone.
              <div className="relative flex min-w-0 flex-1">
                <main className="relative flex min-w-0 flex-1 flex-col">
                  {/* Empty chat shows the home screen (greeting + usage stats)
                      in the message area; the composer always sits at the
                      bottom of the viewport. */}
                  {hasActiveSession ? <Messages /> : <Welcome />}
                  {/* After the message area on purpose: the header's fade is
                      unlayered (no z-index) so it paints over the messages but
                      still under the body film grain — with a z-index it would
                      sit above the grain and read as a different colour than
                      the chat background it is meant to match. */}
                  <IncognitoToggle />
                  <div className="relative shrink-0">
                    {/* Mirror of the header fade, shorter: messages dissolve
                        into the background instead of running into the
                        composer. Unlayered for the same reason (see below).
                        Reserves the scroller's gutter so the scrollbar stays
                        visible beside it, whatever width the browser gives it. */}
                    <div className="pointer-events-none absolute inset-x-0 bottom-full h-6 overflow-hidden [scrollbar-gutter:stable]">
                      <div
                        className="h-full"
                        style={{
                          background:
                            'linear-gradient(to top, var(--background) 35%, rgb(from var(--background) r g b / 0) 100%)',
                        }}
                      />
                    </div>
                    <PendingQuestion />
                    {readOnlyChat ? <ReadOnlyChatNotice chat={readOnlyChat} /> : <Composer />}
                  </div>
                </main>
                <RightDock />
              </div>
            )}
            </Suspense>
          </div>
          <CommandPalette
            open={palette}
            onClose={() => setPalette(false)}
            onOpenSettings={() => setSettings({})}
            onOpenRag={() => setView('rag')}
            onOpenUsers={() => setView('users')}
            onOpenTickets={() => setView('tickets')}
            onOpenMemories={() => setView('memories')}
          />
          <OnceOpen open={!!settings}>
            <SettingsDialog
              open={!!settings}
              onClose={() => setSettings(null)}
              initialPanel={settings?.panel}
            />
          </OnceOpen>
          <OnceOpen open={archiveOpen}><ArchiveDialog open={archiveOpen} onClose={() => setArchiveOpen(false)} /></OnceOpen>
          <OnceOpen open={helpOpen}><HelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} /></OnceOpen>
          <OnceOpen open={ticketOpen}><TicketDialog open={ticketOpen} onClose={() => setTicketOpen(false)} /></OnceOpen>
          <OnceOpen open={createProjectOpen}><CreateProjectDialog /></OnceOpen>
          <Lightbox />
          <QuestionHost />
          <Toaster />
        </AuthGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
