import { useQuery } from '@tanstack/react-query';
import { RefreshCwIcon, UploadIcon } from '@/lib/icons';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fetchModelIconKeys,
  measureModelCapabilities,
  uploadModelIcon,
} from '@/api/client';
import type { MeasuredModelCapabilities, ModelIconInfo, PinnedModelCapabilities } from '@/api/types';
import { Button } from '../ui/button';
import { Input } from '../ui/misc';
import { Select } from '../ui/select';
import { ModelIcon } from '../ModelIcon';
import { effortName } from '../EffortPicker';
import { Loader } from '../ui/spinner';

export type CapabilityMap = Record<string, PinnedModelCapabilities>;

const LEVEL_SPLIT = /[\s,;]+/;
const LEVEL_OK = /^[a-z0-9_-]{1,24}$/;

/** Pinned icon value → how to preview it. */
function pinnedIconPreview(icon: string | undefined): ModelIconInfo | null {
  if (!icon) return null;
  if (icon === 'none') return { kind: 'none' };
  if (icon.startsWith('upload:')) return { kind: 'image', url: `/api/model-icons/upload/${icon.slice(7)}` };
  return { kind: 'mask', key: icon, url: `/api/model-icons/brand/${encodeURIComponent(icon)}` };
}

/** "Model capabilities" in the endpoint editor: per model, whether it takes
 *  images, which reasoning-effort levels it has, and its icon. "Auto" uses what
 *  Talos measured against the endpoint (src/model_capabilities.py) and the icon
 *  it found (src/model_icons.py); anything set here wins over that. Usable while
 *  the endpoint is offline — then there is simply no measurement to show. */
export function ModelCapabilitiesSection({
  endpointId,
  models,
  value,
  onChange,
  measured: initialMeasured,
}: {
  endpointId: string;
  models: string[];
  value: CapabilityMap;
  onChange: (next: CapabilityMap) => void;
  measured?: Record<string, MeasuredModelCapabilities>;
}) {
  const { t } = useTranslation();
  const [measured, setMeasured] = useState<Record<string, MeasuredModelCapabilities>>(initialMeasured ?? {});
  const { data: iconKeys } = useQuery({ queryKey: ['model-icon-keys'], queryFn: fetchModelIconKeys, staleTime: 5 * 60_000 });

  if (models.length === 0) {
    return <p className="px-1 text-xs text-muted-foreground">{t('settings.models.caps.noModels')}</p>;
  }

  const update = (model: string, patch: Partial<PinnedModelCapabilities> | null) => {
    const next: CapabilityMap = { ...value };
    const merged: PinnedModelCapabilities = { ...(next[model] ?? {}), ...(patch ?? {}) };
    // Drop keys set back to auto so the stored map stays minimal.
    for (const k of Object.keys(merged) as (keyof PinnedModelCapabilities)[]) {
      if (merged[k] === undefined) delete merged[k];
    }
    if (Object.keys(merged).length) next[model] = merged;
    else delete next[model];
    onChange(next);
  };

  return (
    <div className="space-y-2">
      <datalist id={`model-icon-keys-${endpointId}`}>
        {(iconKeys?.keys ?? []).map((k) => <option key={k} value={k} />)}
      </datalist>
      {models.map((model) => (
        <ModelRow
          key={model}
          endpointId={endpointId}
          model={model}
          pinned={value[model] ?? {}}
          measured={measured[model]}
          onMeasured={(m) => setMeasured((cur) => ({ ...cur, [model]: m }))}
          onChange={(patch) => update(model, patch)}
          iconListId={`model-icon-keys-${endpointId}`}
          t={t}
        />
      ))}
    </div>
  );
}

