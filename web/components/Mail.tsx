'use client';

// The Inbox page's mail client for API inboxes (Resend): folders, conversations, a reader and a
// composer, with the keyboard shortcuts people expect from a mail app. Mail is the provider's;
// read, starred, archived, trashed and snoozed are kept on this computer by the dashboard server
// (lib/mailbox.mjs) and change nothing anywhere else. Sending is gated like `sec email send`.
// Email is untrusted: text is rendered as React text, HTML only inside a sandboxed frame that runs
// no scripts and loads no remote images until asked.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { useApi } from '@/lib/useApi';
import type { InboxData } from '@/lib/types';
import {
  FOLDERS, UNDO, bare, displayName, forwardBody, fullTime, fwdSubject, getSignature, inFolder, listTime, mailGet, mailPost, matches,
  parseQuery, quoteBody, reSubject, setSignature, sizeOf, snoozeChoices, splitQuoted,
  type Folder, type MailItem, type MailList, type MailMessage, type MailThread, type StateAction,
} from '@/lib/mail';
import { Composer, type ComposeInit } from './Composer';
import { Icon, type IconName } from './MailIcon';
import s from './Mail.module.css';

const POLL_MS = 45_000;
const FOLDER_ICON: Record<Folder, IconName> = { inbox: 'inbox', starred: 'star', snoozed: 'clock', sent: 'send', drafts: 'draft', all: 'all', trash: 'trash' };

type Toast = { id: number; text: string; undo?: () => void; tone?: 'ok' | 'alert' };

function readParam(k: string): string { if (typeof window === 'undefined') return ''; return new URLSearchParams(window.location.search).get(k) || ''; }

