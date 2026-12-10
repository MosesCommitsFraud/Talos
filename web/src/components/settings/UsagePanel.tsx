import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchMyUsage } from '@/api/client';
import { Button } from '../ui/button';
import { Segmented } from '../ui/segmented';
import { Page, Section } from '../SettingsDialog';
import { VIZ } from '../users/charts';
import { KpiChart, RankedRows, UsageDetailList, useNum } from '../users/parts';

/** Settings → Usage: the signed-in user's own token/turn/tool consumption.
 *  The same numbers, and the same layout, as the admin Users page shows for
 *  them (components/users/UserDetail.tsx) minus the ranking against everyone
 *  else: the day's limit, the headline figures over the daily chart, the
 *  details, the tools — each in a settings card. */

const PERIODS = ['7', '30', '90', '0'] as const;
type Period = (typeof PERIODS)[number];

function Meter({ pct }: { pct: number }) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <div
      className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full"
      style={{ background: 'color-mix(in srgb, var(--foreground) 7%, transparent)' }}
      aria-hidden
    >
      <div
        className="h-full rounded-full transition-[width] duration-300"
        style={{
          width: `${clamped}%`,
          background: clamped >= 90 ? 'var(--destructive)' : 'var(--primary)',
        }}
      />
    </div>
  );
}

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
          <p className="text-[13px] text-destructive-foreground">{t('settings.usage.loadFailed')}</p>
          <p className="mt-1 text-xs break-words text-muted-foreground">{(error as Error)?.message}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void refetch()}>
            {t('users.retry')}
          </Button>
        </Section>
      </Page>
    );
  }
  if (!data) return <Page><p className="text-sm text-muted-foreground">{t('common.loading')}</p></Page>;

  const { tiles, limit } = data;
  // The daily series always ends on today (local), whatever the window.
  const today = data.daily[data.daily.length - 1]?.turns ?? 0;
  const limitPct = limit.max_messages_per_day > 0 ? (today / limit.max_messages_per_day) * 100 : 0;

  return (
    <Page>
      {limit.max_messages_per_day > 0 && (
        <Section title={t('settings.usage.messagesToday')} hint={t('settings.usage.resetsMidnight')} padded>
          <div className="flex items-center gap-3">
            <Meter pct={limitPct} />
            <span className="shrink-0 text-[13px] font-medium text-strong tabular-nums">
              {t('settings.usage.used', { used: num(today), limit: num(limit.max_messages_per_day) })}
            </span>
          </div>
        </Section>
      )}

      <Section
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
            { key: 'tokens', label: t('users.kpi.tokens'), value: compact(tiles.total_tokens), series: data.daily.map((d) => d.tokens), color: VIZ.tokens, format: compact },
            { key: 'turns', label: t('users.kpi.turns'), value: num(tiles.turns), series: data.daily.map((d) => d.turns), color: VIZ.turns, format: num },
            { key: 'tools', label: t('users.kpi.toolCalls'), value: num(tiles.tool_calls), series: data.daily.map((d) => d.tools), color: VIZ.tools, format: num },
            {
              key: 'response', label: t('users.kpi.avgResponse'),
              value: tiles.avg_response_ms ? duration(tiles.avg_response_ms) : '—',
            },
          ]}
        />
      </Section>

      <Section title={t('users.section.details')}>
        <UsageDetailList data={data} withLimit={false} />
      </Section>

      <Section title={t('users.section.tools')}>
        <RankedRows
          empty={t('settings.usage.empty')}
          rows={data.tools.slice(0, 8).map((r) => ({ key: r.tool, label: r.tool, value: r.count }))}
        />
      </Section>
    </Page>
  );
}
