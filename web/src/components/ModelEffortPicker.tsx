import { answersChats } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAppSettings, fetchModels } from '@/api/client';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { cn } from '@/lib/utils';
import { Menu, MenuItem, MenuLabel, MenuPopup, MenuSeparator, MenuSwitch, MenuTrigger, roomyMenuClass } from './ui/menu';
import { ModelIcon, iconOf } from './ModelIcon';
import { activeEffort, effortName, useReasoningEfforts } from './EffortPicker';

function Tick({ on }: { on: boolean }) {
  return <CheckIcon aria-hidden className={cn('ms-auto size-3.5 shrink-0 text-primary', on ? 'opacity-100' : 'opacity-0')} />;
}

/** Model + reasoning in one control, Claude-style: the trigger reads
 *  "<model> <effort>" and its menu has two headed parts in the same chrome as
 *  the composer's "+" menu: the models (name, and the endpoint it runs on at
 *  the row's end), then how much the model thinks. The effort levels are the
 *  ones this model has (measured, or pinned by the admin), laid out in the menu
 *  itself, one click each, rather than behind a submenu.
 *
 *  Models without the effort knob (see `useReasoningEfforts`) get a plain
 *  Reasoning switch instead, and their trigger shows "Reasoning"/"No
 *  Reasoning" in the effort slot.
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
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={t('modelPicker.switchModel')}
          // Full text colour for the model, so it stands clearly above the muted
          // effort beside it in both themes.
          className="group/model flex h-6 min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus:outline-none focus-visible:outline-none data-[state=open]:bg-accent"
        >
          <ModelIcon icon={currentIcon} className="size-3.5" />
          <span className="min-w-0 max-w-32 truncate text-left md:max-w-56">{modelLabel}</span>
          {/* The effort reads as a qualifier of the model, not a second control. */}
          <span className={cn('shrink-0 font-normal', reasoning ? 'text-muted-foreground' : 'text-muted-foreground/70')}>
            {effortLabel}
          </span>
          <ChevronDownIcon className="-ms-0.5 size-3 shrink-0 text-muted-foreground/70 transition-transform group-data-[state=open]/model:rotate-180" />
        </button>
      </MenuTrigger>

      <MenuPopup align="end" side="top" className={cn(roomyMenuClass, 'w-64 max-w-[calc(100vw-1.5rem)]')}>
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
              <span className={cn('min-w-0 truncate', selected && 'font-medium text-strong')}>{displayName(o.model)}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{o.endpointName}</span>
              <Tick on={selected} />
            </MenuItem>
          );
        })}

        <MenuSeparator />

        {hasEffort ? (
          <>
            <MenuLabel title={t('composer.effort.help')}>{t('composer.effort.label')}</MenuLabel>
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
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                    {t(i === 0 ? 'composer.effort.faster' : 'composer.effort.smarter')}
                  </span>
                )}
                <Tick on={reasoning && effort === level} />
              </MenuItem>
            ))}
            <MenuItem
              role="menuitemradio"
              aria-checked={!reasoning}
              title={t('composer.reasoning.offDesc')}
              onSelect={() => { if (reasoning) toggle('reasoning'); }}
            >
              <span className="min-w-0 flex-1 truncate">{t('composer.reasoning.off')}</span>
              <Tick on={!reasoning} />
            </MenuItem>
          </>
        ) : (
          // No effort knob on this model: one row for the only decision there is.
          <MenuItem
            role="menuitemcheckbox"
            aria-checked={reasoning}
            title={reasoning ? t('composer.reasoning.onDesc') : t('composer.reasoning.offDesc')}
            onSelect={(e) => {
              e.preventDefault();
              toggle('reasoning');
            }}
          >
            <span className="min-w-0 flex-1 truncate">{t('composer.reasoning.on')}</span>
            <MenuSwitch on={reasoning} />
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}
