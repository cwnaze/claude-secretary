import s from './Message.module.css';

// "Can't reach your vault" → "Can't reach your" + italic "vault". The serif word is the world's accent.
export function Headline({ text, className }: { text: string; className?: string }) {
  const i = text.trimEnd().lastIndexOf(' ');
  if (i < 0) return <h1 className={className}><em>{text}</em></h1>;
  return <h1 className={className}>{text.slice(0, i)} <em>{text.slice(i + 1)}</em></h1>;
}

// A full-page state: setup needed, server down, nothing recorded yet.
export function Message({ title, label = 'secretary', children }: { title: string; label?: string; children: React.ReactNode }) {
  return (
    <main className="frame">
      <section className={`panel arrive ${s.panel}`}>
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
