// A tiny particle engine for the Observatory's stars: one canvas per effect, pooled particles in
// typed arrays (no allocation per frame), devicePixelRatio aware, frame rate capped, asleep when
// nothing moves, paused when the tab or the canvas is hidden, and a single still frame under
// prefers-reduced-motion. Colours are role names read from the palette's CSS variables, so every
// effect follows the active theme.
//
//   const f = new Field(canvas);
//   f.emit({ x, y, tx, ty, life: 900, role: 'accent' });   // seek: drift from (x,y) to (tx,ty)
//   f.emit({ x, y, vx, vy, life: 700, mode: 'burst' });     // burst: fly out, slow, fade
//   f.emit({ x, y, vx, vy, mode: 'drift' });                // drift: wander and twinkle until cleared
//   f.destroy();

export type Role = 'headline' | 'body' | 'muted' | 'accent' | 'alert' | 'ok' | 'waiting' | 'seam';
export const ROLES: readonly Role[] = ['headline', 'body', 'muted', 'accent', 'alert', 'ok', 'waiting', 'seam'];
const ROLE_INDEX = Object.fromEntries(ROLES.map((r, i) => [r, i])) as Record<Role, number>;

export type Mode = 'seek' | 'burst' | 'drift' | 'hold';
const SEEK = 0, BURST = 1, DRIFT = 2, HOLD = 3;
const MODE_INDEX: Record<Mode, number> = { seek: SEEK, burst: BURST, drift: DRIFT, hold: HOLD };

export interface Spec {
  x: number; y: number;
  /** seek / hold target */ tx?: number; ty?: number;
  /** burst / drift velocity in px per second */ vx?: number; vy?: number;
  /** ms; seek and burst die after it (seek with hold: true stays, twinkling) */ life?: number;
  /** ms before it starts moving (and shows) */ delay?: number;
  /** radius in CSS px */ size?: number;
  role?: Role; alpha?: number; mode?: Mode;
  /** seek: sideways swing, as a fraction of the distance (a curved path instead of a straight one) */ curl?: number;
  /** seek: fade out as it lands (arrivals vanish into what they bring) */ fade?: boolean;
  /** seek: keep twinkling at the target until released */ hold?: boolean;
  /** seek: a control point the path swings out through (a spread, then a stream onto the target) */ via?: [number, number];
}

export interface FieldOptions {
  /** cap while anything is travelling (default 60) */ fps?: number;
  /** cap while only drifting / holding stars remain (default 12) */ idleFps?: number;
  /** pool size (default 600) */ capacity?: number;
  /** watch the canvas with an IntersectionObserver and sleep when it is off screen (default true) */ observe?: boolean;
  /** drifting stars rest (stop moving, loop sleeps) after this many ms without a wake() (default: never) */ restAfter?: number;
}

const easeOut = (p: number) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p));

