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
  assert.equal(total, 100 + 90 + 80 + 70 + 60 + 50 + 40 + 30);
  assert.deepEqual(lib.spendSlices([]), { total: 0, slices: [] });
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
