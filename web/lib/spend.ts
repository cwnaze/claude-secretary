// Shapes for the Expenses page's charts (#63). Pure, no imports, so tests load it straight from Node.

// key: unique per slice (the folded slice is OTHER_KEY); tone null: the muted "Other" slice.
// folded: on the Other slice only, the named categories it holds, largest first (a real "other"
// category is left out, it is just itself), so the legend can still say what each one spent.
export interface Slice { key: string; category: string; spent: number; share: number; tone: number | null; folded?: { category: string; spent: number }[] }
export const OTHER_KEY = '__other__';
export interface Use { category: string; spent: number; limit: number; ratio: number; level: 'ok' | 'near' | 'over' }

// The month's spend by category as donut slices, largest first. Up to `max` slices; past that the
// smallest are folded into one "Other" slice (tone null, always last) so each hue stays readable.
// A real "other" category (one of the standard expense categories) always goes into that slice,
// so the legend never shows two "Other" rows.
export function spendSlices(categories: ReadonlyArray<{ category: string; spent: number }>, max = 6): { total: number; slices: Slice[] } {
  const rows = categories.filter((c) => Number.isFinite(c.spent) && c.spent > 0).slice().sort((a, b) => b.spent - a.spent || a.category.localeCompare(b.category));
  const total = round2(rows.reduce((t, c) => t + c.spent, 0));
  if (!total) return { total: 0, slices: [] };
  const isOther = (c: { category: string }) => c.category.trim().toLowerCase() === 'other';
  const named = rows.filter((c) => !isOther(c));
  const own = rows.filter(isOther);
  const slots = own.length || named.length > max ? max - 1 : max;
  const keep = named.slice(0, slots);
  const rest = [...named.slice(keep.length), ...own];
  const slices: Slice[] = keep.map((c, i) => ({ key: c.category, category: c.category, spent: round2(c.spent), share: c.spent / total, tone: i }));
  if (rest.length) {
    const spent = round2(rest.reduce((t, c) => t + c.spent, 0));
    const folded = rest.filter((c) => !isOther(c)).map((c) => ({ category: c.category, spent: round2(c.spent) }));
    slices.push({ key: OTHER_KEY, category: 'other', spent, share: spent / total, tone: null, ...(folded.length ? { folded } : {}) });
  }
  return { total, slices };
}

// Spent against limit for each budgeted category: the Expenses page's budget bars. 'near' from 80%.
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

// The donut's center figure, fitted to the hole (about 88 units across inside the ring at r=52, so
// keep it under 80). Cents are dropped from 1,000 up, the font steps down with the length (Archivo
// 900 runs about 0.58 em per character), and anything still too wide (a long currency code) is
// squeezed with textLength. `fmt` formats an amount (money() with the page's currency).
export const DONUT_TEXT_MAX = 80;
export function donutCenter(total: number, fmt: (n: number) => string): { text: string; size: number; fit: number | null } {
  const text = fmt(total >= 1000 ? Math.round(total) : total).replace(/[.,]00(?=\D*$)/, '');
  const n = [...text].length;
  const size = n <= 7 ? 17 : n <= 8 ? 15 : 13;
  return { text, size, fit: n * 0.58 * size > DONUT_TEXT_MAX ? DONUT_TEXT_MAX : null };
}
