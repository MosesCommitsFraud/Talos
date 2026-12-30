import { useQuery } from '@tanstack/react-query';
import { ChevronRightIcon } from '@/lib/icons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchUsageOverview, fetchUsers, type AppUser, type UsageOverview, type UsageUserRow } from '@/api/client';
import { useUi } from '@/state/ui';
import { cn } from '@/lib/utils';
import { AdminPage } from '../admin/AdminShell';
import { useAuth } from '../auth/AuthGate';
import { Section } from '../SettingsDialog';
import { UsersPanel } from '../settings/UsersPanel';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { SearchInput } from '../ui/search';
import { Segmented } from '../ui/segmented';
import { ShareBar, TRACK, VIZ, VIZ_ORDER } from './charts';
import { Badge, CardEmpty, KpiChart, UserAvatar, useNum } from './parts';
import { UserDetail } from './UserDetail';

/** Windows the whole area is scoped to. `0` = all time, matching the home
 *  screen's range selector (components/Welcome.tsx). */
const RANGES = [
  { key: '7d', days: 7 },
  { key: '30d', days: 30 },
  { key: '90d', days: 90 },
  { key: 'all', days: 0 },
] as const;
type RangeKey = (typeof RANGES)[number]['key'];

/** Shared column template of the people list: name, token share, turns,
 *  last active, arrow. Below ~576px the middle columns fold into a line
 *  under the name. */
const COLS = 'grid grid-cols-[minmax(0,1fr)_auto_1rem] @xl/settings:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_4.5rem_7.5rem_1rem] items-center gap-x-4';

/** One account in the list: who, their share of the window's tokens, how
 *  many turns, when last seen. The whole row opens the account's page. */
