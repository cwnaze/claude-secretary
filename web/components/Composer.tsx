'use client';

// Writing mail from the Inbox page: new, reply, reply all, forward, or a held draft.
// Sending goes to POST /api/mail/send, which runs `sec email send`'s code with its gate: off
// refuses, ask needs this page's confirm step (the only place confirmed: true is set), and
// draft-only refuses everything. Every send waits a few seconds with an Undo first. Drafts are
// notes in the vault (POST /api/mail/draft). What's being written is also kept in this browser
// until it is sent or discarded, so a closed tab loses nothing.

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as RKE } from 'react';
import type { Level } from '@/lib/types';
import { bare, displayName, getSignature, isEmail, mailPost, sizeOf, type MailList } from '@/lib/mail';
import { Icon } from './MailIcon';
import s from './Mail.module.css';

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft';
export interface ComposeInit {
  mode: ComposeMode; inbox: string; to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; text?: string;
  reply_to_id?: string; forward_of?: string; forward_attachments?: number; draft_path?: string; key: string;
}
type Att = { filename: string; content: string; content_type: string; size: number };

const UNDO_S = 5;
const MAX_BYTES = 10 * 1024 * 1024;
const MODE_LABEL: Record<ComposeMode, string> = { new: 'New message', reply: 'Reply', replyAll: 'Reply all', forward: 'Forward', draft: 'Draft' };

function stored(key: string): Partial<ComposeInit> | null {
  try { return JSON.parse(localStorage.getItem(`mail-compose:${key}`) || 'null'); } catch { return null; }
}

