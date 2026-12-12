// The page's overlay sky: one fixed, click-through canvas over everything, created on first use,
// where every page-wide star moment is drawn (arrivals, bursts, leavings, the first-load
// constellation, the palette wash). Positions are viewport (client) coordinates.

import { Field, type Role, SPARKLE_PATH, reducedMotion, sampleShape } from './particles';

let field: Field | null = null;
const TAU = Math.PI * 2;
const rand = (a: number, b: number) => a + Math.random() * (b - a);

export function sky(): Field | null {
  if (typeof document === 'undefined') return null;
  if (field && field.canvas.isConnected) return field;
  const c = document.createElement('canvas');
  c.setAttribute('aria-hidden', 'true');
  c.dataset.sky = '';
  document.body.appendChild(c);
  field = new Field(c, { observe: false, capacity: 900 });
  return field;
}

type Box = { left: number; top: number; width: number; height: number };
const boxOf = (t: Element | Box): Box => ('getBoundingClientRect' in t ? t.getBoundingClientRect() : t);

/** Stars gather from around a row and land in it, fading as it appears (an arrival). */
export function arrive(target: Element | Box, role: Role = 'headline', count?: number) {
  const f = sky(); if (!f || f.still) return;
  const b = boxOf(target);
  if (b.width === 0 || b.top + b.height < 0 || b.top > window.innerHeight) return;
  const n = count ?? Math.max(10, Math.min(36, Math.round(b.width / 14)));
  for (let i = 0; i < n; i++) {
    const tx = b.left + rand(0.02, 0.98) * b.width; const ty = b.top + rand(0.25, 0.75) * b.height;
    const a = rand(0, TAU); const d = rand(40, 120);
    f.emit({ x: tx + Math.cos(a) * d, y: ty + Math.sin(a) * d * 0.6, tx, ty, life: rand(520, 760), delay: rand(0, 120), size: rand(0.9, 1.8), role: i % 4 === 0 ? 'accent' : role, alpha: 0.95, curl: rand(-0.25, 0.25), fade: true });
  }
}

/** A row that leaves comes apart into stars that drift up and out. */
export function disperse(target: Element | Box, role: Role = 'muted') {
  const f = sky(); if (!f || f.still) return;
  const b = boxOf(target);
  if (b.width === 0 || b.top > window.innerHeight || b.top + b.height < 0) return;
  const n = Math.max(8, Math.min(30, Math.round(b.width / 16)));
  for (let i = 0; i < n; i++) {
    const x = b.left + rand(0, 1) * b.width; const y = b.top + rand(0.2, 0.8) * b.height;
    f.emit({ x, y, vx: rand(-30, 30), vy: rand(-70, -20), life: rand(500, 800), size: rand(0.8, 1.6), role, alpha: 0.8, mode: 'burst' });
  }
}

/** A small burst of stars from a control: the confirm of a finished action. */
export function burst(target: Element | Box | null, role: Role = 'ok') {
  const f = sky(); if (!f || f.still || !target) return;
  const b = boxOf(target);
  if (b.width === 0) return;
  const cx = b.left + b.width / 2; const cy = b.top + b.height / 2;
  const n = 26;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + rand(-0.12, 0.12); const v = rand(90, 220);
    const x = cx + Math.cos(a) * b.width * 0.42; const y = cy + Math.sin(a) * b.height * 0.5;
    f.emit({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 30, life: rand(520, 820), size: rand(1, 2.2), role: i % 3 === 0 ? 'accent' : role, alpha: 1, mode: 'burst' });
  }
}

/** The palette wash: a ring of stars in the new accent riding outward from the clicked swatch. */
export function ring(x: number, y: number, radius: number, ms: number) {
  const f = sky(); if (!f || f.still) return;
  f.repaint();
  const n = 140;
  for (let i = 0; i < n; i++) {
    const a = rand(0, TAU); const r = radius * rand(0.92, 1.05);
    f.emit({ x: x + Math.cos(a) * 8, y: y + Math.sin(a) * 8, tx: x + Math.cos(a) * r * 0.97, ty: y + Math.sin(a) * r * 0.97, life: ms * rand(0.95, 1.05), size: rand(1, 2.4), role: i % 5 === 0 ? 'headline' : 'accent', alpha: 1, curl: rand(-0.04, 0.04), fade: true });
  }
}

/** Moves stars from anywhere to the panels' sparkle marks: each lands on a ✦ and the mark glints. */
export function toMarks(points: [number, number][], role: Role = 'headline', life = 900) {
  const f = sky(); if (!f || f.still || !points.length) return;
  const marks = sparkMarks();
  if (!marks.length) return;
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i]; const m = marks[i % marks.length];
    f.emit({ x, y, tx: m[0], ty: m[1], life: life * rand(0.8, 1.15), delay: rand(0, 160), size: rand(0.9, 1.7), role: i % 6 === 0 ? 'accent' : role, alpha: 0.9, curl: rand(-0.35, 0.35), fade: true });
  }
  glint(life);
}

