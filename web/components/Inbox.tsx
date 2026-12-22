'use client';

import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { clockAmPm, fromCreated, minutesOf, relativeDay, shortDate, unlink } from '@/lib/time';
import type { InboxData, Level, LogRow, MailFollowup, TriageBucket } from '@/lib/types';
import { ReadAloud } from './ReadAloud';
import { useAction } from './Action';
import { Fold, Quiet, andList } from './Fold';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { MailClient } from './Mail';
import { act } from '@/lib/act';
import s from './Inbox.module.css';

// Review draft (#120): Needs your input links here with ?draft=<path>. The draft in full, then
// what the user can do with it from here. Nothing on this page sends email.
type DraftFull = { path: string; title: string; to: string; cc: string; subject: string; inbox: string; external: string; created: string; body: string };

function readDraftParam(): string | null {
  if (typeof window === 'undefined') return null;
  const p = new URLSearchParams(window.location.search).get('draft');
  return p && p.length <= 400 ? p : null;
}

function DraftReview({ path, vault, sendLine, onClose, onDone }: { path: string; vault: string; sendLine: string; onClose: () => void; onDone: () => void }) {
  const st = useApi<DraftFull>(`/api/draft?path=${encodeURIComponent(path)}`);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const head = useRef<HTMLHeadingElement>(null);
  useEffect(() => { head.current?.focus(); }, []);
  const mark = async (status: 'sent' | 'discarded') => {
    setBusy(true);
    const r = await act('held/draft', { path, status });
    setBusy(false);
    if (r.ok) { setOutcome({ ok: true, text: status === 'sent' ? 'Marked as sent.' : 'Ignored. The note stays in your vault.' }); setTimeout(onDone, 900); }
    else setOutcome({ ok: false, text: r.message });
  };
  return (
    <section className={`${s.part} ${s.review}`} aria-labelledby="review-h">
      <h2 id="review-h" className={s.h2} tabIndex={-1} ref={head}>Review draft <button type="button" className={s.total} onClick={onClose}>Close</button></h2>
      {st.status === 'loading' && <p className={s.sub}>Loading the draft…</p>}
      {(st.status === 'offline' || st.status === 'not_set_up') && <p className={s.sub}>That draft isn&rsquo;t waiting anymore. It may have been sent or ignored already.</p>}
      {st.status === 'ready' && (
        <>
          <dl className={s.headers}>
            <dt>To</dt><dd>{unlink(st.data.to) || '—'}</dd>
            {st.data.cc && <><dt>Cc</dt><dd>{unlink(st.data.cc)}</dd></>}
            <dt>Subject</dt><dd>{st.data.subject}</dd>
          </dl>
          <div className={s.body}>{st.data.body}</div>
          <p className={s.sub}>{sendLine}{st.data.external.startsWith('gmail:') ? ' It is also in your Gmail drafts.' : ''}</p>
          <div className={s.reviewActs}>
            {st.data.external.startsWith('gmail:') && <a className="btn" data-small href="https://mail.google.com/mail/#drafts" target="_blank" rel="noopener noreferrer">Open in Gmail</a>}
            <a className="btn" data-small href={obsidian(vault, st.data.path)}>Edit in Obsidian</a>
            <button type="button" className="btn" data-small disabled={busy} onClick={() => void mark('sent')}>I sent it</button>
            <button type="button" className="textlink" data-quiet disabled={busy} onClick={() => void mark('discarded')}>Ignore</button>
          </div>
          {outcome && <p className={s.sub} role="status" data-tone={outcome.ok ? 'ok' : 'alert'}>{outcome.text}</p>}
        </>
      )}
    </section>
  );
}

type Tone = 'alert' | 'hold' | 'ok' | 'due';

// Buckets that are read in full; the rest are folded under "Everything else".
const OPEN_BUCKETS = ['Urgent', 'Suspicious', 'Reply', 'Delegate', 'Waiting'];
const ALERT_BUCKETS = new Set(['Urgent', 'Suspicious']);
const BUCKET_LABEL: Record<string, string> = {
  Urgent: 'Urgent', Reply: 'To reply', Delegate: 'To hand off', Waiting: 'Waiting on a reply',
  FYI: 'For your information', Archive: 'Archived', Suspicious: 'Suspicious',
};

