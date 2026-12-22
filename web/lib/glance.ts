// Today's one quiet line about the other tabs (#103): the ledger, the next exam and the people
// to reach, each a link to its own tab, and only when there is something there. It replaces the
// Ledger, Study and People panels, which repeated those tabs. Pure (formatters are passed in), so
// tests load it straight from Node.

import type { HomeData } from './types';
import type { StudyData } from './study';

// `bar` (#122): the month's budget as a meter, `used` = spent ÷ limit (over 1 when over).
export interface GlanceItem { key: 'ledger' | 'study' | 'people'; href: string; text: string; alert?: boolean; bar?: { used: number; label: string; amount: string } }
export interface GlanceFormat { money: (n: number, currency: string) => string }

type Home = Pick<HomeData, 'spend' | 'people' | 'invoices'>;
type Study = Extract<StudyData, { enabled: true }> | null;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// "food", "food and travel", "food, travel and fun", "food, travel and 2 more".
const names = (cs: { category: string }[]) => {
  const n = cs.map((c) => c.category);
  if (n.length <= 1) return n.join('');
  if (n.length <= 3) return `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`;
  return `${n.slice(0, 2).join(', ')} and ${n.length - 2} more`;
};

export function glance(data: Home, study: Study, fmt: GlanceFormat): GlanceItem[] {
  const out: GlanceItem[] = [];
  const cur = data.spend.currency || 'USD';
  const whole = (n: number) => fmt.money(Math.round(n), cur).replace(/[.,]00(?=\D*$)/, '');
  const budgeted = data.spend.categories.filter((c) => c.limit);
  const limit = budgeted.reduce((t, c) => t + (c.limit ?? 0), 0);
  const spent = budgeted.reduce((t, c) => t + c.spent, 0);
  // Over (past the limit) and near (80% up to the limit) are told apart: one category over its
  // limit is an alert even when the total budget still has room.
  const over = budgeted.filter((c) => c.spent > (c.limit ?? 0));
  const near = budgeted.filter((c) => c.spent <= (c.limit ?? 0) && c.spent >= 0.8 * (c.limit ?? 0));
  const totalOver = limit > 0 && spent > limit;
  const overdue = data.invoices.filter((i) => i.overdue).length;
  const total = data.spend.totals_by_currency[cur] ?? 0;
  // With the total over, ", over" already says it; the category clauses add to a total under.
  const worst = [...over].sort((a, b) => (b.spent - (b.limit ?? 0)) - (a.spent - (a.limit ?? 0)));
  const ledger = [
    // With a budget the meter says it (#122); the words are only for what needs saying.
    // Named, not counted (#148): "shopping and travel over budget", the most over first.
    limit > 0 ? (totalOver ? (over.length ? `over budget, mostly ${names(worst)}` : 'over budget') : '') : data.spend.count > 0 ? `${whole(total)} spent this month` : '',
    over.length && !totalOver ? `${names(worst)} over budget` : '',
    near.length && !totalOver ? `${names(near)} near the limit` : '',
    overdue ? `${plural(overdue, 'invoice')} overdue` : '',
  ].filter(Boolean);
  if (ledger.length || limit > 0) {
    out.push({
      key: 'ledger', href: '/expenses', text: ledger.join(', '), alert: totalOver || over.length > 0 || overdue > 0 || undefined,
      ...(limit > 0 ? { bar: { used: spent / limit, amount: `${whole(spent)} of ${whole(limit)}`, label: `${whole(spent)} of this month's ${whole(limit)} budget used, ${Math.round((spent / limit) * 100)}%` } } : {}),
    });
  }

  const exam = study?.exams[0];
  if (exam) {
    const days = Math.round(exam.days);
    out.push({ key: 'study', href: '/study', text: days <= 0 ? `${exam.title} today` : `${plural(days, 'day')} to ${exam.title}`, alert: days <= 1 || undefined });
  }

  const today = data.people.birthdays.filter((b) => b.in_days === 0);
  const people = data.people.birthdays.length + data.people.reconnect.length;
  if (today.length) {
    const more = people - 1;
    out.push({ key: 'people', href: '/contacts', text: `${today[0].name}’s birthday today${more ? `, ${more} more to reach this week` : ''}` });
  } else if (people) {
    out.push({ key: 'people', href: '/contacts', text: `${plural(people, 'person', 'people')} to reach this week` });
  }
  return out;
}
