import { QueryClientProvider } from '@tanstack/react-query';
import { Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Sidebar, SidebarAwayButtons } from './components/sidebar/Sidebar';
import { ChatHeader } from './components/ChatHeader';
import { Messages } from './components/Messages';
import { Welcome, WelcomeFoot } from './components/Welcome';
import { Composer } from './components/Composer';
import { CommandPalette } from './components/CommandPalette';
import { RightDock } from './components/RightPanel';
import { Lightbox } from './components/Lightbox';
import { preloadMarkdownPlugins } from './components/Markdown';
import { ComposerDock } from './components/AskUser';
import { PageBoundary } from './components/PageBoundary';
import { AuthGate } from './components/auth/AuthGate';
import { TooltipProvider } from './components/ui/misc';
import { TitleTips } from './components/ui/title-tips';
import { QuestionHost } from './components/ui/ask';
import { Toaster } from './components/ui/toast';
import { applyDensity, applyLang, applyTheme, usePrefs } from './state/prefs';
import { useChat } from './state/chat';
import { isSettingsView, useUi } from './state/ui';
import { lazyNamed } from './lib/lazyNamed';
import { useSidebarAway } from './lib/useNarrowWindow';
import { cn } from './lib/utils';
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
const ProjectPage = lazyNamed(() => import('./components/pages/ProjectPage'), 'ProjectPage');
const ReadOnlyChatNotice = lazyNamed(() => import('./components/pages/ProjectPage'), 'ReadOnlyChatNotice');
const SettingsNav = lazyNamed(() => import('./components/settings/SettingsNav'), 'SettingsNav');
const PersonalPage = lazyNamed(() => import('./components/settings/PersonalPage'), 'PersonalPage');
const AdminPanelPage = lazyNamed(() => import('./components/admin/AdminPanelPage'), 'AdminPanelPage');

/** The chat's messages, or the start screen before there is a chat. */
function ChatBody() {
  const sessionId = useChat((s) => s.sessionId);
  return <PageBoundary page={sessionId ?? ''}>{sessionId === null ? <Welcome /> : <Messages />}</PageBoundary>;
}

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
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const createProjectOpen = useUi((s) => s.createProjectOpen);
  const adminPanel = useUi((s) => s.adminPanel);
  const settingsPanel = useUi((s) => s.settingsPanel);
  const openSettings = useUi((s) => s.openSettings);
  // The settings bring their own navigation and take the sidebar's place.
  const inSettings = isSettingsView(view);
  const sidebarAway = useSidebarAway();
  const openPalette = useCallback(() => setPalette(true), []);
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

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthGate>
          <SessionRestore />
          <div className="flex h-full bg-deep">
            {!inSettings && (
              <Sidebar
                onOpenPalette={openPalette}
                account={{
                  onOpenSettings: () => openSettings(),
                  onOpenHelp: () => setHelpOpen(true),
                  onOpenArchive: () => setArchiveOpen(true),
                }}
                onOpenTicketDialog={() => setTicketOpen(true)}
              />
            )}
            {/* The cards. A full-screen preview covers exactly this box and
                leaves the sidebar alone. */}
            <div className={cn('relative flex min-w-0 flex-1 overflow-x-clip p-2 max-sm:p-0 transition-[padding] duration-400 ease-spring motion-reduce:transition-none', !sidebarAway && !inSettings && 'ps-1')}>
              {view === 'chat' ? (
                <>
                  <main className="app-card @container/chat flex min-w-0 flex-1 flex-col">
                    <ChatHeader onOpenPalette={openPalette} />
                    {/* A fresh chat holds the composer in the middle; the first
                        message sends it to the foot of the card. */}
                    <ChatBody />
                    <div className="relative shrink-0">
                      {readOnlyChat ? (
                        <Suspense><ReadOnlyChatNotice chat={readOnlyChat} /></Suspense>
                      ) : (
                        <ComposerDock><Composer /></ComposerDock>
                      )}
                    </div>
                    {!hasActiveSession && <WelcomeFoot />}
                  </main>
                  <RightDock />
                </>
              ) : (
                <>
                  <div className={cn('app-card flex min-w-0 flex-1', inSettings && 'max-[860px]:flex-col')}>
                    {inSettings && (
                      <Suspense fallback={<div className="w-64 shrink-0 max-[860px]:h-12 max-[860px]:w-full" />}><SettingsNav /></Suspense>
                    )}
                    {!inSettings && <div className="absolute start-2 top-2.5 z-20"><SidebarAwayButtons compact /></div>}
                    <PageBoundary page={`${view}/${settingsPanel}/${adminPanel}/${openProject ?? ''}`}><Suspense>
                      {view === 'settings' ? (
                        <PersonalPage panel={settingsPanel} />
                      ) : view === 'admin' ? (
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
                        openProject ? <ProjectPage key={openProject} projectId={openProject} /> : <ProjectsWorkspace />
                      ) : view === 'artifacts' ? (
                        <ArtifactsWorkspace />
                      ) : view === 'customize' ? (
                        <CustomizeWorkspace />
                      ) : view === 'modeltest' ? (
                        <ModelTestWorkspace />
                      ) : (
                        <MonitoringWorkspace />
                      )}
                    </Suspense></PageBoundary>
                  </div>
                  {/* For the files a project's page opens beside it. */}
                  {view === 'projects' && <RightDock previewOnly />}
                </>
              )}
            </div>
          </div>
          <CommandPalette
            open={palette}
            onClose={() => setPalette(false)}
            onOpenSettings={() => openSettings()}
            onOpenRag={() => setView('rag')}
            onOpenUsers={() => setView('users')}
            onOpenTickets={() => setView('tickets')}
            onOpenMemories={() => setView('memories')}
          />
          <OnceOpen open={archiveOpen}><ArchiveDialog open={archiveOpen} onClose={() => setArchiveOpen(false)} /></OnceOpen>
          <OnceOpen open={helpOpen}><HelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} /></OnceOpen>
          <OnceOpen open={ticketOpen}><TicketDialog open={ticketOpen} onClose={() => setTicketOpen(false)} /></OnceOpen>
          <OnceOpen open={createProjectOpen}><CreateProjectDialog /></OnceOpen>
          <Lightbox />
          <QuestionHost />
          <Toaster />
        </AuthGate>
        <TitleTips />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
