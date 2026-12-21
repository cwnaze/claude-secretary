'use client';

import { useLayoutEffect, useRef } from 'react';
import { Field } from '@/lib/particles';
import { handOff } from '@/lib/materialize';
import s from './Message.module.css';

// "Can't reach your vault" → "Can't reach your" + italic "vault". The serif word is the world's
// accent, chosen by rule: the last plain word, never a number, fraction or parenthetical.
export function Headline({ text, className }: { text: string; className?: string }) {
  const words = text.trim().split(/\s+/);
  let i = words.length - 1;
  while (i > 0 && !/^[A-Za-z][A-Za-z'’-]*[.,;:!?]?$/.test(words[i])) i--;
  return <h1 className={className}>{words.slice(0, i).join(' ')}{i > 0 ? ' ' : ''}<em>{words[i]}</em>{i < words.length - 1 ? ` ${words.slice(i + 1).join(' ')}` : ''}</h1>;
}

// A full-page state: setup needed, server down, nothing recorded yet.
export function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="frame">
      <section className={`panel ${s.panel}`}>
        <Headline text={title} className={`display ${s.h}`} />
        <div className={s.body}>{children}</div>
      </section>
    </main>
  );
}

// While a view loads: the page's panels as dim shells, and in them a dot field that drifts in and
// assembles into the panels' lines (a label, then rows), twinkling until the data lands. The
// shells only show after 140 ms, so a fast load never flashes. When the page arrives these stars
// are handed to the overlay sky, which spreads them out and streams them onto the real page's
// elements as they materialize (lib/materialize.ts).
// `width` is the page's own column (Settings 1040px, Time 1180px), so the stars line up where the
// page will be instead of across the whole frame (#65). Layout effects, not effects: the lines are
// measured before the first paint, and the stars are handed on during the commit that replaces
// this loader, before the materialize that starts from them takes its first frame. A passive
// cleanup can run after that frame, and the page then formed from a burst instead (#65).
export function Loading({ label, columns = '1fr 1fr', width }: { label: string; columns?: string; width?: string }) {
  const grid = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const g = grid.current; const c = canvas.current; if (!g || !c) return;
    const f = new Field(c, { idleFps: 12, capacity: 700 });
    const gb = g.getBoundingClientRect();
    let at = { left: gb.left, top: gb.top };
    const rnd = (a: number, b: number) => a + Math.random() * (b - a);
    g.querySelectorAll('.panel').forEach((p, k) => {
      const r = p.getBoundingClientRect();
      const x0 = r.left - gb.left + 28; const y0 = r.top - gb.top + 30; const w = r.width - 56;
      const lines = [0.22, 0.86, 0.64, 0.78, 0.48, 0.7, 0.4].slice(0, k ? 5 : 7);
      lines.forEach((len, li) => {
        const y = y0 + (li ? 34 + li * 30 : 0);
        for (let x = 0; x < w * len; x += 9) {
          f.emit({ x: x0 + x + rnd(-160, 160), y: y + rnd(-120, 120), tx: x0 + x, ty: y, life: rnd(700, 1100), delay: 140 + li * 60 + rnd(0, 160),
            size: li ? 1.4 : 1.7, role: li ? 'muted' : 'headline', alpha: li ? 0.55 : 0.8, curl: rnd(-0.3, 0.3), hold: true });
        }
      });
    });
    const keep = () => { const b = c.getBoundingClientRect(); if (b.width) at = { left: b.left, top: b.top }; };
    window.addEventListener('scroll', keep, { passive: true });
    return () => {
      window.removeEventListener('scroll', keep);
      // Hand the stars on: the page that replaces this one is made from them.
      handOff(f.snapshot(240).map(([x, y]) => [x + at.left, y + at.top] as [number, number]));
      f.destroy();
    };
  }, []);
  return (
    <main className="frame" aria-busy="true" style={width ? { maxWidth: width } : undefined}>
      <p className="visually-hidden" role="status">{label}</p>
      <div className={s.skeleton} style={{ gridTemplateColumns: columns }} aria-hidden="true" ref={grid}>
        <div className="panel" /><div className="panel" />
        <canvas className={s.field} ref={canvas} />
      </div>
    </main>
  );
}
