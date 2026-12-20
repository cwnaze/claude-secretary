// Day dial hues and meal/break detection (#69): web/lib/tone.ts, loaded through Node's type
// stripping. Skipped on a Node without it (before 22.18); CI runs Node 24.
import test from 'node:test';
import assert from 'node:assert/strict';

const canTs = Boolean(process.features?.typescript);
const tone = canTs ? await import('../web/lib/tone.ts') : null;
const opts = { skip: canTs ? false : 'needs Node type stripping (22.18+)' };

test('tone: the same title always gets the same hue', opts, () => {
  const { assignTones, toneKey, TONES } = tone;
  const day1 = assignTones([{ key: toneKey({ summary: 'Nori: ROS security analysis' }), start: 600, end: 720 }]);
  const day2 = assignTones([{ key: toneKey({ summary: '  nori: ROS   security analysis ' }), start: 900, end: 960 }]);
  assert.equal(day1[0], day2[0]);
  assert.ok(day1[0] >= 0 && day1[0] < TONES);
  // Repeats on one day share the hue too.
  const k = toneKey({ summary: 'Deep work' });
  const t = assignTones([{ key: k, start: 540, end: 600 }, { key: k, start: 840, end: 900 }]);
  assert.equal(t[0], t[1]);
});

test('tone: back-to-back blocks never share a hue', opts, () => {
  const { assignTones, toneKey } = tone;
  // Many pairs of titles, so some of them collide in the hash and have to move.
  for (let i = 0; i < 200; i++) {
    const a = toneKey({ summary: `Task ${i}` }); const b = toneKey({ summary: `Other ${i * 7}` }); const c = toneKey({ summary: `Third ${i * 13}` });
    const [x, y, z] = assignTones([{ key: a, start: 540, end: 660 }, { key: b, start: 675, end: 1020 }, { key: c, start: 1020, end: 1080 }]);
    assert.notEqual(x, y, `pair ${i}`);
    assert.notEqual(y, z, `pair ${i}`);
  }
});

test('tone: a title that comes back later still differs from the block it touches', opts, () => {
  const { assignTones, toneKey } = tone;
  // The case from review: Supabase 9-11, ROS 2 13-15, Supabase 15-17. Over many title pairs,
  // including ones whose hashes collide, the back-to-back pair never shares a hue.
  for (let i = 0; i < 300; i++) {
    const a = toneKey({ summary: `Supabase ${i}` }); const b = toneKey({ summary: `ROS ${i * 11}` });
    const t = assignTones([{ key: a, start: 540, end: 660 }, { key: b, start: 780, end: 900 }, { key: a, start: 900, end: 1020 }]);
    assert.equal(t[0], t[2], 'one title, one hue');
    assert.notEqual(t[1], t[2], `pair ${i}`);
  }
  // Order of the input doesn't matter.
  const k = (x) => toneKey({ summary: x });
  const fwd = assignTones([{ key: k('S'), start: 540, end: 660 }, { key: k('R'), start: 780, end: 900 }, { key: k('S'), start: 900, end: 1020 }]);
  const rev = assignTones([{ key: k('S'), start: 900, end: 1020 }, { key: k('R'), start: 780, end: 900 }, { key: k('S'), start: 540, end: 660 }]);
  assert.deepEqual(fwd, [rev[2], rev[1], rev[0]]);
});

test('tone: neighbours avoid colour-blind-confusable pairs when they can', opts, () => {
  const { assignTones, toneKey } = tone;
  const bad = new Set(['1,4', '4,1', '0,5', '5,0', '0,2', '2,0']);
  for (let i = 0; i < 200; i++) {
    const [x, y] = assignTones([{ key: toneKey({ summary: `A${i}` }), start: 540, end: 600 }, { key: toneKey({ summary: `B${i}` }), start: 600, end: 660 }]);
    assert.ok(!bad.has(`${x},${y}`), `pair ${i}: ${x},${y}`);
  }
});

test('tone: far-apart blocks keep their own hue even if equal', opts, () => {
  const { assignTones, hashText, TONES } = tone;
  // Two keys with the same preferred hue, hours apart: no reason to move either.
  const keys = []; const want = hashText('k0') % TONES;
  for (let i = 0; keys.length < 2; i++) if (hashText(`k${i}`) % TONES === want) keys.push(`k${i}`);
  const t = assignTones([{ key: keys[0], start: 480, end: 540 }, { key: keys[1], start: 900, end: 960 }]);
  assert.deepEqual(t, [want, want]);
});

test('tone: meals and breaks by whole title words, any language', opts, () => {
  const { isBreak } = tone;
  for (const t of ['Lunch', 'lunch with Ana', 'Dinner', 'Breakfast', 'Coffee break', 'Break']) assert.equal(isBreak(t), true, t);
  for (const t of ['Breakpoint debugging', 'Lunchbox redesign', 'Nori: ROS security analysis', '', undefined]) assert.equal(isBreak(t), false, String(t));
  assert.equal(isBreak('Mittagessen mit Team', ['mittagessen']), true);
  assert.equal(isBreak('Almuerzo', ['Almuerzo']), true);
  assert.equal(isBreak('Team lunch', ['team lunch']), true);
  assert.equal(isBreak('Lunch', []), false);
});
