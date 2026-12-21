// Materialize: page elements are made by stars. When a page's data lands (or a tab or route
// changes) its visible elements are collected (panels by their outline, headings and text by their
// line boxes, controls, rows, the dial), each is sampled into target points, and the overlay sky's
// stars gather at each element's centre, then morph outward onto those points. Each element resolves where its
// stars land (opacity and a little blur, never blocking input) while the stars fade into it. The
// settled page is the ordinary UI. Skipped under reduced motion and in a hidden tab.

import { ROLES, type Role, readRoles, reducedMotion } from './particles';
import { sky } from './sky';

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const TAU = Math.PI * 2;

// Elements that resolve as one piece (not descended into). Panels are outlines and are descended.
const UNIT = 'h1,h2,h3,h4,h5,p,li,tr,dt,dd,label,button,a,input,select,textarea,summary,canvas,svg,img,.btn,.chip,.plabel,[data-meter]';
const MAX_UNITS = 400; // elements past the star budget still grow in from their centre, so nothing shows early

type Unit = { el: Element; box: DOMRect; panel: boolean; pts: [number, number, Role, number][]; want: number };

let handoff: { pts: [number, number][]; at: number } | null = null;
let lastRun = 0;
// Runs in flight hold data-mz on the root; the last to finish removes it.
let active = 0;
const timers = new Set<number>();
/** Stop pending bookkeeping (on unmount): clears timers and the data-mz marker. */
export function stopMaterialize() { for (const t of timers) clearTimeout(t); timers.clear(); active = 0; document.documentElement.removeAttribute('data-mz'); }

/** The loader's stars, in viewport coordinates, for the next materialize to start from. */
export function handOff(pts: [number, number][]) { handoff = { pts, at: performance.now() }; }

const off = () => reducedMotion() || document.hidden;
const readPalette = () => { roleRgb = readRoles().map((s) => s.split(',').map(Number) as [number, number, number]); };

// The palette role nearest a computed colour, so stars wear the ink of what they become.
let roleRgb: [number, number, number][] = [];
function nearestRole(css: string, fallback: Role): Role {
  const m = css.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
  if (!m || (m[4] !== undefined && +m[4] < 0.2)) return fallback;
  let best = fallback; let d = Infinity;
  for (let i = 0; i < ROLES.length; i++) {
    const [r, g, b] = roleRgb[i];
    const e = (r - +m[1]) ** 2 + (g - +m[2]) ** 2 + (b - +m[3]) ** 2;
    if (e < d) { d = e; best = ROLES[i]; }
  }
  return best;
}

const inView = (r: DOMRect) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
// Inside a closed fold (anything in a <details> but its summary): not drawn, so never a target,
// whatever box the browser reports for it (#65, #103: Settings and other pages fold their parts).
const FOLDED = 'details:not([open]) > :not(summary)';
const folded = (el: Element) => el.closest(FOLDED) !== null;

// Points along a box's outline.
function outline(b: DOMRect, step: number, role: Role, size: number, out: Unit['pts']) {
  const per = 2 * (b.width + b.height);
  const n = Math.max(8, Math.round(per / step));
  for (let i = 0; i < n; i++) {
    let d = (i / n) * per + rand(-2, 2);
    let x: number, y: number;
    if (d < b.width) { x = b.left + d; y = b.top; }
    else if ((d -= b.width) < b.height) { x = b.right; y = b.top + d; }
    else if ((d -= b.height) < b.width) { x = b.right - d; y = b.bottom; }
    else { d -= b.width; x = b.left; y = b.bottom - d; }
    out.push([x, y, role, size]);
  }
}

// Points across the line boxes of an element's text, denser on display type.
function textLines(el: Element, out: Unit['pts']) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let t = w.nextNode(); t; t = w.nextNode()) {
    if (!t.nodeValue?.trim() || !t.parentElement) continue;
    const cs = getComputedStyle(t.parentElement);
    const fs = parseFloat(cs.fontSize) || 14;
    const role = nearestRole(cs.color, 'body');
    const display = fs >= 22;
    const per = display ? 26 : 110; // px² per point
    range.selectNodeContents(t);
    for (const r of Array.from(range.getClientRects())) {
      if (!inView(r)) continue;
      const n = Math.max(2, Math.round((r.width * r.height) / per));
      for (let i = 0; i < n; i++) out.push([r.left + Math.random() * r.width, r.top + r.height * rand(0.22, 0.82), role, display ? rand(1.1, 2) : rand(0.8, 1.3)]);
    }
  }
  range.detach?.();
}

