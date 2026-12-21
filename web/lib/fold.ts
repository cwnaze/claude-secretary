// Folded sections (#103): which ones start open, and which ones hold a given setting. Pure, no
// imports, so tests load it straight from Node.

/** The section a URL hash names ("#voice" → "voice"), or null when it names none of `ids`. */
export function sectionFromHash(hash: string, ids: readonly string[]): string | null {
  let id = hash.replace(/^#/, '').trim();
  try { id = decodeURIComponent(id); } catch { return null; }
  return ids.includes(id) ? id : null;
}

/** The sections open when the page loads: the one in the hash, or else the first (most used) one. */
export function initialOpen(hash: string, ids: readonly string[]): string[] {
  const id = sectionFromHash(hash, ids);
  return id ? [id] : ids.length ? [ids[0]] : [];
}

/** The sections that own any of `keys` (unsaved edits, errors from a save), in `owner`'s order. */
export function sectionsOf(keys: Iterable<string>, owner: Readonly<Record<string, string>>): string[] {
  const out = new Set<string>();
  for (const k of keys) { const s = owner[k]; if (s) out.add(s); }
  return [...out];
}