function PersonRow({ row, total, onOpen }: { row: UsageUserRow; total: number; onOpen: () => void }) {
  const { t } = useTranslation();
  const { num, compact, ago } = useNum();
  const name = row.display_name || row.username;
  const idle = row.turns === 0;
  const share = total > 0 ? row.total_tokens / total : 0;
  const last = row.last_active ? ago(row.last_active) : '—';
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        COLS,
        '-mx-4 w-[calc(100%+2rem)] border-t border-border/60 px-4 py-2.5 text-left text-sm transition-colors first:border-t-0 hover:bg-foreground/[0.03]',
      )}
    >
      <span className="flex min-w-0 items-center gap-3">
        <UserAvatar name={name} className={cn('size-7 text-xs', idle && 'opacity-60')} />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn('truncate', idle ? 'text-muted-foreground' : 'text-foreground')}>{name}</span>
            {row.is_admin && <Badge tone="primary">{t('settings.users.admin')}</Badge>}
            {row.orphaned && <Badge>{t('users.orphaned')}</Badge>}
          </span>
          <span className="block truncate text-2xs text-muted-foreground">
            {row.display_name && <span className="@xl/settings:inline hidden">{row.username}</span>}
            <span className="@xl/settings:hidden">
              {idle ? t('users.list.idle') : `${t('users.list.turns', { count: row.turns })} · ${last}`}
            </span>
          </span>
        </span>
      </span>
      {/* Share of tokens: a thin bar against the whole deployment. */}
      <span className="flex min-w-0 items-center gap-3">
        <span className="relative hidden h-1 min-w-8 flex-1 overflow-hidden rounded-full @xl/settings:block" style={{ background: TRACK }} aria-hidden>
          {share > 0 && (
            <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(1.5, share * 100)}%`, background: VIZ.tokens }} />
          )}
        </span>
        <span className={cn('w-12 shrink-0 text-right tabular-nums', idle ? 'text-muted-foreground/60' : 'text-foreground')}>
          {idle ? '—' : compact(row.total_tokens)}
        </span>
      </span>
      <span className={cn('hidden text-right tabular-nums @xl/settings:block', idle ? 'text-muted-foreground/60' : 'text-muted-foreground')}>
        {idle ? '—' : num(row.turns)}
      </span>
      <span className="hidden truncate text-right text-muted-foreground @xl/settings:block">{last}</span>
      <ChevronRightIcon className="size-4 text-muted-foreground/60" />
    </button>
  );
}

function Overview({ overview, days, onOpen }: {
  overview: UsageOverview;
  days: number;
  onOpen: (username: string) => void;
}) {
  const { t } = useTranslation();
  const { num, compact } = useNum();
  const [query, setQuery] = useState('');
  const { totals, median, users } = overview;
  const daily = overview.daily;
  const q = query.trim().toLowerCase();
  const visible = users.filter(
    (r) => !q || r.username.toLowerCase().includes(q) || (r.display_name ?? '').toLowerCase().includes(q),
  );
  const modelItems = Object.keys(overview.models)
    .sort()
    .map((key, i) => ({ key, label: key.split('/').pop() ?? key, value: overview.models[key], color: VIZ_ORDER[i % VIZ_ORDER.length] }))
    .sort((a, b) => b.value - a.value);

  return (
    <div className="space-y-8">
      <Section title={t('users.section.activity')}>
        <KpiChart
          days={days}
          initial="tokens"
          dates={daily?.map((d) => d.date)}
          empty={t('users.chart.empty')}
          kpis={[
            {
              key: 'users', label: t('users.kpi.activeUsers'), value: num(totals.active_users),
              sub: t('users.kpi.ofAccounts', { count: users.length }),
              series: daily?.map((d) => d.users), color: VIZ.users, format: num,
            },
            {
              key: 'tokens', label: t('users.kpi.tokens'), value: compact(totals.total_tokens),
              sub: median.total_tokens > 0 ? t('users.kpi.median', { value: compact(median.total_tokens) }) : undefined,
              series: daily?.map((d) => d.tokens), color: VIZ.tokens, format: compact,
            },
            {
              key: 'turns', label: t('users.kpi.turns'), value: num(totals.turns),
              sub: median.turns > 0 ? t('users.kpi.median', { value: num(median.turns) }) : undefined,
              series: daily?.map((d) => d.turns), color: VIZ.turns, format: num,
            },
            {
              key: 'tools', label: t('users.kpi.toolCalls'), value: num(totals.tool_calls),
              sub: median.tool_calls > 0 ? t('users.kpi.median', { value: num(median.tool_calls) }) : undefined,
              series: daily?.map((d) => d.tools), color: VIZ.tools, format: num,
            },
          ]}
        />
      </Section>

      <Section
        title={t('users.section.people')}
        action={
          <SearchInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('users.searchPlaceholder')}
            aria-label={t('users.searchPlaceholder')}
            wrapperClassName="w-52"
            className="h-7"
          />
        }
      >
        <div className={cn(COLS, 'hidden h-9 border-b border-border/60 text-xs text-muted-foreground @xl/settings:grid')}>
          <span>{t('users.list.name')}</span>
          <span className="text-right">{t('users.kpi.tokens')}</span>
          <span className="text-right">{t('users.kpi.turns')}</span>
          <span className="text-right">{t('users.list.lastActive')}</span>
          <span />
        </div>
        {visible.map((row) => (
          <PersonRow key={row.username} row={row} total={totals.total_tokens} onOpen={() => onOpen(row.username)} />
        ))}
        {visible.length === 0 && <CardEmpty>{t('users.noResults')}</CardEmpty>}
      </Section>

      {modelItems.length > 1 && (
        <Section title={t('users.section.models')}>
          <ShareBar items={modelItems} format={num} />
        </Section>
      )}
    </div>
  );
}

/** The Users page of the admin area: the deployment's activity and the
 *  people list; a person opens their own page with a way back. */
export function UsersWorkspace() {
  const { t } = useTranslation();
  const setView = useUi((s) => s.setView);
  const auth = useAuth();
  const [rangeKey, setRangeKey] = useState<RangeKey>('30d');
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[1];
  const [selected, setSelected] = useState<string | null>(null);
  // Account management (create/rename/privileges) lives in the UsersPanel,
  // opened over the page rather than duplicated here.
  const [manageOpen, setManageOpen] = useState(false);

  // Admin-only surface. The API enforces this too (require_admin on every
  // route), but `#/users` is typeable, and a wall of failed requests is a worse
  // answer than sending them back to chat.
  const isAdmin = auth?.is_admin || auth?.auth_enabled === false;
  useEffect(() => {
    if (auth && !isAdmin) setView('chat', { replace: true });
  }, [auth, isAdmin, setView]);

  const { data: overview, isError, error, refetch } = useQuery({
    queryKey: ['usage-overview', range.days],
    queryFn: () => fetchUsageOverview(range.days),
    staleTime: 30_000,
    placeholderData: (prev) => prev,
    enabled: !!isAdmin,
    // See UserDetail: don't let a failed request park silently as 'paused'.
    networkMode: 'always',
    retry: false,
  });
  const { data: accounts } = useQuery({
    queryKey: ['users'],
    queryFn: fetchUsers,
    enabled: !!isAdmin,
  });

  const rangeSwitch = (
    <Segmented<RangeKey>
      size="sm"
      label={t('settings.usage.period')}
      value={rangeKey}
      onChange={setRangeKey}
      options={RANGES.map((r) => ({ value: r.key, label: t(`users.range.${r.key}`) }))}
    />
  );

  const picked = selected ? overview?.users.find((r) => r.username === selected) : undefined;
  const pickedAccount: (AppUser & { orphaned?: boolean }) | undefined = picked
    ? {
      ...(accounts ?? []).find((a) => a.username === picked.username)
        ?? { username: picked.username, is_admin: picked.is_admin },
      display_name: picked.display_name,
      orphaned: picked.orphaned,
    }
    : undefined;

  const manageDialog = (
    <Dialog open={manageOpen} onOpenChange={setManageOpen}>
      <DialogContent className="w-[min(760px,94vw)]" title={t('users.manageAccounts')}>
        <UsersPanel currentUser={auth?.username} />
      </DialogContent>
    </Dialog>
  );

  if (!isAdmin) return null;

  if (pickedAccount) {
    return (
      <>
        <UserDetail
          key={pickedAccount.username}
          user={pickedAccount}
          days={range.days}
          range={rangeSwitch}
          onBack={() => setSelected(null)}
          onManage={() => setManageOpen(true)}
        />
        {manageDialog}
      </>
    );
  }

  return (
    <AdminPage
      title={t('users.title')}
      description={t('users.description')}
      actions={
        <>
          {rangeSwitch}
          <Button variant="outline" size="sm" onClick={() => setManageOpen(true)}>
            {t('users.manageAccounts')}
          </Button>
        </>
      }
    >
      {overview ? (
        <Overview overview={overview} days={range.days} onOpen={setSelected} />
      ) : isError ? (
        <Section title={t('users.section.activity')} padded>
          <p className="text-sm text-destructive-foreground">{t('users.overviewFailed')}</p>
          <p className="mt-1 text-xs break-words text-muted-foreground">{(error as Error)?.message}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void refetch()}>
            {t('users.retry')}
          </Button>
        </Section>
      ) : (
        <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
      )}
      {manageDialog}
    </AdminPage>
  );
}
