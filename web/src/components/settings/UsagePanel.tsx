import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchMyUsage } from '@/api/client';
import { Button } from '../ui/button';
import { Segmented } from '../ui/segmented';
import { Page, Section } from './parts';
import { Meter } from '../ui/metrics';
import { KpiChart, RankedRows, UsageDetailList, useNum } from '../users/parts';
import { Loading } from '../ui/spinner';

/** Settings → Usage: the signed-in user's own token/turn/tool consumption.
 *  The same numbers, and the same layout, as the admin Users page shows for
 *  them (components/users/UserDetail.tsx) minus the ranking against everyone
 *  else: the day's limit, the daily chart over the headline figures, the
 *  details, the tools. */

const PERIODS = ['7', '30', '90', '0'] as const;
type Period = (typeof PERIODS)[number];

export function UsagePanel() {
  const { t } = useTranslation();
  const { num, compact, duration } = useNum();
  const [period, setPeriod] = useState<Period>('30');
  const days = Number(period);
  const { data, isError, error, refetch } = useQuery({
    queryKey: ['my-usage', days],
    queryFn: () => fetchMyUsage(days),
    staleTime: 30_000,
    // Keep the figures up while another period loads, so the panel does not
    // collapse to "Loading" and jump back.
    placeholderData: (prev) => prev,
    networkMode: 'always',
    retry: false,
  });

  if (isError) {
    return (
      <Page>
        <Section title={t('settings.usage.title')} padded>
          <p className="text-sm text-destructive-foreground">{t('settings.usage.loadFailed')}</p>
          <p className="mt-1 text-xs break-words text-muted-foreground">{(error as Error)?.message}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void refetch()}>
            {t('users.retry')}
          </Button>
        </Section>
      </Page>
    );
  }
  if (!data) return <Page><Loading className="min-h-60" /></Page>;

  const { tiles, limit } = data;
  // The daily series always ends on today (local), whatever the window.
  const today = data.daily[data.daily.length - 1]?.turns ?? 0;

  return (
    <Page>
      {limit.max_messages_per_day > 0 && (
        <div className="flex flex-col gap-3 rounded-lg bg-background p-4 shadow-hairline">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm leading-4">
            <h2 className="font-medium">{t('settings.usage.messagesToday')}</h2>
            <span className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
              <span className="font-medium text-foreground tabular-nums">{t('settings.usage.used', { used: num(today), limit: num(limit.max_messages_per_day) })}</span>
              {t('settings.usage.resetsMidnight')}
            </span>
          </div>
          <Meter value={today} max={limit.max_messages_per_day} label={t('settings.usage.messagesToday')} />
        </div>
      )}

      <Section
        bare
        title={t('settings.usage.title')}
        action={
          <Segmented<Period>
            size="sm"
            label={t('settings.usage.period')}
            value={period}
            onChange={setPeriod}
            options={PERIODS.map((p) => ({ value: p, label: t(`settings.usage.periods.${p}`) }))}
          />
        }
      >
        <KpiChart
          days={days}
          dates={data.daily.map((d) => d.date)}
          empty={t('settings.usage.empty')}
          kpis={[
            { key: 'tokens', label: t('users.kpi.tokens'), value: compact(tiles.total_tokens), series: data.daily.map((d) => d.tokens), format: compact },
            { key: 'turns', label: t('users.kpi.turns'), value: num(tiles.turns), series: data.daily.map((d) => d.turns), format: num },
            { key: 'tools', label: t('users.kpi.toolCalls'), value: num(tiles.tool_calls), series: data.daily.map((d) => d.tools), format: num },
            {
              key: 'response', label: t('users.kpi.avgResponse'),
              value: tiles.avg_response_ms ? duration(tiles.avg_response_ms) : '—',
            },
          ]}
        />
      </Section>

      <Section bare title={t('users.section.details')}>
        <UsageDetailList data={data} withLimit={false} />
      </Section>

      <Section bare title={t('users.section.tools')}>
        <RankedRows
          empty={t('settings.usage.empty')}
          rows={data.tools.slice(0, 8).map((r) => ({ key: r.tool, label: r.tool, value: r.count }))}
        />
      </Section>
    </Page>
  );
}
