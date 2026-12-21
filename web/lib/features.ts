// GET /api/features (featuresView in lib/dashboard-actions.mjs), and the one-line state each
// Settings section shows on its folded row (#103: in place of the features table that repeated
// the sections). Pure, no imports, so tests load it straight from Node.

export interface Schedule { scheduler: string; supported: boolean; wanted: { kind: string; time: string; times?: string[]; days: number }[]; installed: { kind: string }[]; in_sync: boolean; command: string; remove_command: string }
export interface Features {
  calendar: { status: string; backend: string; feeds: number; apple: boolean; file?: boolean; permission: string };
  email: { status: string; inboxes: { name: string; provider: string; key?: string }[]; permission: string };
  bank: { status: string; env: string; linked: number; last_sync: string | null };
  study: { status: string; school: string; term_name: string };
  engram: { status: string; url?: string };
  time: { status: string; finished: number };
  day_plan?: { status: string; routines: number };
  schedule: Schedule;
}

export type StateTone = 'ok' | 'waiting' | 'alert' | undefined;
export interface SectionState { text: string; tone: StateTone }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const JOB: Record<string, string> = { morning: 'morning brief', evening: 'evening recap', triage: 'inbox triage', bank: 'bank sync', study: 'study scan' };
/** "morning brief at 07:30", "inbox triage at 12:00, 15:00". */
export const jobText = (j: Schedule['wanted'][number]) => `${JOB[j.kind] ?? j.kind} at ${(j.times?.length ? j.times : [j.time]).join(', ')}`;

/** Scheduled jobs on this computer, in a word or two (the Briefings row and its section). */
export function scheduleState(sc: Schedule): SectionState {
  if (!sc.wanted.length) return { text: sc.installed.length ? 'jobs installed, none wanted' : 'nothing scheduled', tone: undefined };
  if (!sc.supported) return { text: 'no scheduler here', tone: undefined };
  if (sc.in_sync) return { text: 'installed', tone: 'ok' };
  return { text: sc.installed.length ? 'out of date' : 'not installed', tone: 'waiting' };
}

/** The sections that sectionStates() gives a state, so Settings can hold their slot while
 *  /api/features loads and the late state moves nothing (#65). A test keeps the two in step. */
export const STATE_SECTIONS = ['calendar', 'briefings', 'connections', 'bank', 'dayplan', 'time'] as const;

/** Each Settings section's state, keyed by the section's id. */
export function sectionStates(f: Features): Record<string, SectionState> {
  const keyless = f.email.inboxes.filter((i) => i.key === 'missing').length;
  const cal = f.calendar;
  return {
    calendar: cal.status === 'not_set_up'
      ? { text: 'file missing', tone: 'alert' }
      : { text: [cal.backend === 'connector' ? 'connected' : 'calendar file', cal.feeds ? plural(cal.feeds, 'feed') : '', cal.apple ? 'apple' : ''].filter(Boolean).join(' · '), tone: 'ok' },
    briefings: scheduleState(f.schedule),
    connections: f.email.status === 'off' ? { text: 'no inbox', tone: undefined }
      : keyless ? { text: 'key missing', tone: 'waiting' }
        : { text: plural(f.email.inboxes.length, 'inbox', 'inboxes'), tone: 'ok' },
    bank: f.bank.status === 'linked' ? { text: `${plural(f.bank.linked, 'bank')} linked`, tone: 'ok' }
      : f.bank.status === 'keys_set' ? { text: 'keys set, no bank', tone: 'waiting' }
        : { text: 'not connected', tone: undefined },
    dayplan: f.day_plan?.status === 'on' ? { text: `on · ${plural(f.day_plan.routines, 'routine')}`, tone: 'ok' } : { text: 'off', tone: undefined },
    time: f.time.status === 'on' ? { text: `on · ${plural(f.time.finished, 'block')} logged`, tone: 'ok' } : { text: 'off', tone: undefined },
  };
}
