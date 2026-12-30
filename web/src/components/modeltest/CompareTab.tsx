import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { compareRuns, fetchRuns, type Figures } from '@/api/modeltest';
import { cn } from '@/lib/utils';
import { OnOff } from '../ui/misc';

const ROWS: { key: keyof Figures; digits: number; pct?: boolean }[] = [
  { key: 'success', digits: 0, pct: true },
  { key: 'score', digits: 2 },
  { key: 'time_median_s', digits: 0 },
  { key: 'tps_median', digits: 0 },
  { key: 'hallucinations', digits: 0 },
  { key: 'violations', digits: 0 },
  { key: 'graded', digits: 0 },
];

/** Several test runs side by side: figures per category and the score per question. */
export function CompareTab() {
  const { t } = useTranslation();
  const { data: list } = useQuery({ queryKey: ['modeltest-runs'], queryFn: fetchRuns });
  const finished = (list?.runs ?? []).filter((r) => r.progress.graded > 0 || r.status === 'done');
  const [picked, setPicked] = useState<string[] | null>(null);
  const ids = picked ?? finished.slice(0, 3).map((r) => r.id);
  const { data } = useQuery({
    queryKey: ['modeltest-compare', ids.join(',')],
    queryFn: () => compareRuns(ids),
    enabled: ids.length > 0,
  });
  const runs = data?.runs ?? [];
  const categories = useMemo(
    () => [...new Set(runs.flatMap((r) => Object.keys(r.stats.by_category)))].sort(),
    [runs],
  );
  const questions = useMemo(
    () => [...new Set(runs.flatMap((r) => Object.keys(r.score_per_question)))].sort(),
    [runs],
  );
  const fmt = (v: number | null | undefined, digits: number, pct?: boolean) =>
    v === null || v === undefined ? '–' : pct ? `${Math.round(v * 100)} %` : v.toLocaleString(undefined, { maximumFractionDigits: digits });

  return (
    <div className="space-y-6">
      <div>
        <p className="mb-2 text-sm text-muted-foreground">{t('modelTest.compare.hint')}</p>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {finished.map((r) => (
            <label key={r.id} className="flex items-center gap-2 text-sm">
              <OnOff
                checked={ids.includes(r.id)}
                onCheckedChange={(v) => setPicked(v ? [...ids, r.id] : ids.filter((x) => x !== r.id))}
              />
              <span className="font-medium">{r.label}</span>
              <span className="text-muted-foreground">{r.model}</span>
            </label>
          ))}
        </div>
        {finished.length === 0 && <p className="text-sm text-muted-foreground">{t('modelTest.compare.none')}</p>}
      </div>

      {runs.length > 0 && (
        <div className="overflow-x-auto rounded-lg bg-card shadow-hairline-muted">
          <table className="w-full text-sm">
            <thead className="bg-foreground/[0.03] text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t('modelTest.compare.category')}</th>
                <th className="px-3 py-2" />
                {runs.map((r) => (
                  <th key={r.id} className="px-3 py-2 text-right">
                    <div className="font-medium text-foreground">{r.label}</div>
                    <div className="truncate font-normal">{r.model}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {[...categories, '__total'].map((cat) =>
                ROWS.map((row, i) => (
                  <tr key={`${cat}-${row.key}`} className={cn(i === 0 && 'border-t-2')}>
                    <td className="px-3 py-1.5 font-medium">{i === 0 ? (cat === '__total' ? t('modelTest.compare.total') : cat) : ''}</td>
                    <td className="px-3 py-1.5 text-muted-foreground">{t(`modelTest.compare.${row.key}`)}</td>
                    {runs.map((r) => {
                      const fig = cat === '__total' ? r.stats.total : r.stats.by_category[cat];
                      return (
                        <td key={r.id} className="px-3 py-1.5 text-right tabular-nums">
                          {fmt(fig?.[row.key] as number | null, row.digits, row.pct)}
                        </td>
                      );
                    })}
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}

      {questions.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-strong">{t('modelTest.compare.perQuestion')}</h3>
          <div className="overflow-x-auto rounded-lg bg-card shadow-hairline-muted">
            <table className="w-full text-sm">
              <thead className="bg-foreground/[0.03] text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">{t('modelTest.cols.question')}</th>
                  {runs.map((r) => (
                    <th key={r.id} className="px-3 py-2 text-right">
                      {r.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y">
                {questions.map((q) => {
                  const scores = runs.map((r) => r.score_per_question[q]);
                  const best = Math.max(...scores.filter((s): s is number => typeof s === 'number'));
                  return (
                    <tr key={q}>
                      <td className="px-3 py-1.5 font-mono text-xs">{q}</td>
                      {scores.map((s, i) => (
                        <td
                          key={runs[i].id}
                          className={cn(
                            'px-3 py-1.5 text-right tabular-nums',
                            typeof s === 'number' && s <= 2 && 'text-destructive-foreground',
                            typeof s === 'number' && s === best && runs.length > 1 && 'font-semibold',
                          )}
                        >
                          {fmt(s, 1)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
