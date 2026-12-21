'use client';

import { ScheduleNote } from './ScheduleNote';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Busy, Confirm, Outcome, RunButton, useAction } from './Action';
import { shortDate } from '@/lib/time';
import s from './Bank.module.css';

// GET /api/bank (bankView in lib/dashboard-actions.mjs). Never the keys themselves.
interface Item { institution: string; env: string; linked_at: string; last_sync: string | null; accounts: { name: string; mask: string | null; type: string; subtype?: string }[]; last_result?: { created: number; updated: number; removed: number } }
interface BankData {
  configured: boolean; env: string; client_id: string; secret: string; from_env: boolean; envs: string[]; items: Item[];
  link: { status: 'idle' | 'waiting' | 'linked' | 'failed' | 'closed'; url?: string; expires_at?: string; linked?: { institution: string; warning?: string }; message?: string };
  sync_on_briefing: boolean;
}

const PLAID_KEYS = 'https://dashboard.plaid.com/developers/keys';
const when = (v: string | null) => (v ? `${shortDate(v.slice(0, 10))} ${v.slice(11, 16)}`.trim() : 'never');

function useBank() {
  const [d, setD] = useState<BankData | null>(null);
  const [err, setErr] = useState(false);
  const load = useCallback(async () => {
    try { const r = await fetch('/api/bank', { cache: 'no-store' }); if (!r.ok) throw new Error(); setD(await r.json()); setErr(false); } catch { setErr(true); }
  }, []);
  useEffect(() => { load(); }, [load]);
  return { d, err, load };
}

// Bank sync through Plaid, end to end from the page: keys (kept on this computer), Link, the
// linked banks, Sync now and Unlink. `compact` drops the explanation (Settings has its own words).
// `bare` leaves out the panel and its label, for a section that already names it (Settings' folded
// Bank sync section, #103: setup lives there, and Expenses links to it).
export function BankPanel({ onSynced, compact = false, bare = false }: { onSynced?: () => void; compact?: boolean; bare?: boolean }) {
  const { d, err, load } = useBank();
  const [editKeys, setEditKeys] = useState(false);
  if (bare) {
    if (err) return <p className="empty">Couldn&rsquo;t read the bank settings from the dashboard server.</p>;
    if (!d) return <p className="empty" aria-busy="true">Loading <Busy /></p>;
    return <div className={s.bank}><BankBody d={d} compact={compact} editKeys={editKeys} setEditKeys={setEditKeys} load={load} onSynced={onSynced} /></div>;
  }
  if (err) return <section className={`panel ${s.bank}`} id="bank" aria-labelledby="bank-h"><h2 id="bank-h" className="plabel"><span>bank sync</span></h2><p className="empty">Couldn&rsquo;t read the bank settings from the dashboard server.</p></section>;
  if (!d) return <section className={`panel ${s.bank}`} id="bank" aria-labelledby="bank-h" aria-busy="true"><h2 id="bank-h" className="plabel"><span>bank sync</span></h2><p className="empty">Loading <Busy /></p></section>;
  const status = d.items.length ? `${d.items.length} linked` : d.configured ? 'keys set' : 'not connected';
  return (
    <section className={`panel ${s.bank}`} id="bank" aria-labelledby="bank-h">
      <h2 id="bank-h" className="plabel"><span>bank sync</span><b>{status}{d.configured ? ` · ${d.env}` : ''}</b></h2>
      <BankBody d={d} compact={compact} editKeys={editKeys} setEditKeys={setEditKeys} load={load} onSynced={onSynced} />
    </section>
  );
}

function BankBody({ d, compact, editKeys, setEditKeys, load, onSynced }: {
  d: BankData; compact: boolean; editKeys: boolean; setEditKeys: (v: boolean) => void; load: () => void; onSynced?: () => void;
}) {
  return !d.configured || editKeys ? (
    <KeysForm d={d} compact={compact} onSaved={() => { setEditKeys(false); load(); }} onCancel={d.configured ? () => setEditKeys(false) : undefined} />
  ) : (
    <>
      <Banks d={d} reload={load} onSynced={onSynced} />
      <LinkFlow d={d} reload={load} />
      <KeysLine d={d} onEdit={() => setEditKeys(true)} reload={load} />
    </>
  );
}

