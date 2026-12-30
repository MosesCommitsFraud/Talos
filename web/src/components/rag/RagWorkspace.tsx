import { PlusIcon, SettingsIcon } from '@/lib/icons';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRagBase } from '@/state/ragBase';
import { useUi, visit } from '@/state/ui';
import { AdminPage, AdminTabs } from '../admin/AdminShell';
import { Button } from '../ui/button';
import { RagActivity } from './RagActivity';
import { MiniRagDatabase, MiniRagNote, RagOverview, useActiveRagBase } from './RagBases';
import { RagContent } from './RagContent';
import { RagSettingsForm } from './RagSettingsForm';

/** Which space of the knowledge-base workspace is showing.
 *
 *  Deliberately separate: the catalogue of bases, one base's own area (its
 *  content and its settings) and the global defaults every base inherits. Mixing
 *  the catalogue with a settings form is what made the old single-page panel hard
 *  to read once more than one base existed. A mini RAG is a base here like any.
 */
type Space = { kind: 'overview' } | { kind: 'base'; id: string } | { kind: 'global' };
type BaseTab = 'content' | 'settings';

function spaceFromHash(): Space {
  if (typeof location === 'undefined') return { kind: 'overview' };
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  if (parts[0] !== 'rag' || !parts[1]) return { kind: 'overview' };
  if (parts[1] === 'global') return { kind: 'global' };
  // The old address of the one SQL mini RAG. Which database it meant isn't known.
  if (parts[1] === 'mini' && parts[2]) return { kind: 'overview' };
  return { kind: 'base', id: decodeURIComponent(parts[1]) };
}

function hashFor(space: Space): string {
  if (space.kind === 'overview') return '#/rag';
  if (space.kind === 'global') return '#/rag/global';
  return `#/rag/${encodeURIComponent(space.id)}`;
}

/** The activity rail takes a column of its own only where the page keeps a
 *  comfortable width beside it (admin navigation + rail + content). */
const RAIL_QUERY = '(min-width: 1280px)';

function useWideWindow(): boolean {
  const [wide, setWide] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(RAIL_QUERY).matches);
  useEffect(() => {
    const mq = matchMedia(RAIL_QUERY);
    const onChange = () => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return wide;
}

/** One line under a page title: user-written descriptions can run long. */
function oneLine(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The /rag workspace: knowledge-base management, as an admin page. The page
 *  swaps between the three spaces; the activity (drop zone, queue, console)
 *  stays visible from all of them — as a rail on the right where the window is
 *  wide enough, otherwise below the content. */
export function RagWorkspace() {
  const { t } = useTranslation();
  const setBaseId = useRagBase((s) => s.setBaseId);
  const [space, setSpaceState] = useState<Space>(spaceFromHash);
  const [tab, setTab] = useState<BaseTab>('content');
  const [creating, setCreating] = useState(false);
  const [actionsEl, setActionsEl] = useState<HTMLDivElement | null>(null);
  const wide = useWideWindow();
  const { bases } = useActiveRagBase();
  // Named from the routed id, not from the "active" base: the two differ for a
  // moment right after a base is created, and the header must follow the URL.
  const routed = space.kind === 'base' ? bases.find((b) => b.id === space.id) : undefined;

  const setSpace = useCallback(
    (next: Space) => {
      setSpaceState(next);
      // Keep the base the activity rail ingests into in step with the space
      // being viewed, so a drop always lands where the user is looking.
      if (next.kind === 'base') setBaseId(next.id);
      visit(hashFor(next));
    },
    [setBaseId],
  );

  // Anything that replaces the form inside this workspace asks first, as
  // leaving the workspace does through `setView`.
  const guarded = (proceed: () => void) => {
    const guard = useUi.getState().leaveGuard;
    if (guard) guard(proceed);
    else proceed();
  };

  // Back/forward between deep-linked bases. The browser has already moved the
  // URL by now, so it goes back to the current space until the user has decided.
  useEffect(() => {
    const onHash = () => {
      const next = spaceFromHash();
      // Also when the address was put back because the page may not be left yet.
      if (hashFor(next) === hashFor(space)) return;
      const guard = useUi.getState().leaveGuard;
      if (!guard) {
        setSpaceState(next);
        return;
      }
      history.replaceState(null, '', hashFor(space));
      guard(() => {
        history.replaceState(null, '', hashFor(next));
        setSpaceState(next);
      });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [space]);

  // Entering the workspace at #/rag/<id> must select that base before the
  // panels below read it.
  useEffect(() => {
    if (space.kind === 'base') setBaseId(space.id);
  }, [space, setBaseId]);

  const title =
    space.kind === 'overview'
      ? t('rag.title')
      : space.kind === 'global'
        ? t('rag.globalTitle')
        : (routed?.name ?? space.id);

  const description =
    space.kind === 'overview'
      ? t('admin.desc.rag')
      : space.kind === 'global'
        ? t('rag.globalDesc', { defaultValue: 'Settings every knowledge base inherits.' })
        : routed?.kind === 'mini'
          ? [
              t('rag.mini.badge'),
              routed.connection ? t('rag.mini.database', { name: routed.connection.name }) : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : oneLine(routed?.description || '');

  const actions =
    space.kind === 'overview' ? (
      <>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setSpace({ kind: 'global' })}
          title={t('rag.globalSettings')}
          aria-label={t('rag.globalSettings')}
        >
          <SettingsIcon />
          <span className="@max-lg:hidden">{t('rag.globalSettings')}</span>
        </Button>
        <Button size="sm" onClick={() => setCreating(true)} disabled={creating}>
          <PlusIcon /> {t('rag.bases.new')}
        </Button>
      </>
    ) : (
      <>
        {/* The settings form puts its save controls here. */}
        <div ref={setActionsEl} className="flex items-center gap-2 empty:hidden" />
      </>
    );

  const tabs =
    space.kind === 'base' ? (
      <AdminTabs<BaseTab>
        label={title}
        value={tab}
        onChange={(k) => {
          if (k !== tab) guarded(() => setTab(k));
        }}
        options={[
          { value: 'content', label: t('rag.tab.content') },
          { value: 'settings', label: t('rag.tab.settings') },
        ]}
      />
    ) : undefined;

  return (
    <div className="flex min-w-0 flex-1 overflow-hidden">
      <AdminPage
        title={title}
        description={description || undefined}
        actions={actions}
        tabs={tabs}
        onBack={space.kind === 'overview' ? undefined : () => guarded(() => setSpace({ kind: 'overview' }))}
        backLabel={t('rag.backToOverview')}
      >
        {space.kind === 'overview' && (
          <RagOverview
            onOpen={(id) => setSpace({ kind: 'base', id })}
            creating={creating}
            onCreatingChange={setCreating}
          />
        )}
        {space.kind === 'global' && <RagSettingsForm actionsEl={actionsEl} />}
        {routed?.kind === 'mini' && <MiniRagNote base={routed} />}
        {routed?.kind === 'mini' && tab === 'settings' && <MiniRagDatabase base={routed} />}
        {space.kind === 'base' &&
          (tab === 'content' ? (
            <RagContent baseId={space.id} />
          ) : (
            <RagSettingsForm ragId={space.id} actionsEl={actionsEl} />
          ))}
        {!wide && <RagActivity inline />}
      </AdminPage>

      {/* Right: pinned activity rail (drop zone, queue with progress, console). */}
      {wide && <RagActivity />}
    </div>
  );
}
