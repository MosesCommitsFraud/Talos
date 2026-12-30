import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PencilIcon, PlusIcon, Trash2Icon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAssistants, createAssistant, updateAssistant, deleteAssistant } from '@/api/client';
import { type AssistantEndpoint } from '@/api/types';
import { askConfirm } from '../ui/ask';
import { Button } from '../ui/button';
import { Input, OnOff, Textarea } from '../ui/misc';
import { Select } from '../ui/select';
import { toastSaved } from '../ui/toast';
import { useEndpoints } from './modelRows';
import { Page, Row, Section } from './parts';

const EMPTY_ASSISTANT: Partial<AssistantEndpoint> = {
  name: '', endpoint_id: '', model: '', system_prompt: '',
  temperature: 0.3, max_tokens: 4096,
  use_rag: false, use_sql: false, reasoning: true, require_auth: true, is_enabled: true,
};

/** Create/edit form for a single named endpoint. */
function AssistantEditor({ initial, onDone, onCancel }: { initial: Partial<AssistantEndpoint>; onDone: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const endpoints = useEndpoints();
  const [draft, setDraft] = useState<Partial<AssistantEndpoint>>(initial);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k: keyof AssistantEndpoint, v: unknown) => setDraft((d) => ({ ...d, [k]: v }));
  const models = endpoints.find((e) => e.id === draft.endpoint_id)?.models ?? [];

  const save = async () => {
    setErr(''); setSaving(true);
    try {
      if (initial.id) await updateAssistant(initial.id, draft);
      else await createAssistant(draft);
      toastSaved();
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  };

  return (
    <div className="space-y-1">
      <Row label={t('settings.assistants.enabled')}>
        <OnOff checked={draft.is_enabled !== false} onCheckedChange={(v) => set('is_enabled', v)} />
      </Row>
      <Row label={t('settings.assistants.name')}>
        <Input className="w-56" value={String(draft.name ?? '')} onChange={(e) => set('name', e.target.value)} placeholder={t('settings.assistants.namePlaceholder')} />
      </Row>
      <Row label={t('settings.assistants.endpoint')}>
        <Select className="w-56" value={String(draft.endpoint_id ?? '')} onChange={(v) => { set('endpoint_id', v); set('model', ''); }}
          options={[{ value: '', label: '—' }, ...endpoints.map((e) => ({ value: e.id, label: e.name }))]} />
      </Row>
      <Row label={t('settings.assistants.model')} hint={t('settings.assistants.modelHint')}>
        <Select className="w-56" value={String(draft.model ?? '')} onChange={(v) => set('model', v)}
          options={[{ value: '', label: t('settings.assistants.autoModel') }, ...models.map((m) => ({ value: m }))]} />
      </Row>
      <Row label={t('settings.assistants.systemPrompt')}>
        <Textarea className="w-full" rows={3} value={String(draft.system_prompt ?? '')} onChange={(e) => set('system_prompt', e.target.value)} placeholder={t('settings.assistants.systemPromptPlaceholder')} />
      </Row>
      <Row label={t('settings.assistants.temperature')}>
        <Input type="number" step="0.1" min="0" max="2" className="w-24" value={String(draft.temperature ?? 0.3)} onChange={(e) => set('temperature', Number(e.target.value))} />
      </Row>
      <Row label={t('settings.assistants.maxTokens')}>
        <Input type="number" min="1" className="w-28" value={String(draft.max_tokens ?? 4096)} onChange={(e) => set('max_tokens', Number(e.target.value))} />
      </Row>
      <Row label={t('settings.assistants.useRag')} hint={t('settings.assistants.useRagHint')}>
        <OnOff checked={!!draft.use_rag} onCheckedChange={(v) => set('use_rag', v)} />
      </Row>
      <Row label={t('settings.assistants.useSql')} hint={t('settings.assistants.useSqlHint')}>
        <OnOff checked={!!draft.use_sql} onCheckedChange={(v) => set('use_sql', v)} />
      </Row>
      <Row label={t('settings.assistants.reasoning')} hint={t('settings.assistants.reasoningHint')}>
        <OnOff checked={!!draft.reasoning} onCheckedChange={(v) => set('reasoning', v)} />
      </Row>
      <Row label={t('settings.assistants.requireAuth')} hint={t('settings.assistants.requireAuthHint')}>
        <OnOff checked={draft.require_auth !== false} onCheckedChange={(v) => set('require_auth', v)} />
      </Row>
      {draft.require_auth === false && (
        <p className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive-foreground">
          {t('settings.assistants.openWarning')}
        </p>
      )}
      {err && <p className="px-1 text-xs text-destructive-foreground">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={saving || !draft.name?.trim() || !draft.endpoint_id} onClick={() => void save()}>
          {saving ? t('common.saving') : t('settings.saveChanges')}
        </Button>
      </div>
    </div>
  );
}

/** Named AI endpoints (assistant profiles). */
export function AssistantsPanel() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: assistants } = useQuery({ queryKey: ['assistants'], queryFn: fetchAssistants });
  const [editing, setEditing] = useState<Partial<AssistantEndpoint> | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['assistants'] });
  const done = () => { setEditing(null); refresh(); };
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://<lan-ip>:7000';

  return (
    <Page>
      <Section
        title={t('settings.assistants.title')}
        hint={t('settings.assistants.intro')}
        action={!editing && <Button size="sm" onClick={() => setEditing({ ...EMPTY_ASSISTANT })}><PlusIcon /> {t('settings.assistants.new')}</Button>}
        padded={!!editing}
      >
        {editing && <AssistantEditor initial={editing} onDone={done} onCancel={() => setEditing(null)} />}
        {!editing && (
          <div>
            {(assistants ?? []).map((a) => (
              <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 border-t-[0.5px] border-border py-2.5 first:border-t-0">
                <div className="min-w-0 flex-1 basis-44">
                  <div className="flex items-center gap-2 truncate text-sm">
                    {a.name}
                    <code className="rounded bg-muted px-1 text-2xs text-muted-foreground">{a.slug}</code>
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {a.endpoint_name ?? a.endpoint_id} · {a.model || t('settings.assistants.autoModel')}
                    {a.use_rag && ' · RAG'}{a.use_sql && ' · SQL'}{a.reasoning && ' · ' + t('settings.assistants.reasoning')}{!a.require_auth && ' · ' + t('settings.assistants.openBadge')}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <OnOff
                    checked={!!a.is_enabled}
                    onCheckedChange={(v) => void updateAssistant(a.id, { is_enabled: v }).then(refresh)}
                    aria-label={a.is_enabled ? t('settings.models.enabled') : t('settings.models.disabled')}
                  />
                  <Button size="icon-sm" variant="ghost" onClick={() => setEditing(a)} aria-label={t('common.edit')}><PencilIcon /></Button>
                  <Button size="icon-sm" variant="ghost" onClick={async () => { if (await askConfirm(t('settings.assistants.deleteConfirm', { name: a.name }), { danger: true })) void deleteAssistant(a.id).then(refresh); }} aria-label={t('common.delete')}><Trash2Icon /></Button>
                </div>
              </div>
            ))}
            {(assistants ?? []).length === 0 && <p className="py-3 text-sm text-muted-foreground">{t('settings.assistants.empty')}</p>}
          </div>
        )}
      </Section>

      <Section title={t('settings.assistants.usageTitle')} padded>
        <pre className="rounded-lg whitespace-pre-wrap [overflow-wrap:anywhere] bg-card shadow-hairline-muted p-3 text-2xs leading-relaxed">{`curl ${origin}/v1/chat/completions \\
  -H "Authorization: Bearer ody_..." \\
  -H "Content-Type: application/json" \\
  -d '{"model": "<slug>", "messages": [{"role":"user","content":"hi"}]}'`}</pre>
        <p className="mt-2 text-xs text-muted-foreground">{t('settings.assistants.usageModels', { origin })}</p>
      </Section>
    </Page>
  );
}
