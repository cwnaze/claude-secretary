'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { NoteBody } from './NoteBody';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { daysAgo, relativeDay, shortDate } from '@/lib/time';
import type { ContactsData, Person } from '@/lib/types';
import s from './Contacts.module.css';

const SOON_DAYS = 14;

type Tone = 'alert' | 'due';

// The one thing worth flagging about someone, if anything: a birthday close by or a lapsed keep-in-touch.
function flag(p: Person, today: string): { text: string; tone: Tone } | null {
  if (p.birthday_in_days === 0) return { text: 'Birthday today', tone: 'alert' };
  if (p.overdue_days) return { text: `${p.overdue_days} ${p.overdue_days === 1 ? 'day' : 'days'} overdue`, tone: 'alert' };
  if (p.overdue_days === 0) return { text: 'Due today', tone: 'due' };
  if (p.next_birthday && p.birthday_in_days !== null && p.birthday_in_days <= SOON_DAYS) {
    return { text: `Birthday ${relativeDay(p.next_birthday, today)}`, tone: 'due' };
  }
  return null;
}

const letterOf = (name: string) => {
  const c = name.trim().charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : '#';
};

const byline = (p: Person) => [p.role, p.org].filter(Boolean).join(', ');
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function matches(p: Person, q: string): boolean {
  if (!q) return true;
  return [p.name, p.org, p.role, p.email, p.relationship, p.bio, ...p.aliases].some((v) => v && v.toLowerCase().includes(q));
}

// The selected person lives in ?p= so a reload or a bookmark keeps them.
function readSelected(): string | null {
  return new URLSearchParams(window.location.search).get('p');
}