function sample(el: Element, box: DOMRect, panel: boolean): Unit {
  const pts: Unit['pts'] = [];
  if (panel) {
    const cs = getComputedStyle(el);
    outline(box, 16, nearestRole(cs.borderTopColor, 'seam'), 1.3, pts);
  } else if (el.tagName === 'CANVAS' || el.tagName === 'svg' || el.tagName === 'IMG') {
    // The dial and other drawings: concentric rings.
    const cx = box.left + box.width / 2; const cy = box.top + box.height / 2; const R = Math.min(box.width, box.height) / 2;
    const n = Math.round(Math.min(220, (box.width * box.height) / 600));
    for (let i = 0; i < n; i++) {
      const ring = (Math.floor(rand(0, 6)) + 0.5) / 6; const a = rand(0, TAU);
      pts.push([cx + Math.cos(a) * R * (0.35 + ring * 0.6), cy + Math.sin(a) * R * (0.35 + ring * 0.6), i % 5 ? 'body' : 'accent', rand(0.9, 1.8)]);
    }
  } else {
    textLines(el, pts);
    const cs = getComputedStyle(el);
    const bordered = parseFloat(cs.borderTopWidth) > 0 && !/rgba\(.*, 0\)/.test(cs.borderTopColor);
    const filled = !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor);
    if (bordered || filled || el.matches('.btn,.chip,button,input,select,textarea')) outline(box, 12, nearestRole(bordered ? cs.borderTopColor : cs.backgroundColor, 'accent'), 1.1, pts);
    if (!pts.length) for (let i = 0; i < 4; i++) pts.push([box.left + Math.random() * box.width, box.top + box.height / 2, 'muted', 1]);
  }
  return { el, box, panel, pts, want: pts.length };
}

const CLEAR = /^(transparent|rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\))$/;
function boxy(el: Element) {
  const cs = getComputedStyle(el);
  const filled = !CLEAR.test(cs.backgroundColor) || cs.backgroundImage !== 'none';
  const bordered = ['Top', 'Right', 'Bottom', 'Left'].some((k) => parseFloat((cs as any)[`border${k}Width`]) > 0 && !CLEAR.test((cs as any)[`border${k}Color`]));
  return filled || bordered || cs.boxShadow !== 'none';
}

// Visible units inside a root, in document order: panels first, then their contents.
function collect(root: Element): Unit[] {
  const units: Unit[] = [];
  const walk = (el: Element) => {
    for (const c of Array.from(el.children)) {
      if (units.length >= MAX_UNITS) return;
      if ((c as HTMLElement).dataset?.ghost !== undefined || c.matches('canvas[data-drift],canvas[data-sky],.visually-hidden') || c.matches(FOLDED)) continue;
      const box = c.getBoundingClientRect();
      if (!inView(box)) continue;
      // Containers are built too: a panel, or any box with its own fill, border or shadow, is made by
      // stars along its outline (and its contents walked), so no container shows before its stars.
      if (c.matches('.panel') || boxy(c)) { units.push(sample(c, box, true)); walk(c); continue; }
      const text = Array.from(c.childNodes).some((n) => n.nodeType === 3 && n.nodeValue?.trim());
      if (c.matches(UNIT) || text) { units.push(sample(c, box, false)); continue; }
      walk(c);
    }
  };
  walk(root);
  return units;
}

export interface MorphOptions {
  /** lighter and quicker (repeat visits, list arrivals) */ light?: boolean;
  /** where the stars start: 'centre' (a burst from the middle of the view), 'local' (around each element) */ from?: 'centre' | 'local';
}

/** Whole-page arrival: every visible element in `root` is made by stars. */
export function materializePage(root: Element) {
  if (off()) return;
  const now = performance.now();
  const light = now - lastRun < 20000;
  lastRun = now;
  readPalette();
  run(collect(root), { light, from: 'centre' });
}

/** A handful of arriving elements (list rows) morph in the same way, from stars gathered nearby. */
export function morph(els: Element[], opts: MorphOptions = { light: true, from: 'local' }) {
  if (off()) return;
  readPalette();
  const units: Unit[] = [];
  for (const el of els) { if (folded(el)) continue; const b = el.getBoundingClientRect(); if (inView(b)) units.push(sample(el, b, false)); }
  run(units, opts);
}