export function MailClient({ tabs, onNoMail }: { tabs: ReactNode; onNoMail: () => void }) {
  const [list, setList] = useState<MailList | null>(null);
  const [failed, setFailed] = useState<{ status: number; message: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [folder, setFolder] = useState<Folder>('inbox');
  const [inboxFilter, setInboxFilter] = useState('');
  const [query, setQuery] = useState('');
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [compose, setCompose] = useState<ComposeInit | null>(null);
  const [reply, setReply] = useState<ComposeInit | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [help, setHelp] = useState(false);
  const [sigFor, setSigFor] = useState<string | null>(null);
  const bodies = useRef(new Map<string, MailMessage>());
  const [, bump] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pending = useRef<Map<string, StateAction>>(new Map()); // optimistic flags until the next list
  const inboxState = useApi<InboxData>('/api/inbox');
  const contacts = useApi<{ people?: { email?: string; name: string }[] }>('/api/contacts');

  // ---------- data ----------
  const load = useCallback(async (opts: { refresh?: boolean; more?: boolean } = {}) => {
    const r = await mailGet<MailList>(`/api/mail?${opts.refresh ? 'refresh=1' : ''}${opts.more ? 'more=1' : ''}`);
    if (r.ok) { setList(r.data); setFailed(null); pending.current.clear(); if (!r.data.inboxes.length) onNoMail(); }
    else setFailed({ status: r.status, message: r.message });
  }, [onNoMail]);

  useEffect(() => {
    void load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    const onVis = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [load]);

  useEffect(() => { const f = readParam('folder') as Folder; if (FOLDERS.some((x) => x.id === f)) setFolder(f); }, []);

  const toast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((x) => [...x.slice(-2), { ...t, id }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), t.undo ? 7000 : 4500);
  }, []);

  // Apply a state action to threads, now on the page and then on the server.
  const applyLocal = useCallback((keys: string[], action: StateAction) => {
    setList((l) => {
      if (!l) return l;
      const set = new Set(keys);
      return {
        ...l,
        threads: l.threads.map((t) => {
          if (!set.has(t.key)) return t;
          const n = { ...t };
          if (action === 'read') { n.unread = 0; n.messages = t.messages.map((m) => ({ ...m, read: true })); }
          if (action === 'unread') { n.unread = Math.max(1, t.unread); n.messages = t.messages.map((m, i) => (i === t.messages.length - 1 ? { ...m, read: false } : m)); }
          if (action === 'star') n.starred = true;
          if (action === 'unstar') n.starred = false;
          if (action === 'archive') { n.in_inbox = false; n.snoozed_until = null; n.unread = 0; }
          if (action === 'unarchive') n.in_inbox = t.messages.some((m) => m.kind === 'received' && !m.from_self);
          if (action === 'trash') { n.trashed = true; n.in_inbox = false; }
          if (action === 'untrash') { n.trashed = false; n.in_inbox = t.messages.some((m) => m.kind === 'received' && !m.from_self); }
          if (action === 'snooze') { n.in_inbox = false; }
          if (action === 'unsnooze') { n.snoozed_until = null; n.in_inbox = t.messages.some((m) => m.kind === 'received' && !m.from_self); }
          return n;
        }),
      };
    });
  }, []);

  const act = useCallback(async (threads: MailThread[], action: StateAction, opts: { until?: string; quiet?: boolean; label?: string } = {}) => {
    if (!threads.length) return;
    const keys = threads.map((t) => t.key);
    const ids = [...new Set(threads.flatMap((t) => (action === 'read' || action === 'unread' ? t.messages.filter((m) => m.kind === 'received').map((m) => m.id) : t.all_ids)))].slice(0, 500);
    if (!ids.length) return;
    applyLocal(keys, action);
    if (action === 'snooze' && opts.until) setList((l) => l && ({ ...l, threads: l.threads.map((t) => (keys.includes(t.key) ? { ...t, snoozed_until: opts.until! } : t)) }));
    const r = await mailPost('state', { ids, action, ...(opts.until ? { until: opts.until } : {}) });
    if (!r.ok) { toast({ text: r.message, tone: 'alert' }); void load(); return; }
    if (opts.quiet) return;
    const inverse = UNDO[action];
    const n = threads.length;
    const what = n === 1 ? 'Conversation' : `${n} conversations`;
    const text = opts.label ?? {
      archive: `${what} archived.`, trash: `${what} moved to Trash.`, untrash: `${what} restored.`, unarchive: `${what} moved to Inbox.`,
      read: `${what} marked read.`, unread: `${what} marked unread.`, star: `${what} starred.`, unstar: `${what} unstarred.`,
      snooze: `${what} snoozed.`, unsnooze: `${what} back in Inbox.`,
    }[action];
    toast({ text, undo: inverse ? () => { applyLocal(keys, inverse); void mailPost('state', { ids, action: inverse }).then(() => load()); } : undefined });
  }, [applyLocal, load, toast]);

  // ---------- derived ----------
  const q = useMemo(() => parseQuery(query), [query]);
  const drafts = inboxState.status === 'ready' ? inboxState.data.drafts.filter((d) => d.channel === 'email') : [];
  const shown = useMemo(() => {
    if (!list) return [];
    return list.threads.filter((t) => (query.trim() ? !t.trashed || folder === 'trash' : inFolder(t, folder)) && (!inboxFilter || t.inbox === inboxFilter) && (!query.trim() || matches(t, q)));
  }, [list, folder, inboxFilter, query, q]);
  const open = list?.threads.find((t) => t.key === openKey) || null;
  const checkedThreads = shown.filter((t) => checked.has(t.key));
  const suggestions = useMemo(() => {
    const out = new Map<string, string>();
    const own = new Set(list?.own ?? []);
    for (const t of list?.threads ?? []) for (const m of t.messages) for (const a of [m.from, ...m.to, ...m.cc]) { const b = bare(a); if (b && !own.has(b) && !out.has(b)) out.set(b, a); }
    if (contacts.status === 'ready') for (const p of contacts.data.people ?? []) if (p.email && !out.has(bare(p.email))) out.set(bare(p.email), `${p.name} <${p.email}>`);
    return [...out.values()];
  }, [list, contacts]);

  useEffect(() => { setCursor((c) => Math.min(c, Math.max(0, shown.length - 1))); }, [shown.length]);
  useEffect(() => { setChecked(new Set()); }, [folder, inboxFilter]);
  useEffect(() => {
    const n = list?.counts.unread ?? 0;
    document.title = n ? `(${n}) Inbox · Secretary` : 'Inbox · Secretary';
  }, [list?.counts.unread]);

  // ---------- messages ----------
  const bodyKey = (inbox: string, m: MailItem) => `${inbox}:${m.kind}:${m.id}`;
  const fetchBody = useCallback(async (inbox: string, m: MailItem) => {
    const k = bodyKey(inbox, m);
    if (bodies.current.has(k)) return bodies.current.get(k)!;
    const r = await mailGet<MailMessage>(`/api/mail/message?inbox=${encodeURIComponent(inbox)}&kind=${m.kind}&id=${encodeURIComponent(m.id)}`);
    if (r.ok) { bodies.current.set(k, r.data); bump((n) => n + 1); return r.data; }
    throw new Error(r.message);
  }, []);

  const openThread = useCallback((t: MailThread) => {
    setOpenKey(t.key); setReply(null);
    const i = shown.findIndex((x) => x.key === t.key); if (i >= 0) setCursor(i);
    if (t.unread > 0) void act([t], 'read', { quiet: true });
  }, [shown, act]);
  const closeThread = () => { setOpenKey(null); setReply(null); requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[data-cursor] button[data-open]')?.focus()); };

  const startReply = useCallback(async (t: MailThread, mode: 'reply' | 'replyAll' | 'forward', m?: MailItem) => {
    const target = m || [...t.messages].reverse().find((x) => x.kind === 'received' && !x.from_self) || t.messages[t.messages.length - 1];
    let full: MailMessage;
    try { full = await fetchBody(t.inbox, target); } catch (e) { toast({ text: (e as Error).message, tone: 'alert' }); return; }
    const own = new Set(list?.own ?? []);
    const notMe = (a: string) => !own.has(bare(a));
    let to: string[] = []; let cc: string[] = [];
    if (mode !== 'forward') {
      if (full.kind === 'sent' || target.from_self) to = full.to;
      else to = full.reply_to.length ? full.reply_to : [full.from];
      if (mode === 'replyAll') {
        const seen = new Set(to.map(bare));
        cc = [...full.to, ...full.cc].filter((a) => notMe(a) && !seen.has(bare(a)) && (seen.add(bare(a)), true));
      }
    }
    const fwdCount = mode === 'forward' && full.kind === 'received' ? full.attachments.filter((a) => !a.inline).length : 0;
    setReply({
      mode, inbox: t.inbox, to, cc, subject: mode === 'forward' ? fwdSubject(full.subject) : reSubject(full.subject),
      text: mode === 'forward' ? forwardBody(full) : quoteBody(full),
      ...(mode !== 'forward' ? { reply_to_id: full.id } : full.kind === 'received' ? { forward_of: full.id, forward_attachments: fwdCount } : {}),
      key: `${mode}:${full.id}`,
    });
  }, [fetchBody, list?.own, toast]);

  const newMessage = useCallback((prefill: Partial<ComposeInit> = {}) => {
    if (!list) return;
    const inbox = inboxFilter || list.default_inbox || list.inboxes[0]?.name;
    if (!inbox) return;
    setCompose({ mode: 'new', inbox, key: `new:${Date.now()}`, ...prefill });
  }, [list, inboxFilter]);

  const openDraft = useCallback(async (path: string) => {
    const r = await mailGet<{ path: string; to: string; cc: string; subject: string; inbox: string; body: string; in_reply_to: string }>(`/api/draft?path=${encodeURIComponent(path)}`);
    if (!r.ok) { toast({ text: r.message, tone: 'alert' }); return; }
    const d = r.data;
    const inbox = list?.inboxes.some((i) => i.name === d.inbox) ? d.inbox : list?.default_inbox || list?.inboxes[0]?.name || '';
    const split = (v: string) => v.split(',').map((x) => x.replace(/\[\[|\]\]/g, '').trim()).filter(Boolean);
    setCompose({ mode: 'draft', inbox, to: split(d.to), cc: split(d.cc), subject: d.subject, text: d.body, draft_path: d.path, key: `draft:${d.path}`, ...(/^[A-Za-z0-9_-]{1,128}$/.test(d.in_reply_to) ? { reply_to_id: d.in_reply_to } : {}) });
  }, [list, toast]);

  // ---------- keyboard ----------
  const gPressed = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable="true"]') || e.metaKey || e.ctrlKey || e.altKey) {
        if (e.key === 'Escape' && el === searchRef.current) { setQuery(''); searchRef.current?.blur(); }
        return;
      }
      if (help && e.key === 'Escape') { setHelp(false); return; }
      const cur = open || shown[cursor];
      const now = Date.now();
      if (gPressed.current && now - gPressed.current < 1200) {
        gPressed.current = 0;
        const map: Record<string, Folder> = { i: 'inbox', s: 'starred', z: 'snoozed', t: 'sent', d: 'drafts', a: 'all', '#': 'trash' };
        if (map[e.key]) { e.preventDefault(); setFolder(map[e.key]); setOpenKey(null); setQuery(''); }
        return;
      }
      const targets = checkedThreads.length ? checkedThreads : cur ? [cur] : [];
      const go = (d: number) => {
        e.preventDefault();
        const next = Math.max(0, Math.min(shown.length - 1, cursor + d));
        setCursor(next);
        if (open && shown[next]) openThread(shown[next]);
        else requestAnimationFrame(() => listRef.current?.querySelector('[data-cursor]')?.scrollIntoView({ block: 'nearest' }));
      };
      switch (e.key) {
        case 'j': case 'ArrowDown': if (!open || e.key === 'j') go(1); break;
        case 'k': case 'ArrowUp': if (!open || e.key === 'k') go(-1); break;
        case 'o': case 'Enter': if (!open && shown[cursor]) { e.preventDefault(); openThread(shown[cursor]); } break;
        case 'u': case 'Escape': if (open) { e.preventDefault(); closeThread(); } else if (checked.size) setChecked(new Set()); break;
        case 'e': if (targets.length) { e.preventDefault(); void act(targets, folder === 'all' || !targets[0].in_inbox ? 'unarchive' : 'archive'); if (open) setOpenKey(null); setChecked(new Set()); } break;
        case '#': case 'Delete': if (targets.length) { e.preventDefault(); void act(targets, folder === 'trash' ? 'untrash' : 'trash'); if (open) setOpenKey(null); setChecked(new Set()); } break;
        case 's': if (targets.length) { e.preventDefault(); void act(targets, targets.every((t) => t.starred) ? 'unstar' : 'star', { quiet: true }); } break;
        case 'I': if (targets.length) { e.preventDefault(); void act(targets, 'read'); } break;
        case 'U': if (targets.length) { e.preventDefault(); void act(targets, 'unread'); if (open) setOpenKey(null); } break;
        case 'x': if (!open && shown[cursor]) { e.preventDefault(); const k = shown[cursor].key; setChecked((c) => { const n = new Set(c); if (n.has(k)) n.delete(k); else n.add(k); return n; }); } break;
        case 'r': if (open) { e.preventDefault(); void startReply(open, 'reply'); } break;
        case 'a': if (open) { e.preventDefault(); void startReply(open, 'replyAll'); } break;
        case 'f': if (open) { e.preventDefault(); void startReply(open, 'forward'); } break;
        case 'c': e.preventDefault(); newMessage(); break;
        case '/': e.preventDefault(); searchRef.current?.focus(); break;
        case 'g': gPressed.current = now; break;
        case '?': e.preventDefault(); setHelp((h) => !h); break;
        case 'R': e.preventDefault(); setRefreshing(true); void load({ refresh: true }).finally(() => setRefreshing(false)); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------- render ----------
  const vault = inboxState.status === 'ready' ? `${inboxState.data.vault} / ${inboxState.data.root}` : undefined;
  const counts = list ? { '/inbox': { n: list.counts.unread, label: `${list.counts.unread} unread` } } : undefined;

  if (!list) {
    return (
      <>
        <TopBar current="/inbox" vault={vault} />
        {failed ? (
          failed.status === 503
            ? <Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p></Message>
            : <Message title="Can't reach your mail"><p>{failed.message}</p><p><button type="button" className="btn" onClick={() => void load()}>Try again</button></p></Message>
        ) : <Loading label="Loading your mail" columns="2fr 4fr 6fr" />}
      </>
    );
  }

  const folderCount = (f: Folder) => (f === 'inbox' ? list.counts.unread : f === 'drafts' ? drafts.length : f === 'snoozed' ? list.counts.snoozed : 0);
  const allChecked = shown.length > 0 && shown.every((t) => checked.has(t.key));
  const busyLine = list.unreachable.length ? `Couldn’t reach ${list.unreachable.map((u) => u.inbox).join(', ')}: ${list.unreachable[0].error}` : null;

  return (
    <>
      <TopBar current="/inbox" counts={counts} vault={vault} />
      <main className={`frame ${s.frame}`} data-reading={open ? '' : undefined}>
        <header className={`page-head ${s.head}`}>
          <h1 className="page-title">Your <em>inbox</em></h1>
          {tabs}
          <span className="meta">{list.counts.unread ? `${list.counts.unread} unread` : 'All read'} · <button type="button" className={s.metaBtn} onClick={() => setHelp(true)}>Shortcuts <kbd>?</kbd></button></span>
        </header>

        <nav className={s.rail} aria-label="Mail folders">
          <button type="button" className="btn" data-primary onClick={() => newMessage()}><Icon name="pen" />Compose</button>
          <ul className={s.folders}>
            {FOLDERS.map((f) => {
              const n = folderCount(f.id);
              return (
                <li key={f.id}>
                  <button type="button" className={s.folder} aria-current={folder === f.id && !query ? 'page' : undefined} onClick={() => { setFolder(f.id); setOpenKey(null); setQuery(''); }}>
                    <Icon name={FOLDER_ICON[f.id]} /><span>{f.label}</span>{n > 0 && <b>{n}</b>}
                  </button>
                </li>
              );
            })}
          </ul>
          {list.inboxes.length > 1 && (
            <div className={s.inboxes}>
              <span className={s.railLabel}>Inboxes</span>
              <button type="button" className={s.folder} aria-pressed={!inboxFilter} onClick={() => setInboxFilter('')}><span>All inboxes</span></button>
              {list.inboxes.map((i) => (
                <button key={i.name} type="button" className={s.folder} aria-pressed={inboxFilter === i.name} onClick={() => setInboxFilter(inboxFilter === i.name ? '' : i.name)} title={i.from}>
                  <span>{i.name}</span>
                </button>
              ))}
            </div>
          )}
          <div className={s.railFoot}>
            {list.inboxes.map((i) => (
              <button key={i.name} type="button" className="textlink" data-quiet onClick={() => setSigFor(i.name)}>Signature{list.inboxes.length > 1 ? ` · ${i.name}` : ''}</button>
            ))}
            {list.connector_inboxes.length > 0 && <p className={s.railNote}>{list.connector_inboxes.join(', ')} {list.connector_inboxes.length === 1 ? 'is' : 'are'} read by Claude through its connector, so {list.connector_inboxes.length === 1 ? 'it shows' : 'they show'} under Triage.</p>}
          </div>
        </nav>

        <section className={s.listPane} aria-label={query ? 'Search results' : FOLDERS.find((f) => f.id === folder)?.label}>
          <div className={s.search}>
            <Icon name="search" />
            <input ref={searchRef} type="search" className={s.searchInput} placeholder="Search mail   from: is:unread has:attachment" value={query}
              onChange={(e) => { setQuery(e.target.value); setOpenKey(null); setCursor(0); }} aria-label="Search mail" />
            {query && <button type="button" className={s.iconBtn} onClick={() => setQuery('')} aria-label="Clear search"><Icon name="x" /></button>}
          </div>
          <div className={s.toolbar} role="toolbar" aria-label="Conversation actions">
            <label className={s.check} title="Select all">
              <input type="checkbox" checked={allChecked} ref={(el) => { if (el) el.indeterminate = checked.size > 0 && !allChecked; }}
                onChange={() => setChecked(allChecked ? new Set() : new Set(shown.map((t) => t.key)))} aria-label="Select all" />
            </label>
            {checkedThreads.length > 0 ? (
              <>
                <ToolBtn icon="archive" label={folder === 'all' ? 'Move to Inbox' : 'Archive'} onClick={() => { void act(checkedThreads, folder === 'all' ? 'unarchive' : 'archive'); setChecked(new Set()); }} />
                <ToolBtn icon="trash" label={folder === 'trash' ? 'Restore' : 'Delete'} onClick={() => { void act(checkedThreads, folder === 'trash' ? 'untrash' : 'trash'); setChecked(new Set()); }} />
                <ToolBtn icon="read" label="Mark read" onClick={() => void act(checkedThreads, 'read')} />
                <ToolBtn icon="unread" label="Mark unread" onClick={() => void act(checkedThreads, 'unread')} />
                <ToolBtn icon="star" label="Star" onClick={() => void act(checkedThreads, 'star', { quiet: true })} />
                <span className={s.selCount}>{checkedThreads.length} selected</span>
              </>
            ) : (
              <>
                <ToolBtn icon="refresh" label="Check for mail" busy={refreshing} onClick={() => { setRefreshing(true); void load({ refresh: true }).finally(() => setRefreshing(false)); }} />
                {folder === 'inbox' && list.counts.unread > 0 && <ToolBtn icon="read" label="Mark all read" onClick={() => void act(shown.filter((t) => t.unread > 0), 'read')} />}
                <span className={s.selCount}>{folder === 'drafts' && !query ? `${drafts.length} draft${drafts.length === 1 ? '' : 's'}` : `${shown.length} conversation${shown.length === 1 ? '' : 's'}`}</span>
              </>
            )}
          </div>
          {busyLine && <p className={s.warn} role="status">{busyLine}</p>}
          {list.warnings.map((w) => <p key={w.inbox} className={s.note}>{w.message}</p>)}

          {folder === 'drafts' && !query ? (
            drafts.length ? (
              <ul className={s.threads} data-rows>
                {drafts.map((d) => (
                  <li key={d.path} className={s.row}>
                    <button type="button" className={s.rowMain} data-open onClick={() => void openDraft(d.path)}>
                      <span className={s.who}><span className={s.draftTag}>Draft</span>{d.to ? displayName(d.to.split(',')[0].replace(/\[\[|\]\]/g, '')) : 'No recipient'}</span>
                      <span className={s.subj}><b>{d.subject || d.title}</b></span>
                      <time className={s.when}>{d.created ? listTime(d.created.length > 10 ? new Date(d.created.replace(' ', 'T')).toISOString() : d.created) : ''}</time>
                    </button>
                  </li>
                ))}
              </ul>
            ) : <p className={`empty ${s.emptyList}`}>No drafts. Drafts you or Claude save land in your vault and show here.</p>
          ) : shown.length ? (
            <ul className={s.threads} ref={listRef} data-rows>
              {shown.map((t, i) => (
                <ThreadRow key={t.key} t={t} cursor={i === cursor} open={t.key === openKey} checked={checked.has(t.key)} multiInbox={list.inboxes.length > 1 && !inboxFilter} folder={folder}
                  onOpen={() => openThread(t)}
                  onCheck={() => setChecked((c) => { const n = new Set(c); if (n.has(t.key)) n.delete(t.key); else n.add(t.key); return n; })}
                  onStar={() => void act([t], t.starred ? 'unstar' : 'star', { quiet: true })}
                  onArchive={() => void act([t], folder === 'all' && !t.in_inbox ? 'unarchive' : 'archive')}
                  onTrash={() => void act([t], folder === 'trash' ? 'untrash' : 'trash')}
                  onRead={() => void act([t], t.unread ? 'read' : 'unread', { quiet: true })} />
              ))}
            </ul>
          ) : (
            <p className={`empty ${s.emptyList}`}>
              {query ? <>Nothing matches &ldquo;{query}&rdquo;.</> : folder === 'inbox' ? 'Inbox zero. Nothing new is waiting on you.' : folder === 'starred' ? 'No starred mail. Star a conversation to keep it close.' : folder === 'snoozed' ? 'Nothing snoozed.' : folder === 'trash' ? 'Trash is empty.' : folder === 'sent' ? 'Nothing sent yet.' : 'No mail yet.'}
            </p>
          )}
          {list.has_more && folder !== 'drafts' && (
            <button type="button" className={`btn ${s.more}`} data-small disabled={loadingMore} onClick={() => { setLoadingMore(true); void load({ more: true }).finally(() => setLoadingMore(false)); }}>
              {loadingMore ? 'Loading' : 'Load older mail'}{loadingMore && <span className="busy" aria-hidden="true"><i /><i /><i /></span>}
            </button>
          )}
        </section>

        <section className={s.readPane} aria-label="Conversation">
          {open ? (
            <Reader key={open.key} t={open} list={list} bodies={bodies.current} fetchBody={fetchBody} folder={folder}
              onBack={closeThread}
              onAct={(a, opts) => { void act([open], a, opts); if (['archive', 'trash', 'untrash', 'unarchive', 'snooze'].includes(a)) { const next = shown[cursor + 1] || shown[cursor - 1]; if (next && next.key !== open.key) openThread(next); else setOpenKey(null); } if (a === 'unread') setOpenKey(null); }}
              onReply={(mode, m) => void startReply(open, mode, m)}
              reply={reply && reply.inbox === open.inbox ? (
                <Composer key={reply.key} init={reply} list={list} suggestions={suggestions} docked={false} onClose={() => setReply(null)}
                  onSent={(to) => { setReply(null); toast({ text: `Sent to ${to}.`, tone: 'ok' }); void load({ refresh: true }); }} />
              ) : null} />
          ) : (
            <div className={s.idle}>
              <p className={s.idleLine}>{list.counts.unread ? <>{list.counts.unread} <em>unread</em> {list.counts.unread === 1 ? 'conversation' : 'conversations'}</> : <>Nothing <em>new</em></>}</p>
              <p className="sub">Pick a conversation, or press <kbd>j</kbd> <kbd>k</kbd> to move and <kbd>o</kbd> to open. <kbd>c</kbd> writes a new message.</p>
              <p className="sub">{sendLine(list)}</p>
            </div>
          )}
        </section>
      </main>

      {compose && (
        <Composer key={compose.key} init={compose} list={list} suggestions={suggestions} docked onClose={() => setCompose(null)}
          onSent={(to) => { setCompose(null); toast({ text: `Sent to ${to}.`, tone: 'ok' }); void load({ refresh: true }); }} />
      )}

      <div className={s.toasts} aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={s.toast} data-tone={t.tone}>
            <span>{t.text}</span>
            {t.undo && <button type="button" className="textlink" onClick={() => { t.undo!(); setToasts((x) => x.filter((y) => y.id !== t.id)); }}>Undo</button>}
          </div>
        ))}
      </div>

      {help && <ShortcutHelp onClose={() => setHelp(false)} />}
      {sigFor && <SignatureEditor inbox={sigFor} onClose={() => setSigFor(null)} />}
    </>
  );
}

