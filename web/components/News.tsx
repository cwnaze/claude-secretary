'use client';

import { useState } from 'react';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { useApi } from '@/lib/useApi';
import s from './News.module.css';

// The News tab (#105): the morning brief's last-24-hours recap, read further. Every headline is
// untrusted text from an outlet: it renders as text only, and links open without a referrer.
type Lean = 'left' | 'lean-left' | 'center' | 'lean-right' | 'right' | 'unrated';
type Source = { title: string; domain: string; url: string; lean: Lean; seen?: string };
type Story = {
  headline: string; outlets: number; coverage: string; latest: string | null;
  lean: { left: number; center: number; right: number; unrated: number }; sources?: Source[];
};
type Topic = { key: string; label: string; status: string; fetched_at?: string; error?: string; stories: Story[] };
type NewsData = { enabled: boolean; window_hours: number; attribution: string[]; topics: Topic[]; unavailable_line?: string; stale_line?: string };

const COVERAGE: Record<string, { word: string; tone?: string }> = {
  across: { word: 'Across the spectrum', tone: 'ok' },
  mostly_left: { word: 'Mostly left' },
  mostly_right: { word: 'Mostly right' },
  center_only: { word: 'Center only' },
  few_rated: { word: 'Few rated outlets' },
};
const LEAN: Record<Lean, string> = { left: 'Left', 'lean-left': 'Lean left', center: 'Center', 'lean-right': 'Lean right', right: 'Right', unrated: 'Unrated' };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : undefined);

function mix(l: Story['lean']) {
  return [l.left && `${l.left} left`, l.center && `${l.center} center`, l.right && `${l.right} right`, l.unrated && `${l.unrated} unrated`].filter(Boolean).join(' · ');
}

function StoryRow({ st }: { st: Story }) {
  const c = COVERAGE[st.coverage] ?? { word: st.coverage.replace(/_/g, ' ') };
  return (
    <li className={s.story}>
      <details>
        <summary>
          <span className={s.head}>
            <b>{st.headline}</b>
            <span className="sub">{plural(st.outlets, 'outlet')} · {mix(st.lean)}</span>
          </span>
          <span className="tag" data-tone={c.tone}>{c.word}</span>
        </summary>
        <ul className={s.sources}>
          {(st.sources ?? []).map((a) => (
            <li key={a.url}>
              <span className={s.lean} data-lean={a.lean}>{LEAN[a.lean] ?? a.lean}</span>
              <a href={safeUrl(a.url)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{a.title}</a>
              <span className={s.domain}>{a.domain}</span>
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

export function News() {
  const [fetchNow, setFetchNow] = useState(0);
  const state = useApi<NewsData>(fetchNow ? `/api/news?fetch=1&n=${fetchNow}` : '/api/news');

  if (state.status === 'not_set_up') {
    return (<><TopBar current="/news" /><Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, then reload this page.</p></Message></>);
  }
  if (state.status === 'offline') {
    return (<><TopBar current="/news" /><Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>);
  }
  if (state.status === 'loading') {
    return (<><TopBar current="/news" /><Loading label={fetchNow ? 'Asking GDELT for the news' : 'Loading the news'} columns="1fr" /></>);
  }

  const { data } = state;
  if (!data.enabled) {
    return (
      <>
        <TopBar current="/news" />
        <Message title="News is off">
          <p>Turn on <b>News in the morning brief</b> in <a href="/settings">Settings</a> and pick the topics you follow. The brief then carries a balanced look at the last 24 hours, and this page shows every story behind it.</p>
        </Message>
      </>
    );
  }
  const topics = data.topics;
  const latest = topics.map((t) => t.fetched_at).filter(Boolean).sort().pop();
  const none = topics.every((t) => t.stories.length === 0);

  return (
    <>
      <TopBar current="/news" />
      <main className={`frame ${s.main}`}>
        <header className={`page-head ${s.pagehead}`}>
          <h1 className="page-title">The <em>news</em></h1>
          <span className="meta">last {data.window_hours} h{latest ? ` · checked ${new Date(latest).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}</span>
        </header>

        {none ? (
          <section className={`panel ${s.topic}`}>
            <p className="empty">
              No news fetched in the last day and a half. The morning brief fills this page; you can also ask GDELT now.
            </p>
            <p className={s.actions}><button type="button" className="btn" data-small onClick={() => setFetchNow((n) => n + 1)}>Get the news now</button></p>
          </section>
        ) : topics.map((t) => (
          <section key={t.key} className={`panel ${s.topic}`} aria-labelledby={`t-${t.key}`}>
            <h2 id={`t-${t.key}`} className="plabel">
              <span>{t.label}</span>
              <b>{t.stories.length ? plural(t.stories.length, 'story', 'stories') : t.status === 'not_fetched' ? 'not fetched' : 'unavailable'}</b>
            </h2>
            {t.stories.length ? <ul className={s.stories} data-rows>{t.stories.map((st, i) => <StoryRow key={i} st={st} />)}</ul>
              : <p className="empty">{t.status === 'not_fetched' ? 'Not fetched yet. The next brief gets it.' : 'GDELT didn’t answer for this topic.'}</p>}
          </section>
        ))}

        <footer className={s.foot}>
          {data.stale_line && <p>{data.stale_line}</p>}
          {!none && <p><button type="button" className={s.link} onClick={() => setFetchNow((n) => n + 1)}>Check for newer stories</button></p>}
          <p>Headlines come from the outlets as written; outlet leanings are AllSides ratings. {data.attribution.join(' ')}</p>
        </footer>
      </main>
    </>
  );
}
