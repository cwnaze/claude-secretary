'use client';

// What the dashboard is reading aloud right now (#133), kept for the whole page session rather than
// by the button that started it: moving to another page (client-side, so the layout and its sound
// stay) keeps it reading, and the NowReading control next to the chat launcher pauses, resumes or
// stops it from any page. One reading at a time: starting another stops the first.

import { useSyncExternalStore } from 'react';
import type { Reader } from './speech';

export type NowReading = { reader: Reader; key: string; label: string; paused: boolean; started: boolean };

let current: NowReading | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

// `key` tells a button whether the reading is its own (the text it reads), so it shows Stop again
// when its page is opened while that reading goes on.
export function startReading(reader: Reader, key: string, label: string) {
  const before = current;
  current = { reader, key, label, paused: false, started: false };
  if (before && before.reader !== reader) before.reader.cancel();
  emit();
}

export const isCurrentReading = (reader: Reader) => current?.reader === reader;

// The reader made its first sound.
export function readingStarted(reader: Reader) {
  if (current?.reader !== reader || current.started) return;
  current = { ...current, started: true };
  emit();
}

// The reader finished or was cancelled: forget it (only if it is still the current one).
export function readingEnded(reader: Reader) {
  if (current?.reader !== reader) return;
  current = null;
  emit();
}

export function pauseReading() {
  if (!current || current.paused) return;
  current.reader.pause();
  current = { ...current, paused: true };
  emit();
}

export function resumeReading() {
  if (!current || !current.paused) return;
  current.reader.resume();
  current = { ...current, paused: false };
  emit();
}

export function stopReading() {
  const r = current?.reader;
  current = null;
  emit();
  r?.cancel();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => current;
const serverSnapshot = () => null;

export function useNowReading(): NowReading | null {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

// A short key for a text: its length and a cheap hash, enough to tell two texts apart on one page.
export function textKey(text: string): string {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `${text.length}:${(h >>> 0).toString(36)}`;
}