function sendLine(l: MailList): string {
  if (l.email_mode === 'draft_only') return 'Email is locked to drafts: you can write and save drafts here, but nothing sends.';
  if (l.permission_send_email === 'off') return 'Sending is off (Settings → Permissions): you can write and save drafts here.';
  if (l.permission_send_email === 'ask') return 'Sending asks first: each message shows a confirm step before it goes.';
  return 'Messages send when you press Send, after a few seconds to undo.';
}

function ToolBtn({ icon, label, onClick, busy }: { icon: IconName; label: string; onClick: () => void; busy?: boolean }) {
  return (
    <button type="button" className={s.toolBtn} onClick={onClick} aria-label={label} title={label} aria-busy={busy || undefined} data-spin={busy || undefined}>
      <Icon name={icon} />
    </button>
  );
}

function People({ t }: { t: MailThread }) {
  const names = t.people.map((p) => (p.me ? 'me' : p.name || p.address.split('@')[0]));
  const shown = names.length > 3 ? [names[0], '…', ...names.slice(-2)] : names;
  return <>{shown.join(', ')}{t.count > 1 && <small className={s.count}>{t.count}</small>}</>;
}

function ThreadRow({ t, cursor, open, checked, multiInbox, folder, onOpen, onCheck, onStar, onArchive, onTrash, onRead }: {
  t: MailThread; cursor: boolean; open: boolean; checked: boolean; multiInbox: boolean; folder: Folder;
  onOpen: () => void; onCheck: () => void; onStar: () => void; onArchive: () => void; onTrash: () => void; onRead: () => void;
}) {
  return (
    <li className={s.row} data-unread={t.unread > 0 || undefined} data-cursor={cursor || undefined} data-open={open || undefined} data-checked={checked || undefined}>
      <label className={s.check}><input type="checkbox" checked={checked} onChange={onCheck} aria-label={`Select “${t.subject || '(no subject)'}”`} /></label>
      <button type="button" className={s.star} data-on={t.starred || undefined} onClick={onStar} aria-pressed={t.starred} aria-label={t.starred ? 'Unstar' : 'Star'}><Icon name="star" filled={t.starred} /></button>
      <button type="button" className={s.rowMain} data-open onClick={onOpen} aria-current={open || undefined}>
        <span className={s.who}>{t.unread > 0 && <i className={s.dot} aria-label="Unread" />}<People t={t} /></span>
        <span className={s.subj}>
          {multiInbox && <span className={s.inboxTag}>{t.inbox}</span>}
          <b>{t.subject || '(no subject)'}</b>
          {t.snippet && <span className={s.snip}> — {t.snippet}</span>}
        </span>
        <span className={s.meta}>
          {t.attachments && <Icon name="clip" size={14} />}
          {t.snoozed_until && folder === 'snoozed' ? <time className={s.when} title={fullTime(t.snoozed_until)}><Icon name="clock" size={13} /> {listTime(t.snoozed_until)}</time>
            : <time className={s.when} dateTime={t.last_at || undefined} title={fullTime(t.last_at)}>{listTime(t.last_at)}</time>}
        </span>
      </button>
      <span className={s.hoverActs}>
        <button type="button" className={s.iconBtn} onClick={onArchive} aria-label={folder === 'all' && !t.in_inbox ? 'Move to Inbox' : 'Archive'} title={folder === 'all' && !t.in_inbox ? 'Move to Inbox' : 'Archive (e)'}><Icon name={folder === 'all' && !t.in_inbox ? 'inbox' : 'archive'} /></button>
        <button type="button" className={s.iconBtn} onClick={onTrash} aria-label={folder === 'trash' ? 'Restore' : 'Delete'} title={folder === 'trash' ? 'Restore' : 'Delete (#)'}><Icon name="trash" /></button>
        <button type="button" className={s.iconBtn} onClick={onRead} aria-label={t.unread ? 'Mark read' : 'Mark unread'} title={t.unread ? 'Mark read' : 'Mark unread'}><Icon name={t.unread ? 'read' : 'unread'} /></button>
      </span>
    </li>
  );
}

