// The mail client's drawn icons: one 16px grid, 1.5 stroke, round caps, currentColor.
const PATHS: Record<string, string> = {
  inbox: 'M2.5 9.5h3l1 2h3l1-2h3M3.5 3.5h9l1 6v3h-11v-3z',
  star: 'M8 2.2l1.75 3.6 3.95.55-2.86 2.78.68 3.92L8 11.2l-3.52 1.85.68-3.92L2.3 6.35l3.95-.55z',
  clock: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3',
  send: 'M13.5 2.5 2.5 7l4.5 1.8M13.5 2.5 9 13.5 7 8.8M13.5 2.5 7 8.8',
  draft: 'M10.5 2.5l3 3-7.5 7.5H3v-3zM9 4l3 3',
  all: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.5M9.2 7v3.5',
  archive: 'M2.5 3h11v3h-11zM3.5 6v7h9V6M6.5 8.5h3',
  unread: 'M2.5 4h11v8.5h-11zM2.5 4.5 8 9l5.5-4.5',
  read: 'M2.5 6.5 8 3l5.5 3.5v6.5h-11zM2.5 6.8 8 10.5l5.5-3.7',
  reply: 'M6.5 4 2.5 7.5l4 3.5M2.5 7.5h6.5a4.5 4.5 0 0 1 4.5 4.5v.5',
  replyAll: 'M8.5 4 4.5 7.5l4 3.5M5.5 4 1.5 7.5l4 3.5M4.5 7.5h5a4.5 4.5 0 0 1 4.5 4.5v.5',
  forward: 'M9.5 4l4 3.5-4 3.5M13.5 7.5H7A4.5 4.5 0 0 0 2.5 12v.5',
  refresh: 'M13 5.5A5.5 5.5 0 0 0 3 6M3 2.5V6h3.5M3 10.5A5.5 5.5 0 0 0 13 10M13 13.5V10H9.5',
  search: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.3 10.3 13.5 13.5',
  clip: 'M12.5 7.5 8 12a3 3 0 0 1-4.2-4.2l4.7-4.7a2 2 0 0 1 2.8 2.8L6.6 10.6a1 1 0 0 1-1.4-1.4L9.5 5',
  pen: 'M10.5 2.5l3 3-7.5 7.5H3v-3z',
  back: 'M7 3.5 2.5 8 7 12.5M2.5 8h11',
  x: 'M4 4l8 8M12 4l-8 8',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10 6h.01',
  shield: 'M8 2l5 2v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4z',
  check: 'M3.5 8.5l3 3 6-7',
  keyboard: 'M1.5 4h13v8h-13zM4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6',
  expand: 'M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9',
  minus: 'M3.5 8h9',
  up: 'M4 10l4-4 4 4',
  down: 'M4 6l4 4 4-4',
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, filled = false, size = 16 }: { name: IconName; filled?: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" focusable="false"
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={name === 'more' ? 2.4 : 1.5} strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}
