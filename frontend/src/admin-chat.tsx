import { useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from './api';
import { getLanguage, useTranslation } from './i18n';
import { AttachmentPreview } from './attachment-preview';
import { Empty, ErrorBox, Spinner } from './ui';
import type { Attachment } from './types';
import './admin-chat.css';

type Person = { id: string; username: string; displayName: string };
type ReviewMessage = {
  id: string; conversationId: string; content: string; createdAt: string; editedAt: string | null; retractedAt: string | null;
  sender: Person | null; guestTicket: { id: string; guestName: string | null } | null;
  attachments: Attachment[]; replyTo: { id: string; content: string; retractedAt: string | null } | null;
  conversation: { id: string; type: string; name: string | null; members: { user: Person }[];
    channel: { server: { name: string } } | null; ticket: { number: number; subject: string; server: { name: string } } | null };
};
type Page = { messages: ReviewMessage[]; nextCursor: string | null };
export function AdminChat() {
  const t = useTranslation(), lock = useRef(false), [busy, setBusy] = useState(false), [error, setError] = useState(''),
    [page, setPage] = useState<Page | null>(null), [submitted, setSubmitted] = useState(''),
    [failed, setFailed] = useState<string | null>(null);
  const labels = { DIRECT: t('adminChatDirect'), GROUP: t('adminChatGroup'), CHANNEL: t('adminChatChannel'), TICKET: t('adminChatTicket') };
  async function load(params: string, append = false) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(''); setFailed(null);
    try {
      const result = await api<Page>(`/admin/chat/messages?${params}`);
      setPage(current => append && current ? { ...result, messages: [...current.messages, ...result.messages] } : result);
    } catch (e) { setError((e as Error).message); setFailed(params); }
    finally { lock.current = false; setBusy(false); }
  }
  return <section className="admin-chat" aria-labelledby="admin-chat-title">
    <h2 id="admin-chat-title">{t('adminChatTitle')}</h2>
    <p className="muted">{t('adminChatScope')}</p>
    <form className="admin-chat-filters" aria-busy={busy} onSubmit={e => {
      e.preventDefault(); if (lock.current) return;
      const data = new FormData(e.currentTarget), params = new URLSearchParams();
      for (const key of ['q', 'sender', 'conversationId', 'type']) { const value = String(data.get(key) || '').trim(); if (value) params.set(key, value); }
      for (const key of ['from', 'to']) { const value = String(data.get(key) || ''); if (value) params.set(key, new Date(value).toISOString()); }
      const text = params.toString(); setSubmitted(text); setPage(null); void load(text);
    }}>
      <label>{t('adminChatKeyword')}<input name="q" type="search" minLength={2} maxLength={120} /></label>
      <label>{t('adminChatSender')}<input name="sender" maxLength={80} /></label>
      <label>{t('adminChatConversation')}<input name="conversationId" maxLength={100} /></label>
      <label>{t('adminChatType')}<select name="type"><option value="ALL">{t('adminChatAll')}</option>{Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
      <label>{t('adminChatFrom')}<input name="from" type="datetime-local" /></label>
      <label>{t('adminChatTo')}<input name="to" type="datetime-local" /></label>
      <button className="btn btn-primary" disabled={busy}><Search size={16} />{busy ? t('adminChatLoading') : t('adminChatSearch')}</button>
    </form>
    {error && <ErrorBox message={error} retry={() => { if (failed !== null) void load(failed, page !== null); }} />}
    {busy && !page && <Spinner />}
    {!busy && !page && !error && <Empty title={t('adminChatInitial')} description={t('adminChatInitialHint')} />}
    {page && <div className="admin-chat-results" aria-live="polite">
      {!page.messages.length && <Empty title={t('adminChatEmpty')} description={t('adminChatEmptyHint')} />}
      {page.messages.map(m => {
        const c = m.conversation, ticket = c.ticket;
        const title = ticket ? t('adminChatTicketName', { number: ticket.number, subject: ticket.subject }) : c.name || c.members.map(member => member.user.displayName).join(' / ');
        return <article key={m.id} className="admin-chat-message" data-message-id={m.id}>
          <header><span className="admin-chat-context">{labels[c.type as keyof typeof labels]} · {title}{(ticket || c.channel) && <small>{ticket?.server.name || c.channel?.server.name}</small>}</span>
          <time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleString(getLanguage())}</time></header>
          <strong>{m.sender?.displayName || m.guestTicket?.guestName || t('adminChatUnknown')}{m.sender && <small>@{m.sender.username}</small>}{m.guestTicket && <small>{t('adminChatGuest')}</small>}</strong>
          {m.replyTo && <blockquote>{m.replyTo.retractedAt ? t('adminChatRetracted') : m.replyTo.content || t('fileType')}</blockquote>}
          <p className="admin-chat-content">{m.retractedAt ? t('adminChatRetracted') : m.content}</p>
          {m.attachments.map(a => <AttachmentPreview key={a.id} attachment={a} basePath="/api/admin/chat/attachments" reportable={false} />)}
          <footer><span>{t('adminChatMessageId')} <code>{m.id}</code></span><span>{t('adminChatConversation')} <code>{m.conversationId}</code></span>{m.editedAt && <span>{t('adminChatEdited')}</span>}</footer>
        </article>;
      })}
      {page.nextCursor && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => {
        const params = new URLSearchParams(submitted); params.set('before', page.nextCursor!); void load(params.toString(), true);
      }}>{busy ? t('adminChatLoading') : t('adminChatMore')}</button>}
    </div>}
  </section>;
}
