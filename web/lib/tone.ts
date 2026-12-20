// Colour and kind for the day dial and the agenda (#69). Pure functions with no imports, so the
// tests can load this file straight from Node.
//
// Every timed block gets one of TONES categorical hues (--tone-1 … --tone-6 in globals.css, one set
// for dark and one for light, each 3:1 or better on every palette's panels). The hue comes from a
// hash of the block's title, so the same kind of block ("Nori: ROS security analysis") keeps its
// colour from day to day. Blocks that sit next to each other never share a hue, or a pair that is
// easy to confuse with colour-blindness; when the hash would collide, the block takes the next free
// hue for that day.
//
// Meals and breaks are told apart by title words (setting `dial_break_words`, any language) and go
// on their own outer ring, drawn quietly, so the work blocks read as one band.

export const TONES = 6;

// Pairs of tone indexes that are hard to tell apart with common colour-vision deficiencies:
// orange/yellow (1, 4), blue/violet (0, 5), blue/teal (0, 2). Neighbours avoid these too.
const CONFUSABLE: ReadonlyArray<readonly [number, number]> = [[1, 4], [0, 5], [0, 2]];

export const DEFAULT_BREAK_WORDS = ['breakfast', 'brunch', 'lunch', 'dinner', 'supper', 'break', 'meal', 'snack'];

// FNV-1a, 32 bit: small, stable across runs and browsers.
export function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Which blocks count as "the same kind": the title, case and spacing folded; else the UID.
export function toneKey(e: { summary?: string; uid?: string }): string {
  const t = (e.summary || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return t || (e.uid ? `uid:${e.uid}` : 'untitled');
}

const words = (s: string) => s.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// A meal or break: some break word (or phrase) appears in the title as whole words.
export function isBreak(summary: string | undefined, breakWords: readonly string[] = DEFAULT_BREAK_WORDS): boolean {
  if (!summary) return false;
  const have = words(summary);
  if (!have.length) return false;
  for (const w of breakWords) {
    const want = words(String(w));
    if (!want.length) continue;
    for (let i = 0; i + want.length <= have.length; i++) {
      if (want.every((x, j) => have[i + j] === x)) return true;
    }
  }
  return false;
}

const clash = (a: number, b: number) => a === b || CONFUSABLE.some(([x, y]) => (a === x && b === y) || (a === y && b === x));

// Tone index (0 … TONES-1) for each item, in the input's order. Items are blocks of one day with
// start/end in minutes; `gap` is how close two blocks have to be to count as neighbours.
// Hues are chosen per key (every block with that title shares one), in order of first appearance,
// and a key's neighbours are the blocks next to *any* of its occurrences, so a title that comes
// back later in the day (Supabase 9-11, ROS 13-15, Supabase 15-17) still differs from the block
// it touches.
export function assignTones(items: ReadonlyArray<{ key: string; start: number; end: number }>, gap = 30): number[] {
  const order = items.map((_, i) => i).sort((a, b) => items[a].start - items[b].start || items[a].end - items[b].end);
  const keys: string[] = [];
  const near = new Map<string, Set<string>>();
  for (const i of order) {
    const k = items[i].key;
    if (!near.has(k)) { near.set(k, new Set()); keys.push(k); }
  }
  for (const i of order) {
    for (const j of order) {
      const a = items[i]; const b = items[j];
      if (a.key === b.key || !(b.start < a.end + gap && b.end > a.start - gap)) continue;
      near.get(a.key)!.add(b.key);
    }
  }
  const hue = new Map<string, number>();
  for (const k of keys) {
    const taken = [...near.get(k)!].filter((n) => hue.has(n)).map((n) => hue.get(n)!);
    const first = hashText(k) % TONES;
    let pick = -1;
    for (let d = 0; d < TONES && pick < 0; d++) { const c = (first + d) % TONES; if (!taken.some((n) => clash(n, c))) pick = c; }
    // No hue is free of confusable neighbours: settle for one that at least isn't equal.
    for (let d = 0; d < TONES && pick < 0; d++) { const c = (first + d) % TONES; if (!taken.includes(c)) pick = c; }
    hue.set(k, pick < 0 ? first : pick);
  }
  return items.map((it) => hue.get(it.key)!);
}
