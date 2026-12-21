// Expenses charts (#63): web/lib/spend.ts through Node's type stripping. Skipped on a Node
// without it (before 22.18); CI runs Node 24.
import test from 'node:test';
import assert from 'node:assert/strict';

const canTs = Boolean(process.features?.typescript);
const lib = canTs ? await import('../web/lib/spend.ts') : null;
const opts = { skip: canTs ? false : 'needs Node type stripping (22.18+)' };

test('spend: donut slices, largest first, zero spend left out', opts, () => {
  const { total, slices } = lib.spendSlices([
    { category: 'food', spent: 120 }, { category: 'rent', spent: 900 }, { category: 'fun', spent: 0 }, { category: 'transport', spent: 30.5 },
  ]);
  assert.equal(total, 1050.5);
  assert.deepEqual(slices.map((x) => x.category), ['rent', 'food', 'transport']);
  assert.deepEqual(slices.map((x) => x.tone), [0, 1, 2]);
  assert.ok(Math.abs(slices.reduce((t, x) => t + x.share, 0) - 1) < 1e-9);
});

test('spend: past six categories the smallest fold into Other', opts, () => {
  const cats = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((c, i) => ({ category: c, spent: 100 - i * 10 }));
  const { total, slices } = lib.spendSlices(cats);
  assert.equal(slices.length, 6);
  assert.deepEqual(slices.map((x) => x.category), ['a', 'b', 'c', 'd', 'e', 'other']);
  assert.equal(slices[5].tone, null);
  assert.equal(slices[5].spent, 50 + 40 + 30);
  assert.deepEqual(slices[5].folded, [{ category: 'f', spent: 50 }, { category: 'g', spent: 40 }, { category: 'h', spent: 30 }], 'Other says what it holds');
  assert.equal(slices[0].folded, undefined);
  assert.equal(total, 100 + 90 + 80 + 70 + 60 + 50 + 40 + 30);
  assert.deepEqual(lib.spendSlices([]), { total: 0, slices: [] });
});

test('spend: a real "other" category goes into the Other slice, never beside it', opts, () => {
  // Seven categories with "other" among the top five: one Other slice, last, muted, unique keys.
  const cats = [['rent', 900], ['other', 400], ['food', 300], ['fun', 120], ['transport', 80], ['gifts', 40], ['school', 20]].map(([category, spent]) => ({ category, spent }));
  const { slices } = lib.spendSlices(cats);
  assert.deepEqual(slices.map((x) => [x.category, x.tone]), [['rent', 0], ['food', 1], ['fun', 2], ['transport', 3], ['gifts', 4], ['other', null]]);
  assert.equal(slices.at(-1).spent, 400 + 20);
  assert.deepEqual(slices.at(-1).folded, [{ category: 'school', spent: 20 }], 'a real other is not listed as folded');
  assert.equal(slices.at(-1).key, lib.OTHER_KEY);
  assert.equal(new Set(slices.map((x) => x.key)).size, slices.length, 'unique keys');
  assert.equal(slices.filter((x) => x.category === 'other').length, 1);
  // Few categories: a real "other" is still the muted last slice, nothing else folded.
  const few = lib.spendSlices([{ category: 'Other', spent: 500 }, { category: 'food', spent: 100 }]).slices;
  assert.deepEqual(few.map((x) => [x.key, x.tone, x.spent]), [['food', 0, 100], [lib.OTHER_KEY, null, 500]]);
  assert.equal(few.at(-1).folded, undefined, 'nothing folded, nothing to list');
});

test('spend: budget rings only for categories with a limit, levels match the meters', opts, () => {
  const use = lib.budgetUse([
    { category: 'food', spent: 50, limit: 100 }, { category: 'fun', spent: 85, limit: 100 },
    { category: 'travel', spent: 130, limit: 100 }, { category: 'rent', spent: 900, limit: null }, { category: 'zero', spent: 5, limit: 0 },
  ]);
  assert.deepEqual(use.map((u) => [u.category, u.level]), [['food', 'ok'], ['fun', 'near'], ['travel', 'over']]);
  assert.equal(use[2].ratio, 1.3);
});

test('spend: legend percentages add up to 100', opts, () => {
  assert.deepEqual(lib.percents([1 / 3, 1 / 3, 1 / 3]), [34, 33, 33]);
  const p = lib.percents([0.505, 0.2525, 0.2425]);
  assert.equal(p.reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(lib.percents([]), []);
});

test('spend: the donut total fits inside the ring', opts, () => {
  const usd = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
  assert.deepEqual(lib.donutCenter(42.5, usd), { text: '$42.50', size: 17, fit: null });
  assert.deepEqual(lib.donutCenter(300, usd), { text: '$300', size: 17, fit: null });
  assert.deepEqual(lib.donutCenter(1050.5, usd), { text: '$1,051', size: 17, fit: null }, 'cents dropped from 1,000 up');
  assert.deepEqual(lib.donutCenter(12345.67, usd), { text: '$12,346', size: 17, fit: null });
  assert.deepEqual(lib.donutCenter(123456.7, usd), { text: '$123,457', size: 15, fit: null });
  assert.equal(lib.donutCenter(1234567, usd).size, 13);
  const chf = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'CHF' }).format(n);
  assert.match(lib.donutCenter(98765.4, chf).text, /^CHF\s98,765$/);
  const c = lib.donutCenter(1234567.8, chf);
  assert.equal(c.fit, lib.DONUT_TEXT_MAX, 'a long currency code is squeezed to fit');
  for (const n of [9.99, 999.99, 1000, 54321.09, 7654321]) {
    const { text, size, fit } = lib.donutCenter(n, usd);
    assert.ok(fit !== null || [...text].length * 0.58 * size <= lib.DONUT_TEXT_MAX, `${n}: ${text}`);
  }
});
