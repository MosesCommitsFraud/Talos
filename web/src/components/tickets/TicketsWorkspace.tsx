import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2Icon,
  DownloadIcon,
  EyeIcon,
  RotateCcwIcon,
  TicketIcon,
  Trash2Icon,
} from '@/lib/icons';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteTicket,
  fetchTicket,
  fetchTickets,
  setTicketStatus,
  ticketAttachmentDownloadUrl,
  type Ticket,
} from '@/api/client';
import { useUi } from '@/state/ui';
import { askConfirm } from '../ui/ask';
import { AdminPage } from '../admin/AdminShell';
import { cn, formatRelativeTime } from '@/lib/utils';
import { useAuth } from '../auth/AuthGate';
import { Button } from '../ui/button';
import { SearchInput } from '../ui/search';
import { Segmented } from '../ui/segmented';
import { TranscriptViewer } from './TranscriptViewer';

type Tab = 'open' | 'archived';

function TicketRow({ ticket, selected, onSelect }: { ticket: Ticket; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'w-full cursor-default rounded-md px-2 py-1.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-ring',
        selected ? 'bg-pressed' : 'hover:bg-hover',
      )}
    >
      <div className="truncate text-sm">{ticket.title}</div>
      <div className="truncate text-2xs text-muted-foreground">
        {ticket.created_by || t('tickets.unknownUser')}
        {ticket.created_at && ` · ${formatRelativeTime(ticket.created_at)}`}
        {ticket.attachment_count > 0 &&
          ` · ${t('tickets.attachmentCount', { count: ticket.attachment_count })}`}
      </div>
    </button>
  );
}

/** The /tickets workspace: an admin-only list of user-filed tickets on the
 *  left, the selected ticket (text + attached chat snapshots) on the right.
 *  Mirrors the /rag and /users workspaces. */
