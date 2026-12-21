'use client';

import type { Category } from '@/lib/types';
import { money } from '@/lib/time';
import { donutCenter, percents, spendSlices } from '@/lib/spend';
import s from './SpendChart.module.css';

// #63: the month's spending split as a donut. Drawn in SVG with the theme's tokens (--tone-1 …
// --tone-6), so every palette and mode works. The legend carries the amounts and percentages.
// Budgets are drawn once, as the bars under it (#103: the rings that repeated them are gone).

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
  // The categories folded into "Other" have no row of their own, so one muted line under the
  // legend says what each spent (#103: unbudgeted ones have no other place on the page).
  const folded = slices.at(-1)?.folded ?? [];
  const foldedText = folded.map((c) => `${c.category} ${money(c.spent, cur)}`).join(', ');
  const summary = `${label}: ${money(total, cur)} across ${slices.length} ${slices.length === 1 ? 'category' : 'categories'}. ` +
    slices.map((x, i) => `${cap(x.category)} ${money(x.spent, cur)}, ${pct[i]}%`).join('; ') + '.' +
    (foldedText ? ` Other includes ${foldedText}.` : '');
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
        {foldedText && <p className={s.folded}>Other includes {foldedText}</p>}
      </figcaption>
    </figure>
  );
}
