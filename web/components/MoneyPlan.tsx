'use client';

// The income-based budget (#146) and debts (#147) on the Expenses page. The plan reads as the
// arithmetic an advisor would show: income, what goes to savings goals and loans, a cushion, and
// what is left to spend, split across categories. "Use this budget" writes it to the budget note.

import { useState } from 'react';
import { useAction, Outcome, RunButton } from './Action';
import { money, shortDate } from '@/lib/time';
import type { BudgetPlan, Debt, ExpensesData } from '@/lib/types';
import s from './Expenses.module.css';

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function IncomeLine({ d, cur }: { d: ExpensesData; cur: string }) {
  const inc = d.income;
  if (!inc) return null;
  if (inc.state === 'learning') {
    return <li>{inc.seen > 0 ? `Learning your income: ${money(inc.seen, cur)} in so far, over ${inc.days} ${inc.days === 1 ? 'day' : 'days'}.` : 'No pay seen from your bank yet; income shows here once it arrives.'}</li>;
  }
  const from = inc.sources.map((x) => x.source).slice(0, 2).join(' and ');
  return <li>Income about {money(inc.monthly ?? 0, cur)} a month{from ? `, from ${from}` : ''}{inc.state === 'estimate' ? ` (an early estimate: ${inc.days} days of history)` : ''}.</li>;
}

