// sec's argument parser. Shared with the guard hook (lib/guard.mjs) so the hook reads a
// command line exactly as sec will: `--flag value` takes the next word as its value unless
// it starts with `--`, so `sec --to x email send` has positionals [email, send]. No imports,
// so the hook stays cheap.

export const MULTI_FLAGS = ['set', 'field', 'tag', 'where'];

export function parseArgs(argv) {
  const pos = []; const flags = {}; const multi = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      let [k, v] = a.slice(2).split(/=(.*)/s);
      if (v === undefined) {
        const nx = argv[i + 1];
        if (nx !== undefined && !nx.startsWith('--')) { v = nx; i++; } else v = true;
      }
      if (MULTI_FLAGS.includes(k)) (multi[k] ||= []).push(v);
      else flags[k] = v;
    } else pos.push(a);
  }
  return { pos, flags, multi };
}
