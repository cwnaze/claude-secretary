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
export function Message({ title, label = 'secretary', children }: { title: string; label?: string; children: React.ReactNode }) {
  return (
    <main className="frame">
      <section className={`panel ${s.panel}`}>
        <p className="plabel"><span>{label}</span></p>
        <Headline text={title} className={`display ${s.h}`} />
        <div className={s.body}>{children}</div>
      </section>
    </main>
  );
}

// Panels holding their place while a view loads: the page's layout, quietly breathing.
export function Loading({ label, columns = '1fr 1fr' }: { label: string; columns?: string }) {
  return (
    <main className="frame" aria-busy="true">
      <p className="visually-hidden" role="status">{label}</p>
      <div className={s.skeleton} style={{ gridTemplateColumns: columns }} aria-hidden="true">
        <div className="panel"><p className="plabel"><span>loading</span></p><i /><i /><i /></div>
        <div className="panel"><p className="plabel"><span>loading</span></p><i /><i /></div>
      </div>
    </main>
  );
}
