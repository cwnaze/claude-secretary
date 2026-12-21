'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Day, Placed } from '@/lib/day';
import { hhmm } from '@/lib/day';
import { minutesOf } from '@/lib/time';
import { TONES } from '@/lib/tone';
import s from './Dial.module.css';

// The day as a sky: 24 hours around, six rings of 48 points (one per half hour). Work blocks light
// the three inner rings, each in its own hue (lib/tone.ts) so back-to-back blocks stay apart; the
// current block keeps its hue under an accent ring. Meals and breaks sit on the fourth ring with the
// longest free stretch, set apart from work. Deadlines sit on the fifth ring, work hours brighten the
// outer ring, and now is a pulsing dot.
// Drawn on a canvas; the agenda list beside it is the accessible version of the same day.

const RINGS = 6;
const POINTS = 48;
const FPS = 12; // ambient twinkle needs very few frames; arrivals run at full rate until settled
const SETTLE_MS = 1600;
const REST_MS = 45_000; // twinkle this long after the last pointer move or key, then hold still

type RGB = [number, number, number];
type Palette = Record<'headline' | 'body' | 'muted' | 'accent' | 'alert' | 'ok' | 'panel', RGB> & { tones: RGB[] };
const MEAL_RING = 3;

function hex(v: string): RGB {
  const m = v.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return [200, 200, 200];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a))})`;
const ease = (p: number) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p));

function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const g = (k: string) => hex(cs.getPropertyValue(`--${k}`));
  return {
    headline: g('headline'), body: g('body'), muted: g('muted'), accent: g('accent'), alert: g('alert'), ok: g('ok'), panel: g('panel'),
    tones: Array.from({ length: TONES }, (_, i) => g(`tone-${i + 1}`)),
  };
}

// Rings an event lights: a meal or break takes the fourth ring; with overlaps, each lane of work
// takes its share of the three inner rings.
function ringsOf(p: Placed): number[] {
  if (p.meal) return [MEAL_RING];
  const n = Math.min(p.lanes, 3); const l = Math.min(p.lane, n - 1);
  const a = Math.floor((l * 3) / n); const b = Math.max(a + 1, Math.floor(((l + 1) * 3) / n));
  return Array.from({ length: b - a }, (_, i) => a + i);
}

export function Dial({ day, hover, onHover, onOpen, center }: {
  day: Day; hover: string | null; onHover: (key: string | null) => void; onOpen: (p: Placed) => void; center: { big: string; small: string };
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState(0);
  const [kbd, setKbd] = useState<number>(-1);
  const state = useRef({ day, hover, center, pal: null as Palette | null, born: new Map<string, number>(), intro: 0, bloom: new Map<string, number>(), nowShown: null as number | null });
  state.current.day = day; state.current.hover = hover; state.current.center = center;
  const reduce = useRef(false);
  const draw = useRef<(t: number) => boolean>(() => false);
  const kick = useRef<() => void>(() => {});
  const wakeRef = useRef<() => void>(() => {});

  // New events settle in once: remember when each was first seen.
  useEffect(() => {
    const now = performance.now();
    const born = state.current.born;
    if (!state.current.intro) state.current.intro = now;
    let fresh = false;
    for (const p of day.placed) if (!born.has(p.key)) { born.set(p.key, now); fresh = true; }
    if (fresh) wakeRef.current(); // only a real arrival wakes a resting sky, not the minute refresh
    kick.current();
  }, [day]);
  useEffect(() => { kick.current(); }, [hover, center.big, center.small]);

  useEffect(() => {
    const el = wrap.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize(Math.floor(Math.min(e.contentRect.width, 720))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const c = canvas.current; if (!c || !size) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = size * dpr; c.height = size * dpr;
    const ctx = c.getContext('2d'); if (!ctx) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reduce.current = mq.matches;
    state.current.pal = readPalette();
    const S = size; const C = S / 2; const k = S / 520;
    const ringR = (i: number) => S * (0.165 + i * 0.052);
    const labelR = S * 0.465;

    draw.current = (t: number) => {
      const st = state.current; const d = st.day; const pal = st.pal!;
      const still = reduce.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, S, S);
      const introP = still ? 1 : ease((t - st.intro) / SETTLE_MS);
      let busy = !still && introP < 1;

      // Penumbra: a faint lit core, and an atmosphere around now and the current block.
      const glow = (x: number, y: number, r: number, c: RGB, a: number) => {
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, rgba(c, a)); g.addColorStop(1, rgba(c, 0));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      };
      glow(C, C, ringR(3), pal.headline, 0.06 * introP);
      if (d.current) {
        const mid = (d.current.start + Math.min(d.current.end, 1440)) / 2;
        const a = (mid / 1440) * Math.PI * 2 - Math.PI / 2;
        glow(C + Math.cos(a) * ringR(1), C + Math.sin(a) * ringR(1), 95 * k, pal.accent, 0.13 * introP);
      }
      if (d.isToday) {
        const a = ((st.nowShown ?? d.nowMin) / 1440) * Math.PI * 2 - Math.PI / 2;
        glow(C + Math.cos(a) * ringR(3), C + Math.sin(a) * ringR(3), 60 * k, pal.accent, 0.12 * introP);
      }
      // Now travels to its new minute instead of jumping; a day change (or reduced motion) jumps.
      if (st.nowShown === null || still || Math.abs(d.nowMin - st.nowShown) > 60) st.nowShown = d.nowMin;
      else if (Math.abs(d.nowMin - st.nowShown) > 0.02) { st.nowShown += (d.nowMin - st.nowShown) * 0.12; busy = true; } else st.nowShown = d.nowMin;
      const now = st.nowShown;
      // Hover blooms: each constellation eases toward lit (1) or rest (0).
      for (const p of d.placed) {
        const target = st.hover === p.key ? 1 : 0;
        const v = st.bloom.get(p.key) ?? 0;
        const next = still ? target : v + (target - v) * 0.28;
        st.bloom.set(p.key, Math.abs(target - next) < 0.01 ? target : next);
        if (Math.abs(target - next) >= 0.01) busy = true;
      }
      const lit = new Map<string, { p: Placed; rings: number[] }>();
      for (const p of d.placed) lit.set(p.key, { p, rings: ringsOf(p) });

      const halo: { x: number; y: number; hue: RGB; b: number }[] = [];
      for (let ring = 0; ring < RINGS; ring++) {
        const R = ringR(ring);
        for (let i = 0; i < POINTS; i++) {
          const a0 = i * 30; const a1 = a0 + 30;
          const ang = ((i + 0.5) / POINTS) * Math.PI * 2 - Math.PI / 2;
          let col: string; let r = 2.1 * k; let off = 0; let hollow = false; let sx = 0; let sy = 0; let ring2: string | null = null;
          const tw = still ? 0.5 : 0.5 + 0.5 * Math.sin((t / 1000) * ((Math.PI * 2) / (7 + ((i * 7 + ring * 3) % 6))) + i * 1.7 + ring * 2.3);
          // Luminance falls off from the core rings outward.
          let base = (0.08 + tw * 0.09) * (1.3 - ring * 0.13) * introP;
          if (ring === 5 && a0 >= d.workStart && a1 <= d.workEnd) base += 0.1 * introP;
          col = rgba(pal.headline, base);

          if (ring < 3 || ring === MEAL_RING) {
            for (const { p, rings } of lit.values()) {
              if (!rings.includes(ring) || !(p.start < a1 && p.end > a0)) continue;
              const born = st.born.get(p.key) ?? 0;
              const prog = still ? 1 : ease((t - born) / SETTLE_MS);
              if (prog < 1) busy = true;
              // Arrivals drift in as particles from a scattered start and settle into place.
              const seed = Math.sin((i + 1) * 12.9898 + (ring + 1) * 78.233) * 43758.5453;
              const jitter = seed - Math.floor(seed);
              off = (1 - prog);
              sx = Math.cos(jitter * Math.PI * 2) * (26 + jitter * 46) * k * off;
              sy = Math.sin(jitter * Math.PI * 2) * (26 + jitter * 46) * k * off;
              off *= 10 * k;
              const b = st.bloom.get(p.key) ?? 0;
              const mix = (a: number, z: number) => a + (z - a) * b;
              const cancelled = p.e.status === 'CANCELLED';
              const isCur = d.current?.key === p.key;
              // Work blocks keep their own hue in every state; state is brightness, size and the
              // accent ring. Meals and breaks are drawn small in the headline tone, a step back.
              const hue = p.meal ? pal.headline : pal.tones[p.tone] ?? pal.body;
              const z = p.meal ? 0.72 : 1;
              if (cancelled) { col = rgba(pal.muted, 0.35 * prog); r = 2.2 * k; }
              else if (isCur) { col = rgba(hue, 0.95 * prog); r = mix(4, 5.2) * k * z; ring2 = rgba(pal.accent, 0.95 * prog); }
              else if (d.gone(p.end)) { col = rgba(hue, mix(p.meal ? 0.3 : 0.38, 0.8) * prog); r = mix(3.4, 4.4) * k * z; }
              else { col = rgba(hue, mix(p.meal ? 0.62 : 0.9, 1) * prog); r = mix(3.7, 4.8) * k * z; }
              // Hover (#123): no ring; the stars glow in their own hue and a line of light joins them (below).
              if (b > 0.02 && !cancelled) halo.push({ x: C + Math.cos(ang) * (R + off) + sx, y: C + Math.sin(ang) * (R + off) + sy, hue, b: b * prog });
              hollow = !p.e.busy && !cancelled;
              break;
            }
          }
          if (ring === MEAL_RING && r <= 2.1 * k && d.free && a0 >= d.free.start && a1 <= d.free.end) {
            col = rgba(pal.ok, 0.55 * introP); r = 2.6 * k;
          }
          const R2 = R + off;
          const x = C + Math.cos(ang) * R2 + sx; const y = C + Math.sin(ang) * R2 + sy;
          ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
          if (hollow) { ctx.strokeStyle = col; ctx.lineWidth = 1.2 * k; ctx.stroke(); }
          else { ctx.fillStyle = col; ctx.fill(); }
          if (ring2) { ctx.beginPath(); ctx.arc(x, y, r + 1.8 * k, 0, Math.PI * 2); ctx.strokeStyle = ring2; ctx.lineWidth = 1.3 * k; ctx.stroke(); }
        }
      }

      // The hovered event as a constellation: a thread of light along its ring through its span,
      // in its own hue, and a soft glow on each of its stars.
      for (const { p, rings } of lit.values()) {
        const b = st.bloom.get(p.key) ?? 0;
        if (b < 0.02 || p.e.status === 'CANCELLED') continue;
        const hue = p.meal ? pal.headline : pal.tones[p.tone] ?? pal.body;
        const a0 = (p.start / 1440) * Math.PI * 2 - Math.PI / 2; const a1 = (Math.min(p.end, 1440) / 1440) * Math.PI * 2 - Math.PI / 2;
        for (const ring of rings) {
          if (!(ring < 3 || ring === MEAL_RING)) continue;
          ctx.beginPath(); ctx.arc(C, C, ringR(ring), a0, Math.max(a1, a0 + 0.02));
          ctx.strokeStyle = rgba(hue, 0.55 * b); ctx.lineWidth = 1.4 * k; ctx.lineCap = 'round';
          ctx.shadowColor = rgba(hue, 0.9 * b); ctx.shadowBlur = 10 * k; ctx.stroke(); ctx.shadowBlur = 0;
        }
      }
      for (const h of halo) glow(h.x, h.y, 16 * k, h.hue, 0.5 * h.b);

      // Deadlines: a small diamond on the fifth ring at the due time.
      for (const e of d.deadlines) {
        if (!e.due) continue;
        const m = minutesOf(e.due);
        const ang = (m / 1440) * Math.PI * 2 - Math.PI / 2; const R = ringR(4);
        const x = C + Math.cos(ang) * R; const y = C + Math.sin(ang) * R; const z = 4.6 * k;
        const past = d.isPast || (d.isToday && m <= now);
        ctx.fillStyle = past ? rgba(pal.muted, 0.6 * introP) : rgba(pal.alert, 0.95 * introP);
        ctx.beginPath(); ctx.moveTo(x, y - z); ctx.lineTo(x + z, y); ctx.lineTo(x, y + z); ctx.lineTo(x - z, y); ctx.closePath(); ctx.fill();
      }

      // Hour labels.
      ctx.font = `400 ${Math.max(10, 11 * k)}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = rgba(pal.muted, introP);
      for (const h of [0, 6, 12, 18]) {
        const ang = (h / 24) * Math.PI * 2 - Math.PI / 2;
        ctx.fillText(String(h).padStart(2, '0'), C + Math.cos(ang) * labelR, C + Math.sin(ang) * labelR);
      }

      // Now: a pulsing accent dot just outside the event rings.
      if (d.isToday) {
        const ang = (now / 1440) * Math.PI * 2 - Math.PI / 2; const R = ringR(3);
        const x = C + Math.cos(ang) * R; const y = C + Math.sin(ang) * R;
        const pulse = still ? 0.6 : 0.5 + 0.5 * Math.sin((t / 1000) * ((Math.PI * 2) / 2.6));
        ctx.fillStyle = rgba(pal.accent, (0.14 + 0.16 * pulse) * introP);
        ctx.beginPath(); ctx.arc(x, y, (13 + 6 * pulse) * k, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = rgba(pal.accent, introP);
        ctx.beginPath(); ctx.arc(x, y, 6 * k, 0, Math.PI * 2); ctx.fill();
      }

      // Centre: the time (or the day) quietly.
      ctx.fillStyle = rgba(pal.headline, introP);
      ctx.font = `900 ${Math.round(40 * k)}px Archivo, system-ui, sans-serif`;
      ctx.fillText(st.center.big, C, C - 6 * k);
      ctx.fillStyle = rgba(pal.muted, introP);
      ctx.font = `400 ${Math.max(10, 10.5 * k)}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.fillText(st.center.small.toUpperCase().split('').join(' '), C, C + 24 * k);
      return busy;
    };

    let raf = 0; let last = 0; let running = false;
    const visible = { page: !document.hidden, view: true };
    const loop = (t: number) => {
      running = false;
      const settling = draw.current(t);
      last = t;
      if (reduce.current || !visible.page || !visible.view) return;
      // At rest (no one has touched the page for a while) the sky holds still and the loop sleeps:
      // an all-day tab costs nothing until the pointer, a key or new data wakes it.
      if (!settling && t - woke > REST_MS) return;
      running = true;
      if (settling) raf = requestAnimationFrame(loop);
      else { timer = window.setTimeout(() => { raf = requestAnimationFrame(loop); }, 1000 / FPS - 4); }
    };
    let timer = 0; let woke = performance.now();
    wakeRef.current = () => { woke = performance.now(); };
    const wake = () => { const was = performance.now() - woke > REST_MS; woke = performance.now(); if (was) kick.current(); };
    kick.current = () => { if (!running) { cancelAnimationFrame(raf); clearTimeout(timer); raf = requestAnimationFrame(loop); } else if (reduce.current) draw.current(performance.now()); };
    const onVis = () => { visible.page = !document.hidden; woke = performance.now(); kick.current(); };
    const onLook = () => { state.current.pal = readPalette(); kick.current(); };
    const onMotion = () => { reduce.current = mq.matches; kick.current(); };
    const scheme = window.matchMedia('(prefers-color-scheme: light)');
    const io = new IntersectionObserver(([e]) => { visible.view = e.isIntersecting; kick.current(); });
    io.observe(c);
    window.addEventListener('pointermove', wake, { passive: true });
    window.addEventListener('keydown', wake);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('secretary:look', onLook);
    scheme.addEventListener('change', onLook);
    mq.addEventListener('change', onMotion);
    document.fonts?.ready.then(() => kick.current());
    kick.current();
    return () => {
      cancelAnimationFrame(raf); clearTimeout(timer); io.disconnect();
      window.removeEventListener('pointermove', wake);
      window.removeEventListener('keydown', wake);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('secretary:look', onLook);
      scheme.removeEventListener('change', onLook);
      mq.removeEventListener('change', onMotion);
      kick.current = () => {};
    };
  }, [size]);

  // Pointer → the event under it, by angle (time) and radius (ring).
  const hit = useCallback((ev: React.PointerEvent | React.MouseEvent): Placed | null => {
    const c = canvas.current; if (!c || !size) return null;
    const b = c.getBoundingClientRect();
    const x = ev.clientX - b.left - size / 2; const y = ev.clientY - b.top - size / 2;
    const r = Math.hypot(x, y);
    if (r < size * 0.13 || r > size * 0.345) return null;
    const m = (((Math.atan2(y, x) + Math.PI / 2) / (Math.PI * 2)) * 1440 + 1440) % 1440;
    const ring = Math.max(0, Math.min(MEAL_RING, Math.round((r / size - 0.165) / 0.052)));
    const at = day.placed.filter((p) => p.start <= m + 10 && p.end >= m - 10);
    const exact = at.find((p) => ringsOf(p).includes(ring));
    if (exact) return exact;
    // Off the lit rings: the nearest block of the same kind (meal ring vs work rings), else none.
    return at.find((p) => p.meal === (ring === MEAL_RING)) ?? (ring < MEAL_RING ? at[0] ?? null : null);
  }, [day.placed, size]);

  const order = day.placed;
  const step = (dir: 1 | -1) => {
    if (!order.length) return;
    const cur = order.findIndex((p) => p.key === hover);
    const base = cur >= 0 ? cur : kbd >= 0 ? kbd : dir === 1 ? -1 : order.length;
    const n = (base + dir + order.length) % order.length;
    setKbd(n); onHover(order[n].key);
  };
  const focused = order.find((p) => p.key === hover);
  // Where the pointer is over the sky, for the label that names the hovered event (#123).
  const [tipAt, setTipAt] = useState<{ x: number; y: number } | null>(null);

  return (
    <div className={s.wrap} ref={wrap}>
      <div
        className={s.sky} tabIndex={order.length ? 0 : -1} role="group"
        aria-label={`Day dial: ${order.length} timed ${order.length === 1 ? 'event' : 'events'}. Arrow keys step through them, Enter opens one. The Agenda view lists the same events.`}
        style={{ width: size || undefined, height: size || undefined }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); step(1); }
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
          else if ((e.key === 'Enter' || e.key === ' ') && focused) { e.preventDefault(); onOpen(focused); }
          else if (e.key === 'Escape') onHover(null);
        }}
        onBlur={() => onHover(null)}
      >
        <canvas
          ref={canvas} className={s.canvas} aria-hidden="true"
          style={{ width: size, height: size }}
          onPointerMove={(e) => {
            const p = hit(e); if ((p?.key ?? null) !== hover) onHover(p?.key ?? null);
            const r = e.currentTarget.getBoundingClientRect(); setTipAt({ x: e.clientX - r.left, y: e.clientY - r.top });
          }}
          onPointerLeave={() => { onHover(null); setTipAt(null); }}
          onClick={(e) => { const p = hit(e); if (p) onOpen(p); }}
          data-pointer={hover ? true : undefined}
        />
        {/* What the hovered (or arrow-key) event is: by the pointer, or under the center from the keyboard. */}
        {focused && (
          <div className={s.tip} aria-hidden="true" data-flip={tipAt && size && tipAt.x > size * 0.6 ? true : undefined}
            style={tipAt ? { left: tipAt.x, top: tipAt.y } : { left: '50%', top: '66%' }} data-kbd={tipAt ? undefined : true}>
            <b>{focused.e.summary || 'Untitled'}</b>
            <span>{hhmm(focused.start)}–{hhmm(focused.end)}{focused.e.location ? ` · ${focused.e.location}` : ''}</span>
          </div>
        )}
      </div>
      <p className="visually-hidden" aria-live="polite">
        {focused ? `${focused.e.summary || 'Untitled'}, ${hhmm(focused.start)} to ${hhmm(focused.end)}` : ''}
      </p>
    </div>
  );
}