function KeysForm({ d, compact, onSaved, onCancel }: { d: BankData; compact: boolean; onSaved: () => void; onCancel?: () => void }) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [env, setEnv] = useState(d.env || 'sandbox');
  const save = useAction<{ client_id: string; env: string }>('bank/keys', () => { setId(''); setSecret(''); onSaved(); });
  const ready = /^[A-Za-z0-9_-]{16,64}$/.test(id.trim()) && /^[A-Za-z0-9_-]{16,128}$/.test(secret.trim());
  const submit = () => { if (ready && !save.busy) save.run({ client_id: id.trim(), secret: secret.trim(), env }); };
  // These inputs can sit inside the Settings form: Enter saves the keys, never the settings.
  const enter = (e: React.KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } };
  return (
    <div className={s.keys}>
      {!compact && (
        <p className={s.lead}>Expenses arrive from your bank or card by themselves: merchant, amount, date and the last digits of the account, nothing else. Plaid does the bank login; the secretary never sees it.</p>
      )}
      <ol className={s.steps}>
        <li>Make a free Plaid account and open <a href={PLAID_KEYS} target="_blank" rel="noreferrer">Developers → Keys</a>.</li>
        <li>Copy the <b>client_id</b> and the secret for the environment you want.</li>
        <li>Paste them here. They stay on this computer (in <code>~/.claude-secretary.json</code>, readable only by you), never in your vault, and this page never shows them again.</li>
      </ol>
      <div className="fields">
        <label className="field"><span>client_id</span><input className="input" value={id} onChange={(e) => setId(e.target.value)} onKeyDown={enter} autoComplete="off" spellCheck={false} maxLength={64} /></label>
        <label className="field"><span>Secret</span><input className="input" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} onKeyDown={enter} autoComplete="new-password" spellCheck={false} maxLength={128} /></label>
      </div>
      <div className={s.env}>
        <div className="segment" role="radiogroup" aria-label="Plaid environment">
          {d.envs.map((x) => (
            <label key={x}><input type="radio" name="plaid-env" value={x} checked={env === x} onChange={() => setEnv(x)} /><span>{x === 'sandbox' ? 'Sandbox' : 'Production'}</span></label>
          ))}
        </div>
        <p className="sub">{env === 'sandbox'
          ? 'Sandbox is Plaid’s test bank: free, fake accounts (sign in with user_good / pass_good). Use it to try the flow.'
          : 'Production connects your real bank. Plaid has to approve your account for it, and may charge per linked bank.'}</p>
      </div>
      {d.from_env && <p className="sub">Some Plaid values come from environment variables (PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV), which win over what you save here.</p>}
      <div className="toolbar">
        <RunButton primary small busy={save.busy} disabled={!ready} onClick={submit}>Save keys</RunButton>
        {onCancel && <button type="button" className="btn" data-small onClick={onCancel}>Cancel</button>}
      </div>
      {save.result && !save.result.ok && <Outcome tone="alert">{save.result.message}</Outcome>}
    </div>
  );
}

function KeysLine({ d, onEdit, reload }: { d: BankData; onEdit: () => void; reload: () => void }) {
  const clear = useAction('bank/keys', reload);
  const [ask, setAsk] = useState(false);
  return (
    <div className={s.keysLine}>
      <p className="sub">Plaid keys on this computer: client_id {d.client_id}, secret {d.secret || 'missing'}, {d.env}. <button type="button" className="textlink" onClick={onEdit}>Replace</button> · <button type="button" className="textlink" onClick={() => setAsk(true)}>Remove</button></p>
      {ask && <Confirm text="Remove the Plaid keys from this computer? Linked banks stay listed but can't sync until you add keys again." yes="Remove keys" tone="alert" busy={clear.busy} onYes={() => clear.run({ clear: true })} onNo={() => setAsk(false)} />}
    </div>
  );
}

function Banks({ d, reload, onSynced }: { d: BankData; reload: () => void; onSynced?: () => void }) {
  const sync = useAction<{ items: { institution: string; created: number; updated: number; removed: number; note?: string }[] }>('bank/sync', () => { reload(); onSynced?.(); });
  if (!d.items.length) return <p className="empty">No bank linked yet.</p>;
  const r = sync.result;
  return (
    <>
      <ul className={s.items} data-rows>{d.items.map((it) => <BankRow key={`${it.institution}-${it.linked_at}`} it={it} reload={reload} />)}</ul>
      <div className="toolbar">
        <RunButton small busy={sync.busy} onClick={() => sync.run()}>{sync.busy ? 'Syncing' : 'Sync now'}</RunButton>
        {d.sync_on_briefing && <span className="sub">Also syncs before each briefing.</span>}
      </div>
      <ScheduleNote>Sync now works any time.</ScheduleNote>
      {r && (r.ok ? <Outcome tone="ok">{r.data.items.map((x) => `${x.institution}: ${x.created} new, ${x.updated} updated${x.removed ? `, ${x.removed} removed` : ''}${x.note ? ` (${x.note})` : ''}`).join('. ')}.</Outcome> : <Outcome tone="alert">{r.message}</Outcome>)}
    </>
  );
}

