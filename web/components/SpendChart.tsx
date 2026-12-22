'use client';

import type { Category } from '@/lib/types';
import { money } from '@/lib/time';
import { type Use, donutCenter, percents, spendSlices } from '@/lib/spend';
import s from './SpendChart.module.css';

// #63: the month's spending split as a donut. Drawn in SVG with the theme's tokens (--tone-1 …
// --tone-6), so every palette and mode works. The legend carries the amounts and percentages.
// Budgets live in the same chart (#123): a thin outer arc over each budgeted slice fills as its
// budget is used (accent near, alert over), and the legend row says "of $300 · $40 left".
// Budgeted categories without a slice of their own (nothing spent yet, or folded into Other) get a
// legend row with their real spend and budget state.

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const toneVar = (t: number | null) => (t === null ? 'var(--muted)' : `var(--tone-${t + 1})`);

const status = (u: Use, cur: string) => (u.level === 'over' ? `${money(u.spent - u.limit, cur)} over` : `${money(u.limit - u.spent, cur)} left`);

export function SpendDonut({ categories, cur, label, budgets = [] }: { categories: Category[]; cur: string; label: string; budgets?: Use[] }) {
  const { total, slices } = spendSlices(categories);
  const budgetOf = new Map(budgets.map((u) => [u.category, u]));
  const unspent = budgets.filter((u) => !slices.some((x) => x.category === u.category));
  if (!slices.length && !unspent.length) return null;
  const R2 = 66; const C2 = 2 * Math.PI * R2;
  const pct = percents(slices.map((x) => x.share));
  const center = donutCenter(total, (n) => money(n, cur));
  const R = 52; const C = 2 * Math.PI * R; const gap = slices.length > 1 ? 2 : 0;
  let at = 0;
  const arcs = slices.map((x) => {
    const len = Math.max(0.5, x.share * C - gap);
    // The budget arc spans the same angle on the outer ring.
    const start = (at / C) * C2; const span = Math.max(0.5, x.share * C2 - gap * (C2 / C));
    const u = budgetOf.get(x.category);
    const arc = { x, dash: `${len} ${C - len}`, offset: -at, u,
      outer: u ? { track: `${span} ${C2 - span}`, fill: `${Math.max(0.5, span * Math.min(u.ratio, 1))} ${C2}`, offset: -start } : null };
    at += x.share * C;
    return arc;
  });
  // The categories folded into "Other" have no row of their own, so one muted line under the
  // legend says what each spent (#103: unbudgeted ones have no other place on the page).
  const folded = slices.at(-1)?.folded ?? [];
  const foldedText = folded.map((c) => `${c.category} ${money(c.spent, cur)}`).join(', ');
  const summary = `${label}: ${money(total, cur)} across ${slices.length} ${slices.length === 1 ? 'category' : 'categories'}. ` +
    slices.map((x, i) => { const u = budgetOf.get(x.category); return `${cap(x.category)} ${money(x.spent, cur)}, ${pct[i]}%${u ? ` of a ${money(u.limit, cur)} budget, ${status(u, cur)}` : ''}`; }).join('; ') + '.' +
    (foldedText ? ` Other includes ${foldedText}.` : '') +
    (unspent.length ? ` ${unspent.map((u) => `${cap(u.category)}: ${money(u.spent, cur)} of a ${money(u.limit, cur)} budget, ${u.spent > 0 ? status(u, cur) : 'nothing spent yet'}`).join('; ')}.` : '');
  return (
    <figure className={s.split}>
      <svg className={s.donut} viewBox="0 0 140 140" role="img" aria-label={summary}>
        <circle cx="70" cy="70" r={R} className={s.track} />
        <g transform="rotate(-90 70 70)">
          {arcs.map(({ x, dash, offset }) => (
            <circle key={x.key} cx="70" cy="70" r={R} className={s.arc} style={{ stroke: toneVar(x.tone) }} strokeDasharray={dash} strokeDashoffset={offset} />
          ))}
          {arcs.map(({ x, u, outer }) => outer && u && (
            <g key={`b-${x.key}`}>
              <circle cx="70" cy="70" r={R2} className={s.budgetTrack} strokeDasharray={outer.track} strokeDashoffset={outer.offset} />
              <circle cx="70" cy="70" r={R2} className={s.budgetFill} data-level={u.level} style={u.level === 'ok' ? { stroke: toneVar(x.tone) } : undefined} strokeDasharray={outer.fill} strokeDashoffset={outer.offset} />
            </g>
          ))}
        </g>
        <text x="70" y="68" className={s.centerFig} style={{ fontSize: `${center.size}px` }}
          {...(center.fit ? { textLength: center.fit, lengthAdjust: 'spacingAndGlyphs' } : {})}>{center.text}</text>
        <text x="70" y="86" className={s.centerSub}>SPENT</text>
      </svg>
      <figcaption>
        <ul className={s.legend}>
          {slices.map((x, i) => {
            const u = budgetOf.get(x.category);
            return (
              <li key={x.key}>
                <span className={s.swatch} style={{ background: toneVar(x.tone) }} aria-hidden="true" />
                <b>{cap(x.category)}</b>
                <span className={s.amt}>{money(x.spent, cur)}</span>
                <span className={s.pct}>{pct[i]}%</span>
                {u && <span className={s.bud} data-level={u.level}>of {money(u.limit, cur)} · {status(u, cur)}</span>}
              </li>
            );
          })}
          {unspent.map((u) => (
            <li key={`u-${u.category}`} data-unspent={u.spent > 0 ? undefined : true}>
              <span className={s.swatch} aria-hidden="true" />
              <b>{cap(u.category)}</b>
              <span className={s.amt}>{money(u.spent, cur)}</span>
              <span className={s.pct} />
              <span className={s.bud} data-level={u.spent > 0 ? u.level : undefined}>of {money(u.limit, cur)} · {u.spent > 0 ? `${status(u, cur)} (in Other)` : 'nothing spent yet'}</span>
            </li>
          ))}
        </ul>
        {foldedText && <p className={s.folded}>Other includes {foldedText}</p>}
      </figcaption>
    </figure>
  );
}
