import { answersChats } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAppSettings, fetchModels } from '@/api/client';
import { useChat } from '@/state/chat';
import { cn } from '@/lib/utils';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './ui/menu';
import { ModelIcon, iconOf } from './ModelIcon';

/** t3code-style model picker trigger: provider logo + model name + chevron,
 *  quiet ghost styling. Stays mounted even when hidden so the default-model
 *  effect keeps running. */
export function ModelPicker({ visible = true }: { visible?: boolean }) {
  const { t } = useTranslation();
  const { data: endpoints } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const pendingModel = useChat((s) => s.pendingModel);
  const setPendingModel = useChat((s) => s.setPendingModel);
  const { data: appSettings } = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings });
  const modelNames = (appSettings?.model_display_names ?? {}) as Record<string, string>;
  const displayName = (model: string) => modelNames[model]?.trim() || model;

  const options = (endpoints ?? [])
    .filter((e) => e.is_enabled && answersChats(e))
    .flatMap((e) => e.models.map((model) => ({ endpointId: e.id, endpointName: e.name, model })));

  // Default to the first available model. A pick the endpoint no longer
  // serves (its container was switched to another model) moves to that
  // endpoint's model, else to the first one.
  const stale =
    !!pendingModel &&
    options.length > 0 &&
    !options.some((o) => o.endpointId === pendingModel.endpointId && o.model === pendingModel.model);
  useEffect(() => {
    if ((!pendingModel || stale) && options.length > 0) {
      const next = (pendingModel && options.find((o) => o.endpointId === pendingModel.endpointId)) || options[0];
      setPendingModel({ endpointId: next.endpointId, model: next.model });
    }
  }, [options.length, pendingModel, stale, setPendingModel]);

  const label = pendingModel ? displayName(pendingModel.model) : t('modelPicker.selectModel');

  if (!visible) return null;

  // With a single model there is nothing to switch — show a static label
  // (no chevron, no menu, default cursor) that still hovers like its neighbors.
  if (options.length === 1) {
    return (
      <span className="flex h-6 max-w-32 shrink-0 cursor-default items-center pt-[2px] gap-1.5 whitespace-nowrap rounded-[4.5px] border border-transparent px-1 text-xs font-medium text-foreground/80 transition-colors dark:text-foreground/65 hover:bg-accent hover:text-foreground/90 sm:h-5 sm:px-1.5 md:max-w-56">
        <ModelIcon icon={iconOf(endpoints, pendingModel?.endpointId, pendingModel?.model)} className="size-3.5" />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      </span>
    );
  }

  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={t('modelPicker.switchModel')}
          className="flex h-6 max-w-32 shrink-0 items-center pt-[2px] justify-between gap-1.5 whitespace-nowrap rounded-[4.5px] border border-transparent px-1 text-xs font-medium text-foreground/80 transition-colors dark:text-foreground/65 hover:bg-accent hover:text-foreground/90 sm:h-5 sm:px-1.5 md:max-w-56"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <ModelIcon icon={iconOf(endpoints, pendingModel?.endpointId, pendingModel?.model)} className="size-3.5" />
            <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          </span>
          <ChevronDownIcon className="size-3 shrink-0 -translate-y-px opacity-60" aria-hidden="true" />
        </button>
      </MenuTrigger>
      {/* Compact rows matching the knowledge-mode dropdown: same row height
          and one uniform text size (endpoint inline, muted, not smaller). */}
      <MenuPopup align="start">
        {options.length === 0 && (
          <div className="px-2 py-1 text-xs text-muted-foreground">{t('modelPicker.noEndpoints')}</div>
        )}
        {options.map((o) => {
          const selected =
            pendingModel?.endpointId === o.endpointId && pendingModel.model === o.model;
          return (
            <MenuItem
              key={`${o.endpointId}:${o.model}`}
              onSelect={() => setPendingModel({ endpointId: o.endpointId, model: o.model })}
            >
              <ModelIcon icon={iconOf(endpoints, o.endpointId, o.model)} className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">
                {displayName(o.model)}
                <span className="text-muted-foreground"> · {o.endpointName}</span>
              </span>
              <CheckIcon className={cn('size-3.5 shrink-0 text-primary', selected ? 'opacity-100' : 'opacity-0')} />
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}