export function Composer({ init, list, suggestions, docked, onClose, onSent }: {
  init: ComposeInit; list: MailList; suggestions: string[]; docked: boolean; onClose: () => void; onSent: (to: string, inbox: string) => void;
}) {
  const saved = useMemo(() => stored(init.key), [init.key]);
  const start = { ...init, ...(saved || {}) };
  const sig = getSignature(init.inbox);
  const [inbox, setInbox] = useState(start.inbox);
  const [to, setTo] = useState<string[]>(start.to ?? []);
  const [cc, setCc] = useState<string[]>(start.cc ?? []);
  const [bcc, setBcc] = useState<string[]>(start.bcc ?? []);
  const [showCc, setShowCc] = useState((start.cc ?? []).length > 0 || (start.bcc ?? []).length > 0);
  const [subject, setSubject] = useState(start.subject ?? '');
  const [text, setText] = useState(saved?.text ?? (sig && init.mode !== 'draft' ? `${init.text?.startsWith('\n') ? '' : ''}\n\n-- \n${sig}${init.text ?? ''}` : init.text ?? ''));
  const [atts, setAtts] = useState<Att[]>([]);
  const [fwdAtts, setFwdAtts] = useState(true);
  const [draftPath, setDraftPath] = useState(init.draft_path ?? '');
  const [phase, setPhase] = useState<'edit' | 'confirm' | 'countdown' | 'sending'>('edit');
  const [left, setLeft] = useState(UNDO_S);
  const [note, setNote] = useState<{ tone: 'ok' | 'alert' | 'muted'; text: string } | null>(null);
  const [min, setMin] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const fileIn = useRef<HTMLInputElement>(null);
  const id = useId();

  const level: Level = list.permission_send_email;
  const locked = list.email_mode === 'draft_only';
  const canSend = !locked && level !== 'off';
  const from = list.inboxes.find((i) => i.name === inbox)?.from || inbox;

  // Keep what's written in this browser.
  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(`mail-compose:${init.key}`, JSON.stringify({ inbox, to, cc, bcc, subject, text, mode: init.mode, reply_to_id: init.reply_to_id, forward_of: init.forward_of, draft_path: draftPath, at: Date.now() })); } catch { /* storage blocked */ }
    }, 400);
    return () => clearTimeout(t);
  }, [init.key, init.mode, init.reply_to_id, init.forward_of, inbox, to, cc, bcc, subject, text, draftPath]);
  const forget = useCallback(() => { try { localStorage.removeItem(`mail-compose:${init.key}`); } catch { /* storage blocked */ } }, [init.key]);

  useEffect(() => {
    if (init.mode === 'new' || init.mode === 'forward') { if (!to.length) { first.current?.focus(); return; } }
    const b = body.current;
    if (b) { b.focus(); b.setSelectionRange(0, 0); b.scrollTop = 0; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  const recipients = [...to, ...cc, ...bcc];
  const invalid = recipients.filter((a) => !isEmail(a));
  const totalBytes = atts.reduce((t, a) => t + a.size, 0);

  const addFiles = async (files: FileList | null) => {
    if (!files) return;
    const next: Att[] = [];
    for (const f of Array.from(files)) {
      if (atts.length + next.length >= 10) { setNote({ tone: 'alert', text: 'At most 10 attachments.' }); break; }
      if (totalBytes + next.reduce((t, a) => t + a.size, 0) + f.size > MAX_BYTES) { setNote({ tone: 'alert', text: `${f.name} is too big: attachments can total 10 MB.` }); continue; }
      const content = await new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ''));
        r.onerror = () => rej(r.error);
        r.readAsDataURL(f);
      }).catch(() => '');
      if (content) next.push({ filename: f.name.replace(/[/\\\u0000-\u001f]/g, '_').slice(0, 200) || 'file', content, content_type: f.type || 'application/octet-stream', size: f.size });
    }
    setAtts((a) => [...a, ...next]);
  };

  const check = (): string | null => {
    if (!recipients.length) return 'Add at least one recipient.';
    if (invalid.length) return `Not an email address: ${invalid.join(', ')}`;
    return null;
  };

  const doSend = async () => {
    setPhase('sending');
    const r = await mailPost<{ sent: boolean; to: string[] }>('send', {
      inbox, to, cc, bcc, subject, text,
      ...(init.reply_to_id ? { reply_to_id: init.reply_to_id } : {}),
      ...(init.forward_of ? { forward_of: init.forward_of, include_attachments: fwdAtts && (init.forward_attachments ?? 0) > 0 } : {}),
      ...(atts.length ? { attachments: atts.map(({ filename, content, content_type }) => ({ filename, content, content_type })) } : {}),
      ...(draftPath ? { draft_path: draftPath } : {}),
      ...(level === 'ask' ? { confirmed: true } : {}),
    });
    if (r.ok) { forget(); onSent(recipients.map(displayName).join(', '), inbox); return; }
    setPhase('edit');
    setNote({ tone: 'alert', text: r.message });
  };

  const startCountdown = () => {
    setPhase('countdown'); setLeft(UNDO_S);
    let n = UNDO_S;
    timer.current = setInterval(() => {
      n -= 1; setLeft(n);
      if (n <= 0) { if (timer.current) clearInterval(timer.current); timer.current = null; void doSend(); }
    }, 1000);
  };
  const undo = () => { if (timer.current) clearInterval(timer.current); timer.current = null; setPhase('edit'); setNote({ tone: 'muted', text: 'Not sent. Keep editing.' }); body.current?.focus(); };

  const send = () => {
    if (phase !== 'edit') return;
    const err = check();
    if (err) { setNote({ tone: 'alert', text: err }); return; }
    if (!canSend) { setNote({ tone: 'muted', text: locked ? 'Email is locked to drafts. Save it as a draft instead.' : 'Sending is off. Save it as a draft, or turn sending on in Settings.' }); return; }
    setNote(null);
    if (level === 'ask') setPhase('confirm'); else startCountdown();
  };

  const saveDraft = async () => {
    if (!to.length) { setNote({ tone: 'alert', text: 'A draft needs someone in To.' }); return; }
    if (!text.trim()) { setNote({ tone: 'alert', text: 'Write something first.' }); return; }
    const r = await mailPost<{ note: string }>('draft', { inbox, to, cc, subject: subject || '(no subject)', text, ...(init.reply_to_id ? { reply_to_id: init.reply_to_id } : {}), ...(draftPath ? { path: draftPath } : {}) });
    if (r.ok) { setDraftPath(r.data.note); setNote({ tone: 'ok', text: `Saved to your vault: ${r.data.note}` }); }
    else setNote({ tone: 'alert', text: r.message });
  };

  const discard = () => { forget(); onClose(); };

  const onKey = (e: RKE) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); send(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveDraft(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (phase === 'countdown') undo(); else if (phase === 'confirm') setPhase('edit'); else onClose(); }
  };

  const sendLabel = level === 'ask' ? 'Review & send' : 'Send';
  const busy = phase === 'sending';

  return (
    <section className={s.composer} data-docked={docked || undefined} data-min={min || undefined} aria-label={MODE_LABEL[init.mode]} onKeyDown={onKey}>
      <header className={s.composeHead}>
        <button type="button" className={s.composeTitle} onClick={() => docked && setMin((m) => !m)} aria-expanded={docked ? !min : undefined} disabled={!docked}>
          {subject.trim() || MODE_LABEL[init.mode]}
        </button>
        <span className={s.composeActs}>
          {docked && <button type="button" className={s.iconBtn} onClick={() => setMin((m) => !m)} aria-label={min ? 'Open the message' : 'Minimize'} title={min ? 'Open' : 'Minimize'}><Icon name={min ? 'up' : 'minus'} /></button>}
          <button type="button" className={s.iconBtn} onClick={onClose} aria-label="Close (kept in this browser)" title="Close. What you wrote is kept."><Icon name="x" /></button>
        </span>
      </header>
      {!min && (
        <div className={s.composeBody}>
          {list.inboxes.length > 1 ? (
            <label className={s.cRow}><span>From</span>
              <select className={s.cSelect} value={inbox} onChange={(e) => setInbox(e.target.value)}>
                {list.inboxes.map((i) => <option key={i.name} value={i.name}>{i.from || i.name}</option>)}
              </select>
            </label>
          ) : (
            <div className={s.cRow}><span>From</span><span className={s.cFrom}>{from}</span></div>
          )}
          <AddressField label="To" value={to} onChange={setTo} suggestions={suggestions} inputRef={first} extra={!showCc ? <button type="button" className={s.ccToggle} onClick={() => setShowCc(true)}>Cc Bcc</button> : null} />
          {showCc && <AddressField label="Cc" value={cc} onChange={setCc} suggestions={suggestions} />}
          {showCc && <AddressField label="Bcc" value={bcc} onChange={setBcc} suggestions={suggestions} />}
          <label className={s.cRow}><span>Subject</span>
            <input className={s.cInput} value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={300} aria-label="Subject" />
          </label>
          <label htmlFor={`${id}-body`} className="visually-hidden">Message</label>
          <textarea id={`${id}-body`} ref={body} className={s.cText} value={text} onChange={(e) => setText(e.target.value)} rows={docked ? 12 : 9} spellCheck />
          {(atts.length > 0 || (init.forward_attachments ?? 0) > 0) && (
            <ul className={s.cAtts}>
              {(init.forward_attachments ?? 0) > 0 && (
                <li><label className={s.check}><input type="checkbox" checked={fwdAtts} onChange={(e) => setFwdAtts(e.target.checked)} /> Include the {init.forward_attachments} original attachment{init.forward_attachments === 1 ? '' : 's'}</label></li>
              )}
              {atts.map((a, i) => (
                <li key={`${a.filename}-${i}`} className={s.attChip}>
                  <Icon name="file" /><span>{a.filename}</span><small>{sizeOf(a.size)}</small>
                  <button type="button" className={s.iconBtn} aria-label={`Remove ${a.filename}`} onClick={() => setAtts((x) => x.filter((_, k) => k !== i))}><Icon name="x" size={12} /></button>
                </li>
              ))}
            </ul>
          )}

          {phase === 'confirm' && (
            <div className="confirm" role="group" aria-label="Confirm sending">
              <p>Send <b>{subject || '(no subject)'}</b> to {recipients.map(displayName).join(', ')} from {from}?</p>
              <span className="confirm-actions">
                <button type="button" className="btn" data-small onClick={() => setPhase('edit')}>Cancel</button>
                <button type="button" className="btn" data-small data-primary autoFocus onClick={startCountdown}>Send it</button>
              </span>
            </div>
          )}
          {phase === 'countdown' && (
            <div className={s.countdown} role="status">
              <span>Sending in <b>{left}</b>…</span>
              <button type="button" className="btn" data-small autoFocus onClick={undo}>Undo</button>
            </div>
          )}
          {note && <p className="outcome" data-tone={note.tone} role={note.tone === 'alert' ? 'alert' : 'status'}>{note.text}</p>}

          <footer className={s.composeFoot}>
            {canSend ? (
              <button type="button" className="btn" data-primary disabled={busy || phase !== 'edit'} onClick={send} title="⌘ Enter">
                <Icon name="send" />{busy ? 'Sending' : sendLabel}{busy && <span className="busy" aria-hidden="true"><i /><i /><i /></span>}
              </button>
            ) : (
              <button type="button" className="btn" data-primary onClick={() => void saveDraft()}><Icon name="draft" />Save draft</button>
            )}
            {canSend && <button type="button" className="btn" data-small onClick={() => void saveDraft()} title="⌘ S">Save draft</button>}
            <input ref={fileIn} type="file" multiple hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
            <button type="button" className={s.iconBtn} onClick={() => fileIn.current?.click()} aria-label="Attach files" title="Attach files"><Icon name="clip" /></button>
            <span className={s.sendNote}>
              {locked ? 'Locked to drafts' : level === 'off' ? <>Sending is off · <a href="/settings#permissions">Settings</a></> : level === 'ask' ? 'You confirm each send' : `${UNDO_S}s to undo`}
            </span>
            <button type="button" className={`${s.iconBtn} ${s.discard}`} onClick={discard} aria-label="Discard" title="Discard"><Icon name="trash" /></button>
          </footer>
        </div>
      )}
    </section>
  );
}