function ModelRow({
  endpointId,
  model,
  pinned,
  measured,
  onMeasured,
  onChange,
  iconListId,
  t,
}: {
  endpointId: string;
  model: string;
  pinned: PinnedModelCapabilities;
  measured?: MeasuredModelCapabilities;
  onMeasured: (m: MeasuredModelCapabilities) => void;
  onChange: (patch: Partial<PinnedModelCapabilities>) => void;
  iconListId: string;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  const [measuring, setMeasuring] = useState(false);
  const [err, setErr] = useState('');
  const [levelsText, setLevelsText] = useState((pinned.efforts ?? []).join(', '));
  const fileRef = useRef<HTMLInputElement>(null);
  const inputId = useId();

  const yesNo = (v: boolean | null | undefined) =>
    v === true ? t('settings.models.caps.yes') : v === false ? t('settings.models.caps.no') : t('settings.models.caps.unknown');

  const measuredEfforts = measured?.efforts ?? [];
  const measuredEffortText = measured
    ? measuredEfforts.length
      ? measuredEfforts.map((l) => effortName(t, l)).join(' · ') +
        (measured.effort_default ? ` (${t('settings.models.caps.defaultShort')}: ${effortName(t, measured.effort_default)})` : '')
      : t('settings.models.caps.noEffort')
    : t('settings.models.caps.notMeasured');

  const visionValue = pinned.vision === true ? 'yes' : pinned.vision === false ? 'no' : 'auto';
  const effortMode = Array.isArray(pinned.efforts) ? 'manual' : 'auto';
  const manualLevels = pinned.efforts ?? [];

  const setLevels = (text: string) => {
    setLevelsText(text);
    const levels = text
      .toLowerCase()
      .split(LEVEL_SPLIT)
      .filter((l, i, all) => LEVEL_OK.test(l) && all.indexOf(l) === i);
    onChange({
      efforts: levels,
      effort_default: pinned.effort_default && levels.includes(pinned.effort_default) ? pinned.effort_default : undefined,
    });
  };

  const measure = async () => {
    setErr('');
    setMeasuring(true);
    try {
      const res = await measureModelCapabilities(endpointId, model);
      onMeasured(res.measured);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setMeasuring(false);
    }
  };

  const upload = async (file: File | undefined) => {
    if (!file) return;
    setErr('');
    try {
      const res = await uploadModelIcon(file);
      setIconMode('upload');
      onChange({ icon: res.icon });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  // Local, so "from the list" stays selected while the key is still empty.
  const [iconMode, setIconMode] = useState<'auto' | 'key' | 'upload' | 'none'>(
    !pinned.icon ? 'auto' : pinned.icon === 'none' ? 'none' : pinned.icon.startsWith('upload:') ? 'upload' : 'key',
  );

  return (
    <div className="space-y-2.5 rounded-md bg-background shadow-hairline-muted px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{model}</span>
        <Button size="sm" variant="outline" disabled={measuring} onClick={() => void measure()}>
          {measuring ? <Loader /> : <RefreshCwIcon />}
          {measuring ? t('settings.models.caps.measuring') : t('settings.models.caps.measure')}
        </Button>
      </div>

      {/* Images */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-xs text-muted-foreground">{t('settings.models.caps.vision')}</span>
        <Select
          size="sm"
          className="w-56"
          value={visionValue}
          onChange={(v) => onChange({ vision: v === 'yes' ? true : v === 'no' ? false : undefined })}
          options={[
            { value: 'auto', label: `${t('settings.models.caps.auto')} (${measured ? yesNo(measured.vision) : t('settings.models.caps.notMeasured')})` },
            { value: 'yes', label: t('settings.models.caps.yes') },
            { value: 'no', label: t('settings.models.caps.no') },
          ]}
        />
      </div>

      {/* Sampling profile */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-xs text-muted-foreground">{t('settings.models.caps.sampling')}</span>
        <Select
          size="sm"
          className="w-56"
          value={pinned.sampling ?? 'auto'}
          onChange={(v) => onChange({ sampling: v === 'qwen' || v === 'server' ? v : undefined })}
          options={[
            { value: 'auto', label: t('settings.models.caps.samplingAuto') },
            { value: 'qwen', label: t('settings.models.caps.samplingQwen') },
            { value: 'server', label: t('settings.models.caps.samplingServer') },
          ]}
        />
      </div>

      {/* Reasoning passback */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-xs text-muted-foreground">{t('settings.models.caps.passback')}</span>
        <Select
          size="sm"
          className="w-56"
          value={pinned.passback === true ? 'on' : pinned.passback === false ? 'off' : 'auto'}
          onChange={(v) => onChange({ passback: v === 'on' ? true : v === 'off' ? false : undefined })}
          options={[
            { value: 'auto', label: t('settings.models.caps.passbackAuto') },
            { value: 'on', label: t('settings.models.caps.passbackOn') },
            { value: 'off', label: t('settings.models.caps.passbackOff') },
          ]}
        />
      </div>

      {/* Effort levels */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-xs text-muted-foreground">{t('settings.models.caps.effort')}</span>
        <Select
          size="sm"
          className="w-56"
          value={effortMode}
          onChange={(v) => {
            if (v === 'auto') {
              setLevelsText('');
              onChange({ efforts: undefined, effort_default: undefined });
            } else {
              const start = measuredEfforts.length ? measuredEfforts : [];
              setLevelsText(start.join(', '));
              onChange({ efforts: start, effort_default: measured?.effort_default ?? undefined });
            }
          }}
          options={[
            { value: 'auto', label: `${t('settings.models.caps.auto')} (${measuredEffortText})` },
            { value: 'manual', label: t('settings.models.caps.manual') },
          ]}
        />
      </div>
      {effortMode === 'manual' && (
        <div className="flex flex-wrap items-center gap-2 ps-0 @lg/settings:ps-30">
          <Input
            className="w-56"
            value={levelsText}
            placeholder="low, high, xhigh"
            aria-label={t('settings.models.caps.levels')}
            onChange={(e) => setLevels(e.target.value)}
          />
          <Select
            size="sm"
            className="w-40"
            value={pinned.effort_default ?? ''}
            onChange={(v) => onChange({ effort_default: v || undefined })}
            options={[
              { value: '', label: `${t('settings.models.caps.defaultShort')}: –` },
              ...manualLevels.map((l) => ({ value: l, label: `${t('settings.models.caps.defaultShort')}: ${effortName(t, l)}` })),
            ]}
          />
          <p className="w-full text-2xs text-muted-foreground">{t('settings.models.caps.levelsHint')}</p>
        </div>
      )}
      {measured?.ambiguous_default && effortMode === 'auto' && (
        <p className="text-2xs text-muted-foreground">{t('settings.models.caps.ambiguous')}</p>
      )}

      {/* Icon */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-28 shrink-0 text-xs text-muted-foreground">{t('settings.models.caps.icon')}</span>
        <Select
          size="sm"
          className="w-40"
          value={iconMode}
          onChange={(v) => {
            if (v === 'upload') {
              // Stays on the current choice until a file was actually stored.
              fileRef.current?.click();
              return;
            }
            setIconMode(v as 'auto' | 'key' | 'none');
            if (v === 'auto') onChange({ icon: undefined });
            else if (v === 'none') onChange({ icon: 'none' });
            else onChange({ icon: iconMode === 'key' ? pinned.icon : undefined });
          }}
          options={[
            { value: 'auto', label: t('settings.models.caps.auto') },
            { value: 'key', label: t('settings.models.caps.iconFromList') },
            { value: 'upload', label: t('settings.models.caps.iconUpload') },
            { value: 'none', label: t('settings.models.caps.iconNone') },
          ]}
        />
        {iconMode === 'key' && (
          <Input
            id={inputId}
            className="w-40"
            list={iconListId}
            value={pinned.icon ?? ''}
            placeholder="qwen"
            aria-label={t('settings.models.caps.iconFromList')}
            onChange={(e) => onChange({ icon: e.target.value.trim().toLowerCase() || undefined })}
          />
        )}
        {iconMode === 'upload' && (
          <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
            <UploadIcon /> {t('settings.models.caps.iconReplace')}
          </Button>
        )}
        {iconMode !== 'auto' && <ModelIcon icon={pinnedIconPreview(pinned.icon)} className="size-5 text-foreground" />}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          className="hidden"
          onChange={(e) => {
            void upload(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>

      {err && <p className="text-xs text-destructive-foreground">{err}</p>}
    </div>
  );
}
