'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SaveError, SaveResult, SettingsView } from './types';
import { pressed, wash } from './sky';

export const THEMES = [
  { id: 'bronze', label: 'Bronze', swatch: ['#241e18', '#e9a177'] },
  { id: 'midnight', label: 'Midnight and aurora', swatch: ['#121a2e', '#5ee6c3'] },
  { id: 'aubergine', label: 'Aubergine and champagne', swatch: ['#211725', '#ff8a6b'] },
  { id: 'deepsea', label: 'Deep sea and citrine', swatch: ['#0f2220', '#e6d55a'] },
] as const;
export const MODES = [
  { id: 'system', label: 'Match the system' },
  { id: 'dark', label: 'Dark' },
  { id: 'light', label: 'Light' },
] as const;
export type ThemeId = (typeof THEMES)[number]['id'];
export type ModeId = (typeof MODES)[number]['id'];
export interface Look { theme: ThemeId; mode: ModeId }

const KEY = 'secretary-theme';
const isTheme = (v: unknown): v is ThemeId => THEMES.some((t) => t.id === v);
const isMode = (v: unknown): v is ModeId => MODES.some((m) => m.id === v);

export function readLook(): Look {
  const d = typeof document !== 'undefined' ? document.documentElement : null;
  const theme = d?.getAttribute('data-theme'); const mode = d?.getAttribute('data-mode');
  return { theme: isTheme(theme) ? theme : 'bronze', mode: isMode(mode) ? mode : 'system' };
}

// Paints the look. `remember` caches it for the pre-paint script (theme-init.js) on the next load.
export function applyLook(look: Look, remember = true) {
  const d = document.documentElement;
  const paint = () => { d.setAttribute('data-theme', look.theme); d.setAttribute('data-mode', look.mode); window.dispatchEvent(new CustomEvent('secretary:look', { detail: look })); };
  const changed = d.getAttribute('data-theme') !== look.theme || d.getAttribute('data-mode') !== look.mode;
  // A change the user just pressed for washes across the page; anything else swaps at once.
  if (changed && pressed(1500)) wash(paint); else paint();
  if (remember) { try { localStorage.setItem(KEY, JSON.stringify(look)); } catch { /* storage blocked */ } }
}

export function lookFrom(values: Record<string, unknown>): Look {
  return { theme: isTheme(values.ui_theme) ? values.ui_theme : 'bronze', mode: isMode(values.ui_mode) ? values.ui_mode : 'system' };
}

// Another part of the page (the top bar or the Settings form) saved Settings.md.
export const SAVED_EVENT = 'secretary:settings-saved';

let view: SettingsView | null = null;
let loading: Promise<SettingsView | null> | null = null;
async function fetchView(): Promise<SettingsView | null> {
  try {
    const r = await fetch('/api/settings', { cache: 'no-store' });
    if (!r.ok) return null;
    view = (await r.json()) as SettingsView;
    return view;
  } catch { return null; }
}

// The top bar's switcher: reads ui_theme / ui_mode from Settings.md once per page load, applies
// them, and saves changes through POST /api/settings with the same version check and validation
// as the Settings page.
export function useLook() {
  const [look, setLook] = useState<Look>({ theme: 'bronze', mode: 'system' });
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    setLook(readLook());
    const onLook = (e: Event) => setLook((e as CustomEvent<Look>).detail);
    const onSaved = (e: Event) => { view = (e as CustomEvent<SettingsView>).detail; };
    window.addEventListener('secretary:look', onLook);
    window.addEventListener(SAVED_EVENT, onSaved);
    loading ??= fetchView();
    loading.then((first) => {
      // The promise holds the view read when the page first loaded. After a save (here or on the
      // Settings page) `view` is newer: use it, or moving to another tab puts the old look back (#62).
      const v = view ?? first;
      if (!v) return;
      setAvailable(true);
      const saved = lookFrom(v.values);
      const now = readLook();
      if (saved.theme !== now.theme || saved.mode !== now.mode) applyLook(saved);
      else { try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* storage blocked */ } }
    });
    return () => { window.removeEventListener('secretary:look', onLook); window.removeEventListener(SAVED_EVENT, onSaved); };
  }, []);

  const save = useCallback(async (next: Look) => {
    const before = readLook();
    applyLook(next);
    setError(null);
    const post = async (v: SettingsView) => fetch('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      body: JSON.stringify({ version: v.version, changes: { ui_theme: next.theme, ui_mode: next.mode } }),
    });
    try {
      let v = view ?? (await fetchView());
      if (!v) throw new Error('offline');
      let res = await post(v);
      // Settings.md changed since it was read (an edit in Obsidian): re-read and try once more.
      if (res.status === 409) { v = await fetchView(); if (v) res = await post(v); }
      const body = await res.json().catch(() => null);
      if (!res.ok || !body) throw new Error((body as Partial<SaveError> | null)?.message || 'not saved');
      view = (body as SaveResult).settings;
      window.dispatchEvent(new CustomEvent(SAVED_EVENT, { detail: view }));
    } catch {
      applyLook(before);
      setError('The look was not saved: the dashboard server did not accept it. Try again from Settings.');
    }
  }, []);

  return { look, save, error, available };
}
