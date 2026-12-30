import { useQuery } from '@tanstack/react-query';
import { ChevronDownIcon, PlusIcon, Trash2Icon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteAgentType, fetchAgentTypes, saveAgentType, type AgentTypeFile } from '@/api/client';
import { cn } from '@/lib/utils';
import { toastError } from '../ui/toast';
import { askConfirm } from '../ui/ask';
import { Button } from '../ui/button';
import { Input, Textarea } from '../ui/misc';

const NAME_OK = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Subagent types as Markdown files in data/agents/ (src/agent_types.py).
 *  Each one is edited as its file's text, so what is shown is what loads. */
export function AgentTypesSection() {
  const { t } = useTranslation();
  const { data, refetch, isLoading } = useQuery({ queryKey: ['agent-types'], queryFn: fetchAgentTypes });
  const [newName, setNewName] = useState('');
  const [draft, setDraft] = useState<AgentTypeFile | null>(null);

  if (isLoading || !data) return <p className="py-2 text-xs text-muted-foreground">{t('common.loading')}</p>;

  const startNew = () => {
    const name = newName.trim().toLowerCase();
    if (!NAME_OK.test(name) || name === 'research' || name === 'worker') {
      toastError('settings.ai.agentTypes.badName');
      return;
    }
    setDraft({ file: `${name}.md`, name, content: data.template.replace('{name}', name), loaded: false, error: '', tools: [] });
    setNewName('');
  };

  const rows = draft && !data.types.some((x) => x.name === draft.name) ? [...data.types, draft] : data.types;

  return (
    <div>
      <p className="border-b-[0.5px] border-border py-2.5 text-sm text-muted-foreground">{t('settings.ai.agentTypes.hint', { folder: data.folder })}</p>
      {rows.length === 0 && <p className="border-b-[0.5px] border-border py-2.5 text-sm text-muted-foreground">{t('settings.ai.agentTypes.none')}</p>}
      {rows.map((row) => (
        <TypeRow
          key={row.name}
          row={row}
          initiallyOpen={draft?.name === row.name}
          isNew={!data.types.some((x) => x.name === row.name)}
          tools={data.tools}
          onSaved={() => {
            setDraft(null);
            void refetch();
          }}
        />
      ))}
      <div className="flex flex-wrap items-center gap-2 py-3">
        <Input
          className="w-56"
          value={newName}
          placeholder="controlling-analyst"
          aria-label={t('settings.ai.agentTypes.newName')}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') startNew();
          }}
        />
        <Button size="sm" variant="outline" onClick={startNew} disabled={!newName.trim()}>
          <PlusIcon />
          {t('settings.ai.agentTypes.add')}
        </Button>
      </div>
    </div>
  );
}

function TypeRow({
  row,
  initiallyOpen,
  isNew,
  tools,
  onSaved,
}: {
  row: AgentTypeFile;
  initiallyOpen: boolean;
  isNew: boolean;
  tools: Record<string, string[]>;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(initiallyOpen);
  const [text, setText] = useState(row.content);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = text !== row.content || !row.loaded;

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      await saveAgentType(row.name, text);
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await askConfirm(t('settings.ai.agentTypes.confirmDelete', { name: row.name }), { danger: true }))) return;
    setBusy(true);
    try {
      await deleteAgentType(row.name);
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-b-[0.5px] border-border">
      <button type="button" className="flex w-full items-center gap-2 py-2.5 text-left" onClick={() => setOpen((o) => !o)}>
        <span className="min-w-0 flex-1 truncate font-mono text-sm">{row.name}</span>
        <span className={cn('text-2xs', row.loaded || isNew ? 'text-muted-foreground' : 'text-destructive-foreground')}>
          {isNew
            ? t('settings.ai.agentTypes.unsaved')
            : row.loaded
              ? t('settings.ai.agentTypes.tools', { count: row.tools.length })
              : t('settings.ai.agentTypes.notLoaded')}
        </span>
        <ChevronDownIcon className={cn('size-4 shrink-0 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-2 pb-3">
          <Textarea className="min-h-56 font-mono text-xs" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          <p className="text-2xs text-muted-foreground">
            {t('settings.ai.agentTypes.toolsHint', {
              research: tools.research?.join(', ') ?? '',
              worker: tools.worker?.join(', ') ?? '',
            })}
          </p>
          {(err || (!row.loaded && row.error && row.content)) && (
            <p className="text-xs text-destructive-foreground">{err || row.error}</p>
          )}
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void save()} disabled={busy || !dirty}>
              {t('settings.ai.agentTypes.save')}
            </Button>
            {!isNew && (
              <Button size="sm" variant="outline" onClick={() => void remove()} disabled={busy}>
                <Trash2Icon />
                {t('settings.ai.agentTypes.delete')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