export function TicketsWorkspace() {
  const { t } = useTranslation();
  const setView = useUi((s) => s.setView);
  const queryClient = useQueryClient();
  const auth = useAuth();
  // Admin-only surface. The menu and palette entries are already gated, but
  // `#/tickets` is deep-linkable, so a non-admin landing here goes back to chat
  // rather than seeing an empty (403-backed) triage view.
  const isAdmin = auth?.is_admin !== false;
  const [tab, setTab] = useState<Tab>('open');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);

  const { data: tickets, isLoading } = useQuery({
    queryKey: ['tickets', tab],
    queryFn: () => fetchTickets(tab),
    refetchInterval: 60_000,
    enabled: isAdmin,
  });
  const { data: detail } = useQuery({
    queryKey: ['ticket', selectedId],
    queryFn: () => fetchTicket(selectedId as string),
    enabled: isAdmin && !!selectedId,
  });

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (tickets ?? []).filter(
      (x) => !q || x.title.toLowerCase().includes(q) || (x.created_by || '').toLowerCase().includes(q),
    );
  }, [tickets, query]);

  // Keep a valid selection as the list changes (tab switch, archiving, search).
  useEffect(() => {
    if (rows.length === 0) {
      setSelectedId(null);
    } else if (!selectedId || !rows.some((x) => x.id === selectedId)) {
      setSelectedId(rows[0].id);
    }
  }, [rows, selectedId]);

  useEffect(() => {
    if (!isAdmin) setView('chat', { replace: true });
  }, [isAdmin, setView]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['tickets'] });
    void queryClient.invalidateQueries({ queryKey: ['ticket'] });
  };

  const changeStatus = async (id: string, status: Tab) => {
    await setTicketStatus(id, status);
    refresh();
  };

  const remove = async (id: string) => {
    if (!(await askConfirm(t('tickets.deleteConfirm'), { danger: true }))) return;
    await deleteTicket(id);
    setSelectedId(null);
    refresh();
  };

  if (!isAdmin) return null;

  return (
    <AdminPage
      title={t('tickets.title')}
      description={t('admin.desc.tickets')}
      actions={
        <>
          <Segmented<Tab>
            label={t('tickets.title')}
            value={tab}
            onChange={setTab}
            options={(['open', 'archived'] as const).map((value) => ({ value, label: t(`tickets.tab.${value}`) }))}
          />
          <SearchInput
            wrapperClassName="w-48"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('tickets.search')}
          />
        </>
      }
    >
      {/* The list on the left, the selected ticket beside it. */}
      <div className="flex flex-col gap-6 @2xl/settings:flex-row">
        <div className="shrink-0 space-y-1 @2xl/settings:w-60">
          {isLoading && <p className="px-2 py-8 text-center text-xs text-muted-foreground">{t('common.loading')}</p>}
          {!isLoading && rows.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-2 py-12 text-center text-xs text-muted-foreground">
              <TicketIcon className="size-5 opacity-60" />
              {t('tickets.empty')}
            </div>
          )}
          {rows.map((x) => (
            <TicketRow key={x.id} ticket={x} selected={x.id === selectedId} onSelect={() => setSelectedId(x.id)} />
          ))}
        </div>
      <div className="min-w-0 flex-1">
        {!detail ? (
          <div className="flex items-center justify-center py-12 text-sm text-muted-foreground">
            {t('tickets.selectHint')}
          </div>
        ) : (
          <div className="space-y-6">
            <header className="space-y-2">
              <h2 className="text-lg font-[640] [overflow-wrap:anywhere]">{detail.title}</h2>
              <p className="text-sm text-muted-foreground">
                {t('tickets.filedBy', { user: detail.created_by || t('tickets.unknownUser') })}
                {detail.created_at && ` · ${formatRelativeTime(detail.created_at)}`}
                {detail.status === 'archived' &&
                  detail.resolved_by &&
                  ` · ${t('tickets.resolvedBy', { user: detail.resolved_by })}`}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {detail.status === 'open' ? (
                  <Button onClick={() => void changeStatus(detail.id, 'archived')}>
                    <CheckCircle2Icon /> {t('tickets.markDone')}
                  </Button>
                ) : (
                  <Button variant="outline" onClick={() => void changeStatus(detail.id, 'open')}>
                    <RotateCcwIcon /> {t('tickets.reopen')}
                  </Button>
                )}
                <Button variant="destructive-outline" onClick={() => void remove(detail.id)}>
                  <Trash2Icon /> {t('common.delete')}
                </Button>
              </div>
            </header>

            {detail.body && (
              <section className="rounded-lg bg-card p-5 shadow-hairline-muted text-sm leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
                {detail.body}
              </section>
            )}

            <section className="space-y-2">
              <h3 className="text-sm leading-4 font-medium">
                {t('tickets.attachments')}
              </h3>
              {detail.attachments.length === 0 && (
                <p className="text-sm text-muted-foreground">{t('tickets.noAttachments')}</p>
              )}
              {detail.attachments.map((a) => (
                <div key={a.id} className="flex items-center gap-2 rounded-lg bg-card py-2 pr-2 pl-4 shadow-hairline-muted">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">{a.session_name || t('common.untitled')}</div>
                    <div className="text-2xs text-muted-foreground">
                      {t('tickets.viewer.messages', { count: a.message_count })}
                      {!!a.artifact_count && ` · ${t('tickets.viewer.artifacts', { count: a.artifact_count })}`}
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => setViewing(a.id)}>
                    <EyeIcon /> {t('tickets.view')}
                  </Button>
                  <a
                    href={ticketAttachmentDownloadUrl(detail.id, a.id, 'md')}
                    aria-label={t('tickets.viewer.download')}
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <DownloadIcon className="size-4" />
                  </a>
                </div>
              ))}
            </section>
          </div>
        )}
      </div>
      </div>

      {detail && (
        <TranscriptViewer ticketId={detail.id} attachmentId={viewing} onClose={() => setViewing(null)} />
      )}
    </AdminPage>
  );
}