function BankRow({ it, reload }: { it: Item; reload: () => void }) {
  const [asking, setAsking] = useState(false);
  const [forget, setForget] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const un = useAction<{ unlinked: string; warning?: string }>('bank/unlink', () => { setLeaving(true); setTimeout(reload, 320); });
  const masks = it.accounts.map((a) => a.mask).filter(Boolean);
  return (
    <li data-leaving={leaving || undefined}>
      <div className={s.itemTop}>
        <div>
          <b>{it.institution}</b>
          <span className="sub">{masks.length ? `•••• ${masks.join(', ')}` : `${it.accounts.length} accounts`} · last synced {when(it.last_sync)}{it.env !== 'sandbox' ? '' : ' · sandbox'}</span>
        </div>
        {!asking && <button type="button" className="textlink" onClick={() => setAsking(true)}>Unlink</button>}
      </div>
      {(asking || un.pending) && (
        <div>
          <Confirm tone="alert" busy={un.busy}
            text={<>Revoke the secretary&rsquo;s access to {it.institution} at Plaid and forget it here? Expense notes already saved stay in your vault.
              <label className={s.forget}><input type="checkbox" checked={forget} onChange={(e) => setForget(e.target.checked)} /> Forget it here even if Plaid can&rsquo;t revoke it (then remove it at dashboard.plaid.com)</label></>}
            yes="Unlink" onYes={() => un.run({ institution: it.institution, forget, confirmed: true })} onNo={() => { setAsking(false); un.no(); }} />
        </div>
      )}
      {un.result && !un.result.ok && <Outcome tone="alert">{un.result.message}</Outcome>}
    </li>
  );
}

// "Link a bank": the server starts Plaid Link on its own one-time page (strict CSP, random path,
// one bank, 15 minutes); this opens it in a new tab and watches for the result.
function LinkFlow({ d, reload }: { d: BankData; reload: () => void }) {
  const start = useAction<{ url: string; expires_at: string; env: string }>('bank/link');
  const [watch, setWatch] = useState(false);
  const opened = useRef<Window | null>(null);
  const st = d.link;
  useEffect(() => {
    if (!watch) return;
    const t = setInterval(reload, 2500);
    return () => clearInterval(t);
  }, [watch, reload]);
  useEffect(() => { if (watch && st.status !== 'waiting') setWatch(false); }, [watch, st.status]);

  async function go() {
    // Open the tab inside the click, so no popup blocker stops it; point it at the page once known.
    const w = window.open('about:blank', '_blank');
    opened.current = w;
    const r = await start.run();
    if (r.ok) {
      if (w) { try { w.opener = null; w.location.href = r.data.url; } catch { /* closed */ } }
      setWatch(true); reload();
    } else if (w) w.close();
  }
  const waiting = st.status === 'waiting' && st.url;
  return (
    <div className={s.link}>
      <div className="toolbar">
        <RunButton small primary={!d.items.length} busy={start.busy || !!waiting} onClick={go}>{waiting ? 'Waiting for Plaid' : d.items.length ? 'Link another bank' : 'Link a bank'}</RunButton>
        {waiting && <a className="textlink" href={st.url} target="_blank" rel="noreferrer noopener">Reopen the Plaid tab</a>}
      </div>
      {waiting && <p className="sub">Finish in the Plaid tab. This link works once, on this computer only, until {st.expires_at?.slice(11, 16)}.</p>}
      {st.status === 'linked' && st.linked && <Outcome tone="ok">Linked {st.linked.institution}. Press Sync now to bring in its transactions.{st.linked.warning ? ` ${st.linked.warning}` : ''}</Outcome>}
      {st.status === 'failed' && <Outcome tone="alert">{st.message || 'The link didn’t finish.'}</Outcome>}
      {start.result && !start.result.ok && <Outcome tone="alert">{start.result.message}</Outcome>}
    </div>
  );
}
