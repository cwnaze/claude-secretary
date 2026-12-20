// Shapes for the Expenses page's charts (#63). Pure, no imports, so tests load it straight from Node.

export interface Slice { category: string; spent: number; share: number; tone: number | null } // tone null: "Other"
export interface Use { category: string; spent: number; limit: number; ratio: number; level: 'ok' | 'near' | 'over' }

// The month's spend by category as donut slices, largest first. Up to `max` slices; past that the
// smallest are folded into one "Other" slice (tone null) so each hue stays readable.
export function spendSlices(categories: ReadonlyArray<{ category: string; spent: number }>, max = 6): { total: number; slices: Slice[] } {
  const rows = categories.filter((c) => Number.isFinite(c.spent) && c.spent > 0).slice().sort((a, b) => b.spent - a.spent || a.category.localeCompare(b.category));
  const total = round2(rows.reduce((t, c) => t + c.spent, 0));
  if (!total) return { total: 0, slices: [] };
  const keep = rows.length > max ? rows.slice(0, max - 1) : rows;
  const rest = rows.slice(keep.length);
  const slices: Slice[] = keep.map((c, i) => ({ category: c.category, spent: round2(c.spent), share: c.spent / total, tone: i }));
  if (rest.length) {
    const spent = round2(rest.reduce((t, c) => t + c.spent, 0));
    slices.push({ category: 'other', spent, share: spent / total, tone: null });
  }
  return { total, slices };
}

// Spent against limit for each budgeted category. 'near' from 80%, as on the meters.
export function budgetUse(categories: ReadonlyArray<{ category: string; spent: number; limit: number | null }>): Use[] {
  return categories
    .filter((c) => c.limit && c.limit > 0)
    .map((c) => {
      const ratio = c.spent / c.limit!;
      return { category: c.category, spent: c.spent, limit: c.limit!, ratio, level: ratio > 1 ? 'over' : ratio >= 0.8 ? 'near' : 'ok' } as Use;
    });
}

// Whole-number percentages that add up to 100 (largest remainder), for the legend.
export function percents(shares: readonly number[]): number[] {
  const raw = shares.map((s) => s * 100);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  if (!shares.length || left < 0) return out;
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k][1]]++;
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
