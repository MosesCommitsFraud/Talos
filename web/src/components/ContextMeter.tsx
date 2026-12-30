import { useTranslation } from 'react-i18next';
import { formatPercent, formatTokens, useContextUsage } from '@/lib/contextUsage';
import { cn } from '@/lib/utils';
import { useUi } from '@/state/ui';
import { Tooltip } from './ui/misc';

const RADIUS = 5.75;
const AROUND = 2 * Math.PI * RADIUS;

/** The ring stays neutral and only turns yellow, then red, when the window is
 *  close to being compacted: a coloured ring should mean something. */
export const usageColor = (percent: number) =>
  percent > 90 ? 'var(--destructive)' : percent > 75 ? 'var(--warning)' : 'var(--icon)';

export function ContextRing({ percent, className }: { percent: number; className?: string }) {
  return (
    <svg viewBox="0 0 14 14" aria-hidden className={cn('size-4 -rotate-90', className)}>
      <circle cx="7" cy="7" r={RADIUS} fill="none" strokeWidth="1.5" stroke="var(--layer-4)" />
      <circle
        cx="7" cy="7" r={RADIUS} fill="none" strokeWidth="1.5"
        stroke={usageColor(percent)}
        strokeDasharray={AROUND}
        strokeDashoffset={AROUND * (1 - percent / 100)}
        className="transition-[stroke-dashoffset] duration-350 ease-out motion-reduce:transition-none"
      />
    </svg>
  );
}

/** How full the model's context window is, in the chat's head: a ring and the
 *  tokens in it. A click opens the Context tab beside the chat. */
export function ContextMeter() {
  const { t } = useTranslation();
  const { percent, used } = useContextUsage();
  const open = useUi((s) => s.dock === 'context');
  const setDock = useUi((s) => s.setDock);
  const label = t('contextMeter.used', { percent: formatPercent(percent) });
  return (
    <Tooltip label={label}>
      <button
        type="button"
        onClick={() => setDock(open ? null : 'context')}
        aria-label={label}
        aria-pressed={open}
        className={cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-sm text-faint tabular-nums outline-none hover:bg-hover hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:h-9',
          open && 'bg-pressed text-foreground hover:bg-pressed',
        )}
      >
        <ContextRing percent={percent} />
        {used != null && <span className="@max-md/chat:hidden">{formatTokens(used)}</span>}
      </button>
    </Tooltip>
  );
}
