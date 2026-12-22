'use client';

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopBar } from './TopBar';
import { Headline, Loading, Message } from './Message';
import { Ticker } from './Ticker';
import { SpendDonut } from './SpendChart';
import { BudgetPlanPanel, DebtsPanel, IncomeLine, ReallocateOffer } from './MoneyPlan';
import { Outcome, RunButton, useAction } from './Action';
import { andList } from './Fold';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { budgetUse } from '@/lib/spend';
import { dayAndDate, dayTitle, money, monthName, relativeDay, shortDate } from '@/lib/time';
import type { BankSync, Expense, ExpensesData, Goal, Invoice } from '@/lib/types';
import { burst } from '@/lib/sky';
import s from './Expenses.module.css';

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const monthLabel = (ym: string) => `${monthName(ym)} ${ym.slice(0, 4)}`;
const shiftMonth = (ym: string, n: number) => {
  const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const sumLine = (totals: Record<string, number>, skip?: string) =>
  Object.entries(totals).filter(([c]) => c !== skip).map(([c, v]) => money(v, c)).join(' + ');

// The month lives in ?month= so a reload or a bookmark keeps it.
// YYYY-MM-DD plus n days, and a month's last day (UTC dates: no zone involved).
const addDaysIso = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const lastOfMonth = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);

function readMonth(): string | null {
  const m = new URLSearchParams(window.location.search).get('month');
  return m && /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
}

