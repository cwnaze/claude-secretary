// The page's overlay sky: one fixed, click-through canvas over everything, created on first use,
// where every page-wide star moment is drawn (elements materializing, bursts, leavings, the
// palette wash). Positions are viewport (client) coordinates.

import { Field, type Role, reducedMotion } from './particles';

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
  field = new Field(c, { observe: false, capacity: 1400 });
  return field;
}

type Box = { left: number; top: number; width: number; height: number };
const boxOf = (t: Element | Box): Box => ('getBoundingClientRect' in t ? t.getBoundingClientRect() : t);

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
