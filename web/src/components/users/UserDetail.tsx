import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2Icon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteUserStorage,
  fetchUsageDetail,
  fetchUserStorage,
  type AppUser,
  type StorageCategory,
  type UsageDetail,
} from '@/api/client';
import { askText } from '../ui/ask';
import { AdminPage } from '../admin/AdminShell';
import { Section } from '../settings/parts';
import { Button } from '../ui/button';
import { toast, toastError, toastText } from '../ui/toast';
import { ShareBar, VIZ, VIZ_ORDER } from './charts';
import {
  CardEmpty,
  CardFoot,
  KpiChart,
  RankedRows,
  Rhythm,
  UsageDetailList,
  useNum,
  useRatio,
} from './parts';
import { Loading } from '../ui/spinner';
import { Badge } from '../ui/badge';

/** The four knowledge modes the composer offers (state/prefs.ts ChatMode),
 *  in the order the dropdown lists them. Also their colour order. */
const MODE_ORDER = ['full', 'knowledge', 'sql', 'chat'];

function UsageBody({ data, days }: { data: UsageDetail; days: number }) {
  const { t } = useTranslation();
  const { num, compact, hour, date, duration } = useNum();
  const ratio = useRatio();
  const { tiles, comparison } = data;
  const vs = (mine: number, median?: number) => {
    const r = median == null ? null : ratio(mine, median);
    return r ? t('users.kpi.vsMedian', { ratio: r }) : undefined;
  };

  const modeItems = MODE_ORDER.map((m, i) => ({ key: m, label: t(`users.modes.${m}`), value: data.modes[m] ?? 0, color: VIZ_ORDER[i] }))
    .filter((m) => m.value > 0);
  // Turns recorded before the knowledge mode was persisted carry none (see
  // scripts/backfill_usage_events.py): say so instead of an empty chart.
  const modesUnknown = tiles.turns > 0 && modeItems.length === 0;
  // Colour by name order, so a model keeps its colour when the ranking moves.
  const modelItems = Object.keys(data.models)
    .sort()
    .map((key, i) => ({ key, label: key.split('/').pop() ?? key, value: data.models[key], color: VIZ_ORDER[i % VIZ_ORDER.length] }))
    .sort((a, b) => b.value - a.value);
  const seen = [
    tiles.peak_hour === null ? null : t('users.peakHour', { hour: hour(tiles.peak_hour) }),
    tiles.last_active ? t('users.lastActive', { when: date(tiles.last_active) }) : null,
    tiles.first_seen ? t('users.firstSeen', { when: date(tiles.first_seen) }) : null,
  ].filter(Boolean).join(' · ');
  const dates = data.daily.map((d) => d.date);

  return (
    <div className="space-y-8">
      <Section
        title={t('users.section.activity')}
        action={comparison && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('users.rankOf', { rank: comparison.rank, of: comparison.of })}
          </span>
        )}
      >
        <KpiChart
          days={days}
          dates={dates}
          empty={t('users.chart.empty')}
          kpis={[
            {
              key: 'tokens', label: t('users.kpi.tokens'), value: compact(tiles.total_tokens),
              sub: vs(tiles.total_tokens, comparison?.median_tokens),
              series: data.daily.map((d) => d.tokens), color: VIZ.tokens, format: compact,
            },
            {
              key: 'turns', label: t('users.kpi.turns'), value: num(tiles.turns),
              sub: vs(tiles.turns, comparison?.median_turns),
              series: data.daily.map((d) => d.turns), color: VIZ.turns, format: num,
            },
            {
              key: 'tools', label: t('users.kpi.toolCalls'), value: num(tiles.tool_calls),
              sub: vs(tiles.tool_calls, comparison?.median_tools),
              series: data.daily.map((d) => d.tools), color: VIZ.tools, format: num,
            },
            {
              key: 'response', label: t('users.kpi.avgResponse'),
              value: tiles.avg_response_ms ? duration(tiles.avg_response_ms) : '—',
              sub: tiles.avg_rounds ? t('users.kpi.rounds', { rounds: tiles.avg_rounds.toLocaleString() }) : undefined,
            },
          ]}
        />
      </Section>

      <Section title={t('users.section.details')}>
        <UsageDetailList data={data} />
      </Section>

      <Section title={t('users.section.rhythm')} padded>
        {tiles.turns > 0 ? (
          <Rhythm hours={data.hours} weekday={data.weekday} label={t('users.kpi.turns')} color={VIZ.turns} />
        ) : (
          <p className="text-sm text-muted-foreground">{t('users.empty.hours')}</p>
        )}
        {seen && <CardFoot className="-mx-4 -mb-4 mt-4">{seen}</CardFoot>}
      </Section>

      <div className="grid grid-cols-1 items-start gap-x-6 gap-y-8 @3xl/settings:grid-cols-2">
        <Section title={t('users.section.tools')}>
          <RankedRows
            empty={t('users.empty.tools')}
            rows={data.tools.slice(0, 8).map((r) => ({
              key: r.tool,
              label: r.tool,
              value: r.count,
              errors: r.errors,
              errorLabel: r.errors ? t('users.errorsShort', { count: r.errors }) : undefined,
            }))}
          />
        </Section>

        <div className="space-y-8">
          <Section title={t('users.section.skills')}>
            <RankedRows
              empty={t('users.empty.skills')}
              rows={data.skills.used.slice(0, 8).map((s) => ({ key: s.name, label: s.name, value: s.count }))}
            />
            {data.skills.authored.length > 0 && (
              <CardFoot className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1">{t('users.skillsAuthored')}</span>
                {data.skills.authored.map((name) => (
                  <Badge key={name}>{name}</Badge>
                ))}
              </CardFoot>
            )}
          </Section>

          <Section title={t('users.section.modes')}>
            {modesUnknown ? (
              <CardEmpty>{t('users.modesUnknown')}</CardEmpty>
            ) : modeItems.length === 0 ? (
              <CardEmpty>{t('users.empty.modes')}</CardEmpty>
            ) : (
              <ShareBar items={modeItems} format={num} />
            )}
          </Section>

          {/* A single-model deployment gets no model breakdown — it would be
              one bar at 100%. It appears once a second model runs. */}
          {modelItems.length > 1 && (
            <Section title={t('users.section.models')}>
              <ShareBar items={modelItems} format={num} />
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

function UsageSection({ username, days }: { username: string; days: number }) {
  const { t } = useTranslation();
  const { data, isError, error, fetchStatus, refetch } = useQuery({
    queryKey: ['usage-detail', username, days],
    queryFn: () => fetchUsageDetail(username, days),
    staleTime: 30_000,
    // Deliberately NOT placeholderData:(prev)=>prev — carrying the previous
    // user's numbers under the new user's name reads as real data for the
    // split second before the fetch lands.
    //
    // A failed request here must surface, not hang. With the app-wide default
    // (retry: 1) React Query parks the PENDING RETRY in fetchStatus 'paused'
    // with no error attached — the panel then spins forever and the Retry
    // button is a no-op, because refetch() cannot resume a paused query.
    // Verified against @tanstack/react-query 5.101.2: networkMode 'always'
    // alone does not prevent that parking, but having no retry to park does.
    networkMode: 'always',
    retry: false,
  });

  // Failure is checked BEFORE pending, and `paused` counts as failure: React
  // Query keeps status 'pending' while a query is retrying or parked.
  if (isError || fetchStatus === 'paused') {
    return (
      <Section title={t('users.section.activity')} padded>
        <p className="text-sm text-destructive-foreground">{t('users.loadFailed', { user: username })}</p>
        <p className="mt-1 text-xs break-words text-muted-foreground">
          {(error as Error)?.message ?? t('users.unreachable')}
        </p>
        <Button variant="outline" size="sm" className="mt-3" onClick={() => void refetch()}>
          {t('users.retry')}
        </Button>
      </Section>
    );
  }
  if (!data) return <Loading />;
  return <UsageBody data={data} days={days} />;
}

function StorageSection({ username }: { username: string }) {
  const { t } = useTranslation();
  const { bytes } = useNum();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ['user-storage', username],
    queryFn: () => fetchUserStorage(username),
    staleTime: 30_000,
    networkMode: 'always',
    retry: false, // same reasoning as the usage query above
  });

  const remove = useMutation({
    mutationFn: ({ kind }: { kind: string }) => deleteUserStorage(username, kind),
    onSuccess: (_result, { kind }) =>
      toast('toasts.storageDeleted', { label: t(`users.storage.kind.${kind}`), user: username }),
    onSettled: () => {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: ['user-storage', username] });
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    },
    onError: (e) => toastText((e as Error).message, 'error'),
  });

  const confirmDelete = async (cat: StorageCategory) => {
    const label = t(`users.storage.kind.${cat.kind}`);
    // Typed confirmation: these deletes are irreversible and hit another
    // person's data, so a stray click must not be enough.
    const [question, ...detail] = t('users.storage.confirmPrompt', { count: cat.count, label, user: username }).split('\n\n');
    const typed = await askText(question, { detail: detail.join('\n\n'), action: t('common.delete') });
    if ((typed ?? '').trim().toLowerCase() !== username) {
      if (typed !== null) toastError('users.storage.confirmMismatch');
      return;
    }
    setBusy(cat.kind);
    remove.mutate({ kind: cat.kind });
  };

  if (!data) return null;
  const nonEmpty = data.categories.filter((c) => c.count > 0);

  return (
    <Section
      title={t('users.section.storage')}
      action={<span className="text-xs text-muted-foreground tabular-nums">{bytes(data.total_bytes)}</span>}
    >
      {nonEmpty.length === 0 ? (
        <CardEmpty>{t('users.storage.empty')}</CardEmpty>
      ) : (
        <div>
          {nonEmpty.map((cat) => (
            <div key={cat.kind} className="flex h-10 items-center gap-3 border-t-[0.5px] border-border text-sm first:border-t-0">
              <span className="min-w-0 flex-1 truncate">{t(`users.storage.kind.${cat.kind}`)}</span>
              <span className="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
                {t('users.storage.items', { count: cat.count })}
                {cat.detail && ` · ${cat.detail}`}
                {cat.bytes > 0 && ` · ${bytes(cat.bytes)}`}
              </span>
              <button
                type="button"
                aria-label={t('users.storage.deleteAria', { label: t(`users.storage.kind.${cat.kind}`), user: username })}
                disabled={busy === cat.kind}
                onClick={() => confirmDelete(cat)}
                className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-destructive-foreground disabled:opacity-50"
              >
                <Trash2Icon className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <CardFoot className="text-2xs">
        {t('users.storage.note')}
        {!data.uploads_attributable && ` ${t('users.storage.uploadsNote')}`}
      </CardFoot>
    </Section>
  );
}

/** One user's page inside the Users area: the arrow leads back to the
 *  overview; usage, storage and the privacy note below. */
export function UserDetail({ user, days, range, onBack, onManage }: {
  user: AppUser & { orphaned?: boolean };
  days: number;
  /** The page's range switch, shared with the overview. */
  range: React.ReactNode;
  onBack: () => void;
  onManage: () => void;
}) {
  const { t } = useTranslation();
  const name = user.display_name || user.username;
  const description = [
    user.display_name ? user.username : null,
    user.is_admin ? t('settings.users.admin') : null,
    user.orphaned ? t('users.orphaned') : null,
  ].filter(Boolean).join(' · ');

  return (
    <AdminPage
      title={name}
      description={description || undefined}
      onBack={onBack}
      backLabel={t('users.allUsers')}
      actions={
        <>
          {range}
          {!user.orphaned && (
            <Button variant="outline" size="sm" onClick={onManage}>
              {t('users.manageAccount')}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-8">
        <UsageSection username={user.username} days={days} />
        {!user.orphaned && <StorageSection username={user.username} />}
        <p className="text-2xs text-muted-foreground">{t('users.privacyNote')}</p>
      </div>
    </AdminPage>
  );
}