// The ✦ before each visible panel label, in viewport coordinates.
function sparkMarks(): [number, number][] {
  const out: [number, number][] = [];
  document.querySelectorAll('main .plabel > :first-child, main .spark').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width && r.bottom > 0 && r.top < window.innerHeight) out.push([r.left + 5, r.top + r.height / 2]);
  });
  return out;
}

// The marks light briefly as the stars reach them.
function glint(after: number) {
  if (reducedMotion()) return;
  const d = document.documentElement;
  window.setTimeout(() => { d.setAttribute('data-glint', ''); window.setTimeout(() => d.removeAttribute('data-glint'), 900); }, after * 0.7);
}

/**
 * The first-load moment: stars drift in from the edges and resolve into the sparkle mark at the
 * centre of the view, hold a beat, then fly to every panel's ✦ once the page has data. It is drawn
 * over the page and never blocks it; `release()` may be called at any time.
 */
export function constellation(): { release: () => void } {
  const f = sky(); const none = { release: () => {} };
  if (!f || f.still) return none;
  const W = window.innerWidth; const H = window.innerHeight;
  const size = Math.min(220, Math.min(W, H) * 0.34);
  const pts = sampleShape(SPARKLE_PATH, 16, size, Math.max(7, size / 22));
  const cx = W / 2; const cy = Math.max(size * 0.7, H * 0.44);
  const born = performance.now();
  const FORM = 900;
  const ids: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [px, py] = pts[i];
    const a = rand(0, TAU); const d = Math.hypot(W, H) * rand(0.35, 0.6);
    const edge = Math.hypot(px, py) / (size / 2);
    ids.push(f.emit({ x: cx + Math.cos(a) * d, y: cy + Math.sin(a) * d, tx: cx + px, ty: cy + py, life: FORM * rand(0.75, 1), delay: rand(0, 220), size: edge < 0.25 ? 2.2 : rand(1, 1.7), role: edge < 0.25 ? 'accent' : 'headline', alpha: 1, curl: rand(-0.3, 0.3), hold: true }));
  }
  let done = false;
  return {
    release: () => {
      if (done) return; done = true;
      // Let it finish forming (and be seen) first, then send each star to a panel's ✦.
      const wait = Math.max(0, FORM + 380 - (performance.now() - born));
      window.setTimeout(() => {
        const marks = sparkMarks();
        f.release(marks.length ? (i) => { const m = marks[i % marks.length]; return { tx: m[0], ty: m[1], life: rand(700, 1000), delay: rand(0, 200) }; } : undefined);
        if (marks.length) glint(850);
      }, wait);
    },
  };
}

/**
 * The palette wash: the new palette spreads from the pressed swatch in a widening circle (a root
 * view transition clipped to a circle) and a ring of stars in the new accent rides its edge.
 * Without view transitions, or under reduced motion, the palette swaps at once.
 */
export function wash(paint: () => void) {
  const d = document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> } };
  if (!d.startViewTransition || reducedMotion() || document.hidden) { paint(); return; }
  const { x, y } = pressPoint();
  const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
  const root = document.documentElement;
  root.style.setProperty('--wash-x', `${x}px`); root.style.setProperty('--wash-y', `${y}px`); root.style.setProperty('--wash-r', `${r}px`);
  root.setAttribute('data-wash', '');
  sky();
  const vt = d.startViewTransition(paint);
  vt.ready.then(() => ring(x, y, r, 900), () => {});
  vt.finished.finally(() => root.removeAttribute('data-wash'));
}

// ---------- The last control the user pressed (for bursts and the wash's origin) ----------
let lastPress: { box: Box | null; x: number; y: number; at: number } = { box: null, x: -1, y: -1, at: 0 };
export function notePress(el: Element | null, x: number, y: number) {
  const r = el?.getBoundingClientRect();
  lastPress = { box: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null, x, y, at: performance.now() };
}
/** Where the control pressed in the last `within` ms was when it was pressed (it may have moved since). */
export function pressed(within = 15000): Box | null {
  const p = lastPress;
  return p.box && performance.now() - p.at < within ? p.box : null;
}
export function pressPoint(): { x: number; y: number } {
  const p = lastPress;
  if (p.x >= 0 && performance.now() - p.at < 5000) return { x: p.x, y: p.y };
  return { x: window.innerWidth - 80, y: 32 };
}
