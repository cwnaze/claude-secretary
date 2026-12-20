'use client';

import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { clockAmPm, fromCreated, minutesOf, relativeDay, shortDate, unlink } from '@/lib/time';
import type { InboxData, Level, LogRow, MailFollowup, TriageBucket } from '@/lib/types';
import { ReadAloud } from './ReadAloud';
import s from './Inbox.module.css';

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
const when = (r: LogRow, today: string) => `${relativeDay(r.when.slice(0, 10), today)}, ${clockAmPm(minutesOf(r.when))}`;

function dueLine(f: MailFollowup, today: string): { text: string; tone: Tone } | null {
  if (!f.due) return null;
  if (f.overdue) return { text: `Was due ${shortDate(f.due)}`, tone: 'alert' };
  return { text: `Due ${relativeDay(f.due, today)}`, tone: 'due' };
}

export function Inbox() {
  const state = useApi<InboxData>('/api/inbox');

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
  const counts = { '/inbox': { n: data.blocked.length + data.drafts.length, label: `${plural(data.drafts.length, 'draft')} held, ${data.blocked.length} blocked` } };
  const buckets = (triage?.buckets ?? []).filter((b) => b.count > 0);
  const open = buckets.filter((b) => OPEN_BUCKETS.includes(b.name));
  const folded = buckets.filter((b) => !OPEN_BUCKETS.includes(b.name));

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

          <div className={s.part}>
            <h2 className={s.h2}>Waiting on you</h2>
            {needsYou === 0 ? (
              <p className={`empty ${s.empty}`}>No drafts held, no replies you owe, and nothing was blocked.</p>
            ) : (
              <ul data-rows>
                {data.blocked.map((r, i) => (
                  <li key={`b-${r.when}-${i}`} className={s.line}>
                    <span className={s.who}>
                      <b>Blocked: Claude tried to {ACTION_LABEL[r.action] ?? r.action.replace(/_/g, ' ')}</b>
                      <span className={s.sub} title={r.target}>{toolName(r.target)} · {when(r, today)} · logged in Log.md</span>
                    </span>
                    <span className={s.pill} data-tone="alert">Blocked</span>
                  </li>
                ))}
                {data.drafts.map((d) => (
                  <li key={d.path} className={s.line}>
                    <span className={s.who}>
                      <a href={obsidian(vault, d.path)}><b>{d.subject || d.title}</b></a>
                      <span className={s.sub}>
                        <InboxTag name={d.inbox} />
                        {[d.to && `To ${unlink(d.to)}`, d.cc && `cc ${unlink(d.cc)}`, d.channel !== 'email' && d.channel,
                          fromCreated(d.created, today) && `drafted ${fromCreated(d.created, today)}`].filter(Boolean).join(' · ') || 'Drafted reply'}
                      </span>
                    </span>
                    <span className={s.pill} data-tone={send.tone}>{send.pill}</span>
                  </li>
                ))}
                {owe.map((f) => <FollowupRow key={f.path} f={f} today={today} vault={vault} label="You promised" />)}
              </ul>
            )}
          </div>

          <div className={s.part}>
            <h2 className={s.h2}>Waiting on others</h2>
            {waiting.length === 0 ? (
              <p className={`empty ${s.empty}`}>You&rsquo;re not waiting on anyone&rsquo;s reply. Threads in the triage&rsquo;s Waiting bucket get tracked here.</p>
            ) : (
              <ul data-rows>{waiting.map((f) => <FollowupRow key={f.path} f={f} today={today} vault={vault} label="Waiting on" />)}</ul>
            )}
          </div>

          <div className={s.part}>
            <h2 className={s.h2}>Sent <small>last {data.days} days</small></h2>
            {data.sent.length === 0 ? (
              <p className={`empty ${s.empty}`}>Claude hasn&rsquo;t sent anything for you{data.permissions.send_email === 'off' ? ', and sending is off' : ''}.</p>
            ) : (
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
            )}
          </div>
        </section>

        <section className={s.right} aria-label="Latest triage">
          {triage ? (
            <div className={s.part}>
              <h2 className={s.h2}>{triage.date === today ? 'Today’s triage' : `Triage, ${shortDate(triage.date)}`} <a className={s.total} href={obsidian(vault, triage.path)}>Open in Obsidian</a></h2>
              {triage.summary && <p className={s.lead}>{triage.summary}</p>}
              {triage.spoken && <ReadAloud text={triage.spoken} label="Read the triage aloud" />}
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
            <div className={s.part}>
              <h2 className={s.h2}>Triage</h2>
              <p className={`empty ${s.empty}`}>No triage yet. Ask Claude to &ldquo;go through my inbox&rdquo;: it sorts your mail into urgent, to reply, waiting and the rest, and the result shows here.</p>
            </div>
          )}

          {data.history.length > 0 && (
            <div className={s.part}>
              <h2 className={s.h2}>Earlier triages</h2>
              <ul data-rows>
                {data.history.map((h) => (
                  <li key={h.path} className={s.line}>
                    <span className={s.who}>
                      <a href={obsidian(vault, h.path)}><b>{shortDate(h.date)}{h.created && h.created.length > 10 ? `, ${clockAmPm(minutesOf(h.created))}` : ''}</b></a>
                      <span className={s.sub}>{h.counts.filter((c) => c.count > 0).map((c) => `${c.count} ${(BUCKET_LABEL[c.name] ?? c.name).toLowerCase()}`).join(' · ') || 'No buckets recorded'}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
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
        <p className={s.sub}>{plural(b.count, 'thread')}, counted only.</p>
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

function FollowupRow({ f, today, vault, label }: { f: MailFollowup; today: string; vault: string; label: string }) {
  const due = dueLine(f, today);
  const who = f.counterpart ? `${label} ${f.counterpart}` : label;
  return (
    <li className={s.line}>
      <span className={s.who}>
        <a href={obsidian(vault, f.path)}><b>{f.title}</b></a>
        <span className={s.sub}><InboxTag name={f.inbox} />{[who, f.thread && `re “${f.thread}”`, f.last_nudged && `nudged ${shortDate(f.last_nudged)}`].filter(Boolean).join(' · ')}</span>
      </span>
      {due && <span className={s.pill} data-tone={due.tone}>{due.text}</span>}
    </li>
  );
}
