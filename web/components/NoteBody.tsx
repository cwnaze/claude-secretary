import { unlink } from '@/lib/time';
import s from './NoteBody.module.css';

type Block = { kind: 'h' | 'p' | 'ul'; lines: string[] };

// Inline Markdown down to plain text: wikilinks to their label, no emphasis marks, no embeds.
const plain = (t: string) => unlink(t.replace(/!\[\[[^\]]*\]\]/g, '')).replace(/\*\*|__|[*_`]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();

function blocks(md: string): Block[] {
  const out: Block[] = [];
  let cur: Block | null = null;
  for (const raw of md.split('\n')) {
    const line = raw.trimEnd();
    const h = line.match(/^#{1,6}\s+(.*)/);
    const li = line.match(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.*)/);
    if (!line.trim() || /^(```|\||---)/.test(line.trim())) { cur = null; continue; }
    if (h) { out.push({ kind: 'h', lines: [plain(h[1])] }); cur = null; continue; }
    const kind = li ? 'ul' : 'p';
    const text = plain(li ? li[1] : line.replace(/^>\s*(\[![^\]]*\]\s*)?/, ''));
    if (!text) continue;
    if (cur && cur.kind === kind) cur.lines.push(text);
    else { cur = { kind, lines: [text] }; out.push(cur); }
  }
  return out;
}

// A note body rendered as React text. Vault text is untrusted, so no HTML ever goes through.
export function NoteBody({ text }: { text: string }) {
  return (
    <div className={s.body}>
      {blocks(text).map((b, i) =>
        b.kind === 'h' ? <h4 key={i}>{b.lines[0]}</h4>
          : b.kind === 'ul' ? <ul key={i}>{b.lines.map((l, j) => <li key={j}>{l}</li>)}</ul>
          : <p key={i}>{b.lines.join(' ')}</p>)}
    </div>
  );
}
