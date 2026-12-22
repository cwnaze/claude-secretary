'use client';

import { useEffect } from 'react';
import { Field } from '@/lib/particles';
import { burst, disperse, notePress, pressed } from '@/lib/sky';
import { materializePage, morph, stopMaterialize } from '@/lib/materialize';

// The page-wide motion layer, mounted once in the layout. It watches the DOM instead of every
// component, so each list, fold and outcome on every page moves by the same grammar:
//   - a page that arrives (data landed, a tab or route changed) is made by stars: its elements
//     materialize where they land (lib/materialize.ts);
//   - lists marked [data-rows]: rows that arrive are made by stars the same way, rows that leave come apart,
//     rows that move glide to their new place (FLIP);
//   - <details> folds open and close with a short reveal instead of a jump;
//   - an "ok" outcome bursts stars from the control that caused it;
//   - the last pressed control is remembered (the origin of bursts and the palette wash).
// Everything is skipped under reduced motion and in a hidden tab. It renders nothing.

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
type Pos = { x: number; y: number; w: number; h: number };
const cache = new WeakMap<Element, Map<Element, Pos>>();
const moving = new WeakMap<Element, Animation[]>();

const still = () => document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function measure(c: Element): Map<Element, Pos> {
  const cb = c.getBoundingClientRect();
  const m = new Map<Element, Pos>();
  for (const el of Array.from(c.children)) {
    if ((el as HTMLElement).dataset.ghost !== undefined) continue;
    const r = el.getBoundingClientRect();
    m.set(el, { x: r.left - cb.left - c.clientLeft, y: r.top - cb.top - c.clientTop, w: r.width, h: r.height });
  }
  return m;
}

function stop(el: Element) { for (const a of moving.get(el) ?? []) a.cancel(); moving.delete(el); }
function track(el: Element, a: Animation) {
  const list = moving.get(el) ?? []; list.push(a); moving.set(el, list);
  a.finished.then(() => moving.delete(el), () => {});
}

// A list changed: animate what came, went and moved, then remember the new layout.
function settle(c: HTMLElement, added: Set<Element>, removed: Set<Element>) {
  const prev = cache.get(c);
  for (const el of Array.from(c.children)) stop(el);
  const next = measure(c);
  cache.set(c, next);
  if (!prev || still()) return;
  const came = [...added].filter((el) => el.parentElement === c && !prev.has(el) && !(el as HTMLElement).dataset.ghost);
  const went = [...removed].filter((el) => !el.isConnected && prev.has(el));
  const big = came.length + went.length > 8; // a whole new list (a day change): fade, no fireworks
  const cb = c.getBoundingClientRect();

  for (const el of went) {
    const p = prev.get(el)!;
    const box = { left: cb.left + c.clientLeft + p.x, top: cb.top + c.clientTop + p.y, width: p.w, height: p.h };
    if (!big) disperse(box);
    if (el.tagName === 'TR' || el.tagName === 'TBODY') continue; // table rows can't float; their stars are enough
    const g = el as HTMLElement;
    g.dataset.ghost = '';
    g.setAttribute('aria-hidden', 'true');
    g.inert = true;
    Object.assign(g.style, { position: 'absolute', left: `${p.x}px`, top: `${p.y}px`, width: `${p.w}px`, margin: '0', pointerEvents: 'none' });
    if (getComputedStyle(c).position === 'static') c.style.position = 'relative';
    c.appendChild(g);
    const a = g.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(-8px)', filter: 'blur(2px)' }], { duration: 260, easing: EASE, fill: 'forwards' });
    a.finished.then(() => g.remove(), () => g.remove());
  }

  for (const [el, p] of next) {
    const o = prev.get(el);
    if (!o) continue;
    const dx = o.x - p.x; const dy = o.y - p.y;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    if (Math.abs(dy) > 600) continue;
    track(el, el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 420, easing: EASE }));
  }

  // Arrivals are made by stars gathered nearby (a whole new list, as on a day change, just fades).
  if (!big) { morph(came); return; }
  came.forEach((el, i) => track(el, el.animate(
    [{ opacity: 0, transform: 'translateY(6px)', filter: 'blur(3px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }],
    { duration: 320, delay: Math.min(i, 8) * 24, easing: EASE, fill: 'backwards' },
  )));
}

// Empty states: a few slow stars drift behind the sentence. They drift for 20 s after the state
// appears or the pointer comes near, then rest (the loop sleeps), so an idle tab costs nothing.
const fields = new Map<Element, Field>();
function drift(el: HTMLElement) {
  if (fields.has(el) || fields.size >= 8 || !el.textContent?.trim()) return;
  const c = document.createElement('canvas');
  c.setAttribute('aria-hidden', 'true'); c.dataset.drift = '';
  el.appendChild(c);
  const f = new Field(c, { idleFps: 12, capacity: 40, restAfter: 20000 });
  fields.set(el, f);
  const n = Math.max(8, Math.min(26, Math.round((f.width * f.height) / 2600)));
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2; const v = 3 + Math.random() * 6;
    f.emit({ x: Math.random() * f.width, y: Math.random() * f.height, vx: Math.cos(a) * v, vy: Math.sin(a) * v, mode: 'drift', size: 0.7 + Math.random() * 1.1, role: i % 7 === 0 ? 'accent' : 'headline', alpha: 0.5 });
  }
  el.addEventListener('pointerenter', () => f.wake());
}
function sweep() { for (const [el, f] of fields) if (!el.isConnected || !f.canvas.isConnected) { f.destroy(); fields.delete(el); } }

