import { useQuery } from '@tanstack/react-query';
import { PauseIcon, PlayIcon, RotateCwIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchContainers, fetchLogs, type LogLine } from '@/api/monitoring';
import { cn } from '@/lib/utils';
import { Button } from '../ui/button';
import { Input, Switch } from '../ui/misc';
import { Select } from '../ui/select';
import { Empty } from '../users/parts';

const MAX_LINES = 3000;

type Level = 'error' | 'warn' | 'info' | 'debug' | '';

function levelOf(text: string): Level {
  // vLLM: "ERROR 12-04 10:00:00 [...]", "(APIServer pid=1) WARNING ..."; uvicorn: "INFO:".
  const head = text.slice(0, 80);
  if (/\b(ERROR|CRITICAL|FATAL|Traceback)\b/.test(head) || /\b(Error|Exception):/.test(text)) return 'error';
  if (/\bWARN(ING)?\b/.test(head)) return 'warn';
  if (/\bDEBUG\b/.test(head)) return 'debug';
  if (/\bINFO\b/.test(head)) return 'info';
  return '';
}

function tsToUnix(ts: string): number | undefined {
  if (!ts) return undefined;
  // Keep the sub-second part: Date only parses milliseconds.
  const m = ts.match(/\.(\d+)/);
  const base = Date.parse(ts.replace(/\.\d+/, ''));
  if (Number.isNaN(base)) return undefined;
  return base / 1000 + (m ? Number(`0.${m[1]}`) : 0);
}

/** Live tail of one container's log, read through the Docker socket proxy. */
export function LogsTab({ enabled }: { enabled: boolean }) {
  const { t, i18n } = useTranslation();
  const containers = useQuery({
    queryKey: ['monitoring-containers'],
    queryFn: fetchContainers,
    enabled,
    refetchInterval: 30_000,
  });
  const list = useMemo(() => containers.data?.containers ?? [], [containers.data]);
  const [name, setName] = useState('');
  const [follow, setFollow] = useState(true);
  const [filter, setFilter] = useState('');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // First model server is the natural starting point.
  useEffect(() => {
    if (!name && list.length) setName((list.find((c) => c.model_server && c.state === 'running') ?? list[0]).name);
  }, [list, name]);

  useEffect(() => {
    if (!enabled || !name) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let held: LogLine[] = [];
    setLines([]);
    setError(null);
    const tick = async (first: boolean) => {
      try {
        const lastTs = held.length ? tsToUnix(held[held.length - 1].ts) : undefined;
        const res = await fetchLogs(name, first ? 500 : 1000, first ? undefined : lastTs);
        if (stopped) return;
        // `since` is inclusive, so the newest held line comes back once more.
        const known = new Set(held.slice(-50).map((l) => l.ts + l.text));
        const fresh = first ? res.lines : res.lines.filter((l) => !known.has(l.ts + l.text));
        if (fresh.length) {
          held = held.concat(fresh).slice(-MAX_LINES);
          setLines(held);
        }
        setError(null);
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : String(e));
      }
      if (!stopped && follow) timer = setTimeout(() => void tick(false), document.hidden ? 10_000 : 2_000);
    };
    void tick(true);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [enabled, name, follow, epoch]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return lines
      .map((l) => ({ ...l, level: levelOf(l.text) }))
      .filter((l) => (!problemsOnly || l.level === 'error' || l.level === 'warn') && (!needle || l.text.toLowerCase().includes(needle)));
  }, [lines, filter, problemsOnly]);

  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  if (!enabled) {
    return (
      <div className="rounded-lg border border-dashed px-4 py-6 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">{t('monitoring.logs.disabled')}</p>
        <p className="mt-1">{t('monitoring.logs.disabledHint')}</p>
        <pre className="mt-3 overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">
          {'echo "DOCKER_GID=$(stat -c %g /var/run/docker.sock)" >> .env\n' +
            'docker compose -f docker-compose.yml … -f docker-compose.monitoring.yml up -d'}
        </pre>
      </div>
    );
  }

  const time = (ts: string) => {
    const u = tsToUnix(ts);
    return u ? new Date(u * 1000).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={name}
          onChange={setName}
          className="min-w-56"
          options={list.map((c) => ({
            value: c.name,
            label: `${c.name}${c.state !== 'running' ? ` (${c.state})` : ''}${c.project ? ` · ${c.project}` : ''}`,
          }))}
        />
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t('monitoring.logs.filter')}
          className="w-56"
        />
        <label className="flex items-center gap-2 text-xs">
          <Switch checked={problemsOnly} onCheckedChange={setProblemsOnly} />
          {t('monitoring.logs.problemsOnly')}
        </label>
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setFollow((v) => !v)}>
            {follow ? <PauseIcon /> : <PlayIcon />}
            {follow ? t('monitoring.logs.pause') : t('monitoring.logs.follow')}
          </Button>
          <Button size="sm" variant="ghost-muted" onClick={() => setEpoch((v) => v + 1)} title={t('monitoring.logs.reload')}>
            <RotateCwIcon />
          </Button>
        </div>
      </div>
      {(error || containers.data?.error) && (
        <p className="text-xs text-destructive-foreground">{error ?? containers.data?.error}</p>
      )}
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="h-[min(70vh,720px)] overflow-auto rounded-lg border border-border bg-muted/30 py-1 font-mono text-[11.5px] leading-[1.45]"
      >
        {shown.length === 0 ? (
          <div className="p-3">
            <Empty>{lines.length ? t('monitoring.logs.noMatch') : t('monitoring.logs.empty')}</Empty>
          </div>
        ) : (
          shown.map((l, i) => (
            <div
              key={`${l.ts}-${i}`}
              className={cn(
                'flex gap-3 px-3 whitespace-pre-wrap break-all hover:bg-accent/40',
                l.level === 'error' && 'bg-destructive/8 text-destructive-foreground',
                l.level === 'warn' && 'text-warning',
                l.level === 'debug' && 'text-muted-foreground',
              )}
            >
              <span className="shrink-0 text-muted-foreground tabular-nums select-none">{time(l.ts)}</span>
              <span className="min-w-0">{l.text}</span>
            </div>
          ))
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">
        {t('monitoring.logs.count', { shown: shown.length, total: lines.length, max: MAX_LINES })}
      </p>
    </div>
  );
}