export function Contacts() {
  const state = useApi<ContactsData>('/api/contacts');
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  useEffect(() => {
    setSelected(readSelected());
    const onPop = () => setSelected(readSelected());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const pick = useCallback((path: string | null) => {
    setSelected(path);
    window.history.pushState(null, '', path ? `/contacts?p=${encodeURIComponent(path)}` : '/contacts');
    if (path) window.scrollTo({ top: 0 });
  }, []);

  const people = state.status === 'ready' ? state.data.people : [];
  const today = state.status === 'ready' ? state.data.today : '';
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => people.filter((p) => matches(p, q)), [people, q]);
  const attention = useMemo(() => people
    .map((p) => ({ p, f: flag(p, today) }))
    .filter((x): x is { p: Person; f: { text: string; tone: Tone } } => x.f !== null)
    .sort((a, b) => (a.f.tone === b.f.tone ? 0 : a.f.tone === 'alert' ? -1 : 1)), [people, today]);
  // Letters and the jump bar only once the book is long enough to need them.
  const long = shown.length > 15;
  const groups = useMemo(() => {
    const m = new Map<string, Person[]>();
    for (const p of shown) { const l = letterOf(p.name); m.set(l, [...(m.get(l) ?? []), p]); }
    return [...m.entries()].sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)));
  }, [shown]);

  if (state.status === 'not_set_up') {
    return (
      <>
        <TopBar current="/contacts" />
        <Message title="Secretary isn't set up yet">
          <p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p>
        </Message>
      </>
    );
  }
  if (state.status === 'offline') {
    return (
      <>
        <TopBar current="/contacts" />
        <Message title="Can't reach your vault">
          <p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p>
        </Message>
      </>
    );
  }
  if (state.status === 'loading') {
    return (
      <>
        <TopBar current="/contacts" />
        <Loading label="Loading your contacts" columns="5fr 7fr" />
      </>
    );
  }

  const { data } = state;
  const vault = `${data.vault} / ${data.root}`;
  const counts = { '/contacts': { n: attention.filter((x) => x.f.tone === 'alert').length, label: `${attention.length} to get in touch with` } };

  if (people.length === 0) {
    return (
      <>
        <TopBar current="/contacts" counts={counts} vault={vault} />
        <Message title="No contacts yet">
          <p>Contacts are person notes in your vault. Tell Claude about someone (&ldquo;remember that Jane Doe runs ops at Acme, birthday May 4&rdquo;) and they&rsquo;ll show up here.</p>
          <p><a href="/">Back to today&rsquo;s briefing</a></p>
        </Message>
      </>
    );
  }

  const person = selected ? people.find((p) => p.path === selected) ?? null : null;

  return (
    <>
      <TopBar current="/contacts" counts={counts} vault={vault} />
      <main className={`frame ${s.main}`} data-detail={person ? 'open' : undefined}>
        <header className={`page-head ${s.pagehead}`}>
          <h1 className="page-title">Your <em>people</em></h1>
          <span className="meta">{people.length} {people.length === 1 ? 'person' : 'people'}</span>
        </header>
        <section className={s.book} aria-label="Address book">

          <label className={s.search}>
            <span className="visually-hidden">Search contacts</span>
            <input type="search" placeholder="Search by name, company or email" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>

          {!q && attention.length > 0 && (
            <div className={s.attention}>
              <h2 className={s.h2}>Keep in touch</h2>
              <ul data-rows>
                {attention.map(({ p, f }) => (
                  <li key={p.path}><Row p={p} flag={f} current={p.path === selected} onPick={pick} /></li>
                ))}
              </ul>
            </div>
          )}

          {long && groups.length > 0 && (
            <nav className={s.index} aria-label="Jump to letter">
              {groups.map(([l]) => <a key={l} href={`#letter-${l}`}>{l}</a>)}
            </nav>
          )}

          {shown.length === 0 ? (
            <p className={`empty ${s.empty}`}>Nobody matches &ldquo;{query.trim()}&rdquo;.</p>
          ) : !long ? (
            <div className={s.group}>
              <h2 className="visually-hidden">Everyone</h2>
              <ul data-rows>
                {shown.map((p) => <li key={p.path}><Row p={p} flag={flag(p, today)} current={p.path === selected} onPick={pick} /></li>)}
              </ul>
            </div>
          ) : groups.map(([l, list]) => (
            <div key={l} className={s.group}>
              <h2 className={s.letter} id={`letter-${l}`}>{l}</h2>
              <ul data-rows>
                {list.map((p) => <li key={p.path}><Row p={p} flag={flag(p, today)} current={p.path === selected} onPick={pick} /></li>)}
              </ul>
            </div>
          ))}
        </section>

        <section className={s.detail} aria-label={person ? person.name : 'Contact'}>
          {person ? <Detail p={person} today={today} vault={data.vault} onBack={() => pick(null)} /> : (
            <><p className="plabel"><span>a person</span></p><p className={s.hint}>
              {selected ? 'That contact isn’t in your vault anymore. ' : ''}
              Pick someone to see what you know about them, what&rsquo;s open between you, and when you last met.
            </p></>
          )}
        </section>
      </main>
    </>
  );
}

function Row({ p, flag: f, current, onPick }: { p: Person; flag: { text: string; tone: Tone } | null; current: boolean; onPick: (path: string) => void }) {
  return (
    <a
      href={`/contacts?p=${encodeURIComponent(p.path)}`} className={s.row} aria-current={current ? 'true' : undefined}
      onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); onPick(p.path); }}
    >
      <span className={s.who}>
        <b>{p.name}</b>
        {(byline(p) || p.bio || p.relationship) && <span className={s.sub}>{byline(p) || p.bio || cap(p.relationship!)}</span>}
      </span>
      {f && <span className={s.pill} data-tone={f.tone}>{f.text}</span>}
    </a>
  );
}