export function reducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** The palette's role colours as "r,g,b" strings, read from the root's CSS variables. */
export function readRoles(): string[] {
  const cs = getComputedStyle(document.documentElement);
  return ROLES.map((r) => {
    const v = cs.getPropertyValue(`--${r}`).trim();
    const m = v.match(/^#?([0-9a-f]{6})$/i);
    if (!m) return '200,200,200';
    const n = parseInt(m[1], 16);
    return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
  });
}

export class Field {
  readonly canvas: HTMLCanvasElement;
  /** Called every frame before particles move: custom forces or emitters (the voice orb hooks in here). */
  onFrame: ((t: number, dt: number) => void) | null = null;
  /** true under reduced motion: emit() places seek/hold stars at rest and skips bursts. */
  still = reducedMotion();
  width = 0; height = 0;

  private ctx: CanvasRenderingContext2D | null;
  private cap: number; private n = 0;
  private x: Float32Array; private y: Float32Array; private sx: Float32Array; private sy: Float32Array;
  private tx: Float32Array; private ty: Float32Array; private vx: Float32Array; private vy: Float32Array;
  private t0: Float32Array; private life: Float32Array; private size: Float32Array; private alpha: Float32Array;
  private curl: Float32Array; private phase: Float32Array;
  private mode: Uint8Array; private role: Uint8Array; private flags: Uint8Array; // 1 fade, 2 hold, 4 via
  private colors: string[] = [];
  private raf = 0; private last = 0; private running = false;
  private visible = true; private page = true;
  private fps: number; private idleFps: number; private restAfter: number; private wokeAt = 0;
  private dpr = 1;
  private ro: ResizeObserver | null = null; private io: IntersectionObserver | null = null;
  private off: (() => void)[] = [];

  constructor(canvas: HTMLCanvasElement, opts: FieldOptions = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cap = opts.capacity ?? 600;
    this.fps = opts.fps ?? 60; this.idleFps = opts.idleFps ?? 12; this.restAfter = opts.restAfter ?? Infinity;
    const F = () => new Float32Array(this.cap);
    this.x = F(); this.y = F(); this.sx = F(); this.sy = F(); this.tx = F(); this.ty = F(); this.vx = F(); this.vy = F();
    this.t0 = F(); this.life = F(); this.size = F(); this.alpha = F(); this.curl = F(); this.phase = F();
    this.mode = new Uint8Array(this.cap); this.role = new Uint8Array(this.cap); this.flags = new Uint8Array(this.cap);
    this.colors = readRoles();
    this.page = !document.hidden;
    this.wokeAt = performance.now();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    this.resize();
    if (opts.observe !== false) {
      this.io = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.kick(); });
      this.io.observe(canvas);
    }
    const onVis = () => { this.page = !document.hidden; this.kick(); };
    const onLook = () => { this.colors = readRoles(); this.kick(true); };
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotion = () => { this.still = mq.matches; this.kick(true); };
    const scheme = window.matchMedia('(prefers-color-scheme: light)');
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('secretary:look', onLook);
    scheme.addEventListener('change', onLook);
    mq.addEventListener('change', onMotion);
    this.off.push(
      () => document.removeEventListener('visibilitychange', onVis),
      () => window.removeEventListener('secretary:look', onLook),
      () => scheme.removeEventListener('change', onLook),
      () => mq.removeEventListener('change', onMotion),
    );
  }

  get count() { return this.n; }

  /** Re-read the palette now (after a look change that has not fired the event yet). */
  repaint() { this.colors = readRoles(); this.kick(true); }

  resize() {
    const w = this.canvas.clientWidth; const h = this.canvas.clientHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.width && h === this.height && this.canvas.width === Math.round(w * this.dpr)) return;
    this.width = w; this.height = h;
    this.canvas.width = Math.round(w * this.dpr); this.canvas.height = Math.round(h * this.dpr);
    this.kick(true);
  }

  /** Adds one star. Returns its slot, or -1 when the pool is full or the effect is skipped. */
  emit(p: Spec): number {
    const mode = MODE_INDEX[p.mode ?? 'seek'];
    if (this.still && mode === BURST) return -1;
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    const now = performance.now();
    this.mode[i] = p.hold && mode === SEEK ? SEEK : mode;
    this.flags[i] = (p.fade ? 1 : 0) | (p.hold ? 2 : 0) | (p.via && mode === SEEK ? 4 : 0);
    this.sx[i] = p.x; this.sy[i] = p.y;
    this.tx[i] = p.tx ?? p.x; this.ty[i] = p.ty ?? p.y;
    this.vx[i] = p.via?.[0] ?? p.vx ?? 0; this.vy[i] = p.via?.[1] ?? p.vy ?? 0; // seek via: the control point
    this.t0[i] = now + (p.delay ?? 0);
    this.life[i] = p.life ?? 900;
    this.size[i] = p.size ?? 1.6;
    this.alpha[i] = p.alpha ?? 0.9;
    this.curl[i] = p.curl ?? 0;
    this.phase[i] = Math.random() * Math.PI * 2;
    this.role[i] = ROLE_INDEX[p.role ?? 'headline'];
    if (this.still) {
      // Reduced motion: no travel. Seekers that stay are drawn at rest; the rest are not drawn.
      if (mode === SEEK && !(p.hold)) { this.n--; return -1; }
      this.sx[i] = this.tx[i]; this.sy[i] = this.ty[i];
    }
    this.x[i] = this.sx[i]; this.y[i] = this.sy[i];
    this.kick();
    return i;
  }

  /** Lets every held star go: each flies outward from `cx, cy` (or toward its own target if given by `to`). */
  release(to?: (i: number, x: number, y: number) => { tx: number; ty: number; life?: number; delay?: number } | null) {
    const now = performance.now();
    for (let i = 0; i < this.n; i++) {
      if (!(this.flags[i] & 2)) continue;
      const dest = to?.(i, this.x[i], this.y[i]) ?? null;
      this.flags[i] = 1; // fade on landing
      if (dest) {
        this.mode[i] = SEEK; this.sx[i] = this.x[i]; this.sy[i] = this.y[i];
        this.tx[i] = dest.tx; this.ty[i] = dest.ty; this.t0[i] = now + (dest.delay ?? 0); this.life[i] = dest.life ?? 900;
        this.curl[i] = (Math.random() - 0.5) * 0.5;
      } else {
        this.mode[i] = BURST; this.sx[i] = this.x[i]; this.sy[i] = this.y[i];
        const a = Math.random() * Math.PI * 2; const v = 40 + Math.random() * 80;
        this.vx[i] = Math.cos(a) * v; this.vy[i] = Math.sin(a) * v; this.t0[i] = now; this.life[i] = 700;
      }
    }
    if (this.still) this.clear(); else this.kick();
  }

  /** Where every live star is now, in canvas coordinates (for handing stars to another field). */
  snapshot(max = Infinity): [number, number][] {
    const out: [number, number][] = [];
    const step = Math.max(1, Math.ceil(this.n / max));
    for (let i = 0; i < this.n; i += step) out.push([this.x[i], this.y[i]]);
    return out;
  }

  /** Remove every star. */
  clear() { this.n = 0; this.draw(performance.now()); }

  /** Drifting stars that have rested start moving again for another `restAfter`. */
  wake() { this.wokeAt = performance.now(); this.kick(); }

  destroy() {
    cancelAnimationFrame(this.raf); clearTimeout(this.timer); this.running = false;
    this.ro?.disconnect(); this.io?.disconnect();
    for (const f of this.off) f();
    this.off = []; this.n = 0; this.onFrame = null;
  }

  // Start the loop if it can run, or draw one frame if it cannot (reduced motion / redraw).
  private kick(redraw = false) {
    if (this.still || !this.page || !this.visible) {
      cancelAnimationFrame(this.raf); clearTimeout(this.timer); this.running = false;
      if (redraw || this.still) this.draw(performance.now());
      return;
    }
    if (!this.running && (this.n > 0 || this.onFrame || redraw)) {
      this.running = true;
      this.last = 0;
      this.raf = requestAnimationFrame(this.loop);
    }
  }

  private loop = (t: number) => {
    if (!this.running) return;
    const resting = this.n > 0 && this.ambientOnly(t);
    const cap = resting ? this.idleFps : this.fps;
    if (this.last && t - this.last < 1000 / cap - 2) { this.later(1000 / cap - (t - this.last)); return; }
    const dt = this.last ? Math.min(0.1, (t - this.last) / 1000) : 1 / cap;
    this.last = t;
    this.onFrame?.(t, dt);
    const asleep = this.step(t, dt);
    this.draw(t);
    if ((this.n === 0 && !this.onFrame) || asleep) { this.running = false; return; }
    const next = this.n > 0 && this.ambientOnly(t) ? this.idleFps : this.fps;
    if (next < 50) this.later(1000 / next - 4); else this.raf = requestAnimationFrame(this.loop);
  };
  // Low frame rates wait on a timer rather than polling every display frame.
  private timer = 0;
  private later(ms: number) { clearTimeout(this.timer); this.timer = window.setTimeout(() => { this.raf = requestAnimationFrame(this.loop); }, Math.max(0, ms)); }

  // True when only drifting / holding stars remain (they can run at the idle frame rate).
  private ambientOnly(t: number): boolean {
    for (let i = 0; i < this.n; i++) {
      const m = this.mode[i];
      if (m === BURST) return false;
      if (m === SEEK && !(this.flags[i] & 2 && t - this.t0[i] >= this.life[i])) return false;
    }
    return true;
  }

  // Moves every star; returns true when the loop may sleep (all drifting stars have rested).
  private step(t: number, dt: number): boolean {
    const resting = t - this.wokeAt > this.restAfter;
    let moving = false;
    for (let i = 0; i < this.n; i++) {
      const m = this.mode[i];
      const age = t - this.t0[i];
      if (m === SEEK) {
        if (age < 0) { moving = true; continue; }
        const p = Math.min(1, age / this.life[i]);
        if (p >= 1 && !(this.flags[i] & 2)) { this.kill(i--); continue; }
        if (this.flags[i] & 4) {
          // Quadratic path through the control point, decelerating onto the target.
          const e = 1 - (1 - p) * (1 - p) * (1 - p); const u = 1 - e;
          this.x[i] = u * u * this.sx[i] + 2 * u * e * this.vx[i] + e * e * this.tx[i];
          this.y[i] = u * u * this.sy[i] + 2 * u * e * this.vy[i] + e * e * this.ty[i];
          moving = true; continue;
        }
        const e = easeOut(p);
        const dx = this.tx[i] - this.sx[i]; const dy = this.ty[i] - this.sy[i];
        const swing = Math.sin(Math.PI * e) * this.curl[i];
        this.x[i] = this.sx[i] + dx * e - dy * swing;
        this.y[i] = this.sy[i] + dy * e + dx * swing;
        moving = true;
      } else if (m === BURST) {
        if (age < 0) { moving = true; continue; }
        if (age >= this.life[i]) { this.kill(i--); continue; }
        const drag = Math.pow(0.04, dt);
        this.vx[i] *= drag; this.vy[i] = this.vy[i] * drag + 18 * dt;
        this.x[i] += this.vx[i] * dt; this.y[i] += this.vy[i] * dt;
        moving = true;
      } else if (m === DRIFT && !resting) {
        this.x[i] += this.vx[i] * dt; this.y[i] += this.vy[i] * dt;
        const w = this.width, h = this.height;
        if (this.x[i] < -4) this.x[i] += w + 8; else if (this.x[i] > w + 4) this.x[i] -= w + 8;
        if (this.y[i] < -4) this.y[i] += h + 8; else if (this.y[i] > h + 4) this.y[i] -= h + 8;
        moving = true;
      }
    }
    return !moving && !this.onFrame;
  }

  private kill(i: number) {
    const j = --this.n;
    if (i === j) return;
    this.x[i] = this.x[j]; this.y[i] = this.y[j]; this.sx[i] = this.sx[j]; this.sy[i] = this.sy[j];
    this.tx[i] = this.tx[j]; this.ty[i] = this.ty[j]; this.vx[i] = this.vx[j]; this.vy[i] = this.vy[j];
    this.t0[i] = this.t0[j]; this.life[i] = this.life[j]; this.size[i] = this.size[j]; this.alpha[i] = this.alpha[j];
    this.curl[i] = this.curl[j]; this.phase[i] = this.phase[j];
    this.mode[i] = this.mode[j]; this.role[i] = this.role[j]; this.flags[i] = this.flags[j];
  }

  private draw(t: number) {
    const ctx = this.ctx; if (!ctx) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const still = this.still;
    const rest = t - this.wokeAt > this.restAfter;
    // One fillStyle per role: draw role by role.
    for (let r = 0; r < ROLES.length; r++) {
      let set = false;
      for (let i = 0; i < this.n; i++) {
        if (this.role[i] !== r) continue;
        const m = this.mode[i]; const age = t - this.t0[i];
        if (age < 0 && !still) continue;
        let a = this.alpha[i];
        if (m === SEEK) {
          const p = still ? 1 : Math.min(1, age / this.life[i]);
          a *= Math.min(1, p * 4); // fade in as it leaves
          if (this.flags[i] & 1) a *= p > 0.7 ? (1 - p) / 0.3 : 1; // fade into the target
          if (p >= 1 && this.flags[i] & 2 && !still) a *= 0.7 + 0.3 * Math.sin(t / 420 + this.phase[i]);
        } else if (m === BURST) {
          const p = age / this.life[i]; a *= (1 - p) * (1 - p);
        } else {
          // drift and hold: a slow twinkle, frozen when resting or still
          a *= still || rest ? 0.75 : 0.55 + 0.45 * Math.sin(t / 1300 + this.phase[i]);
        }
        if (a <= 0.01) continue;
        if (!set) { ctx.fillStyle = `rgb(${this.colors[r]})`; set = true; }
        ctx.globalAlpha = a;
        const s = this.size[i];
        ctx.beginPath(); ctx.arc(this.x[i], this.y[i], s, 0, 6.2832); ctx.fill();
        if (s >= 2) { ctx.globalAlpha = a * 0.16; ctx.beginPath(); ctx.arc(this.x[i], this.y[i], s * 2.6, 0, 6.2832); ctx.fill(); }
      }
    }
    ctx.globalAlpha = 1;
  }
}

/** Points of a dot-matrix grid that fall inside an SVG path (the sparkle, a glyph), scaled to `size`. */
export function sampleShape(d: string, viewBox: number, size: number, step: number): [number, number][] {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d'); if (!ctx) return [];
  const path = new Path2D(d);
  const k = viewBox / size;
  const out: [number, number][] = [];
  for (let y = step / 2; y < size; y += step) {
    for (let x = step / 2; x < size; x += step) if (ctx.isPointInPath(path, x * k, y * k)) out.push([x - size / 2, y - size / 2]);
  }
  return out;
}

export const SPARKLE_PATH = 'M8 0c.5 4.6 2.9 7 7.5 8-4.6 1-7 3.4-7.5 8-.5-4.6-2.9-7-7.5-8C5.1 7 7.5 4.6 8 0Z';
