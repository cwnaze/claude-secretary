'use client';

import { useEffect, useRef, type MutableRefObject } from 'react';

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking';

// A particle sphere in the palette's role colours. At rest it breathes; listening, it swells and
// ripples with the mic level; thinking, it swirls; speaking, it pulses on each spoken word.
// Reduced motion: one still frame plus a ring that shows the level. Paused while hidden; capped fps.
export function VoiceOrb({ state, level, pulse, size, count = 360, label }: {
  state: OrbState;
  level: MutableRefObject<number>;
  pulse: MutableRefObject<number>;
  size: number;
  count?: number;
  label?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = size * dpr; canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Points spread evenly over a sphere (Fibonacci lattice), each with its own phase.
    const pts = Array.from({ length: count }, (_, i) => {
      const y = 1 - (2 * (i + 0.5)) / count;
      const r = Math.sqrt(1 - y * y);
      const th = i * Math.PI * (3 - Math.sqrt(5));
      return { x: Math.cos(th) * r, y, z: Math.sin(th) * r, ph: (i * 0.618) % 1 };
    });

    let colors = { accent: '#e9a177', headline: '#d9c4a3', muted: '#a19280' };
    const readColors = () => {
      const cs = getComputedStyle(canvas);
      colors = {
        accent: cs.getPropertyValue('--accent').trim() || colors.accent,
        headline: cs.getPropertyValue('--headline').trim() || colors.headline,
        muted: cs.getPropertyValue('--muted').trim() || colors.muted,
      };
    };
    readColors();
    const mo = new MutationObserver(readColors);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    scheme.addEventListener?.('change', readColors);

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    const fps = size > 80 ? 30 : 20;
    let raf = 0; let last = 0; let spin = 0; let swirl = 0; let swell = 0; let beat = 0; let visible = true;
    const start = performance.now();

    function draw(t: number, still: boolean) {
      const st = stateRef.current;
      const lv = st === 'listening' ? level.current : 0;
      if (!still) {
        spin += st === 'thinking' ? 0.035 : 0.006;
        swirl += ((st === 'thinking' ? 1 : 0) - swirl) * 0.06;
        swell += (lv - swell) * 0.25;
        beat = Math.max(pulse.current, beat * 0.9);
        pulse.current *= 0.85;
      }
      const R = size * 0.34;
      const breathe = still ? 0 : Math.sin(t * 1.2) * 0.025;
      const base = R * (1 + breathe + swell * 0.28 + (st === 'speaking' ? beat * 0.12 : 0));
      ctx!.clearRect(0, 0, size, size);
      const cx = size / 2; const cy = size / 2;
      const cos = Math.cos(spin); const sin = Math.sin(spin);
      const tilt = 0.35; const ct = Math.cos(tilt); const stl = Math.sin(tilt);
      const dot = Math.max(0.8, size / 150);
      const lit = st === 'listening' || st === 'speaking';
      for (const p of pts) {
        // swirl: latitude bands turn at different speeds while thinking
        const a = swirl * Math.sin(p.y * 3 + t * 2) * 0.6;
        const ca = Math.cos(a); const sa = Math.sin(a);
        let x = p.x * ca - p.z * sa; let z = p.x * sa + p.z * ca;
        const x2 = x * cos - z * sin; z = x * sin + z * cos; x = x2;
        const y = p.y * ct - z * stl; z = p.y * stl + z * ct;
        const ripple = still ? 0 : swell * 0.16 * Math.sin(p.y * 7 + t * 9 + p.ph * 6) + (st === 'speaking' ? beat * 0.06 * Math.sin(p.ph * 12 + t * 14) : 0);
        const r = base * (1 + ripple);
        const depth = (z + 1) / 2; // 0 back, 1 front
        ctx!.globalAlpha = 0.18 + depth * 0.72;
        ctx!.fillStyle = lit && p.ph > 0.55 ? colors.accent : depth > 0.5 ? colors.headline : colors.muted;
        ctx!.beginPath();
        ctx!.arc(cx + x * r, cy + y * r, dot * (0.6 + depth * 0.8), 0, Math.PI * 2);
        ctx!.fill();
      }
      ctx!.globalAlpha = 1;
      if (still && st === 'listening') {
        // reduced motion: the level as a ring instead of motion
        ctx!.strokeStyle = colors.accent; ctx!.lineWidth = Math.max(1.5, size / 80);
        ctx!.beginPath(); ctx!.arc(cx, cy, R * (1.12 + level.current * 0.3), 0, Math.PI * 2); ctx!.stroke();
      }
    }

    function loop(now: number) {
      raf = requestAnimationFrame(loop);
      if (!visible || document.hidden) return;
      const still = reduce.matches;
      if (still && stateRef.current !== 'listening') { if (now - last > 500) { last = now; draw(0, true); } return; }
      if (now - last < 1000 / (still ? 10 : fps)) return;
      last = now;
      draw((now - start) / 1000, still);
    }
    draw(0, reduce.matches);
    raf = requestAnimationFrame(loop);
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; });
    io.observe(canvas);
    return () => { cancelAnimationFrame(raf); io.disconnect(); mo.disconnect(); scheme.removeEventListener?.('change', readColors); };
  }, [size, count, level, pulse]);

  return <canvas ref={ref} style={{ width: size, height: size, display: 'block' }} role="img" aria-label={label ?? `Secretary is ${state === 'idle' ? 'ready' : state}`} />;
}