// Recipients as chips: type, then Enter, comma or Tab; paste a list; suggestions from your mail and contacts.
function AddressField({ label, value, onChange, suggestions, inputRef, extra }: {
  label: string; value: string[]; onChange: (v: string[]) => void; suggestions: string[]; inputRef?: React.RefObject<HTMLInputElement | null>; extra?: React.ReactNode;
}) {
  const [draft, setDraft] = useState('');
  const [hi, setHi] = useState(0);
  const [open, setOpen] = useState(false);
  const lid = useId();
  const have = new Set(value.map(bare));
  const q = draft.trim().toLowerCase();
  const hits = q ? suggestions.filter((a) => a.toLowerCase().includes(q) && !have.has(bare(a))).slice(0, 6) : [];
  const commit = (raw: string) => {
    const parts = raw.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return;
    onChange([...value, ...parts.filter((p) => !have.has(bare(p)))]);
    setDraft(''); setHi(0);
  };
  return (
    <div className={s.cRow} data-field>
      <span id={`${lid}-l`}>{label}</span>
      <div className={s.chips}>
        {value.map((a, i) => (
          <span key={`${a}-${i}`} className={s.chip} data-bad={!isEmail(a) || undefined} title={a}>
            {displayName(a)}
            <button type="button" aria-label={`Remove ${a}`} onClick={() => onChange(value.filter((_, k) => k !== i))}><Icon name="x" size={10} /></button>
          </span>
        ))}
        <span className={s.chipInputWrap}>
          <input ref={inputRef} className={s.chipInput} value={draft} aria-labelledby={`${lid}-l`} role="combobox" aria-expanded={open && hits.length > 0} aria-controls={`${lid}-list`} aria-autocomplete="list"
            onChange={(e) => { setDraft(e.target.value); setOpen(true); setHi(0); }}
            onFocus={() => setOpen(true)}
            onBlur={() => { setTimeout(() => setOpen(false), 120); if (draft.trim()) commit(draft); }}
            onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n]/.test(t)) { e.preventDefault(); commit(t); } }}
            onKeyDown={(e) => {
              if (open && hits.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setHi((h) => (h + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length); return; }
              if ((e.key === 'Enter' || e.key === 'Tab') && open && hits.length) { e.preventDefault(); commit(hits[hi]); return; }
              if ((e.key === 'Enter' || e.key === ',' || e.key === ';') && draft.trim()) { e.preventDefault(); commit(draft); return; }
              if (e.key === 'Backspace' && !draft && value.length) onChange(value.slice(0, -1));
            }} />
          {open && hits.length > 0 && (
            <ul id={`${lid}-list`} role="listbox" className={s.suggest}>
              {hits.map((a, i) => (
                <li key={a} role="option" aria-selected={i === hi} data-hi={i === hi || undefined} onMouseDown={(e) => { e.preventDefault(); commit(a); }}>
                  <b>{displayName(a)}</b><small>{bare(a)}</small>
                </li>
              ))}
            </ul>
          )}
        </span>
      </div>
      {extra}
    </div>
  );
}
