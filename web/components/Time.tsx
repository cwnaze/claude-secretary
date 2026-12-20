'use client';

import { useState } from 'react';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { Ticker } from './Ticker';
import { useApi } from '@/lib/useApi';
import { shortDate } from '@/lib/time';
import s from './Time.module.css';

// GET /api/time (timeStats in lib/timelog.mjs): per kind of block, how long it took against plan.
interface Kind {
  kind: string; sessions: number; used: number; planned_sessions: number;
  median_actual_min: number | null; median_planned_min: number | null; ratio: number | null; typical_over_min: number | null;
  last: string; examples: string[];
}
interface TimeData { enabled: boolean; group_by: string; min_samples: number; days: number | null; kinds: Kind[]; now: string }

const RANGES = [{ v: '', label: 'All' }, { v: '30', label: '30 days' }, { v: '90', label: '90 days' }];
const GROUP: Record<string, string> = { summary: 'title', prefix: 'prefix', code: 'course code', tag: 'tag' };
const mins = (m: number | null) => (m === null ? '—' : m >= 60 ? `${Math.floor(m / 60)} h${Math.round(m % 60) ? ` ${Math.round(m % 60)} m` : ''}` : `${Math.round(m)} m`);

export function Time() {
  const [days, setDays] = useState('');
  const st = useApi<TimeData>(`/api/time${days ? `?days=${days}` : ''}`);
  const bar = <TopBar current="/time" />;
  if (st.status === 'not_set_up') return <>{bar}<Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, then reload this page.</p></Message></>;
  if (st.status === 'offline') return <>{bar}<Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>;
  if (st.status === 'loading') return <>{bar}<Loading label="Loading your time log" columns="1fr" width="1180px" /></>;
  const d = st.data;
  const total = d.kinds.reduce((t, k) => t + k.sessions, 0);
  const max = Math.max(1.5, ...d.kinds.map((k) => k.ratio ?? 0));
  return (
    <>
      {bar}
      <main className={`frame ${s.main}`}>
        <header className="page-head">
          <h1 className="page-title">How long things <em>take</em></h1>
          <div className="segment" role="radiogroup" aria-label="Range">
            {RANGES.map((r) => <label key={r.v}><input type="radio" name="range" checked={days === r.v} onChange={() => setDays(r.v)} /><span>{r.label}</span></label>)}
          </div>
        </header>
        <section className="panel" aria-labelledby="time-h">
          <h2 id="time-h" className="plabel"><span>time log</span><b>grouped by {GROUP[d.group_by] ?? d.group_by}</b></h2>
          {!d.enabled && <p className={s.note}>Time tracking is off, so nothing new is logged. Turn it on in <a href="/settings#time">Settings</a>.</p>}
          {d.kinds.length === 0 ? (
            <p className="empty">No finished blocks yet{days ? ` in the last ${days} days` : ''}. Press Start and Finish on the block you&rsquo;re in on <a href="/">Today</a>; after {d.min_samples} of a kind, Claude sizes new blocks of that kind from how long they really took.</p>
          ) : (
            <>
              <p className={s.fig}><Ticker value={total} format={(n) => String(Math.round(n))} /> <em>finished {total === 1 ? 'block' : 'blocks'}</em></p>
              <div className={s.wrap}>
                <table className={s.table}>
                  <thead><tr><th scope="col">Kind</th><th scope="col" className={s.num}>Blocks</th><th scope="col" className={s.num}>Takes</th><th scope="col" className={s.num}>Planned</th><th scope="col">Against plan</th><th scope="col" className={s.opt}>Last</th></tr></thead>
                  <tbody data-rows>
                    {d.kinds.map((k) => {
                      const ready = k.used >= d.min_samples;
                      const tone = k.ratio === null ? undefined : k.ratio > 1.15 ? 'over' : k.ratio < 0.85 ? 'under' : 'even';
                      return (
                        <tr key={k.kind}>
                          <th scope="row"><b>{k.kind}</b><span className={s.sub}>{k.examples.join(' · ')}</span></th>
                          <td className={s.num}>{k.sessions}{!ready && <span className={s.sub}>{d.min_samples - k.used} more to estimate</span>}</td>
                          <td className={s.num}>{mins(k.median_actual_min)}</td>
                          <td className={s.num}>{mins(k.median_planned_min)}</td>
                          <td>
                            {k.ratio === null ? <span className={s.sub}>no planned length</span> : (
                              <div className={s.ratio} data-tone={tone}>
                                <span className={s.track} aria-hidden="true"><i data-meter style={{ width: `${Math.min(100, (k.ratio / max) * 100)}%` }} /><b style={{ left: `${(1 / max) * 100}%` }} /></span>
                                <span>{Math.round(k.ratio * 100)}%{k.typical_over_min ? ` · ${k.typical_over_min > 0 ? '+' : ''}${k.typical_over_min} m` : ''}</span>
                              </div>
                            )}
                          </td>
                          <td className={s.opt}>{shortDate(k.last.slice(0, 10))}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className={s.note}>&ldquo;Takes&rdquo; and &ldquo;Planned&rdquo; are typical (median) lengths from the last 20 blocks of each kind. Past {d.min_samples} blocks, a new block of that kind is sized by how far it usually runs over or under. Change the grouping and the threshold in <a href="/settings#time">Settings</a>.</p>
            </>
          )}
        </section>
      </main>
    </>
  );
}
