'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { TopBar } from './TopBar';
import { Message } from './Message';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { dayTitle, money, monthName, relativeDay, shortDate } from '@/lib/time';
import type { BankSync, Category, Expense, ExpensesData, Invoice } from '@/lib/types';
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
  const state = useApi<ExpensesData>(month === undefined ? null : month ? `/api/expenses?month=${month}` : '/api/expenses');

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
        <main className={s.main} aria-busy="true"><div className={s.loading} aria-label="Loading your expenses" /></main>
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
        <Message title="No expenses yet">
          <p>Expenses, invoices and your budget are notes in your vault. Share a receipt with Claude (&ldquo;log this receipt&rdquo;), record an invoice, or set a budget (&ldquo;my food budget is {example} a month&rdquo;) and they&rsquo;ll show up here.</p>
          <p><a href="/">Back to today&rsquo;s briefing</a></p>
        </Message>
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
  const budgeted = d.categories.filter((c) => c.limit);
  const unbudgeted = d.categories.filter((c) => !c.limit && c.spent > 0);
  const receivable = d.invoices.filter((i) => i.direction === 'receivable');
  const payable = d.invoices.filter((i) => i.direction === 'payable');

  return (
    <>
      <TopBar current="/expenses" counts={counts} vault={vault} />
      <main className={s.main} aria-busy={stale || undefined}>
        <section className={s.left} aria-label="Budget">
          <header className={s.head}>
            <h1>Expenses</h1>
            <nav className={s.switcher} aria-label="Month">
              <button type="button" onClick={() => go(shiftMonth(d.month, -1), d.current_month)} aria-label={`Previous month, ${monthLabel(shiftMonth(d.month, -1))}`}>‹</button>
              <label>
                <span className="visually-hidden">Month</span>
                <select value={d.month} onChange={(e) => go(e.target.value, d.current_month)}>
                  {d.months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
                </select>
              </label>
              <button type="button" disabled={isCurrent || d.month > d.current_month} onClick={() => go(shiftMonth(d.month, 1), d.current_month)} aria-label={`Next month, ${monthLabel(shiftMonth(d.month, 1))}`}>›</button>
            </nav>
          </header>

          <dl className={s.figures} data-stale={stale || undefined}>
            <div>
              <dt>{isCurrent ? `Spent in ${monthName(d.month)} so far` : `Spent in ${monthName(d.month)}`}</dt>
              <dd>{money(d.total, cur)}</dd>
              <dd className={s.figSub}>
                {others ? `plus ${others}` : d.previous.count === 0 ? `Nothing in ${monthName(d.previous.month)}`
                  : `${money(Math.abs(diff), cur)} ${diff >= 0 ? 'more' : 'less'} than ${monthName(d.previous.month)}`}
              </dd>
            </div>
            <div>
              <dt>Monthly budget</dt>
              <dd>{limit ? money(limit, cur) : '—'}</dd>
              <dd className={s.figSub} data-tone={limit && budgetSpent > limit ? 'alert' : undefined}>
                {limit ? (budgetSpent > limit ? `${money(budgetSpent - limit, cur)} over` : `${money(limit - budgetSpent, cur)} left`) : 'No limits set'}
              </dd>
            </div>
            <div>
              <dt>Waiting to be paid back</dt>
              <dd>{money(d.reimbursements.totals_by_currency[cur] ?? 0, cur)}</dd>
              <dd className={s.figSub}>
                {owedOther ? `plus ${owedOther}` : d.reimbursements.items.length === 0 ? 'Nothing pending'
                  : `${d.reimbursements.items.length} ${d.reimbursements.items.length === 1 ? 'expense' : 'expenses'}, any month`}
              </dd>
            </div>
          </dl>

          <div className={s.part}>
            <h2 className={s.h2}>Budget by category</h2>
            {budgeted.length === 0 ? (
              <p className={s.empty}>
                {d.budget ? 'Your budget note has no limits yet. ' : 'No budget yet. '}
                Tell Claude something like &ldquo;my food budget is {example} a month&rdquo; and each category&rsquo;s limit shows here.
              </p>
            ) : (
              <ul>{budgeted.map((c) => <Meter key={c.category} c={c} cur={cur} />)}</ul>
            )}
            {unbudgeted.length > 0 && (
              <>
                <h3 className={s.h3}>No limit set</h3>
                <ul>
                  {unbudgeted.map((c) => (
                    <li key={c.category} className={s.line}>
                      <span className={s.who}><b>{cap(c.category)}</b></span>
                      <span className={s.amt}>{money(c.spent, cur)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {others && <p className={s.note}>Category totals only count {cur}; spending in other currencies is listed in the ledger.</p>}
            {d.budget && <p className={s.open}><a href={obsidian(d.vault, d.budget.path)}>Open the budget in Obsidian</a></p>}
          </div>

          <div className={s.part}>
            <h2 className={s.h2}>Unpaid invoices</h2>
            {d.invoices.length === 0 ? <p className={s.empty}>No unpaid invoices. Bills you owe and invoices you&rsquo;ve sent show here until they&rsquo;re marked paid.</p> : (
              <>
                {receivable.length > 0 && <InvoiceList title="Owed to you" items={receivable} today={d.today} vault={d.vault} />}
                {payable.length > 0 && <InvoiceList title="You owe" items={payable} today={d.today} vault={d.vault} />}
              </>
            )}
          </div>

          <div className={s.part}>
            <h2 className={s.h2}>Reimbursements pending</h2>
            {d.reimbursements.items.length === 0 ? <p className={s.empty}>Nothing waiting to be paid back.</p> : (
              <ul>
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
            )}
          </div>
        </section>

        <section className={s.right} aria-label={`Ledger for ${monthLabel(d.month)}`} data-stale={stale || undefined}>
          <header className={s.ledgerHead}>
            <h2>{monthLabel(d.month)}</h2>
            <span className={s.total}>{d.expenses.length} {d.expenses.length === 1 ? 'expense' : 'expenses'}</span>
          </header>
          {d.bank_sync && <BankLine b={d.bank_sync} today={d.today} />}
          {d.unreadable.length > 0 && (
            <p className={s.alert}>{d.unreadable.length === 1 ? 'One expense has' : `${d.unreadable.length} expenses have`} an amount that isn&rsquo;t a number, so {d.unreadable.length === 1 ? 'it isn’t' : 'they aren’t'} counted. Fix the <code>amount</code> in Obsidian.</p>
          )}
          {d.expenses.length === 0 ? (
            <p className={s.empty}>
              Nothing logged in {monthName(d.month)}{isCurrent ? ' yet. Share a receipt with Claude and it lands here.' : '.'}
            </p>
          ) : days.map(([date, list]) => (
            <div key={date || 'undated'} className={s.day}>
              <h3 className={s.dayHead}>
                <span>{date ? (isCurrent && relativeDay(date, d.today).match(/^(today|yesterday)$/) ? cap(relativeDay(date, d.today)) : dayTitle(date)) : 'No date'}</span>
                {list.length > 1 && <span className={s.dayTotal}>{money(list.filter((e) => e.amount !== null && e.currency === cur).reduce((t, e) => t + e.amount!, 0), cur)}</span>}
              </h3>
              <ul>
                {list.map((e) => (
                  <li key={e.path} className={s.entry}>
                    <span className={s.who}>
                      <a href={obsidian(d.vault, e.path)}><b>{e.vendor}</b></a>
                      <span className={s.sub}>{[cap(e.category), e.payment, e.receipt ? 'Receipt attached' : null].filter(Boolean).join(' · ')}</span>
                    </span>
                    {e.pending && <span className={s.pill} title="The bank hasn't posted this charge yet; the amount can still change.">Pending</span>}
                    {e.reimbursable && <span className={s.pill} data-tone={e.reimbursed ? 'ok' : 'due'}>{e.reimbursed ? 'Paid back' : 'To reimburse'}</span>}
                    <span className={s.amt} data-missing={e.amount === null || undefined}>{e.amount === null ? 'No amount' : money(e.amount, e.currency)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      </main>
    </>
  );
}

// "Bank sync: Chase •••• 4417, Amex •••• 1002 · last synced today 08:05". Synced by `sec plaid sync`
// (and before briefings); the page itself never syncs.
function BankLine({ b, today }: { b: BankSync; today: string }) {
  const names = b.institutions.map((i) => {
    const masks = i.accounts.map((a) => a.mask).filter(Boolean);
    return masks.length ? `${i.name} •••• ${masks.join(', ')}` : i.name;
  }).join('; ');
  const when = b.last_sync
    ? `last synced ${b.last_sync.slice(0, 10) === today ? 'today' : shortDate(b.last_sync.slice(0, 10))} ${b.last_sync.slice(11, 16)}`.trim()
    : 'not synced yet: ask Claude to sync your bank';
  return <p className={s.note}>Bank sync: {names} · {when}</p>;
}

function Meter({ c, cur }: { c: Category; cur: string }) {
  const limit = c.limit!;
  const pct = limit > 0 ? c.spent / limit : 0;
  const tone = pct > 1 ? 'alert' : pct >= 0.8 ? 'due' : undefined;
  const status = pct > 1 ? `${money(c.spent - limit, cur)} over` : pct >= 0.8 ? `${Math.round(pct * 100)}% used` : `${money(limit - c.spent, cur)} left`;
  return (
    <li className={s.meter} data-tone={tone}>
      <div className={s.meterTop}>
        <b>{cap(c.category)}</b>
        <span className={s.meterNums}>{money(c.spent, cur)} <span>of {money(limit, cur)}</span></span>
      </div>
      <div className={s.track} role="img" aria-label={`${cap(c.category)}: ${money(c.spent, cur)} of ${money(limit, cur)}, ${status}`} title={`${money(c.spent, cur)} of ${money(limit, cur)}`}>
        <div className={s.fill} style={{ width: `${Math.min(pct, 1) * 100}%` }} />
      </div>
      <span className={s.meterStatus}>{status}</span>
    </li>
  );
}

function InvoiceList({ title, items, today, vault }: { title: string; items: Invoice[]; today: string; vault: string }) {
  return (
    <>
      <h3 className={s.h3}>{title}</h3>
      <ul>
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