export function BudgetPlanPanel({ plan, cur, onApplied }: { plan: BudgetPlan; cur: string; onApplied: () => void }) {
  const apply = useAction('budget/apply', onApplied);
  if (plan.state === 'learning') {
    return (
      <div className={s.part}>
        <h2 className={s.h2}>Budget plan</h2>
        <p className={s.note}>
          {plan.current > 0 ? `Your budget stays at ${money(plan.current, cur)} a month while your income is learned.` : 'Set a starting budget (tell Claude “my food budget is $300 a month”).'}
          {' '}After four weeks of pay from your bank, the budget is planned from it: income, minus your savings goals and loan payments, minus a cushion.
        </p>
      </div>
    );
  }
  const income = plan.spending !== null ? (plan.spending + plan.savings + plan.debt_payments + (plan.cushion ?? 0)) : 0;
  const steps: { label: string; amount: number; sign: '' | '−' | '='; note?: string }[] = [
    { label: 'Income', amount: income, sign: '' },
    ...(plan.savings > 0 ? [{ label: 'Savings goals', amount: plan.savings, sign: '−' as const }] : []),
    ...(plan.debt_payments > 0 ? [{ label: 'Loan payments', amount: plan.debt_payments, sign: '−' as const }] : []),
    { label: 'Cushion', amount: plan.cushion ?? 0, sign: '−', note: '10% for the unexpected' },
    { label: 'To spend', amount: plan.spending ?? 0, sign: '=' },
  ];
  const changed = (plan.change ?? 0) !== 0 && plan.categories.length > 0;
  return (
    <div className={s.part}>
      <h2 className={s.h2}>Budget plan <small>{plan.state === 'estimate' ? 'early estimate' : 'from your income'}</small></h2>
      <dl className={s.planSteps}>
        {steps.map((x) => (
          <div key={x.label} data-total={x.sign === '=' || undefined}>
            <dt>{x.sign && <span className={s.planSign} aria-hidden="true">{x.sign}</span>}{x.label}{x.note && <small>{x.note}</small>}</dt>
            <dd>{money(x.amount, cur)}</dd>
          </div>
        ))}
      </dl>
      {plan.short && <p className={s.alert}>Your savings goals and loan payments take more than your income leaves: lower a goal or stretch its date.</p>}
      {plan.categories.length > 0 && (
        <table className={s.planTable}>
          <thead><tr><th scope="col">Category</th><th scope="col" className={s.num}>Now</th><th scope="col" className={s.num}>Planned</th></tr></thead>
          <tbody>
            {plan.categories.map((c) => (
              <tr key={c.category}>
                <th scope="row">{cap(c.category)}</th>
                <td className={s.num}>{c.current === null ? '—' : money(c.current, cur)}</td>
                <td className={s.num} data-up={c.current !== null && c.suggested > c.current ? true : undefined} data-down={c.current !== null && c.suggested < c.current ? true : undefined}>{money(c.suggested, cur)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {changed && plan.key && (
        <div className={s.planAct}>
          <RunButton small busy={apply.busy} onClick={() => void apply.run({ key: plan.key })}>Use this budget</RunButton>
          <span className={s.note}>{(plan.change ?? 0) > 0 ? `${money(plan.change ?? 0, cur)} more` : `${money(Math.abs(plan.change ?? 0), cur)} less`} a month than now; written to your budget note.</span>
        </div>
      )}
      {apply.result && <Outcome tone={apply.result.ok ? 'ok' : 'alert'}>{apply.result.ok ? 'Budget updated.' : apply.result.message}</Outcome>}
    </div>
  );
}

function dueText(x: Debt): { text: string; tone?: 'alert' | 'due' } | null {
  if (x.overdue) return { text: 'Overdue', tone: 'alert' };
  if (!x.due || x.days === null) return null;
  if (x.days < 0) return { text: `Was due ${shortDate(x.due)}`, tone: 'alert' };
  if (x.days === 0) return { text: 'Due today', tone: 'alert' };
  return { text: x.days <= 7 ? `Due in ${x.days} ${x.days === 1 ? 'day' : 'days'}` : `Due ${shortDate(x.due)}`, tone: x.days <= 7 ? 'due' : undefined };
}

export function DebtsPanel({ debts, statements, cur }: { debts: Debt[]; statements: boolean; cur: string }) {
  if (!debts.length) return null;
  const owed = debts.reduce((t, x) => t + Math.max(0, x.balance ?? 0), 0);
  return (
    <div className={s.part}>
      <h2 className={s.h2}>Debts <small>{money(owed, cur)} owed</small></h2>
      <ul data-rows>
        {debts.map((x, i) => {
          const due = dueText(x);
          const used = x.limit && x.balance !== null ? Math.max(0, Math.min(1, x.balance / x.limit)) : null;
          return (
            <li key={`${x.name}-${x.mask}-${i}`} className={s.debt}>
              <div className={s.debtTop}>
                <b>{x.name}{x.mask ? ` •••• ${x.mask}` : ''}</b>
                <span className={s.amt}>{x.balance === null ? '—' : money(x.balance, x.currency || cur)}</span>
              </div>
              {used !== null && (
                <div className={s.debtBar} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used * 100)}
                  aria-label={`${x.name}: ${money(x.balance ?? 0, cur)} of a ${money(x.limit ?? 0, cur)} limit`} data-tone={used >= 0.3 ? (used >= 0.7 ? 'alert' : 'due') : undefined}>
                  <i style={{ transform: `scaleX(${Math.max(0.01, used)})` }} />
                </div>
              )}
              <span className={s.sub}>
                {[x.limit ? `${Math.round((used ?? 0) * 100)}% of ${money(x.limit, cur)}` : x.loan_kind ? cap(x.loan_kind) : null,
                  x.statement_balance !== null ? `statement ${money(x.statement_balance, cur)}` : null,
                  x.minimum !== null ? `minimum ${money(x.minimum, cur)}` : null,
                  x.apr !== null ? `${x.apr}% APR` : null].filter(Boolean).join(' · ')}
              </span>
              {due && <span className={s.pill} data-tone={due.tone}>{due.text}</span>}
            </li>
          );
        })}
      </ul>
      {!statements && <p className={s.note}>Statement balances and due dates come from Plaid Liabilities: turn on <a href="/settings#bank">Read card statements</a> in Settings (Plaid may charge for it).</p>}
    </div>
  );
}

// #148: "Food is $30 over. Cover it from Entertainment ($20) and Shopping ($10)." This month only.
export function ReallocateOffer({ r, categories, cur, onDone }: { r: NonNullable<ExpensesData['reallocation']>; categories: ExpensesData['categories']; cur: string; onDone: () => void }) {
  const act = useAction('budget/reallocate', onDone);
  const one = useAction('budget/reallocate', onDone);
  const [accepting, setAccepting] = useState<string | null>(null);
  const moved = categories.filter((c) => c.moved);
  if (!r.key && !moved.length) return null;
  const byTo = new Map<string, { from: string; amount: number; key: string }[]>();
  r.moves.forEach((m, i) => byTo.set(m.to, [...(byTo.get(m.to) ?? []), { from: m.from, amount: m.amount, key: r.move_keys?.[i] ?? '' }]));
  const busy = act.busy || one.busy;
  const over = (c: string) => categories.find((x) => x.category === c);
  return (
    <div className={s.realloc}>
      {r.key && (
        <>
          {[...byTo.entries()].map(([to, from]) => {
            const o = over(to);
            const need = o && o.limit ? o.spent - o.limit : from.reduce((t, x) => t + x.amount, 0);
            return (
              <div key={to} className={s.reallocGroup}>
                <p>
                  <b>{cap(to)}</b> is {money(need, cur)} over. Cover it with:
                </p>
                {/* Each move on its own (#153): accept one, leave the rest. */}
                <ul className={s.moves}>
                  {from.map((x) => (
                    <li key={x.from}>
                      <span><span className={s.moveAmt}>{money(x.amount, cur)}</span> from {cap(x.from)} to {cap(to)}</span>
                      <button type="button" className="btn" data-small disabled={busy || !x.key} aria-busy={(one.busy && accepting === x.key) || undefined}
                        onClick={() => { setAccepting(x.key); void one.run({ move_key: x.key }); }}>
                        Accept
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          {r.uncovered > 0 && <p className={s.sub}>{money(r.uncovered, cur)} can&rsquo;t be covered: no other category has room left (rent, utilities, insurance, health and groceries are never used).</p>}
          <div className={s.planAct}>
            <RunButton small busy={act.busy} onClick={() => void act.run({ key: r.key })}>{r.moves.length > 1 ? 'Move all of it' : 'Move the money'}</RunButton>
            <span className={s.note}>For this month only; your regular limits stay.</span>
          </div>
          {[act.result, one.result].map((res, i) => res && !res.ok && <Outcome key={i} tone="alert">{res.message}</Outcome>)}
        </>
      )}
      {!r.key && moved.length > 0 && (
        <p className={s.sub}>Moved this month: {moved.map((c) => `${cap(c.category)} ${(c.moved ?? 0) > 0 ? '+' : '−'}${money(Math.abs(c.moved ?? 0), cur)}`).join(', ')}.</p>
      )}
    </div>
  );
}
