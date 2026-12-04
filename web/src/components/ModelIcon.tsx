import { BotIcon } from 'lucide-react';
import type { CSSProperties } from 'react';
import type { ModelIconInfo } from '@/api/types';
import { cn } from '@/lib/utils';

/** A model's brand icon as the backend picked it (src/model_icons.py).
 *
 *  - `mask`: a one-colour LobeHub mark, drawn as a CSS mask over the text
 *    colour, so it follows the theme and the muted/selected states exactly like
 *    the Qwen mark did before.
 *  - `image`: a picture (the publisher's Hugging Face avatar, or an upload),
 *    shown small and round.
 *  - `none`: the admin chose no icon; an empty slot keeps rows aligned.
 *  - unknown/null: a neutral bot icon while the backend is still looking. */
export function ModelIcon({ icon, className }: { icon?: ModelIconInfo | null; className?: string }) {
  if (icon?.kind === 'mask') {
    const style: CSSProperties = {
      maskImage: `url("${icon.url}")`,
      WebkitMaskImage: `url("${icon.url}")`,
      maskSize: 'contain',
      WebkitMaskSize: 'contain',
      maskRepeat: 'no-repeat',
      WebkitMaskRepeat: 'no-repeat',
      maskPosition: 'center',
      WebkitMaskPosition: 'center',
    };
    return <span aria-hidden="true" className={cn('inline-block shrink-0 bg-current', className)} style={style} />;
  }
  if (icon?.kind === 'image') {
    return (
      <img
        src={icon.url}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn('shrink-0 rounded-full object-cover', className)}
      />
    );
  }
  if (icon?.kind === 'none') return <span aria-hidden="true" className={cn('inline-block shrink-0', className)} />;
  return <BotIcon aria-hidden="true" className={cn('shrink-0', className)} />;
}

/** The icon for one model of an endpoint list entry. */
export function iconOf(
  endpoints: { id: string; model_icons?: Record<string, ModelIconInfo | null> }[] | undefined,
  endpointId: string | undefined,
  model: string | undefined,
): ModelIconInfo | null {
  if (!endpointId || !model) return null;
  return endpoints?.find((e) => e.id === endpointId)?.model_icons?.[model] ?? null;
}
