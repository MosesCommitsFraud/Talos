import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

/** The model is at work: a 5 by 5 raster of dots with a light sweeping round it. It takes the text colour. The sweep is a single turning layer
 *  behind the raster, so any number of them cost next to nothing (see
 *  `.spinner` in index.css). */
export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <span
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('spinner size-4 shrink-0 text-icon-muted', className)}
    />
  );
}

/** Something is being fetched or done: a third of a ring going round. Inside a
 *  button it takes the place of the button's icon and its colour. */
export function Loader({ className, label }: { className?: string; label?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('loader size-4 shrink-0', className)}
    >
      <circle cx="8" cy="8" r="6" opacity=".2" />
      <circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray="33 67" strokeLinecap="round" transform="rotate(-90 8 8)" />
    </svg>
  );
}

/** A page, a pane or a list whose content is on its way. */
export function Loading({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <div className={cn('flex min-h-16 items-center justify-center py-4 text-icon-muted', className)}>
      <Loader label={t('common.loading')} />
    </div>
  );
}