function Reader({ t, list, bodies, fetchBody, folder, onBack, onAct, onReply, reply }: {
  t: MailThread; list: MailList; bodies: Map<string, MailMessage>; fetchBody: (inbox: string, m: MailItem) => Promise<MailMessage>; folder: Folder;
  onBack: () => void; onAct: (a: StateAction, opts?: { until?: string; label?: string }) => void; onReply: (mode: 'reply' | 'replyAll' | 'forward', m?: MailItem) => void; reply: ReactNode;
}) {
  const last = t.messages.length - 1;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(t.messages.filter((m, i) => i === last || !m.read).map((m) => m.id)));
  const [snooze, setSnooze] = useState(false);
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => { head.current?.focus({ preventScroll: true }); }, []);
  const hidden = t.messages.length > 4 ? t.messages.slice(1, -2).filter((m) => !expanded.has(m.id)) : [];
  const [showAll, setShowAll] = useState(false);
  const replyAllUseful = t.messages.some((m) => m.to.length + m.cc.length > 1);

  return (
    <article className={s.reader}>
      <div className={s.readBar} role="toolbar" aria-label="Conversation actions">
        <button type="button" className={`${s.toolBtn} ${s.backBtn}`} onClick={onBack} aria-label="Back to the list" title="Back (u)"><Icon name="back" /></button>
        {t.trashed
          ? <ToolBtn icon="inbox" label="Restore" onClick={() => onAct('untrash')} />
          : t.in_inbox || t.snoozed_until ? <ToolBtn icon="archive" label="Archive (e)" onClick={() => onAct('archive')} /> : <ToolBtn icon="inbox" label="Move to Inbox" onClick={() => onAct('unarchive')} />}
        {!t.trashed && <ToolBtn icon="trash" label="Delete (#)" onClick={() => onAct('trash')} />}
        <ToolBtn icon="unread" label="Mark unread (U)" onClick={() => onAct('unread')} />
        <span className={s.menuWrap}>
          <ToolBtn icon="clock" label="Snooze" onClick={() => setSnooze((x) => !x)} />
          {snooze && (
            <ul className={s.menu} role="menu" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setSnooze(false); } }}>
              {t.snoozed_until && <li><button type="button" role="menuitem" onClick={() => { setSnooze(false); onAct('unsnooze'); }}>Unsnooze</button></li>}
              {snoozeChoices().map((c, i) => (
                <li key={c.label}><button type="button" role="menuitem" autoFocus={i === 0} onClick={() => { setSnooze(false); onAct('snooze', { until: c.at.toISOString(), label: `Snoozed until ${fullTime(c.at.toISOString())}.` }); }}>
                  <span>{c.label}</span><small>{c.at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</small>
                </button></li>
              ))}
            </ul>
          )}
        </span>
        <button type="button" className={s.toolBtn} data-on={t.starred || undefined} onClick={() => onAct(t.starred ? 'unstar' : 'star')} aria-pressed={t.starred} aria-label={t.starred ? 'Unstar (s)' : 'Star (s)'} title={t.starred ? 'Unstar (s)' : 'Star (s)'}><Icon name="star" filled={t.starred} /></button>
        <span className={s.grow} />
        {list.inboxes.length > 1 && <span className={s.inboxTag}>{t.inbox}</span>}
      </div>

      <h2 className={s.readSubject} tabIndex={-1} ref={head}>{t.subject || '(no subject)'}</h2>
      {t.snoozed_until && <p className={s.note}><Icon name="clock" size={13} /> Snoozed until {fullTime(t.snoozed_until)}{folder !== 'snoozed' ? '' : ''}.</p>}

      <ol className={s.msgs}>
        {t.messages.map((m, i) => {
          if (!showAll && hidden.length && hidden[0].id === m.id) {
            return <li key="more" className={s.collapsedMore}><button type="button" className="textlink" onClick={() => setShowAll(true)}>{hidden.length} older message{hidden.length === 1 ? '' : 's'}</button></li>;
          }
          if (!showAll && hidden.some((h) => h.id === m.id)) return null;
          const isOpen = expanded.has(m.id);
          return (
            <MessageView key={m.id} m={m} inbox={t.inbox} open={isOpen} lastOne={i === last} body={bodies.get(`${t.inbox}:${m.kind}:${m.id}`)} fetchBody={fetchBody}
              toggle={() => setExpanded((x) => { const n = new Set(x); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })}
              onReply={(mode) => onReply(mode, m)} replyAll={replyAllUseful} />
          );
        })}
      </ol>

      {reply ?? (
        <div className={s.replyBar}>
          <button type="button" className="btn" onClick={() => onReply('reply')}><Icon name="reply" />Reply</button>
          {replyAllUseful && <button type="button" className="btn" onClick={() => onReply('replyAll')}><Icon name="replyAll" />Reply all</button>}
          <button type="button" className="btn" onClick={() => onReply('forward')}><Icon name="forward" />Forward</button>
        </div>
      )}
    </article>
  );
}