const SEND_STATE: Record<Level, { pill: string; tone: Tone; line: string }> = {
  off: { pill: 'You send it', tone: 'hold', line: 'Sending is off: Claude drafts, you send.' },
  ask: { pill: 'Needs your OK', tone: 'hold', line: 'Sending asks first: Claude shows each email and waits for your yes.' },
  auto: { pill: 'Ready to send', tone: 'ok', line: 'Sending is automatic: Claude sends replies without asking, only to people already on the thread.' },
};

const ACTION_LABEL: Record<string, string> = { send_email: 'send an email', contact_people: 'message someone' };

// "mcp__claude_ai_Gmail__send_message" → "Gmail · send message"
function toolName(raw: string): string {
  const parts = raw.split('__');
  if (parts[0] !== 'mcp' || parts.length < 3) return raw.replace(/_/g, ' ');
  return `${parts[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')} · ${parts.slice(2).join(' ').replace(/_/g, ' ')}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const when = (r: LogRow, today: string) => `${relativeDay(r.when.slice(0, 10), today)}, ${clockAmPm(minutesOf(r.when))}`;

function dueLine(f: MailFollowup, today: string): { text: string; tone: Tone } | null {
  if (!f.due) return null;
  if (f.overdue) return { text: `Was due ${shortDate(f.due)}`, tone: 'alert' };
  return { text: `Due ${relativeDay(f.due, today)}`, tone: 'due' };
}

// The Inbox page: Mail (the mail client for Resend inboxes) and Triage (what Claude sorted, the
// drafts it holds and the follow-ups from mail). ?view=triage opens Triage; a held draft link
// (?draft=) opens Triage too, where its review lives.
type View = 'mail' | 'triage';
function readView(): View {
  if (typeof window === 'undefined') return 'mail';
  const p = new URLSearchParams(window.location.search);
  return p.get('view') === 'triage' || p.get('draft') ? 'triage' : 'mail';
}

export function Inbox() {
  const [view, setView] = useState<View | null>(null);
  const [mailable, setMailable] = useState(true);
  useEffect(() => { setView(readView()); }, []);
  const choose = useCallback((v: View) => {
    setView(v);
    const u = new URL(window.location.href);
    if (v === 'triage') u.searchParams.set('view', 'triage'); else { u.searchParams.delete('view'); u.searchParams.delete('draft'); }
    window.history.replaceState(null, '', u.pathname + u.search);
  }, []);
  const noMail = useCallback(() => { setMailable(false); setView('triage'); }, []);
  if (!view) return <><TopBar current="/inbox" /><Loading label="Loading your inbox" columns="5fr 7fr" /></>;
  const tabs = mailable ? <ViewTabs view={view} onChange={choose} /> : null;
  return view === 'mail' ? <MailClient tabs={tabs} onNoMail={noMail} /> : <TriageInbox tabs={tabs} />;
}

function ViewTabs({ view, onChange }: { view: View; onChange: (v: View) => void }) {
  return (
    <div className="segment" role="radiogroup" aria-label="Inbox view">
      {(['mail', 'triage'] as const).map((v) => (
        <label key={v}><input type="radio" name="inbox-view" checked={view === v} onChange={() => onChange(v)} /><span>{v === 'mail' ? 'Mail' : 'Triage'}</span></label>
      ))}
    </div>
  );
}

function TriageInbox({ tabs }: { tabs: ReactNode }) {
  const [refresh, setRefresh] = useState(0);
  const state = useApi<InboxData>('/api/inbox', refresh);
  const [review, setReview] = useState<string | null>(null);
  useEffect(() => { setReview(readDraftParam()); }, []);
  const closeReview = () => { setReview(null); window.history.replaceState(null, '', '/inbox?view=triage'); };

  if (state.status === 'not_set_up') {
    return (
      <>
        <TopBar current="/inbox" />
        <Message title="Secretary isn't set up yet">
          <p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p>
        </Message>
      </>
    );
  }
  if (state.status === 'offline') {
    return (
      <>
        <TopBar current="/inbox" />
        <Message title="Can't reach your vault">
          <p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p>
        </Message>
      </>
    );
  }
  if (state.status === 'loading') {
    return (
      <>
        <TopBar current="/inbox" />
        <Loading label="Loading your inbox" columns="5fr 7fr" />
      </>
    );
  }

  const { data } = state;
  const { today, vault, triage } = data;
  const send = SEND_STATE[data.permissions.send_email] ?? SEND_STATE.off;
  const { owe, waiting } = data.followups;
  const needsYou = data.blocked.length + data.drafts.length + owe.length;
  const changed = () => setRefresh((n) => n + 1);
  const counts = { '/inbox': { n: data.blocked.length + data.drafts.length, label: `${plural(data.drafts.length, 'draft')} held, ${data.blocked.length} blocked` } };
  const buckets = (triage?.buckets ?? []).filter((b) => b.count > 0);
  // The threads themselves, not just counts (#149): FYI and Archive fold only when there are many.
  const few = buckets.filter((b) => !OPEN_BUCKETS.includes(b.name)).reduce((t, b) => t + Math.max(b.items.length, b.note ? 1 : 0), 0) <= 8;
  const open = buckets.filter((b) => few || OPEN_BUCKETS.includes(b.name));
  const folded = buckets.filter((b) => !few && !OPEN_BUCKETS.includes(b.name));
  // Empty parts share one quiet line instead of a panel each (#103).
  const none = [
    needsYou === 0 && 'nothing is waiting on you',
    waiting.length === 0 && 'you’re not waiting on anyone',
    data.sent.length === 0 && `Claude sent nothing in the last ${data.days} days${data.permissions.send_email === 'off' ? ' (sending is off)' : ''}`,
  ].filter(Boolean) as string[];

  if (!triage && needsYou + waiting.length + data.sent.length + data.history.length === 0) {
    return (
      <>
        <TopBar current="/inbox" counts={counts} vault={`${vault} / ${data.root}`} />
        <Message title="Nothing from your inbox yet">
          <p>This page fills in when Claude goes through your mail. Ask it to &ldquo;go through my inbox&rdquo; and the triage, drafted replies and the threads you&rsquo;re waiting on will show up here.</p>
          <p>{send.line}</p>
          <p><a href="/">Back to today&rsquo;s briefing</a></p>
        </Message>
      </>
    );
  }

  return (
    <>
      <TopBar current="/inbox" counts={counts} vault={`${vault} / ${data.root}`} />
      <main className={`frame ${s.main}`}>
        <header className={`page-head ${s.pagehead}`}>
          <h1 className="page-title">Your <em>inbox</em></h1>
          {tabs}
          <span className="meta">{needsYou ? `${needsYou} for you` : 'Nothing held for you'}</span>
        </header>
        <section className={s.left} aria-label="Waiting on you">
          <p className={s.status}>
            {triage
              ? <>Last triaged {fromCreated(triage.created ?? undefined, today) ?? relativeDay(triage.date, today)}. </>
              : <>Not triaged yet. </>}
            {send.line}
            {data.inboxes.length > 1 && <> Covers {data.inboxes.length} inboxes: {data.inboxes.map((i) => i.name).join(', ')}.</>}
          </p>

          {review && <DraftReview key={review} path={review} vault={vault} sendLine={send.line} onClose={closeReview} onDone={() => { closeReview(); setRefresh((n) => n + 1); }} />}

          {needsYou > 0 && (
            <div className={s.part}>
              <h2 className={s.h2}>Waiting on you</h2>
              <ul data-rows>
                {data.blocked.map((r, i) => (
                  <li key={`b-${r.when}-${i}`} className={s.line}>
                    <span className={s.who}>
                      <b>Blocked: Claude tried to {ACTION_LABEL[r.action] ?? r.action.replace(/_/g, ' ')}</b>
                      <span className={s.sub} title={r.target}>{toolName(r.target)} · {when(r, today)} · logged in Log.md</span>
                    </span>
                    <span className={s.acts}><span className={s.pill} data-tone="alert">Blocked</span>
                      <RowAct label="×" name={`Dismiss the blocked ${ACTION_LABEL[r.action] ?? r.action}`} action="held/dismiss" body={{ when: r.when, action: r.action, target: r.target }} onDone={changed} /></span>
                  </li>
                ))}
                {data.drafts.map((d) => (
                  <li key={d.path} className={s.line}>
                    <span className={s.who}>
                      <a href={`/inbox?draft=${encodeURIComponent(d.path)}`} onClick={(e) => { e.preventDefault(); setReview(d.path); window.history.replaceState(null, '', `/inbox?draft=${encodeURIComponent(d.path)}`); }}><b>{d.subject || d.title}</b></a>
                      <span className={s.sub}>
                        <InboxTag name={d.inbox} />
                        {[d.to && `To ${unlink(d.to)}`, d.cc && `cc ${unlink(d.cc)}`, d.channel !== 'email' && d.channel,
                          fromCreated(d.created, today) && `drafted ${fromCreated(d.created, today)}`].filter(Boolean).join(' · ') || 'Drafted reply'}
                      </span>
                    </span>
                    <span className={s.acts}>
                      <RowAct label="Sent" name={`I sent “${d.subject || d.title}”`} action="held/draft" body={{ path: d.path, status: 'sent' }} onDone={changed} text />
                      <RowAct label="×" name={`Dismiss “${d.subject || d.title}”`} action="input/dismiss" body={{ key: `draft:${d.path}` }} onDone={changed} />
                    </span>
                  </li>
                ))}
                {owe.map((f) => <FollowupRow key={f.path} f={f} today={today} vault={vault} label="You promised" onChanged={changed} />)}
              </ul>
            </div>
          )}

          {waiting.length > 0 && (
            <div className={s.part}>
              <h2 className={s.h2}>Waiting on others</h2>
              <ul data-rows>{waiting.map((f) => <FollowupRow key={f.path} f={f} today={today} vault={vault} label="Waiting on" onChanged={changed} />)}</ul>
            </div>
          )}

          {none.length > 0 && <Quiet>{cap(andList(none))}.</Quiet>}

          {/* What was sent doesn't need you: folded, opened when you want it. */}
          {data.sent.length > 0 && (
            <Fold label={`sent · last ${data.days} days`} figure={data.sent.length}>
              <ul data-rows>
                {data.sent.map((r, i) => (
                  <li key={`s-${r.when}-${i}`} className={s.line}>
                    <span className={s.who}>
                      <b>{r.summary || 'Email'}</b>
                      <span className={s.sub}>{[r.target && `To ${r.target}`, when(r, today)].filter(Boolean).join(' · ')}</span>
                    </span>
                    <span className={s.pill} data-tone="ok">Sent</span>
                  </li>
                ))}
              </ul>
            </Fold>
          )}
        </section>

        <section className={s.right} aria-label="Latest triage">
          {triage ? (
            <div className={s.part}>
              <h2 className={s.h2}>{triage.date === today ? 'Today’s triage' : `Triage, ${shortDate(triage.date)}`} <a className={s.total} href={obsidian(vault, triage.path)}>Open in Obsidian</a></h2>
              {triage.summary && <p className={s.lead}>{triage.summary}</p>}
              {data.inboxes.some((i) => i.url) && (
                <p className={s.openIn}>
                  {data.inboxes.filter((i) => i.url).map((i, k, all) => (
                    <span key={i.name}>{k > 0 && ' · '}<a href={i.url!} target="_blank" rel="noopener noreferrer">Open {all.length > 1 || data.inboxes.length > 1 ? i.name : 'your inbox'}</a></span>
                  ))}
                  {data.inboxes.some((i) => !i.url) && <span className={s.openHint}> · {data.inboxes.filter((i) => !i.url).map((i) => i.name).join(', ')}: add its link in <a href="/settings#connections">Settings</a></span>}
                </p>
              )}
              {triage.spoken && <ReadAloud text={triage.spoken} label="Read the triage aloud" what="the inbox triage" />}
              {buckets.length > 0 ? (
                <ul className={s.counts} aria-label="Mail by bucket">
                  {buckets.map((b) => (
                    <li key={b.name} data-tone={ALERT_BUCKETS.has(b.name) ? 'alert' : undefined}><b>{b.count}</b> {(BUCKET_LABEL[b.name] ?? b.name).toLowerCase()}</li>
                  ))}
                </ul>
              ) : (
                <p className={`empty ${s.empty}`}>This triage note has no bucket sections Claude could read. Open it in Obsidian to see it.</p>
              )}
              {open.map((b) => <Bucket key={b.name} b={b} />)}
              {folded.length > 0 && (
                <details className={s.fold}>
                  <summary>Everything else <small>{folded.map((b) => `${b.count} ${(BUCKET_LABEL[b.name] ?? b.name).toLowerCase()}`).join(' · ')}</small></summary>
                  {folded.map((b) => <Bucket key={b.name} b={b} />)}
                </details>
              )}
            </div>
          ) : (
            <Quiet>No triage yet. Ask Claude to &ldquo;go through my inbox&rdquo;: it sorts your mail into urgent, to reply, waiting and the rest, and the result shows here.</Quiet>
          )}

          {data.history.length > 0 && (
            <Fold label="earlier triages" figure={data.history.length}>
              {/* Each one opens in place, the whole triage (#123); Obsidian is only a link. */}
              <div className={s.past}>
                {data.history.map((h) => (
                  <details key={h.path} className={s.pastOne}>
                    <summary>
                      <span className={s.who}>
                        <b>{shortDate(h.date)}{h.created && h.created.length > 10 ? `, ${clockAmPm(minutesOf(h.created))}` : ''}</b>
                        <span className={s.sub}>{h.counts.filter((c) => c.count > 0).map((c) => `${c.count} ${(BUCKET_LABEL[c.name] ?? c.name).toLowerCase()}`).join(' · ') || 'No buckets recorded'}</span>
                      </span>
                    </summary>
                    <div className={s.pastBody}>
                      {h.summary && <p className={s.lead}>{h.summary}</p>}
                      {(h.buckets ?? []).filter((b) => b.count > 0).map((b) => <Bucket key={b.name} b={b} />)}
                      <a className={s.total} href={obsidian(vault, h.path)}>Open in Obsidian</a>
                    </div>
                  </details>
                ))}
              </div>
            </Fold>
          )}
        </section>
      </main>
    </>
  );
}

function Bucket({ b }: { b: TriageBucket }) {
  const alert = ALERT_BUCKETS.has(b.name);
  return (
    <div className={s.bucket} data-tone={alert ? 'alert' : undefined}>
      <h3 className={s.h3}>{BUCKET_LABEL[b.name] ?? b.name} <small>{b.count}</small></h3>
      {b.items.length === 0 ? (
        <p className={s.sub}>{b.note ? `${plural(b.count, 'thread')}: ${b.note}` : `${plural(b.count, 'thread')}; the note names no threads.`}</p>
      ) : (
        <ul data-rows>
          {b.items.map((it, i) => (
            <li key={i} className={s.thread}>
              <span className={s.who}>
                <b>{it.subject || it.summary || 'Untitled'}</b>
                <span className={s.sub}><InboxTag name={it.inbox} />{[it.from, it.subject && it.summary].filter(Boolean).join(' · ')}</span>
              </span>
              {it.action && <span className={s.action}>{it.action}</span>}
            </li>
          ))}
        </ul>
      )}
      {b.count > b.items.length && b.items.length > 0 && <p className={s.sub}>{plural(b.count - b.items.length, 'more thread')} in the note.</p>}
    </div>
  );
}

// Which inbox a thread came from, when the user has several (#38). Vault text: rendered as text.
function InboxTag({ name }: { name?: string }) {
  if (!name) return null;
  return <span className={s.inbox} title={`Inbox: ${name}`}>{name}</span>;
}

// One small action on a row (#123): Done or Sent as a text button, × to put it away. The row leaves on success.
function RowAct({ label, name, action, body, onDone, text = false }: { label: string; name: string; action: string; body: Record<string, unknown>; onDone: () => void; text?: boolean }) {
  const a = useAction(action, onDone);
  const failed = a.result && !a.result.ok ? a.result.message : null;
  // aria-disabled, not disabled, while it runs: focus stays on the button. A failure is said in text.
  return (
    <>
      <button type="button" className={text ? s.rowDone : s.rowX} aria-label={name} title={name} aria-disabled={a.busy || undefined} aria-busy={a.busy || undefined}
        data-error={failed ? true : undefined} onClick={() => { if (!a.busy) void a.run(body); }}>
        {text ? label : <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>}
      </button>
      {failed && <span className={s.rowErr} role="alert">{failed}</span>}
    </>
  );
}

function FollowupRow({ f, today, vault, label, onChanged }: { f: MailFollowup; today: string; vault: string; label: string; onChanged: () => void }) {
  const due = dueLine(f, today);
  const who = f.counterpart ? `${label} ${f.counterpart}` : label;
  return (
    <li className={s.line}>
      <span className={s.who}>
        <a href={obsidian(vault, f.path)}><b>{f.title}</b></a>
        <span className={s.sub}><InboxTag name={f.inbox} />{[who, f.thread && `re “${f.thread}”`, f.last_nudged && `nudged ${shortDate(f.last_nudged)}`].filter(Boolean).join(' · ')}</span>
      </span>
      <span className={s.acts}>
        {due && <span className={s.pill} data-tone={due.tone}>{due.text}</span>}
        <RowAct label="Done" name={`Mark “${f.title}” done`} action="held/followup-done" body={{ path: f.path }} onDone={onChanged} text />
        <RowAct label="×" name={`Dismiss “${f.title}”`} action="input/dismiss" body={{ key: `followup:${f.path}` }} onDone={onChanged} />
      </span>
    </li>
  );
}
