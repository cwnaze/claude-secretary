'use client';

// A panel folded to its label row (#103): for parts of a page that don't need the user right now
// (what was sent, earlier triages). The summary is the panel's label (name left, figure right);
// components/Motion.tsx animates the open and the close like every other fold.
export function Fold({ id, label, figure, open, className, children }: {
  id?: string; label: string; figure?: React.ReactNode; open?: boolean; className?: string; children: React.ReactNode;
}) {
  return (
    <details className={`panel${className ? ` ${className}` : ''}`} id={id} open={open || undefined}>
      <summary><h2 className="plabel"><span>{label}</span>{figure !== undefined && figure !== null && <b>{figure}</b>}</h2></summary>
      {children}
    </details>
  );
}

// One quiet line in place of empty panels: "No drafts held, and you're not waiting on anyone."
export function Quiet({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={`empty quiet${className ? ` ${className}` : ''}`}>{children}</p>;
}

// "a", "a and b", "a, b and c".
export function andList(parts: string[]): string {
  return parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
