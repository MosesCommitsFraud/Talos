import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchBuiltinTools, saveDisabledTools } from '@/api/client';
import { cn } from '@/lib/utils';
import { OnOff } from '../ui/misc';
import { toastSaved } from '../ui/toast';
import { TOOL_META } from './constants';
import { Page, Section } from './parts';
import { Loading } from '../ui/spinner';

const TOOL_CAT_ORDER = ['Code', 'Search', 'Documents', 'Media', 'Knowledge', 'Sessions', 'System', 'Other'];

/** The built-in tools, by category. */
export function ToolsPanel() {
  const { t } = useTranslation();
  const { data: tools } = useQuery({ queryKey: ['builtin-tools'], queryFn: fetchBuiltinTools });
  const [openCats, setOpenCats] = useState<Record<string, boolean>>({});
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: saveDisabledTools,
    onSuccess: () => {
      toastSaved();
      void queryClient.invalidateQueries({ queryKey: ['builtin-tools'] });
    },
  });

  if (!tools) return <Page><Loading className="min-h-60" /></Page>;
  if (tools.length === 0) return <Page><p className="text-sm text-muted-foreground">{t('settings.tools.noTools')}</p></Page>;

  // Resolve display name/desc from i18n; fall back to the raw id for unknowns.
  const toolName = (id: string) => TOOL_META[id] ? t(`settings.toolMeta.${id}.name`) : id;
  const toolDesc = (id: string) => TOOL_META[id] ? t(`settings.toolMeta.${id}.desc`) : '';

  const setEnabled = (changes: Record<string, boolean>) => {
    const disabled = tools
      .filter((tool) => !(changes[tool.id] ?? tool.enabled))
      .map((tool) => tool.id);
    save.mutate(disabled);
  };

  const groups = new Map<string, Array<{ id: string; enabled: boolean; ctx: string }>>();
  for (const tool of tools) {
    const meta = TOOL_META[tool.id] ?? { cat: 'Other', ctx: '?' };
    if (!groups.has(meta.cat)) groups.set(meta.cat, []);
    groups.get(meta.cat)!.push({ id: tool.id, enabled: tool.enabled, ctx: meta.ctx });
  }

  return (
    <Page>
      <Section title={t('settings.tools.title')}>
      {TOOL_CAT_ORDER.filter((c) => groups.has(c)).map((cat) => {
        const items = groups.get(cat)!;
        const enabledCount = items.filter((i) => i.enabled).length;
        const open = !!openCats[cat];
        return (
          <div key={cat} className="border-t-[0.5px] border-border first:border-t-0">
            <div className="flex w-full items-center gap-2 py-2.5">
              <button
                type="button"
                onClick={() => setOpenCats((o) => ({ ...o, [cat]: !o[cat] }))}
                className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm font-medium"
              >
                <ChevronRightIcon className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
                {t(`settings.tools.cats.${cat}`)}
                <span className="text-2xs text-muted-foreground">{enabledCount}/{items.length}</span>
              </button>
              <OnOff
                checked={enabledCount === items.length}
                onCheckedChange={(v) => setEnabled(Object.fromEntries(items.map((i) => [i.id, v])))}
              />
            </div>
            {open && (
              <div className="pb-1.5 pl-5.5">
                {items.map((item) => (
                  <div key={item.id} className="flex items-center gap-3 border-t-[0.5px] border-border py-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm">{toolName(item.id)}</div>
                      <div className="truncate text-xs text-muted-foreground">{toolDesc(item.id)}</div>
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground" title={t('settings.tools.ctxTitle')}>{item.ctx}</span>
                    <OnOff checked={item.enabled} onCheckedChange={(v) => setEnabled({ [item.id]: v })} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
      </Section>
    </Page>
  );
}
