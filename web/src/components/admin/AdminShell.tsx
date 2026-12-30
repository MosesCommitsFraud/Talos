import { ArrowLeftIcon } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { FitTabs } from '../ui/fit-tabs';
import { Segmented } from '../ui/segmented';

/** Tabs under a page title, for the parts of one page: the app's segmented
 *  control, or a menu with the same entries where they do not all fit. */
export function AdminTabs<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: React.ReactNode }>;
  label: string;
}) {
  return (
    <FitTabs<T> label={label} value={value} onChange={onChange} options={options}>
      <Segmented<T> label={label} value={value} onChange={onChange} options={options} />
    </FitTabs>
  );
}

/** Where a page's content starts beside the navigation (settings/SettingsNav),
 *  and how wide it gets: both together make a centred block of 1360 px. */
export const PAGE_COLUMN = 'w-full max-w-[1100px] ps-7 pe-6 max-[860px]:px-4';

/** The frame of every settings page: name, one line on what it is for, actions
 *  on the right, optional tabs, then the content as the page's only scroller. */
export function AdminPage({
  title,
  description,
  actions,
  tabs,
  onBack,
  backLabel,
  children,
}: {
  title: string;
  /** A level up inside the page (e.g. from one knowledge base to the list):
   *  an arrow left of the title. */
  onBack?: () => void;
  backLabel?: string;
  description?: string;
  actions?: React.ReactNode;
  tabs?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <main className="@container/page flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className={cn(PAGE_COLUMN, 'shrink-0 pt-12 pb-4 max-[860px]:pt-5')}>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <h1 className="flex min-w-0 items-center gap-1.5 text-lg leading-5 font-[640] text-strong">
              {onBack && (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label={backLabel}
                  title={backLabel}
                  className="-my-1 -ml-1.5 flex size-7 shrink-0 cursor-default items-center justify-center rounded-md text-icon-muted outline-none hover:bg-hover hover:text-icon focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <ArrowLeftIcon className="size-4" />
                </button>
              )}
              <span className="truncate">{title}</span>
            </h1>
            {description && <p className="mt-1 text-sm leading-5 text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
        {tabs && <div className="pt-4">{tabs}</div>}
      </header>
      <div className="scroll-fade scroll-view min-h-0 flex-1 overscroll-contain [--fade:24px] [scrollbar-gutter:stable]">
        <div className={cn(PAGE_COLUMN, '@container/settings pt-2 pb-20')}>{children}</div>
      </div>
    </main>
  );
}
