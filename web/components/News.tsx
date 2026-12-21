'use client';

import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { useApi } from '@/lib/useApi';
import type { NewsCoverage, NewsData, NewsStory, NewsTopic } from '@/lib/types';
import s from './News.module.css';

// The News tab (#105): the stories behind the brief's "Last 24 hours", from the cache the brief
// (or `sec news`) filled. The page never makes GDELT fetch anything. Headlines come from thousands
// of outlets: plain React text only, and links open in a new tab with no referrer.

const COVERAGE: Record<NewsCoverage, string> = {
  across: 'Across the spectrum',
  mostly_left: 'Mostly left-leaning outlets',
  mostly_right: 'Mostly right-leaning outlets',
  center_only: 'Center outlets only',
  few_rated: 'Too few rated outlets to say',
};
const SIDE: Record<string, 'left' | 'center' | 'right' | 'unrated'> = {
  left: 'left', 'lean-left': 'left', center: 'center', 'lean-right': 'right', right: 'right',
};
// The tag says the outlet's own AllSides rating, so "lean left" never reads as "left".
const RATING_WORDS: Record<string, string> = {
  left: 'left', 'lean-left': 'lean left', center: 'center', 'lean-right': 'lean right', right: 'right',
};

const GDELT = 'https://www.gdeltproject.org/';
const ALLSIDES = 'https://www.allsides.com/media-bias/ratings';
const LICENSE = 'https://creativecommons.org/licenses/by-nc/4.0/';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sides = (st: NewsStory) => ['left', 'center', 'right'].filter((b) => st.lean[b as 'left'] > 0).length;
// Widest coverage first: how many sides covered it, then how many outlets.
const widest = (a: NewsStory, b: NewsStory) => sides(b) - sides(a) || b.outlets - a.outlets;

// Only http(s) links leave the page (the server already drops anything else).
function safeUrl(u: string): string | undefined {
  try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : undefined; } catch { return undefined; }
}

function ago(iso: string | null | undefined, now: string): string | null {
  if (!iso) return null;
  const m = Math.round((Date.parse(now) - Date.parse(iso)) / 60000);
  if (!Number.isFinite(m)) return null;
  if (m < 2) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

// A link that leaves the dashboard: a new tab, no referrer, and says so to a screen reader.
function Out({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {children}<span className="visually-hidden"> (opens in a new tab)</span>
    </a>
  );
}

function topicLine(t: NewsTopic, now: string): string {
  if (t.status === 'not_cached') return 'nothing saved yet';
  if (t.status === 'unavailable') return 'unavailable';
  const saved = ago(t.fetched_at, now);
  return [plural(t.stories.length, 'story', 'stories'), saved && `saved ${saved}`].filter(Boolean).join(' · ');
}

function Story({ st, now }: { st: NewsStory; now: string }) {
  const latest = ago(st.latest, now);
  return (
    <li className={s.story}>
      <h4 className={s.headline}>{st.headline}</h4>
      <p className={s.meta}>
        <span className={s.coverage} data-coverage={st.coverage}>{COVERAGE[st.coverage] ?? st.coverage}</span>
        {` · ${plural(st.outlets, 'outlet')}${latest ? ` · latest ${latest}` : ''}`}
      </p>
      <ul className={s.outlets}>
        {st.headlines.map((h) => {
          const side = SIDE[h.lean] ?? 'unrated';
          const href = safeUrl(h.url);
          return (
            <li key={h.url}>
              <span className={s.lean} data-side={side}>{RATING_WORDS[h.lean] ?? 'unrated'}</span>
              <span>
                {href ? <Out href={href}>{h.title}</Out> : h.title}
                <span className={s.domain}>{h.domain}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </li>
  );
}

function emptyLine(t: NewsTopic, hours: number): string {
  if (t.status === 'not_cached') return 'Nothing saved for this topic yet. The next morning brief fetches it.';
  if (t.status === 'unavailable') return 'The last fetch for this topic didn’t get through. The next morning brief tries again.';
  return `No stories in the last ${hours} hours.`;
}

function Topic({ t, open, now, hours }: { t: NewsTopic; open: boolean; now: string; hours: number }) {
  const stories = [...t.stories].sort(widest);
  return (
    <details className={s.topic} open={open}>
      <summary><h3 className={s.topicName}>{t.label}</h3><small>{topicLine(t, now)}</small></summary>
      {stories.length
        ? <ol className={s.stories}>{stories.map((st) => <Story key={st.headlines[0]?.url ?? st.headline} st={st} now={now} />)}</ol>
        : <p className={`empty ${s.empty}`}>{emptyLine(t, hours)}</p>}
    </details>
  );
}

export function News() {
  const state = useApi<NewsData>('/api/news');

  if (state.status === 'not_set_up') {
    return (<><TopBar current="/news" /><Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p></Message></>);
  }
  if (state.status === 'offline') {
    return (<><TopBar current="/news" /><Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>);
  }
  if (state.status === 'loading') return (<><TopBar current="/news" /><Loading label="Loading the news" columns="1fr" /></>);

  const d = state.data;
  if (!d.enabled) {
    return (
      <>
        <TopBar current="/news" />
        <Message title="The news recap is off">
          <p>Turn on <code>news</code> in <a href="/settings">Settings</a> and pick your topics. The morning brief then fetches the last 24 hours, and the stories show up here.</p>
        </Message>
      </>
    );
  }
  const saved = d.topics.filter((t) => t.stories.length);
  const stories = saved.reduce((n, t) => n + t.stories.length, 0);
  // Folded except one: the first topic that has stories (or the first, when none do).
  const opened = Math.max(0, d.topics.findIndex((t) => t.stories.length));
  return (
    <>
      <TopBar current="/news" />
      <main className={`frame ${s.main}`}>
        <header className="page-head">
          <h1 className="page-title">The <em>news</em></h1>
          <span className="meta">last {d.window_hours} hours · {plural(saved.length, 'topic')}</span>
        </header>
        <section className={`panel ${s.part}`} aria-labelledby="news-h">
          <h2 id="news-h" className="plabel"><span>stories by topic</span><b>{stories}</b></h2>
          {d.not_cached_line && <p className={s.status}>{d.not_cached_line}</p>}
          {d.topics.map((t, i) => <Topic key={t.key} t={t} open={i === opened} now={d.generated_at} hours={d.window_hours} />)}
        </section>
        <footer className={s.credit}>
          <p>
            News data: <Out href={GDELT}>The GDELT Project</Out>.
            {' '}Outlet leanings: <Out href={ALLSIDES}>AllSides Media Bias Ratings™</Out> by AllSides.com,
            {' '}licensed under <Out href={LICENSE}>CC BY-NC 4.0</Out>{d.ratings_retrieved ? ` (retrieved ${d.ratings_retrieved})` : ''}.
          </p>
          <p>Headlines are the outlets&rsquo; own words, not checked by Secretary. Outlets AllSides hasn&rsquo;t rated show as unrated.</p>
        </footer>
      </main>
    </>
  );
}