// Page roots already made by stars: a refetch that flips aria-busy on the same page doesn't redo it.
const arrived = new WeakSet<Element>();
function arrive(page: Element) { if (arrived.has(page)) return; arrived.add(page); materializePage(page); }
// Folds that were inserted already open (Settings' first section, or the one in the URL hash).
// The browser fires their toggle event too, but the page's materialize already forms their
// content, so a second reveal on top of it would be a double entrance (#65).
const born = new WeakSet<Element>();

const OK = '.outcome[data-tone="ok"], [role="status"] > [data-tone="ok"]';

export function Motion() {
  useEffect(() => {
    const lists = new Set<HTMLElement>();
    const ro = new ResizeObserver((es) => { for (const e of es) if (lists.has(e.target as HTMLElement)) cache.set(e.target, measure(e.target)); });
    const adopt = (c: HTMLElement) => { if (lists.has(c)) return; lists.add(c); cache.set(c, measure(c)); ro.observe(c); };
    document.querySelectorAll<HTMLElement>('[data-rows]').forEach(adopt);
    document.querySelectorAll<HTMLElement>('main .empty').forEach(drift);
    const first = document.querySelector('main.frame:not([aria-busy="true"])');
    if (first) arrive(first);

    const mo = new MutationObserver((records) => {
      const touched = new Map<HTMLElement, { added: Set<Element>; removed: Set<Element> }>();
      let ok: Element | null = null;
      let page: Element | null = null;
      const PAGE = 'main.frame:not([aria-busy="true"])';
      for (const r of records) {
        const t = r.target as HTMLElement;
        if (r.type === 'attributes') { if (t.matches(PAGE)) page = t; continue; }
        if (t.nodeType === 1 && t.hasAttribute('data-rows')) {
          let e = touched.get(t); if (!e) touched.set(t, e = { added: new Set(), removed: new Set() });
          r.addedNodes.forEach((n) => { if (n.nodeType === 1) e!.added.add(n as Element); });
          r.removedNodes.forEach((n) => { if (n.nodeType === 1 && !(n as HTMLElement).dataset.ghost) e!.removed.add(n as Element); });
        }
        r.addedNodes.forEach((n) => {
          if (n.nodeType !== 1) return;
          const el = n as HTMLElement;
          if (el.dataset.ghost !== undefined) return;
          if (!page) page = el.matches(PAGE) ? el : el.querySelector(PAGE);
          if (el.hasAttribute('data-rows')) adopt(el);
          el.querySelectorAll?.<HTMLElement>('[data-rows]').forEach(adopt);
          if (!ok) ok = el.matches(OK) ? el : el.querySelector(OK);
          if (el.tagName !== 'CANVAS') { if (el.matches('main .empty')) drift(el); el.querySelectorAll?.<HTMLElement>('main .empty').forEach(drift); }
          if (el.matches('details[open]')) born.add(el);
          el.querySelectorAll?.('details[open]').forEach((d) => born.add(d));
        });
      }
      sweep();
      for (const c of lists) if (!c.isConnected) { lists.delete(c); ro.unobserve(c); }
      // A whole page arriving is materialized as one; its lists just remember their layout.
      if (page && arrived.has(page)) page = null; // already arrived: a refetch, not an arrival
      if (page?.isConnected) { arrive(page); for (const c of touched.keys()) if (c.isConnected) cache.set(c, measure(c)); }
      else for (const [c, { added, removed }] of touched) if (c.isConnected) settle(c, added, removed);
      if (ok && !still()) burst(pressed() ?? ok, 'ok');
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy'] });

    // Remember what was pressed: bursts start there and the palette wash spreads from it.
    const onDown = (e: PointerEvent) => {
      const el = (e.target as Element | null)?.closest?.('button, a, [role="radio"], label, summary') ?? null;
      notePress(el, e.clientX, e.clientY);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const el = document.activeElement;
      if (!el || el === document.body) return;
      const r = el.getBoundingClientRect();
      notePress(el, r.left + r.width / 2, r.top + r.height / 2);
    };

    // Folds: a short reveal on open; on close, the content leaves before the fold shuts.
    const parts = (d: HTMLDetailsElement) => Array.from(d.children).filter((c) => c.tagName !== 'SUMMARY') as HTMLElement[];
    const onSummary = (e: MouseEvent) => {
      const s = (e.target as Element | null)?.closest?.('summary');
      const d = s?.parentElement;
      if (!s || !(d instanceof HTMLDetailsElement) || !d.open || still() || d.dataset.closing) return;
      e.preventDefault();
      d.dataset.closing = '';
      const anims = parts(d).map((p) => p.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-4px)' }], { duration: 160, easing: EASE, fill: 'forwards' }));
      Promise.all(anims.map((a) => a.finished)).catch(() => {}).finally(() => {
        d.open = false; delete d.dataset.closing;
        anims.forEach((a) => a.cancel());
      });
    };
    const onToggle = (e: Event) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement)) return;
      // The mutation observer runs before this queued event, so a fold that mounted open is known.
      if (born.delete(d) || !d.open || still()) return;
      parts(d).forEach((p, i) => p.animate(
        [{ opacity: 0, transform: 'translateY(-6px)', clipPath: 'inset(0 0 100% 0)' }, { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0)' }],
        { duration: 320, delay: i * 30, easing: EASE, fill: 'backwards' },
      ));
    };

    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onSummary, true);
    document.addEventListener('toggle', onToggle, true);
    return () => {
      mo.disconnect(); ro.disconnect(); stopMaterialize();
      for (const f of fields.values()) f.destroy(); fields.clear();
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('click', onSummary, true);
      document.removeEventListener('toggle', onToggle, true);
    };
  }, []);
  return null;
}
