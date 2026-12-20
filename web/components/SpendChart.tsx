'use client';

import type { Category } from '@/lib/types';
import { money } from '@/lib/time';
import { budgetUse, donutCenter, percents, spendSlices } from '@/lib/spend';
import s from './SpendChart.module.css';

// #63: the month's spending split as a donut, and each budget as a small ring. Drawn in SVG with the
// theme's tokens (--tone-1 … --tone-6, --headline, --accent, --alert), so every palette and mode
// works. The legend carries the amounts and percentages; the meters and lists below stay the
// text version of the same figures.

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const toneVar = (t: number | null) => (t === null ? 'var(--muted)' : `var(--tone-${t + 1})`);

export function SpendDonut({ categories, cur, label }: { categories: Category[]; cur: string; label: string }) {
  const { total, slices } = spendSlices(categories);
  if (!slices.length) return null;
  const pct = percents(slices.map((x) => x.share));
  const center = donutCenter(total, (n) => money(n, cur));
  const R = 52; const C = 2 * Math.PI * R; const gap = slices.length > 1 ? 2 : 0;
  let at = 0;
  const arcs = slices.map((x) => {
    const len = Math.max(0.5, x.share * C - gap);
    const arc = { x, dash: `${len} ${C - len}`, offset: -at };
    at += x.share * C;
    return arc;
  });
  const summary = `${label}: ${money(total, cur)} across ${slices.length} ${slices.length === 1 ? 'category' : 'categories'}. ` +
    slices.map((x, i) => `${cap(x.category)} ${money(x.spent, cur)}, ${pct[i]}%`).join('; ') + '.';
  return (
    <figure className={s.split}>
      <svg className={s.donut} viewBox="0 0 140 140" role="img" aria-label={summary}>
        <circle cx="70" cy="70" r={R} className={s.track} />
        <g transform="rotate(-90 70 70)">
          {arcs.map(({ x, dash, offset }) => (
            <circle key={x.key} cx="70" cy="70" r={R} className={s.arc} style={{ stroke: toneVar(x.tone) }} strokeDasharray={dash} strokeDashoffset={offset} />
          ))}
        </g>
        <text x="70" y="68" className={s.centerFig} style={{ fontSize: `${center.size}px` }}
          {...(center.fit ? { textLength: center.fit, lengthAdjust: 'spacingAndGlyphs' } : {})}>{center.text}</text>
        <text x="70" y="86" className={s.centerSub}>SPENT</text>
      </svg>
      <figcaption>
        <ul className={s.legend}>
          {slices.map((x, i) => (
            <li key={x.key}>
              <span className={s.swatch} style={{ background: toneVar(x.tone) }} aria-hidden="true" />
              <b>{cap(x.category)}</b>
              <span className={s.amt}>{money(x.spent, cur)}</span>
              <span className={s.pct}>{pct[i]}%</span>
            </li>
          ))}
        </ul>
      </figcaption>
    </figure>
  );
}

export function BudgetRings({ categories, cur }: { categories: Category[]; cur: string }) {
  const use = budgetUse(categories);
  if (!use.length) return null;
  const R = 17; const C = 2 * Math.PI * R;
  return (
    <ul className={s.rings} aria-label="Budget used by category">
      {use.map((u) => {
        const filled = Math.max(0, Math.min(u.ratio, 1)) * C;
        const words = u.level === 'over' ? `${money(u.spent - u.limit, cur)} over` : `${Math.round(u.ratio * 100)}% used`;
        return (
          <li key={u.category} data-level={u.level}>
            <svg viewBox="0 0 44 44" className={s.ring} role="img" aria-label={`${cap(u.category)}: ${money(u.spent, cur)} of ${money(u.limit, cur)}, ${words}`}>
              <circle cx="22" cy="22" r={R} className={s.ringTrack} />
              {filled > 0 && (
                <circle cx="22" cy="22" r={R} className={s.ringFill} strokeDasharray={`${filled} ${C - filled}`} transform="rotate(-90 22 22)" />
              )}
              <text x="22" y="22" className={s.ringPct}>{u.ratio > 9.99 ? '999+' : Math.round(u.ratio * 100)}</text>
            </svg>
            <span className={s.ringName}>{cap(u.category)}</span>
            <span className={s.ringWords}>{words}</span>
          </li>
        );
      })}
    </ul>
  );
}
