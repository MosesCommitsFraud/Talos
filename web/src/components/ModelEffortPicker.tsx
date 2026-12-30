import { answersChats } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { ChevronDownIcon } from '@/lib/icons';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAppSettings, fetchModels } from '@/api/client';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { cn } from '@/lib/utils';
import { Menu, MenuItem, MenuLabel, MenuPopup, MenuCheck, MenuTrigger } from './ui/menu';
import { ModelIcon, iconOf } from './ModelIcon';
import { activeEffort, effortName, useReasoningEfforts } from './EffortPicker';

/** Ghost button of the composer's bottom row that opens a menu upwards. */
const TRIGGER =
  'group/model flex h-7 min-w-0 cursor-default items-center gap-1 rounded-md ps-2.5 pe-1.5 text-sm whitespace-nowrap text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-pressed data-[state=open]:text-foreground pointer-coarse:h-9';

/** The model that answers and, beside it, how much it thinks: two quiet
 *  buttons in the composer's bottom row, each with a menu of its own. The
 *  levels are the ones this model has (measured, or pinned by the admin).
 *
 *  Models without the effort knob (see `useReasoningEfforts`) are only asked
 *  whether to think at all.
 *
 *  Stays mounted while hidden so the default-model effect keeps running. */
export function ModelEffortPicker({
  visible = true,
}: {
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const { data: endpoints } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  const pendingModel = useChat((s) => s.pendingModel);
  const setPendingModel = useChat((s) => s.setPendingModel);
  const { data: appSettings } = useQuery({ queryKey: ['app-settings'], queryFn: fetchAppSettings });
  const modelNames = (appSettings?.model_display_names ?? {}) as Record<string, string>;
  const displayName = (model: string) => modelNames[model]?.trim() || model;

  const reasoning = usePrefs((s) => s.reasoning);
  const toggle = usePrefs((s) => s.toggle);
  const saved = usePrefs((s) => s.reasoningEffort);
  const setEffort = usePrefs((s) => s.setReasoningEffort);

  const efforts = useReasoningEfforts();
  const levels = efforts.levels;
  const hasEffort = levels.length > 1;
  // A level this model lacks (saved for another model) shows as the default.
  const effort = activeEffort(saved, efforts);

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

  if (!visible) return null;

  const modelLabel = pendingModel ? displayName(pendingModel.model) : t('modelPicker.selectModel');
  const effortLabel = !reasoning
    ? t('composer.reasoning.off')
    : hasEffort
      ? effortName(t, effort)
      : t('composer.reasoning.on');
  const currentIcon = iconOf(endpoints, pendingModel?.endpointId, pendingModel?.model);

  return (
    <>
    <Menu>
      <MenuTrigger asChild>
        <button type="button" aria-label={`${t('modelPicker.switchModel')}: ${modelLabel}`} title={modelLabel} className={cn(TRIGGER, 'shrink')}>
          <ModelIcon icon={currentIcon} className="me-0.5 size-4 shrink-0 @max-xs/composer:hidden" />
          <span className="min-w-0 max-w-56 truncate text-start">{modelLabel}</span>
          <ChevronDownIcon className="size-4 shrink-0 text-icon-muted" />
        </button>
      </MenuTrigger>
      <MenuPopup align="start" side="top" className="w-64 max-w-[calc(100vw-1.5rem)]">
        <MenuLabel>{t('modelPicker.model')}</MenuLabel>
        {options.length === 0 && (
          <div className="px-2 pb-1.5 text-xs text-muted-foreground">{t('modelPicker.noEndpoints')}</div>
        )}
        {options.map((o) => {
          const selected = pendingModel?.endpointId === o.endpointId && pendingModel.model === o.model;
          return (
            <MenuItem
              key={`${o.endpointId}:${o.model}`}
              role="menuitemradio"
              aria-checked={selected}
              onSelect={() => setPendingModel({ endpointId: o.endpointId, model: o.model })}
            >
              <ModelIcon
                icon={iconOf(endpoints, o.endpointId, o.model)}
                className={cn('size-4', selected ? 'text-foreground' : 'text-muted-foreground')}
              />
              <span className={cn('min-w-0 truncate', selected && 'font-medium')}>{displayName(o.model)}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-faint">{o.endpointName}</span>
              <MenuCheck on={selected} />
            </MenuItem>
          );
        })}

      </MenuPopup>
    </Menu>

    <Menu>
      <MenuTrigger asChild>
        <button type="button" aria-label={`${t('composer.effort.label')}: ${effortLabel}`} className={cn(TRIGGER, 'shrink-0')}>
          <span className="max-w-32 truncate">{effortLabel}</span>
          <ChevronDownIcon className="size-4 shrink-0 text-icon-muted @max-xs/composer:hidden" />
        </button>
      </MenuTrigger>
      <MenuPopup align="start" side="top" className="w-56 max-w-[calc(100vw-1.5rem)]">
        <MenuLabel title={t('composer.effort.help')}>{t('composer.effort.label')}</MenuLabel>
        {hasEffort ? (
          <>
            {levels.map((level, i) => (
              <MenuItem
                key={level}
                role="menuitemradio"
                aria-checked={reasoning && effort === level}
                onSelect={() => {
                  // Picking a level is also asking for thinking — a level with
                  // reasoning off would silently do nothing.
                  if (!reasoning) toggle('reasoning');
                  setEffort(level);
                }}
              >
                <span className="min-w-0 truncate">{effortName(t, level)}</span>
                {/* The two ends say which way the scale runs. */}
                {(i === 0 || i === levels.length - 1) && (
                  <span className="min-w-0 flex-1 truncate text-xs text-faint">
                    {t(i === 0 ? 'composer.effort.faster' : 'composer.effort.smarter')}
                  </span>
                )}
                <MenuCheck on={reasoning && effort === level} />
              </MenuItem>
            ))}
            <MenuItem
              role="menuitemradio"
              aria-checked={!reasoning}
              title={t('composer.reasoning.offDesc')}
              onSelect={() => { if (reasoning) toggle('reasoning'); }}
            >
              <span className="min-w-0 flex-1 truncate">{t('composer.reasoning.off')}</span>
              <MenuCheck on={!reasoning} />
            </MenuItem>
          </>
        ) : (
          // No effort knob on this model: thinking is on or off.
          [true, false].map((on) => (
            <MenuItem
              key={String(on)}
              role="menuitemradio"
              aria-checked={reasoning === on}
              title={t(on ? 'composer.reasoning.onDesc' : 'composer.reasoning.offDesc')}
              onSelect={() => { if (reasoning !== on) toggle('reasoning'); }}
            >
              <span className="min-w-0 flex-1 truncate">{t(on ? 'composer.reasoning.on' : 'composer.reasoning.off')}</span>
              <MenuCheck on={reasoning === on} />
            </MenuItem>
          ))
        )}
      </MenuPopup>
    </Menu>
    </>
  );
}
