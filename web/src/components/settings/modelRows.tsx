import { useQuery } from '@tanstack/react-query';
import { XIcon } from '@/lib/icons';
import { useTranslation } from 'react-i18next';
import { fetchModels } from '@/api/client';
import { answersChats } from '@/api/types';
import { Select } from '../ui/select';
import { Row, type Draft } from './parts';

/** The switched-on servers that answer chats. */
export function useEndpoints() {
  const { data } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  return (data ?? []).filter((e) => e.is_enabled && answersChats(e));
}

export function EndpointModelRows({ s, epKey, modelKey, label, hint, speech }: {
  s: Draft; epKey: string; modelKey: string; label: string; hint?: string;
  /** Offer the speech servers instead of those that chat. */
  speech?: boolean;
}) {
  const { t } = useTranslation();
  const { data } = useQuery({ queryKey: ['models'], queryFn: fetchModels });
  // Unreachable endpoints stay listed (marked offline) instead of vanishing:
  // a server that is still starting must remain selectable.
  const endpoints = (data ?? []).filter((e) => (speech ? e.model_type === 'speech' : answersChats(e)));
  const epId = String(s.value(epKey) ?? '');
  const current = String(s.value(modelKey) ?? '');
  const selected = endpoints.find((e) => e.id === epId);
  const listed = selected ? selected.models : endpoints.filter((e) => e.is_enabled).flatMap((e) => e.models);
  // Keep the saved model selectable even while its endpoint reports none.
  const models = current && !listed.includes(current) ? [current, ...listed] : listed;
  // Server and model side by side in one row: which model does this job.
  return (
    <Row label={label} hint={selected && !selected.is_enabled ? t('settings.ai.endpointOfflineHint') : hint} stacked>
      <Select
        className="w-full @3xl/settings:w-44"
        value={epId}
        onChange={(v) => s.setValue(epKey, v)}
        aria-label={t('settings.ai.server')}
        options={[
          { value: '', label: speech ? t('settings.ai.autoDetect') : t('settings.ai.noServer') },
          ...endpoints.map((e) => ({
            value: e.id,
            label: e.is_enabled ? e.name : `${e.name} (${t('settings.ai.endpointOffline')})`,
          })),
        ]}
      />
      <Select
        className="w-full @3xl/settings:w-60"
        value={current}
        onChange={(v) => s.setValue(modelKey, v)}
        aria-label={t('settings.ai.modelLabel')}
        // Automatic stores no model name, so switching the endpoint's
        // container to another model never leaves a stale name behind.
        options={[
          { value: '', label: epId ? t('settings.ai.modelAuto') : '—' },
          ...models.map((m) => ({ value: m })),
        ]}
      />
    </Row>
  );
}

/** Vision model — legacy offers "Auto-detect" ('' value) plus every model. */
export function VisionModelRow({ s }: { s: Draft }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const models = endpoints.flatMap((e) => e.models);
  return (
    <Row label={t('settings.ai.visionModel')}>
      <Select
        className="w-full @lg/settings:w-[26.5rem]"
        value={String(s.value('vision_model') ?? '')}
        onChange={(v) => s.setValue('vision_model', v)}
        options={[{ value: '', label: t('settings.ai.autoDetect') }, ...models.map((m) => ({ value: m }))]}
      />
    </Row>
  );
}

interface Fallback { endpoint_id: string; model: string }

export function FallbacksEditor({ s, k }: { s: Draft; k: string }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const list: Fallback[] = Array.isArray(s.value(k)) ? (s.value(k) as Fallback[]) : [];
  const allModels = endpoints.flatMap((e) => e.models.map((model) => ({ endpoint_id: e.id, model, name: e.name })));
  return (
    <Row label={t('settings.ai.fallbacksLabel')} hint={t('settings.ai.fallbacksHint')} stacked>
      <div className="flex w-full flex-col gap-1.5 @3xl/settings:w-[26.5rem]">
        {list.map((f, i) => (
          <div key={`${f.endpoint_id}:${f.model}:${i}`} className="flex items-center gap-2">
            <span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{i + 1}.</span>
            <span className="min-w-0 flex-1 truncate rounded-md bg-background shadow-hairline-muted px-2.5 py-1 text-xs">
              {f.model} <span className="text-muted-foreground">· {endpoints.find((e) => e.id === f.endpoint_id)?.name ?? f.endpoint_id}</span>
            </span>
            <button
              type="button"
              aria-label={t('settings.ai.removeFallback')}
              onClick={() => s.setValue(k, list.filter((_, j) => j !== i))}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ))}
        <Select
          className="w-full"
          value=""
          onChange={(v) => {
            const found = allModels.find((m) => `${m.endpoint_id}:${m.model}` === v);
            if (found) s.setValue(k, [...list, { endpoint_id: found.endpoint_id, model: found.model }]);
          }}
          options={[
            { value: '', label: t('settings.ai.addFallback') },
            ...allModels.map((m) => ({ value: `${m.endpoint_id}:${m.model}`, label: `${m.model} · ${m.name}` })),
          ]}
        />
      </div>
    </Row>
  );
}