export function Expenses() {
  // undefined until the URL has been read, so the first fetch is already for the right month.
  const [month, setMonth] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setMonth(readMonth());
    const onPop = () => setMonth(readMonth());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const state = useApi<ExpensesData>(month === undefined ? null : month ? `/api/expenses?month=${month}` : '/api/expenses', tick);

  const go = useCallback((ym: string, current: string) => {
    const m = ym === current ? null : ym;
    setMonth(m);
    window.history.pushState(null, '', m ? `/expenses?month=${m}` : '/expenses');
  }, []);

  const data = state.status === 'ready' ? state.data : null;
  // While the next month loads, keep the page up but say so.
  const stale = !!data && data.month !== (month ?? data.current_month);
  const days = useMemo(() => {
    const m = new Map<string, Expense[]>();
    for (const e of data?.expenses ?? []) { const k = e.date ?? ''; m.set(k, [...(m.get(k) ?? []), e]); }
    return [...m.entries()];
  }, [data]);
  // The ledger shows the last 7 days of spending (#123); See the whole month opens the rest.
  const [allDays, setAllDays] = useState(false);
  useEffect(() => { setAllDays(false); }, [data?.month]);
  const cutoff = data ? addDaysIso(data.month === data.current_month ? data.today : lastOfMonth(data.month), -6) : '';
  const recentOnly = days.some(([date]) => !date || date < cutoff);
  const shownDays = allDays || !recentOnly ? days : days.filter(([date]) => date && date >= cutoff);
  const hiddenCount = allDays || !recentOnly ? 0 : days.filter(([date]) => !date || date < cutoff).reduce((t, [, l]) => t + l.length, 0);

  if (state.status === 'not_set_up') {
    return (
      <>
        <TopBar current="/expenses" />
        <Message title="Secretary isn't set up yet">
          <p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p>
        </Message>
      </>
    );
  }
  if (state.status === 'offline') {
    return (
      <>
        <TopBar current="/expenses" />
        <Message title="Can't reach your vault">
          <p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p>
        </Message>
      </>
    );
  }
  if (!data) {
    return (
      <>
        <TopBar current="/expenses" />
        <Loading label="Loading your expenses" columns="5fr 7fr" />
      </>
    );
  }

  const d = data;
  const cur = d.currency || 'USD';
  const vault = `${d.vault} / ${d.root}`;
  const overdue = d.invoices.filter((i) => i.overdue);
  const counts = { '/expenses': { n: overdue.length, label: `${overdue.length} overdue ${overdue.length === 1 ? 'invoice' : 'invoices'}` } };

  // Example amount in the user's currency, without cents ("$300", "€300").
  const example = money(300, cur).replace(/[.,]00(?=\D*$)/, '');

  if (d.months.length <= 1 && d.expenses.length === 0 && !d.budget && d.invoices.length === 0 && d.reimbursements.items.length === 0) {
    return (
      <>
        <TopBar current="/expenses" counts={counts} vault={vault} />
        <main className={`frame ${s.main}`}>
          <section className={`${s.part} ${s.emptyPanel}`} aria-labelledby="empty-h">
            <Headline text="No expenses yet" className="display" />
            <p className={s.emptyLead}>Expenses, invoices and your budget are notes in your vault. Share a receipt with Claude (&ldquo;log this receipt&rdquo;), record an invoice, or set a budget (&ldquo;my food budget is {example} a month&rdquo;) and they&rsquo;ll show up here. Or <a href="/settings#bank">link your bank in Settings</a> and they arrive by themselves.</p>
          </section>
        </main>
      </>
    );
  }

  const isCurrent = d.month === d.current_month;
  const limit = d.budget?.limit ?? null;
  // Only spend in categories with a limit counts against the budget; unbudgeted rent etc. doesn't.
  const budgetSpent = d.budget?.spent ?? 0;
  const others = sumLine(d.totals_by_currency, cur);
  const owedOther = sumLine(d.reimbursements.totals_by_currency, cur);
  const diff = d.total - d.previous.total;
  // Budgets are drawn once (#103): a bar per category with a limit. Categories without one are in
  // the donut's legend above (by name, or in its "Other includes …" line), so they aren't listed again here.
  const budgeted = budgetUse(d.categories);
  const goals = d.goals ?? [];
  // Empty parts say so in one line of the month's summary instead of taking a panel each.
  const none = [d.invoices.length === 0 && 'no unpaid invoices', goals.length === 0 && 'no savings goals yet'].filter(Boolean) as string[];
  const receivable = d.invoices.filter((i) => i.direction === 'receivable');
  const payable = d.invoices.filter((i) => i.direction === 'payable');

  return (
    <>
      <TopBar current="/expenses" counts={counts} vault={vault} />
      <main className={`frame ${s.main}`} aria-busy={stale || undefined}>
        <header className={`page-head ${s.pagehead}`}>
          <h1 className="page-title">The <em>ledger</em></h1>
          <nav className={s.switcher} aria-label="Month">
            <button type="button" className="btn" data-small onClick={() => go(shiftMonth(d.month, -1), d.current_month)} aria-label={`Previous month, ${monthLabel(shiftMonth(d.month, -1))}`}><Chevron dir="left" /></button>
            <label>
              <span className="visually-hidden">Month</span>
              <select className="select" value={d.month} onChange={(e) => go(e.target.value, d.current_month)}>
                {d.months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
              </select>
            </label>
            <button type="button" className="btn" data-small disabled={isCurrent || d.month > d.current_month} onClick={() => go(shiftMonth(d.month, 1), d.current_month)} aria-label={`Next month, ${monthLabel(shiftMonth(d.month, 1))}`}><Chevron dir="right" /></button>
          </nav>
        </header>
        <section className={`${s.left} stagger`} aria-label="Budget">
          <section className={`${s.part} ${s.summary}`} data-stale={stale || undefined} aria-label={`${monthName(d.month)} so far`}>
            <p className={s.fig}><Ticker value={d.total} format={(n) => money(n, cur)} /> <em>{isCurrent ? 'spent so far' : `spent in ${monthName(d.month)}`}</em></p>
            <ul className={s.prose}>
              <li>
                {others ? `Plus ${others} in other currencies.` : d.previous.count === 0 ? `Nothing was logged in ${monthName(d.previous.month)}.`
                  : `${money(Math.abs(diff), cur)} ${diff >= 0 ? 'more' : 'less'} than ${monthName(d.previous.month)}.`}
              </li>
              <li data-tone={limit && budgetSpent > limit ? 'alert' : undefined}>
                {limit
                  ? <>Budget {money(limit, cur)} a month: {budgetSpent > limit ? `${money(budgetSpent - limit, cur)} over.` : `${money(limit - budgetSpent, cur)} left.`}</>
                  : d.budget
                    ? <>Your budget note has no limits yet. <a href={obsidian(d.vault, d.budget.path)}>Open it in Obsidian</a>.</>
                    : <>No budget yet: tell Claude &ldquo;my food budget is {example} a month&rdquo;.</>}
              </li>
              {isCurrent && <IncomeLine d={d} cur={cur} />}
              {isCurrent && (d.credits_to_review ?? 0) > 0 && (
                <li>{d.credits_to_review} incoming {d.credits_to_review === 1 ? 'payment' : 'payments'} could be a refund; Claude sorts {d.credits_to_review === 1 ? 'it' : 'them'} at the next bank sync.</li>
              )}
              <li>
                {(d.reimbursements.totals_by_currency[cur] ?? 0) > 0 || owedOther
                  ? <>{money(d.reimbursements.totals_by_currency[cur] ?? 0, cur)}{owedOther ? ` plus ${owedOther}` : ''} waiting to be paid back, from {d.reimbursements.items.length} {d.reimbursements.items.length === 1 ? 'expense' : 'expenses'} in any month.</>
                  : 'Nothing waiting to be paid back.'}
              </li>
              {none.length > 0 && <li>{cap(andList(none))}.</li>}
            </ul>
          </section>

          {isCurrent && d.plan && <BudgetPlanPanel plan={d.plan} cur={cur} onApplied={reload} />}

          {(d.categories.some((c) => c.spent > 0) || budgeted.length > 0) && (
            <div className={s.part} data-stale={stale || undefined}>
              <h2 className={s.h2}>Where it went</h2>
              {/* One chart (#123): the split by category and, on the outer ring, each budget. */}
              <SpendDonut categories={d.categories} cur={cur} budgets={budgeted} label={`Spending in ${monthLabel(d.month)}`} />
              {isCurrent && d.reallocation && <ReallocateOffer r={d.reallocation} categories={d.categories} cur={cur} onDone={reload} />}
              {d.budget && <p className={s.open}><a href={obsidian(d.vault, d.budget.path)}>Open the budget in Obsidian</a></p>}
              {others && <p className={s.note}>Category totals only count {cur}; spending in other currencies is listed in the ledger.</p>}
            </div>
          )}

          {isCurrent && <DebtsPanel debts={d.debts ?? []} statements={d.statements !== false} cur={cur} />}

          {(goals.length > 0 || (d.goal_warnings ?? []).length > 0) && <SavingsGoals d={d} cur={cur} />}

          {d.invoices.length > 0 && (
            <div className={s.part}>
              <h2 className={s.h2}>Unpaid invoices</h2>
              {receivable.length > 0 && <InvoiceList title="Owed to you" items={receivable} today={d.today} vault={d.vault} />}
              {payable.length > 0 && <InvoiceList title="You owe" items={payable} today={d.today} vault={d.vault} />}
            </div>
          )}

          {d.reimbursements.items.length > 0 && (
            <div className={s.part}>
              <h2 className={s.h2}>Reimbursements pending</h2>
              <ul data-rows>
                {d.reimbursements.items.map((e) => (
                  <li key={e.path} className={s.line}>
                    <span className={s.who}>
                      <a href={obsidian(d.vault, e.path)}><b>{e.vendor}</b></a>
                      <span className={s.sub}>{[e.date && shortDate(e.date) + (e.date.slice(0, 4) !== d.today.slice(0, 4) ? ` ${e.date.slice(0, 4)}` : ''), cap(e.category)].filter(Boolean).join(' · ')}</span>
                    </span>
                    <span className={s.amt}>{e.amount === null ? '—' : money(e.amount, e.currency)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <section className={`${s.right} ${s.part}`} aria-label={`Ledger for ${monthLabel(d.month)}`} data-stale={stale || undefined}>
          <h2 className={s.h2}>{monthLabel(d.month)} <small>{d.expenses.length} {d.expenses.length === 1 ? 'expense' : 'expenses'}</small></h2>
          {d.bank_sync ? <BankLine b={d.bank_sync} today={d.today} onSynced={reload} /> : <p className={s.note}>Bank sync isn&rsquo;t linked. <a href="/settings#bank">Set it up in Settings</a> and expenses arrive by themselves.</p>}
          {d.unreadable.length > 0 && (
            <p className={s.alert}>{d.unreadable.length === 1 ? 'One expense has' : `${d.unreadable.length} expenses have`} an amount that isn&rsquo;t a number, so {d.unreadable.length === 1 ? 'it isn’t' : 'they aren’t'} counted. Fix the <code>amount</code> in Obsidian.</p>
          )}
          {d.expenses.length > 0 && shownDays.length === 0 && (
            <p className={s.empty}>Nothing spent in the last 7 days.</p>
          )}
          {d.expenses.length === 0 ? (
            <p className={s.empty}>
              Nothing logged in {monthName(d.month)}{isCurrent ? ' yet. Share a receipt with Claude and it lands here.' : '.'}
            </p>
          ) : (
            <div className={s.tableWrap}>
              {shownDays.length > 0 && <table className={s.table}>
                <thead>
                  <tr><th scope="col">Vendor</th><th scope="col" className={s.opt}>Category</th><th scope="col" className={s.opt}>Paid with</th><th scope="col"><span className="visually-hidden">Status</span></th><th scope="col" className={s.num}>Amount</th></tr>
                </thead>
                {shownDays.map(([date, list]) => (
                  <tbody key={date || 'undated'} data-rows>
                    <tr className={s.dayRow}>
                      <th scope="rowgroup" colSpan={4}>{date ? (isCurrent && relativeDay(date, d.today).match(/^(today|yesterday)$/) ? cap(relativeDay(date, d.today)) : dayTitle(date)) : 'No date'}</th>
                      <td className={s.num}>{list.length > 1 ? money(list.filter((e) => e.amount !== null && e.currency === cur).reduce((t, e) => t + e.amount!, 0), cur) : ''}</td>
                    </tr>
                    {list.map((e) => (
                      <tr key={e.path}>
                        <td className={s.who}>
                          <a href={obsidian(d.vault, e.path)}><b>{e.vendor}</b></a>
                          <span className={s.sub}>{[cap(e.category), e.payment, e.date && shortDate(e.date), e.receipt ? 'receipt' : null].filter(Boolean).join(' · ')}</span>
                        </td>
                        <td className={s.opt}>{cap(e.category)}</td>
                        <td className={s.opt}>{e.payment || '—'}{e.receipt ? <span className={s.sub}>Receipt attached</span> : null}</td>
                        <td>
                          {e.pending && <span className={s.pill} title="The bank hasn't posted this charge yet; the amount can still change.">Pending</span>}
                          {e.reimbursable && <span className={s.pill} data-tone={e.reimbursed ? 'ok' : 'due'}>{e.reimbursed ? 'Paid back' : 'To reimburse'}</span>}
                        </td>
                        <td className={`${s.num} ${s.amt}`} data-missing={e.amount === null || undefined}>{e.amount === null ? 'No amount' : money(e.amount, e.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>}
              {recentOnly && (
                <button type="button" className={s.seeMore} aria-expanded={allDays} onClick={() => setAllDays((v) => !v)}>
                  {allDays ? 'Show only the last 7 days' : <>See the whole month <small>{hiddenCount} more {hiddenCount === 1 ? 'expense' : 'expenses'}</small></>}
                </button>
              )}
            </div>
          )}
        </section>
      </main>
    </>
  );
}

// "Bank sync: Chase •••• 4417, Amex •••• 1002 · last synced today 08:05", with Sync now (the same
// POST /api/bank/sync as on Settings). Keys, linking and unlinking are set up on Settings (#103).
function BankLine({ b, today, onSynced }: { b: BankSync; today: string; onSynced: () => void }) {
  const sync = useAction<{ items: { institution: string; created: number; updated: number; removed: number; note?: string }[] }>('bank/sync', onSynced);
  const names = b.institutions.map((i) => {
    const masks = i.accounts.map((a) => a.mask).filter(Boolean);
    return masks.length ? `${i.name} •••• ${masks.join(', ')}` : i.name;
  }).join('; ');
  const when = b.last_sync
    ? `last synced ${b.last_sync.slice(0, 10) === today ? 'today' : shortDate(b.last_sync.slice(0, 10))} ${b.last_sync.slice(11, 16)}`.trim()
    : 'not synced yet';
  const r = sync.result;
  return (
    <div className={s.bankLine}>
      <p className={s.note}>Bank sync: {names} · {when} · <a href="/settings#bank">Bank settings</a></p>
      <RunButton small busy={sync.busy} onClick={() => sync.run()}>{sync.busy ? 'Syncing' : 'Sync now'}</RunButton>
      {r && (r.ok
        ? <Outcome tone="ok">{r.data.items.map((x) => `${x.institution}: ${x.created} new, ${x.updated} updated${x.removed ? `, ${x.removed} removed` : ''}${x.note ? ` (${x.note})` : ''}`).join('. ')}.</Outcome>
        : <Outcome tone="alert">{r.message}</Outcome>)}
    </div>
  );
}

// One labelled bar: value of max, a status line under it. The tone is passed in, because spending
// is bad near 100% and saving is good there. Shared by budget categories and savings goals.
export function ProgressMeter({ label, value, max, cur, tone, status, extra, children }: {
  label: ReactNode; value: number; max: number | null; cur: string; tone?: 'due' | 'alert' | 'ok';
  status: string; extra?: ReactNode; children?: ReactNode;
}) {
  const pct = max && max > 0 ? value / max : 0;
  const text = typeof label === 'string' ? label : '';
  return (
    <li className={s.meter} data-tone={tone}>
      <div className={s.meterTop}>
        <b>{label}</b>
        {extra}
        <span className={s.meterNums}>{money(value, cur)}{max !== null && <> <span>of {money(max, cur)}</span></>}</span>
      </div>
      {max !== null && (
        <div className={s.track} role="img" aria-label={`${text}: ${money(value, cur)} of ${money(max, cur)}, ${status}`} title={`${money(value, cur)} of ${money(max, cur)}`}>
          <div className={s.fill} data-meter style={{ transform: `scaleX(${Math.max(0.01, Math.min(pct, 1))})` }} />
        </div>
      )}
      <span className={s.meterStatus}>{status}</span>
      {children}
    </li>
  );
}


/* ---------- Savings goals (#71) ---------- */

const GOAL_TONE: Record<Goal['state'], 'due' | 'alert' | 'ok' | undefined> = { on_track: undefined, behind: 'due', past_due: 'alert', reached: 'ok', no_target: undefined };

function goalStatus(g: Goal, cur: string, today: string): string {
  switch (g.state) {
    case 'reached': return 'Reached';
    case 'past_due': return `Past due: ${money(g.remaining ?? 0, cur)} still to go`;
    case 'no_target': return 'No target amount yet';
    case 'behind': return `Behind: needs ${money(g.monthly_needed ?? 0, cur)}/mo, was ${money(g.pace ?? 0, cur)}/mo`;
    default: return g.monthly_needed ? `On track: ${money(g.monthly_needed, cur)}/mo${g.due ? ` until ${shortDate(g.due)}` : ''}` : g.due ? `On track for ${relativeDay(g.due, today)}` : 'On track';
  }
}

function GoalCard({ g, rank, cur, today, vault, budgetPath }: { g: Goal; rank: number; cur: string; today: string; vault: string; budgetPath: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const was = useRef(g.state);
  // A goal that becomes reached while the page is open gets the "ok" burst.
  useEffect(() => { if (g.state === 'reached' && was.current !== 'reached' && ref.current) burst(ref.current, 'ok'); was.current = g.state; }, [g.state]);
  const p = g.next_payment;
  return (
    <ProgressMeter
      label={g.name} value={g.saved} max={g.target} cur={cur} tone={GOAL_TONE[g.state]} status={goalStatus(g, cur, today)}
      extra={<span className={s.pill}>#{rank}{g.status !== 'active' ? ` · ${g.status}` : ''}</span>}
    >
      <div ref={ref}>
        {p && <p className={s.note}>Next: {p.label} {p.amount !== null ? `${money(p.amount, cur)} ` : ''}due {dayAndDate(p.due!, today)}</p>}
        {/* On track, the status line already gives the date ("until Jul 8"); say it once (#103). */}
        {(g.state === 'behind' || g.state === 'past_due') && !p && g.due && <p className={s.note}>{g.state === 'past_due' ? 'Was due' : 'Due'} {dayAndDate(g.due, today)}</p>}
        {g.note && <p className={s.note}>{g.note}</p>}
        {g.state === 'no_target' && budgetPath && <p className={s.open}><a href={obsidian(vault, budgetPath)}>Open in Obsidian</a> to set an amount</p>}
      </div>
    </ProgressMeter>
  );
}

function SavingsGoals({ d, cur }: { d: ExpensesData; cur: string }) {
  const goals = d.goals ?? [];
  return (
    <div className={s.part}>
      <h2 className={s.h2}>Savings goals</h2>
      {goals.length > 0 && (
        <>
          <p className={s.note}><Ticker value={d.goals_total_saved} format={(n) => money(n, cur)} /> saved across {goals.length} {goals.length === 1 ? 'goal' : 'goals'}.</p>
          <ul data-rows>{goals.map((g, i) => <GoalCard key={g.name} g={g} rank={i + 1} cur={cur} today={d.today} vault={d.vault} budgetPath={d.budget?.path ?? null} />)}</ul>
        </>
      )}
      {(d.goal_warnings ?? []).map((w) => <p key={w} className={s.note} data-tone="alert">{w}</p>)}
    </div>
  );
}

function InvoiceList({ title, items, today, vault }: { title: string; items: Invoice[]; today: string; vault: string }) {
  return (
    <>
      <h3 className={s.h3}>{title}</h3>
      <ul data-rows>
        {items.map((i) => (
          <li key={i.path} className={s.line}>
            <span className={s.who}>
              <a href={obsidian(vault, i.path)}><b>{i.counterparty || i.title}</b></a>
              <span className={s.sub}>{[i.number, cap(i.status)].filter(Boolean).join(' · ')}</span>
            </span>
            {i.due && (
              <span className={s.pill} data-tone={i.overdue ? 'alert' : i.days !== null && i.days <= 7 ? 'due' : undefined}>
                {i.overdue ? `${-i.days!} ${i.days === -1 ? 'day' : 'days'} overdue` : `Due ${relativeDay(i.due, today)}`}
              </span>
            )}
            <span className={s.amt}>{i.amount === null ? '—' : money(i.amount, i.currency)}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={dir === 'left' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'} />
    </svg>
  );
}