function Detail({ p, today, vault, onBack }: { p: Person; today: string; vault: string; onBack: () => void }) {
  const keep = p.cadence_days
    ? p.overdue_days ? `${p.overdue_days} ${p.overdue_days === 1 ? 'day' : 'days'} overdue`
      : p.overdue_days === 0 ? 'Due today'
      : `Next by ${shortDate(p.reconnect_due!)}`
    : null;

  return (
    <article>
      <button type="button" className={`btn ${s.back}`} data-small onClick={onBack}>All contacts</button>
      <h1 className={s.name}>{p.name}</h1>
      {(byline(p) || p.relationship) && (
        <p className={s.role}>{[byline(p), p.relationship && cap(p.relationship)].filter(Boolean).join(' · ')}</p>
      )}
      {p.bio && <p className={s.bio}>{p.bio}</p>}

      <dl className={s.figures}>
        <div>
          <dt>Last in touch</dt>
          <dd>{p.last_contact ? shortDate(p.last_contact) : '—'}</dd>
          <dd className={s.figSub}>{p.last_contact ? daysAgo(p.last_contact, today) : 'Not logged yet'}</dd>
        </div>
        <div>
          <dt>Keep in touch</dt>
          <dd>{p.cadence_days ? `Every ${p.cadence_days} days` : '—'}</dd>
          <dd className={s.figSub} data-tone={p.overdue_days !== null ? 'alert' : undefined}>{keep ?? 'No reminder set'}</dd>
        </div>
        <div>
          <dt>Birthday</dt>
          <dd>{p.next_birthday ? shortDate(p.next_birthday) : '—'}</dd>
          <dd className={s.figSub} data-tone={p.birthday_in_days === 0 ? 'alert' : undefined}>
            {p.next_birthday && p.birthday_in_days !== null
              ? p.birthday_in_days === 0 ? 'Today' : p.birthday_in_days <= 31 ? `In ${p.birthday_in_days} ${p.birthday_in_days === 1 ? 'day' : 'days'}` : `Next ${p.next_birthday.slice(0, 4)}`
              : 'Not known'}
          </dd>
        </div>
      </dl>

      {(p.email || p.aliases.length > 0 || p.source === 'email') && (
        <dl className={s.facts}>
          {p.email && <div><dt>Email</dt><dd><a href={`mailto:${p.email}`}>{p.email}</a></dd></div>}
          {p.aliases.filter((a) => a !== p.email).length > 0 && (
            <div><dt>Also known as</dt><dd>{p.aliases.filter((a) => a !== p.email).join(', ')}</dd></div>
          )}
          {p.source === 'email' && <div><dt>Added</dt><dd>From your email</dd></div>}
        </dl>
      )}

      <div className={s.part}>
        <h2 className={s.h2}>Open with {p.name.split(' ')[0]}</h2>
        {p.followups.length === 0 ? <p className={`empty ${s.empty}`}>Nothing open: no promises, to-dos or replies you&rsquo;re waiting on.</p> : (
          <ul data-rows>
            {p.followups.map((f) => (
              <li key={f.path} className={s.line}>
                <span className={s.who}>
                  <a href={obsidian(vault, f.path)}><b>{f.title}</b></a>
                  <span className={s.sub}>{f.kind === 'promise' ? 'You promised' : f.kind === 'waiting_on' ? 'Waiting on them' : 'To do'}</span>
                </span>
                {f.due && <span className={s.pill} data-tone={f.overdue ? 'alert' : 'due'}>{f.overdue ? `Was due ${shortDate(f.due)}` : `Due ${relativeDay(f.due, today)}`}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {p.meetings.length > 0 && (
        <div className={s.part}>
          <h2 className={s.h2}>Meetings</h2>
          <ul data-rows>
            {p.meetings.map((m) => (
              <li key={m.path} className={s.line}>
                <span className={s.who}>
                  <a href={obsidian(vault, m.path)}><b>{m.title.replace(/^\d{4}-\d{2}-\d{2}\s+/, '')}</b></a>
                  <span className={s.sub}>{m.date >= today ? `Coming up ${relativeDay(m.date, today)}` : `${shortDate(m.date)}, ${daysAgo(m.date, today)}`}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={s.part}>
        <h2 className={s.h2}>Notes</h2>
        {p.notes ? <NoteBody text={p.notes} /> : <p className={`empty ${s.empty}`}>No notes yet. Tell Claude what you want to remember about {p.name.split(' ')[0]}.</p>}
        <p className={s.open}><a href={obsidian(vault, p.path)}>Open in Obsidian</a></p>
      </div>
    </article>
  );
}