function run(units: Unit[], { light = false, from = 'centre' }: MorphOptions) {
  if (!units.length) return;
  const f = sky(); if (!f || f.still) return;
  f.repaint();
  const root = document.documentElement;
  root.setAttribute('data-mz', ''); active++;

  // No reading order: every element forms at once, each from its own centre outward.
  const budget = light ? 450 : 1200;
  // Stars per unit within the budget: a minimum of up to 3 each (the smallest units go without
  // stars when even the minimums don't fit), the rest shared out by each unit's wanted count.
  const counts = units.map((u) => Math.min(3, u.pts.length));
  let floor = counts.reduce((s, c) => s + c, 0);
  if (floor > budget) {
    const bySize = units.map((u, i) => i).sort((a, b) => units[a].want - units[b].want);
    for (const i of bySize) { if (floor <= budget) break; floor -= counts[i]; counts[i] = 0; }
  }
  const extra = units.reduce((s, u, i) => s + (counts[i] ? u.pts.length - counts[i] : 0), 0);
  const k = extra > 0 ? Math.min(1, (budget - floor) / extra) : 0;
  units.forEach((u, i) => { if (counts[i]) counts[i] += Math.floor((u.pts.length - counts[i]) * k); });
  // Stars travel for BASE ms (half to the element's centre, half back out to its shape); the element
  // grows out from its centre over REVEAL ms, starting as the stars reach that centre.
  const BASE = light ? 700 : 1300; const JITTER = light ? 120 : 260; const REVEAL = light ? 600 : 1000;

  // The elements are hidden now, before the first paint; their stars leave on the next frame,
  // once the loader (if any) has handed its own over.
  const T = units.map(() => BASE + rand(0, JITTER));
  const end = Math.max(...T) + REVEAL;
  units.forEach((u, i) => {
    // The element itself resolves where its stars land. Table rows can't blur; they only fade.
    const el = u.el as HTMLElement;
    // No end opacity: each element returns to its own computed opacity (muted, disabled).
    // Grows out from its centre: a circular reveal (rows can't clip reliably, so they fade).
    const kf: Keyframe[] = el.tagName === 'TR'
      ? [{ opacity: 0 }]
      : [{ opacity: 0, clipPath: 'circle(0% at 50% 50%)', filter: 'blur(4px)' },
         { clipPath: 'circle(75% at 50% 50%)', filter: 'blur(0)' }]; // opacity returns to the element's own
    el.animate(kf, { duration: REVEAL, delay: Math.max(0, T[i] * 0.5 - 40), easing: EASE, fill: 'backwards' });
  });
  const timer = window.setTimeout(() => { timers.delete(timer); if (--active <= 0) { active = 0; root.removeAttribute('data-mz'); } }, end + 60);
  timers.add(timer);

  requestAnimationFrame(() => {
    const W = window.innerWidth; const H = window.innerHeight;
    const src = handoff && now() - handoff.at < 800 && handoff.pts.length ? handoff.pts : null;
    handoff = null;
    let left = budget;
    units.forEach((u, i) => {
      // Thin the unit's points to its share of the budget; never past the budget.
      const n = Math.min(counts[i], left); left -= n;
      if (!n) return;
      const step = u.pts.length / n;
      const ucx = u.box.left + u.box.width / 2; const ucy = u.box.top + u.box.height / 2;
      for (let j = 0; j < n; j++) {
        const [tx, ty, role, size] = u.pts[Math.floor(j * step)];
        let x: number, y: number;
        if (src) { const p = src[(Math.random() * src.length) | 0]; x = p[0] + rand(-6, 6); y = p[1] + rand(-6, 6); }
        else if (from === 'local') { x = ucx + rand(-20, 20); y = ucy + rand(-8, 8); }
        else { const a = rand(0, TAU); const r = rand(0, 26); x = W / 2 + Math.cos(a) * r; y = H * 0.42 + Math.sin(a) * r; }
        // Through the centre: the control point is set so the curve passes the element's centre at
        // its midpoint (B(0.5) = c), so stars gather in the middle, then morph out to the shape.
        const cx = ucx + rand(-3, 3); const cy = ucy + rand(-3, 3);
        const delay = rand(0, light ? 60 : 120);
        f.emit({ x, y, tx, ty, via: [2 * cx - (x + tx) / 2, 2 * cy - (y + ty) / 2], life: Math.max(240, T[i] - 16 - delay),
          delay, size, role, alpha: 0.95, fade: true });
      }
    });
  });
}

const now = () => performance.now();