function MessageView({ m, inbox, open, lastOne, body, fetchBody, toggle, onReply, replyAll }: {
  m: MailItem; inbox: string; open: boolean; lastOne: boolean; body?: MailMessage; fetchBody: (inbox: string, m: MailItem) => Promise<MailMessage>;
  toggle: () => void; onReply: (mode: 'reply' | 'replyAll' | 'forward') => void; replyAll: boolean;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  useEffect(() => { if (open && !body) fetchBody(inbox, m).catch((e: Error) => setErr(e.message)); }, [open, body, inbox, m, fetchBody]);
  const me = m.kind === 'sent' || m.from_self;
  const auth = body?.authentication;
  const failedAuth = auth && [auth.spf, auth.dkim, auth.dmarc].some((x) => x === 'fail');
  return (
    <li className={s.msg} data-open={open || undefined}>
      <div className={s.msgHead}>
        <button type="button" className={s.msgToggle} onClick={toggle} aria-expanded={open}>
          <span className={s.avatar} aria-hidden="true" data-me={me || undefined}>{(me ? 'Me' : displayName(m.from)).slice(0, 1).toUpperCase()}</span>
          <span className={s.msgWho}>
            <b>{me ? 'Me' : displayName(m.from)}</b>
            {!me && <small>{bare(m.from)}</small>}
            {!open && <span className={s.msgSnip}>{body ? splitQuoted(body.text).own.replace(/\s+/g, ' ').slice(0, 140) : ''}</span>}
          </span>
        </button>
        <span className={s.msgMeta}>
          {m.attachments.some((a) => !a.inline) && <Icon name="clip" size={14} />}
          {m.kind === 'sent' && m.last_event && <span className="tag" data-tone={/bounce|complain|fail/.test(m.last_event) ? 'alert' : m.last_event === 'delivered' || m.last_event === 'opened' || m.last_event === 'clicked' ? 'ok' : undefined}>{m.last_event.replace(/_/g, ' ')}</span>}
          <time title={fullTime(m.at)} dateTime={m.at || undefined}>{listTime(m.at)}</time>
          {open && <button type="button" className={s.iconBtn} onClick={() => onReply('reply')} aria-label="Reply to this message" title="Reply"><Icon name="reply" /></button>}
        </span>
      </div>
      {open && (
        <div className={s.msgBody}>
          <button type="button" className={s.toLine} onClick={() => setDetails((d) => !d)} aria-expanded={details}>
            to {m.to.map((a) => (bare(a) && displayName(a))).join(', ') || '—'}{m.cc.length ? `, cc ${m.cc.map(displayName).join(', ')}` : ''} <Icon name={details ? 'up' : 'down'} size={12} />
          </button>
          {details && (
            <dl className={s.headers}>
              <dt>From</dt><dd>{m.from}</dd>
              <dt>To</dt><dd>{m.to.join(', ') || '—'}</dd>
              {m.cc.length > 0 && <><dt>Cc</dt><dd>{m.cc.join(', ')}</dd></>}
              {body?.reply_to && body.reply_to.length > 0 && <><dt>Reply-To</dt><dd>{body.reply_to.join(', ')}</dd></>}
              <dt>Date</dt><dd>{fullTime(m.at)}</dd>
              <dt>Subject</dt><dd>{m.subject}</dd>
              {auth && <><dt>Checks</dt><dd>{(['spf', 'dkim', 'dmarc'] as const).map((k) => auth[k] && <span key={k} className="tag" data-tone={auth[k] === 'pass' ? 'ok' : auth[k] === 'fail' ? 'alert' : undefined}>{k} {auth[k]}</span>)}</dd></>}
            </dl>
          )}
          {failedAuth && <p className={s.warn} role="note"><Icon name="shield" size={14} /> This message failed the sender checks (SPF, DKIM or DMARC): it may not be from who it says. Be careful with its links and attachments.</p>}
          {err ? <p className={s.warn}>{err}</p> : !body ? <p className="sub">Loading the message<span className="busy" aria-hidden="true"><i /><i /><i /></span></p> : <Body b={body} />}
          {body && body.attachments.filter((a) => !a.inline).length > 0 && (
            <ul className={s.atts} aria-label="Attachments">
              {body.attachments.filter((a) => !a.inline).map((a) => (
                <li key={a.id}>
                  {body.kind === 'received' ? (
                    <a className={s.attChip} href={`/api/mail/attachment?inbox=${encodeURIComponent(inbox)}&id=${encodeURIComponent(m.id)}&att=${encodeURIComponent(a.id)}`} target="_blank" rel="noopener noreferrer" title={`Download ${a.filename}`}>
                      <Icon name={/^image\//.test(a.content_type) ? 'image' : 'file'} /><span>{a.filename}</span><small>{sizeOf(a.size)}</small>
                    </a>
                  ) : <span className={s.attChip}><Icon name="file" /><span>{a.filename}</span><small>{sizeOf(a.size)}</small></span>}
                </li>
              ))}
            </ul>
          )}
          {lastOne || <div className={s.msgActs}>
            <button type="button" className="btn" data-small onClick={() => onReply('reply')}><Icon name="reply" />Reply</button>
            {replyAll && <button type="button" className="btn" data-small onClick={() => onReply('replyAll')}><Icon name="replyAll" />Reply all</button>}
            <button type="button" className="btn" data-small onClick={() => onReply('forward')}><Icon name="forward" />Forward</button>
          </div>}
        </div>
      )}
    </li>
  );
}

// Plain text with links and the quoted history folded; HTML in a sandboxed frame.
function Body({ b }: { b: MailMessage }) {
  const [asText, setAsText] = useState(false);
  const [images, setImages] = useState(false);
  if (b.html && !asText) {
    return (
      <>
        {(b.remote_images > 0 || b.text) && (
          <p className={s.bodyBar}>
            {b.remote_images > 0 && !images && <>Remote images are hidden, so the sender can&rsquo;t see that you opened this. <button type="button" className="textlink" onClick={() => setImages(true)}>Show images</button></>}
            {b.text && <button type="button" className="textlink" data-quiet onClick={() => setAsText(true)}>Plain text</button>}
          </p>
        )}
        <HtmlFrame html={b.html} images={images} />
      </>
    );
  }
  return (
    <>
      {b.html && <p className={s.bodyBar}><button type="button" className="textlink" data-quiet onClick={() => setAsText(false)}>Formatted</button></p>}
      <TextBody text={b.text} />
    </>
  );
}

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g;
function linkify(text: string): ReactNode[] {
  const out: ReactNode[] = []; let last = 0; let m: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(<a key={m.index} href={m[0]} target="_blank" rel="noopener noreferrer">{m[0]}</a>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
function TextBody({ text }: { text: string }) {
  const { own, quoted } = splitQuoted(text || '');
  const [more, setMore] = useState(false);
  return (
    <div className={s.text}>
      {own.trim() ? linkify(own) : <span className="sub">(No text)</span>}
      {quoted && (
        <>
          <button type="button" className={s.quoteBtn} onClick={() => setMore((x) => !x)} aria-expanded={more} aria-label={more ? 'Hide quoted text' : 'Show quoted text'} title={more ? 'Hide quoted text' : 'Show quoted text'}><Icon name="more" /></button>
          {more && <div className={s.quoted}>{linkify(quoted)}</div>}
        </>
      )}
    </div>
  );
}

// Email HTML is designed for a white page, so the frame is paper whatever the palette. The frame
// runs no scripts (no allow-scripts), and its own policy blocks remote images until `images`.
function HtmlFrame({ html, images }: { html: string; images: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [h, setH] = useState(160);
  const doc = useMemo(() => {
    const csp = `default-src 'none'; img-src data: cid:${images ? ' https: http:' : ''}; style-src 'unsafe-inline'; font-src data:`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="color-scheme" content="light"><style>html,body{margin:0;background:#fff;color:#1a1a1a}body{padding:20px 22px;font:15px/1.5 -apple-system,system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}a{color:#1a56c4}</style></head><body>${html}</body></html>`;
  }, [html, images]);
  const fit = useCallback(() => {
    const d = ref.current?.contentDocument;
    if (!d?.documentElement) return;
    setH(Math.min(20000, Math.max(80, d.documentElement.scrollHeight)));
  }, []);
  useEffect(() => {
    const f = ref.current; if (!f) return;
    let ro: ResizeObserver | null = null;
    const onLoad = () => { fit(); const d = f.contentDocument; if (d?.body && 'ResizeObserver' in window) { ro = new ResizeObserver(fit); ro.observe(d.body); } };
    f.addEventListener('load', onLoad);
    return () => { f.removeEventListener('load', onLoad); ro?.disconnect(); };
  }, [doc, fit]);
  return <iframe ref={ref} className={s.frameHtml} title="Message" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} style={{ height: h }} referrerPolicy="no-referrer" />;
}

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const rows: [string, string][] = [
    ['c', 'Compose'], ['/', 'Search'], ['j / k', 'Next / previous conversation'], ['o or Enter', 'Open'], ['u or Esc', 'Back to the list'],
    ['e', 'Archive'], ['#', 'Delete'], ['s', 'Star'], ['x', 'Select'], ['Shift I / Shift U', 'Mark read / unread'],
    ['r', 'Reply'], ['a', 'Reply all'], ['f', 'Forward'], ['⌘ Enter', 'Send (while writing)'], ['⌘ S', 'Save draft (while writing)'],
    ['g then i, s, z, t, d, a', 'Inbox, Starred, Snoozed, Sent, Drafts, All mail'], ['Shift R', 'Check for mail'], ['?', 'This list'],
  ];
  return (
    <div className={s.scrim} onClick={onClose}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="kbd-h" tabIndex={-1} ref={ref} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
        <h2 id="kbd-h" className="plabel"><span>Keyboard shortcuts</span><button type="button" className={s.iconBtn} onClick={onClose} aria-label="Close"><Icon name="x" /></button></h2>
        <dl className={s.kbdList}>{rows.map(([k, v]) => <Fragment key={k}><dt>{k.split(' ').map((x, i) => (['/', 'or', 'then', ','].includes(x) || x.endsWith(',') && x.length > 2 ? <span key={i}> {x} </span> : <kbd key={i}>{x.replace(/,$/, '')}</kbd>))}</dt><dd>{v}</dd></Fragment>)}</dl>
      </div>
    </div>
  );
}

function SignatureEditor({ inbox, onClose }: { inbox: string; onClose: () => void }) {
  const [v, setV] = useState(() => getSignature(inbox));
  return (
    <div className={s.scrim} onClick={onClose}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="sig-h" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
        <h2 id="sig-h" className="plabel"><span>Signature · {inbox}</span><button type="button" className={s.iconBtn} onClick={onClose} aria-label="Close"><Icon name="x" /></button></h2>
        <p className="sub">Added under new messages and replies from this inbox. Kept in this browser only.</p>
        <textarea className={s.cText} value={v} onChange={(e) => setV(e.target.value)} rows={5} autoFocus aria-label="Signature" />
        <div className="toolbar">
          <button type="button" className="btn" data-small data-primary onClick={() => { setSignature(inbox, v); onClose(); }}>Save signature</button>
          <button type="button" className="btn" data-small onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
