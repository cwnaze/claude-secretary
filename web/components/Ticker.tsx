'use client';

import { useEffect, useRef, useState } from 'react';

const ease = (p: number) => 1 - Math.pow(1 - p, 3);

// A figure that counts to its new value when it changes (600 ms, eased), so a sync or a new
// expense reads as movement rather than a swap. Instant on first paint, under reduced motion and
// in a hidden tab; requestAnimationFrame stops by itself when the tab is hidden.
export function Ticker({ value, format, duration = 600 }: { value: number; format: (n: number) => string; duration?: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  const raf = useRef(0);
  useEffect(() => {
    const start = from.current;
    from.current = value;
    if (start === value) return;
    const still = typeof window === 'undefined' || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (still) { setShown(value); return; }
    const t0 = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / duration);
      setShown(start + (value - start) * ease(p));
      if (p < 1) raf.current = requestAnimationFrame(step);
    };
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [value, duration]);
  // Screen readers get the final value at once.
  return <><span aria-hidden="true">{format(shown)}</span><span className="visually-hidden">{format(value)}</span></>;
}
