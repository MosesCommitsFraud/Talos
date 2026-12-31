import { TalosLogo } from './TalosLogo';

/** A tab of the side card with nothing to show: the mark, barely there, and one
 *  line that says when there will be something. */
export function PaneEmpty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-72 flex-col items-center justify-center gap-6 px-6 pb-16 text-center">
      <TalosLogo mono className="h-auto w-14 opacity-10" />
      <p className="max-w-56 text-sm text-balance text-faint">{children}</p>
    </div>
  );
}
