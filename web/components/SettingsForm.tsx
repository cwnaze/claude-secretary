'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { InboxKey, ScheduleRow, VoiceKey } from './Features';
import { ReadAloud } from './ReadAloud';
import { BankPanel } from './Bank';
import { VoicePicker } from './VoicePicker';
import { THEMES, MODES, SAVED_EVENT, applyLook, lookFrom } from '@/lib/theme';
import { useApi } from '@/lib/useApi';
import { type Features, type SectionState, STATE_SECTIONS, sectionStates } from '@/lib/features';
import { initialOpen, sectionFromHash, sectionsOf } from '@/lib/fold';
import type { InboxSetting, SaveError, SaveResult, SettingValue, SettingsView } from '@/lib/types';
import s from './SettingsForm.module.css';

type Option = { value: string; label: string; hint?: string; swatch?: readonly [string, string] };
type Field =
  | { key: string; label: string; hint?: string; kind: 'text' | 'time' | 'tz' | 'list' | 'days' | 'bool' | 'voice' | 'rate'; placeholder?: string; clearable?: boolean }
  | { key: string; label: string; hint?: string; kind: 'number'; unit: string }
  | { key: string; label: string; hint?: string; kind: 'choice'; options: Option[] }
  | { key: string; label: string; hint?: string; kind: 'multi'; options: Option[] };

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_LABEL: Record<string, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

const LEVELS: Option[] = [
  { value: 'off', label: 'Off', hint: 'Claude only drafts. You send it yourself.' },
  { value: 'ask', label: 'Ask', hint: 'Claude shows you exactly what it will do and waits for your yes.' },
  { value: 'auto', label: 'Auto', hint: 'Claude acts without asking. Every action is still written to the log.' },
];
const OUTBOUND = ['permission_send_email', 'permission_send_invites', 'permission_contact_people'];

const PERMISSIONS: Field[] = [
  {
    key: 'email_mode', label: 'Email mode', kind: 'choice', options: [
      { value: 'normal', label: 'Normal', hint: 'Sending follows the Send email setting below.' },
      { value: 'draft_only', label: 'Draft only', hint: 'Locked to drafts: nothing can send email, whatever Send email says. Drafts still work, from the inbox and the chat.' },
    ],
  },
  { key: 'permission_send_email', label: 'Send email', hint: 'Replies, recaps and nudges. Locked to Off while Email mode is Draft only.', kind: 'choice', options: LEVELS },
  { key: 'permission_send_invites', label: 'Send calendar invites', hint: 'Invitations that reach other people.', kind: 'choice', options: LEVELS },
  { key: 'permission_contact_people', label: 'Message people', hint: 'Slack, SMS and other channels.', kind: 'choice', options: LEVELS },
  { key: 'permission_manage_calendar', label: 'Change your calendar', hint: 'Create, move or delete your own events.', kind: 'choice', options: LEVELS },
];

const PROFILE: Field[] = [
  { key: 'name', label: 'Your name', hint: 'How drafts are signed and how Claude refers to you.', kind: 'text' },
  { key: 'timezone', label: 'Time zone', hint: 'Every date and time is read in this zone.', kind: 'tz', placeholder: 'America/New_York' },
  { key: 'tone', label: 'Writing tone', hint: 'The voice Claude uses for drafts.', kind: 'text' },
  { key: 'signature', label: 'Email signature', hint: 'Added to the end of email drafts. Leave blank for none.', kind: 'text' },
  { key: 'vips', label: 'VIPs', hint: 'Names or email addresses that always come first. Separate with commas.', kind: 'list' },
];

const DAY: Field[] = [
  { key: 'work_days', label: 'Working days', hint: 'Days meetings may be booked.', kind: 'days' },
  { key: 'work_start', label: 'Day starts', kind: 'time' },
  { key: 'work_end', label: 'Day ends', kind: 'time' },
  { key: 'hard_stop', label: 'Hard stop', hint: 'Nothing is booked after this, even when you allow after-hours.', kind: 'time' },
  { key: 'default_meeting_min', label: 'Default meeting length', kind: 'number', unit: 'min' },
  { key: 'meeting_buffer_min', label: 'Gap around meetings', hint: 'Kept free on each side of existing events when finding time.', kind: 'number', unit: 'min' },
  { key: 'all_day_is_busy', label: 'All-day events block time', hint: 'Off means all-day events (holidays, trips) leave the day open.', kind: 'bool' },
];

const CAL_BACKEND: Field = {
  key: 'calendar_backend', label: 'Calendar', kind: 'choice', options: [
    { value: 'remote-ics', label: 'Calendar file', hint: 'Claude edits a local .ics file and uploads it, for subscriptions like Apple Calendar.' },
    { value: 'connector', label: 'Connected calendar', hint: 'Claude uses a calendar connected in Claude (Google, Outlook).' },
  ],
};
const CAL_FILE: Field[] = [
  { key: 'calendar_file', label: 'Calendar file', hint: 'Path to the master .ics file on this computer.', kind: 'text' },
  { key: 'calendar_public_url', label: 'Public URL', hint: 'The address calendar apps subscribe to. Optional.', kind: 'text', placeholder: 'https://' },
  { key: 'calendar_bucket', label: 'Bucket', hint: 'Fills {bucket} in the upload command.', kind: 'text' },
  { key: 'calendar_key', label: 'Object key', hint: 'Fills {key} in the upload command.', kind: 'text', placeholder: 'calendar.ics' },
];
const APPLE: Field = {
  key: 'calendar_apple', label: 'Apple Calendar', kind: 'choice', options: [
    { value: 'off', label: 'Off' },
    { value: 'macos', label: 'Read on this Mac', hint: 'Events in Calendar.app count as busy time. Other computers skip this.' },
  ],
};
const APPLE_NAMES: Field = { key: 'calendar_apple_names', label: 'Only these calendars', hint: 'Calendar names, separated by commas. Leave blank to read them all.', kind: 'list' };

const BRIEFINGS: Field[] = [
  { key: 'briefing_morning', label: 'Morning brief', hint: 'What to do today. Clear it to skip.', kind: 'time', clearable: true },
  { key: 'briefing_evening', label: 'Evening recap', hint: 'What got done, what is left, tomorrow. Clear it to skip.', kind: 'time', clearable: true },
  { key: 'briefing_days', label: 'On these days', kind: 'days' },
  { key: 'triage_every_hours', label: 'Triage the inbox every', hint: 'During work hours on work days, when an inbox is set up. 0 triages only with the morning and evening briefs.', kind: 'number', unit: 'hours' },
];

const TIME: Field[] = [
  { key: 'time_tracking', label: 'Track start and finish', hint: 'Shows Start and Finish on the block you are in, and logs the times in your vault.', kind: 'bool' },
  {
    key: 'time_group_by', label: 'Group tasks by', kind: 'choice', options: [
      { value: 'summary', label: 'Title', hint: 'The title without numbers: Homework 4 and Homework 5 count as one kind.' },
      { value: 'prefix', label: 'Prefix', hint: 'The part before a colon or dash: Lecture 12: Entropy counts as Lecture.' },
      { value: 'code', label: 'Course code', hint: 'A code like PHY2048 in the title. Titles without one fall back to Title.' },
      { value: 'tag', label: 'Tag', hint: 'A #tag in the title. Titles without one fall back to Title.' },
    ],
  },
  { key: 'time_min_samples', label: 'Estimate after', hint: 'Finished blocks of a kind needed before Claude sizes new ones from them.', kind: 'number', unit: 'blocks' },
  {
    key: 'time_pull_next', label: 'Starting the next task early', kind: 'choice', options: [
      { value: 'keep_end', label: 'Keep its end', hint: 'The next block starts now and still ends when it was going to.' },
      { value: 'keep_length', label: 'Keep its length', hint: 'The next block keeps its length, and the blocks right after it move up too.' },
    ],
  },
];

// Minute-by-minute day plan (#70): off by default; the rest only matters when it's on.
const DAY_PLAN: Field[] = [
  { key: 'day_planning', label: 'Plan my whole day', hint: 'Lays out wake to bed to the minute on Today and in the morning brief, with your routines around the calendar. New blocks never land on them.', kind: 'choice', options: [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }] },
  { key: 'day_wake', label: 'Wake up', hint: 'On working days.', kind: 'time' },
  { key: 'day_bed', label: 'Bedtime', hint: 'On working days.', kind: 'time' },
  { key: 'day_wake_weekend', label: 'Wake up, other days', kind: 'time' },
  { key: 'day_bed_weekend', label: 'Bedtime, other days', kind: 'time' },
  { key: 'day_routines', label: 'Routines', hint: 'Separate with commas, each like "Lunch 30-45 11:30-13:30", "Shower 15 after wake" or "Wind down 30 before bed".', kind: 'list' },
  { key: 'day_travel_min', label: 'Travel time', hint: 'Kept free before and after events that have a place.', kind: 'number', unit: 'min' },
];

const CONNECTOR: Option[] = [{ value: 'connector', label: 'Connected' }, { value: 'none', label: 'None' }];
const EMAIL_BACKEND: Field = {
  key: 'email_backend', label: 'Email', kind: 'choice', options: [
    { value: 'connector', label: 'Connected', hint: 'An email connector set up in Claude, such as Gmail.' },
    { value: 'resend', label: 'Resend', hint: 'Send and receive through Resend with your own domain.' },
    { value: 'none', label: 'None' },
  ],
};
const RESEND_FROM: Field = { key: 'resend_from', label: 'Send from', hint: 'An address on a domain verified in Resend.', kind: 'text', placeholder: 'Your Name <you@your-domain.com>' };
const CONNECTIONS: Field[] = [
  { key: 'messaging_backend', label: 'Messaging', hint: 'A messaging connector such as Slack.', kind: 'choice', options: CONNECTOR },
];

const VAULT: Field[] = [
  {
    key: 'organize_by', label: 'Organise notes by', kind: 'choice', options: [
      { value: 'folders', label: 'Folders', hint: 'New notes go in sub-folders: Follow-ups, People and so on.' },
      { value: 'tags', label: 'Tags', hint: 'New notes sit in one folder, grouped by tag. Existing notes stay where they are.' },
    ],
  },
  { key: 'tag_prefix', label: 'Tag prefix', hint: 'Notes are tagged <prefix>/followup, <prefix>/person and so on.', kind: 'text' },
  { key: 'currency', label: 'Currency', hint: 'Default currency for expenses.', kind: 'text', placeholder: 'USD' },
  { key: 'keep_in_touch_days', label: 'Keep in touch every', hint: 'Suggested cadence when adding a person.', kind: 'number', unit: 'days' },
];

const LOOK: Field[] = [
  { key: 'ui_theme', label: 'Palette', hint: 'Also on the dots in the top bar.', kind: 'choice', options: THEMES.map((t) => ({ value: t.id, label: t.label.split(' and ')[0], swatch: t.swatch })) },
  { key: 'ui_mode', label: 'Light or dark', kind: 'choice', options: MODES.map((m) => ({ value: m.id, label: m.id === 'system' ? 'System' : m.label, hint: m.id === 'system' ? 'Follows your computer’s light or dark setting.' : undefined })) },
  { key: 'dial_break_words', label: 'Meals and breaks', hint: 'Title words that mark a meal or break. Those blocks sit on the day dial’s outer ring. Separate with commas.', kind: 'list' },
];

const VOICE: Field = {
  key: 'voice', label: 'Talk to your secretary', kind: 'choice', options: [
    { value: 'off', label: 'Off', hint: 'The chat button still works by typing.' },
    { value: 'on', label: 'On', hint: 'Talk and hear replies in the chat. Your browser turns speech into text: Chrome sends audio to Google, Safari to Apple. Nothing is recorded.' },
  ],
};
const VOICE_MORE: Field[] = [
  { key: 'voice_handsfree', label: 'Hands-free', hint: 'Keeps listening after each reply, so you can just keep talking.', kind: 'bool' },
];
// Reading aloud (1.2.0): which voice reads briefings and replies.
const TTS: Field = {
  key: 'tts_provider', label: 'Read aloud with', kind: 'choice', options: [
    { value: 'browser', label: 'Browser', hint: 'The voices this browser has. Free, and nothing leaves the page. Only the dashboard can use it.' },
    { value: 'kokoro', label: 'Kokoro', hint: 'The open-weight Kokoro model on your own computer, through a Kokoro server. Free and private.' },
    { value: 'elevenlabs', label: 'ElevenLabs', hint: 'ElevenLabs’ cloud voices. The text goes to ElevenLabs and uses your account’s credits.' },
  ],
};
const TTS_BROWSER: Field[] = [
  { key: 'voice_name', label: 'Voice', hint: 'The voices this browser has. Other browsers use their default.', kind: 'voice' },
];
const TTS_KOKORO: Field[] = [
  { key: 'tts_kokoro_url', label: 'Kokoro server', hint: 'Start one with: docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest', kind: 'text', placeholder: 'http://127.0.0.1:8880' },
  { key: 'tts_kokoro_voice', label: 'Kokoro voice', hint: 'Such as af_heart, af_bella, am_michael or bf_emma.', kind: 'text', placeholder: 'af_heart' },
];
const TTS_ELEVEN: Field[] = [
  { key: 'tts_elevenlabs_voice_id', label: 'ElevenLabs voice ID', hint: 'Shown on the voice’s page in ElevenLabs.', kind: 'text' },
  { key: 'tts_elevenlabs_model', label: 'ElevenLabs model', kind: 'text', placeholder: 'eleven_multilingual_v2' },
];
const TTS_MORE: Field[] = [
  { key: 'voice_rate', label: 'Speaking speed', kind: 'rate' },
  { key: 'tts_fallback', label: 'Fall back when a voice fails', hint: 'If ElevenLabs fails or runs out of credits, Kokoro reads instead, then the browser voice. Each fallback is written to the log.', kind: 'bool' },
  { key: 'tts_read_briefings', label: 'Read briefings aloud in Claude Code', hint: 'Plays a brief you ask for in Claude Code (needs Kokoro or ElevenLabs). Never in scheduled runs.', kind: 'bool' },
];
const TTS_KEYS = ['tts_provider', 'voice_name', 'voice_rate', 'tts_fallback', ...TTS_KOKORO.map((f) => f.key), ...TTS_ELEVEN.map((f) => f.key)];

const NEWS: Field = {
  key: 'news', label: 'News in the morning brief', kind: 'choice', options: [
    { value: 'off', label: 'Off' },
    { value: 'on', label: 'On', hint: 'The last 24 hours per topic from the GDELT Project, with each outlet marked left, center or right by AllSides ratings, so stories covered across the spectrum come first.' },
  ],
};
// Same keys as PRESETS in lib/news.mjs.
const NEWS_MORE: Field[] = [
  {
    key: 'news_topics', label: 'Topics', hint: 'Up to 8 topics in all, with your own below.', kind: 'multi', options: [
      { value: 'us', label: 'US news' }, { value: 'world', label: 'Breaking world news' }, { value: 'politics', label: 'US politics' },
      { value: 'ai', label: 'AI' }, { value: 'tech', label: 'Technology' }, { value: 'security', label: 'Cybersecurity' },
      { value: 'trade', label: 'Global trade' }, { value: 'business', label: 'Business and markets' }, { value: 'science', label: 'Science' },
      { value: 'health', label: 'Health' }, { value: 'climate', label: 'Climate' },
    ],
  },
  { key: 'news_custom_topics', label: 'Your own topics', hint: 'Each is searched as one phrase, such as global supply chain. Separate with commas.', kind: 'list' },
  { key: 'news_stories_per_topic', label: 'Stories per topic', kind: 'number', unit: 'stories' },
];

const ALL_FIELDS = [...LOOK, ...PERMISSIONS, ...PROFILE, ...DAY, ...DAY_PLAN, CAL_BACKEND, ...CAL_FILE, APPLE, APPLE_NAMES, ...BRIEFINGS, NEWS, ...NEWS_MORE, ...TIME, VOICE, ...VOICE_MORE, TTS, ...TTS_BROWSER, ...TTS_KOKORO, ...TTS_ELEVEN, ...TTS_MORE, EMAIL_BACKEND, RESEND_FROM, ...CONNECTIONS, ...VAULT];
const LABEL = Object.fromEntries(ALL_FIELDS.map((f) => [f.key, f.label])) as Record<string, string>;
// Lists typed as comma-separated text. Other list values (the day pickers) are edited in `draft` (#61).
const TEXT_LISTS = new Set(ALL_FIELDS.filter((f) => f.kind === 'list').map((f) => f.key));
LABEL.calendar_feeds = 'Other calendars';
// The page's sections, in order, and the settings each one holds (#103): every section folds to
// its row, the first (or the one in the URL hash) starts open, and a section opens by itself when
// a save reports an error in one of its settings.
const SECTIONS: { id: string; keys: string[] }[] = [
  { id: 'permissions', keys: PERMISSIONS.map((f) => f.key) },
  { id: 'profile', keys: PROFILE.map((f) => f.key) },
  { id: 'day', keys: DAY.map((f) => f.key) },
  { id: 'calendar', keys: [CAL_BACKEND, ...CAL_FILE, APPLE, APPLE_NAMES].map((f) => f.key).concat('calendar_feeds') },
  { id: 'briefings', keys: BRIEFINGS.map((f) => f.key) },
  { id: 'news', keys: [NEWS, ...NEWS_MORE].map((f) => f.key) },
  { id: 'voice', keys: [TTS, ...TTS_BROWSER, ...TTS_KOKORO, ...TTS_ELEVEN, ...TTS_MORE, VOICE, ...VOICE_MORE].map((f) => f.key) },
  { id: 'dayplan', keys: DAY_PLAN.map((f) => f.key) },
  { id: 'time', keys: TIME.map((f) => f.key) },
  { id: 'connections', keys: [EMAIL_BACKEND, RESEND_FROM, ...CONNECTIONS].map((f) => f.key).concat('email_inboxes', 'email_default_inbox') },
  { id: 'bank', keys: [] },
  { id: 'vault', keys: VAULT.map((f) => f.key) },
  { id: 'look', keys: LOOK.map((f) => f.key) },
];
const SECTION_IDS = SECTIONS.map((x) => x.id);
const OWNER: Record<string, string> = Object.fromEntries(SECTIONS.flatMap((x) => x.keys.map((k) => [k, x.id])));
LABEL.email_inboxes = 'Email inboxes';
LABEL.email_default_inbox = 'Default inbox';

// One inbox being edited; addresses stay as typed text until saved.
type InboxDraft = { name: string; provider: string; from: string; addresses: string; server: string; key?: InboxSetting['key'] };
const PROVIDERS: Option[] = [
  { value: 'connector', label: 'Connected', hint: 'An email connector set up in Claude, such as Gmail or Outlook.' },
  { value: 'resend', label: 'Resend', hint: 'Send and receive through Resend with your own domain.' },
];
const toDraft = (i: InboxSetting): InboxDraft => ({ ...i, addresses: i.addresses.join(', ') });
const fromDraft = (i: InboxDraft) => ({
  name: i.name.trim().toLowerCase(), provider: i.provider, addresses: splitList(i.addresses),
  from: i.provider === 'connector' ? '' : i.from.trim(), server: i.provider === 'connector' ? i.server.trim() : '',
});

const splitList = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Server errors read "<key> must be…" or "<key>: …"; pin each to its field.
function errorKey(msg: string): string | null {
  const m = /^([a-z_]+)(:|\s)/.exec(msg);
  return m && (m[1] in LABEL) ? m[1] : null;
}

let zones: string[] | null = null;
function timeZones(): string[] {
  if (!zones) { try { zones = (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf('timeZone'); } catch { zones = []; } }
  return zones;
}

type Load = { status: 'loading' } | { status: 'ready'; view: SettingsView } | { status: 'not_set_up' } | { status: 'offline' };
type Notice = { tone: 'ok' | 'alert'; text: string; errors?: string[]; reload?: boolean } | null;

export function SettingsForm() {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [draft, setDraft] = useState<Record<string, SettingValue>>({});
  const [listText, setListText] = useState<Record<string, string>>({});
  const [keepFeeds, setKeepFeeds] = useState<number[]>([]);
  const [newFeed, setNewFeed] = useState('');
  const [addFeeds, setAddFeeds] = useState<string[]>([]);
  const [inboxes, setInboxes] = useState<InboxDraft[]>([]);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [open, setOpen] = useState<string[]>([]);
  const firstLoad = useRef(true);
  const [saves, setSaves] = useState(0);
  const feat = useApi<Features>('/api/features', saves);
  const toggle = useCallback((id: string, isOpen: boolean) => setOpen((o) => (isOpen ? (o.includes(id) ? o : [...o, id]) : o.filter((x) => x !== id))), []);
  const reveal = useCallback((ids: string[]) => setOpen((o) => [...o, ...ids.filter((x) => !o.includes(x))]), []);

  const reset = useCallback((view: SettingsView) => {
    setDraft(view.values);
    setListText(Object.fromEntries(Object.entries(view.values).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as string[]).join(', ')])));
    setKeepFeeds(view.calendar_feeds.map((_, i) => i));
    setAddFeeds([]); setNewFeed('');
    setInboxes((view.inboxes ?? []).map(toDraft));
  }, []);

  const fetchView = useCallback(async () => {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (res.status === 503) return setLoad({ status: 'not_set_up' });
      if (!res.ok) return setLoad({ status: 'offline' });
      const view = (await res.json()) as SettingsView;
      // The first time only: open the section the URL names (/settings#voice), or the first one.
      if (firstLoad.current) { firstLoad.current = false; setOpen(initialOpen(window.location.hash, SECTION_IDS)); }
      reset(view); setLoad({ status: 'ready', view });
    } catch { setLoad({ status: 'offline' }); }
  }, [reset]);

  useEffect(() => { fetchView(); }, [fetchView]);

  const view = load.status === 'ready' ? load.view : null;

  // Only changed keys are sent, so edits made in Obsidian to other keys are never overwritten.
  const changes = useMemo(() => {
    if (!view) return {} as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, orig] of Object.entries(view.values)) {
      const v = Array.isArray(orig) && TEXT_LISTS.has(k) && k in listText ? splitList(listText[k]) : draft[k];
      if (!same(v, orig)) out[k] = v;
    }
    const allKept = keepFeeds.length === view.calendar_feeds.length;
    if (!allKept || addFeeds.length) out.calendar_feeds = { keep: keepFeeds, add: addFeeds };
    const nextInboxes = inboxes.map(fromDraft);
    if (!same(nextInboxes, (view.inboxes ?? []).map((i) => fromDraft(toDraft(i))))) out.email_inboxes = nextInboxes;
    return out;
  }, [view, draft, listText, keepFeeds, addFeeds, inboxes]);
  const dirty = Object.keys(changes);

  useEffect(() => {
    if (!dirty.length) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty.length]);

  const fieldErrors = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const e of notice?.errors ?? []) { const k = errorKey(e); if (k) (out[k] ??= []).push(e); }
    return out;
  }, [notice]);

  // Preview the look while choosing it; leaving without saving puts the saved one back. Only a
  // choice that differs from the saved look is painted here: on load the top bar applies the saved
  // look itself, and repainting it here as the page formed recoloured the stars mid-flight (#65).
  const savedLook = view ? `${view.values.ui_theme}|${view.values.ui_mode}` : '';
  const previewing = useRef(false);
  useEffect(() => {
    if (!view) return;
    const look = lookFrom(draft); const saved = lookFrom(view.values);
    const differs = look.theme !== saved.theme || look.mode !== saved.mode;
    if (!differs && !previewing.current) return;
    previewing.current = differs;
    applyLook(look, false);
  }, [view, draft.ui_theme, draft.ui_mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (savedLook) { const [t, m] = savedLook.split('|'); applyLook(lookFrom({ ui_theme: t, ui_mode: m }), false); } }, [savedLook]);

  // /settings#voice: the section is open in the first render; bring it into view before the page
  // is made by stars (a layout effect runs before the materialize measures the page), so the
  // stars form on the section the link was for (#65).
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    if (!view || scrolled.current) return;
    scrolled.current = true;
    const id = sectionFromHash(window.location.hash, SECTION_IDS);
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, [view]);
  // A link to another section on this page (#calendar) opens it; the browser scrolls to it.
  useEffect(() => {
    const on = () => { const id = sectionFromHash(window.location.hash, SECTION_IDS); if (id) reveal([id]); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, [reveal]);

  // The top bar's switcher saved Settings.md: take its new version and look, keep other edits.
  useEffect(() => {
    const on = (e: Event) => {
      const next = (e as CustomEvent<SettingsView>).detail;
      setLoad((l) => (l.status === 'ready' ? { status: 'ready', view: next } : l));
      setDraft((d) => ({ ...d, ui_theme: next.values.ui_theme, ui_mode: next.values.ui_mode }));
    };
    window.addEventListener(SAVED_EVENT, on);
    return () => window.removeEventListener(SAVED_EVENT, on);
  }, []);

  async function save() {
    if (!view || !dirty.length) return;
    setSaving(true); setNotice(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ version: view.version, changes }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body) {
        const r = body as SaveResult;
        reset(r.settings); setLoad({ status: 'ready', view: r.settings });
        applyLook(lookFrom(r.settings.values));
        window.dispatchEvent(new CustomEvent(SAVED_EVENT, { detail: r.settings }));
        setSaves((n) => n + 1);
        if (r.schedule_changed) reveal(['briefings']);
        const what = r.changed.map((k) => LABEL[k] ?? k).join(', ');
        setNotice({ tone: 'ok', text: r.changed.length ? `Saved: ${what}.${r.schedule_changed ? ' Apply the new times under Automatic briefings, On this computer.' : ''}` : 'Nothing to save.' });
      } else {
        const e = (body ?? {}) as Partial<SaveError>;
        reveal(sectionsOf((e.errors ?? []).map(errorKey).filter((k): k is string => !!k), OWNER));
        setNotice({
          tone: 'alert', reload: res.status === 409,
          text: res.status === 422 ? 'Nothing was saved. Fix these and save again:' : e.message || 'Nothing was saved.',
          errors: e.errors,
        });
      }
    } catch {
      setNotice({ tone: 'alert', text: 'Nothing was saved: the dashboard server stopped answering. Start it again with sec ui.' });
    } finally { setSaving(false); }
  }

  if (load.status === 'not_set_up') {
    return (<><TopBar current="/settings" /><Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p></Message></>);
  }
  if (load.status === 'offline') {
    return (<><TopBar current="/settings" /><Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>);
  }
  if (!view) {
    return (<><TopBar current="/settings" /><Loading label="Loading your settings" columns="1fr" width="1040px" /></>);
  }

  const set = (k: string, v: SettingValue) => setDraft((d) => ({ ...d, [k]: v }));
  const backend = String(draft.calendar_backend);
  const apple = String(draft.calendar_apple) === 'macos';
  const rows = (fields: Field[]) => fields.map((f) => <Row key={f.key} f={f} value={draft[f.key]} text={listText[f.key]} errors={fieldErrors[f.key]} changed={f.key in changes} onValue={set} onText={(k, t) => setListText((x) => ({ ...x, [k]: t }))} />);
  // Each section's fold state, its row's one-line state (from /api/features), and whether it holds
  // unsaved edits (a mark on its row, so an edit in a closed section is never out of sight).
  // While /api/features loads, a section that will get a state holds an empty slot for it, so the
  // state's arrival moves nothing under the stars (#65).
  const states: Record<string, SectionState> = feat.status === 'ready' ? sectionStates(feat.data)
    : feat.status === 'loading' ? Object.fromEntries(STATE_SECTIONS.map((id) => [id, PENDING])) : {};
  const edited = new Set(sectionsOf(dirty, OWNER));
  const at = (id: string, state?: SectionState) => ({ id, open: open.includes(id), onToggle: toggle, state: state ?? states[id], changed: edited.has(id) });

  return (
    <>
      <TopBar current="/settings" vault={`${view.vault} / ${view.root}`} />
      <main className={`frame ${s.main}`}>
        <header className="page-head">
          <h1 className="page-title">Your <em>settings</em></h1>
        </header>
        <p className={s.lede}>
          Saved to <code>{view.settings_path}</code> in your vault. Changes you make there in Obsidian show up here when you reload.
          {!view.settings_found && ' That note doesn’t exist yet; saving creates it.'}
          {' '}Student support and engram are set up on the <a href="/study">Study</a> tab.
        </p>

        <form onSubmit={(e) => { e.preventDefault(); save(); }} noValidate>
          <Section {...at('permissions')} title="Permissions" aside="What Claude may do without you">{rows(PERMISSIONS)}</Section>
          <Section {...at('profile')} title="About you">{rows(PROFILE)}</Section>
          <Section {...at('day')} title="Your day" aside="Used when finding time">{rows(DAY)}</Section>

          <Section {...at('calendar')} title="Calendar">
            {rows([CAL_BACKEND])}
            {backend === 'remote-ics' && (
              <>
                {rows(CAL_FILE)}
                <ReadOnly label="Upload command" hint={view.read_only.publish_command_is_default ? 'The default: Cloudflare R2 through wrangler.' : 'Your own command.'}>
                  <code className={s.code}>{view.read_only.calendar_publish_command || '(none)'}</code>
                </ReadOnly>
              </>
            )}
            <div className={s.row} data-changed={'calendar_feeds' in changes || undefined}>
              <div className={s.label}>
                <span id="feeds-l">Other calendars</span>
                <small>Read-only feeds counted as busy time, such as a class schedule or an iCloud public calendar. Links are shortened here because they often contain private keys.</small>
              </div>
              <div className={s.control}>
                <ul className={s.feeds} aria-labelledby="feeds-l">
                  {view.calendar_feeds.map((f, i) => keepFeeds.includes(i) && (
                    <li key={`k${i}`}><span className={s.feed}>{f}</span><button type="button" className={s.link} onClick={() => setKeepFeeds((k) => k.filter((x) => x !== i))}>Remove</button></li>
                  ))}
                  {addFeeds.map((f, i) => (
                    <li key={`a${i}`}><span className={s.feed}>{f}</span><span className={s.new}>new</span><button type="button" className={s.link} onClick={() => setAddFeeds((a) => a.filter((_, j) => j !== i))}>Remove</button></li>
                  ))}
                  {view.calendar_feeds.length - keepFeeds.length > 0 && (
                    <li><span className={s.sub}>{view.calendar_feeds.length - keepFeeds.length} removed when you save.</span><button type="button" className={s.link} onClick={() => setKeepFeeds(view.calendar_feeds.map((_, i) => i))}>Undo</button></li>
                  )}
                  {!view.calendar_feeds.length && !addFeeds.length && <li className={s.sub}>None yet.</li>}
                </ul>
                <div className={s.inline}>
                  <input className={s.input} type="url" inputMode="url" placeholder="webcal:// or https:// link" value={newFeed} aria-label="Add a calendar link"
                    onChange={(e) => setNewFeed(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (newFeed.trim()) { setAddFeeds((a) => [...a, newFeed.trim()]); setNewFeed(''); } } }} />
                  <button type="button" className="btn" data-small disabled={!newFeed.trim()} onClick={() => { setAddFeeds((a) => [...a, newFeed.trim()]); setNewFeed(''); }}>Add</button>
                </div>
                <FieldErrors errors={fieldErrors.calendar_feeds} />
              </div>
            </div>
            {rows([APPLE])}
            {view.platform !== 'darwin' && apple && <p className={s.warn}>This computer isn&rsquo;t a Mac, so Apple Calendar is skipped here. It still works on a Mac that shares this vault.</p>}
            {apple && rows([APPLE_NAMES])}
          </Section>

          <Section {...at('briefings')} title="Automatic briefings" aside="Times for the morning and evening briefs">
            {rows(BRIEFINGS)}
            <ScheduleRow dirty={dirty.length > 0} />
            <ReadOnly label="Tools a scheduled run may use" hint="Edit in Settings.md. Kept off this page because it decides what an unattended run can do.">
              <ul className={s.tools}>{view.read_only.briefing_allowed_tools.map((t) => <li key={t}><code className={s.code}>{t}</code></li>)}</ul>
            </ReadOnly>
          </Section>

          <Section {...at('news', { text: String(draft.news) === 'on' ? 'on' : 'off', tone: String(draft.news) === 'on' ? 'ok' : undefined })} title="News" aside="A balanced look at the last 24 hours">
            {rows([NEWS])}
            {String(draft.news) === 'on' && rows(NEWS_MORE)}
          </Section>

          <Section {...at('voice')} title="Voice" aside="Reading aloud, and talking with the secretary">
            {rows([TTS])}
            {String(draft.tts_provider) === 'browser' && rows(TTS_BROWSER)}
            {String(draft.tts_provider) === 'kokoro' && rows(TTS_KOKORO)}
            {String(draft.tts_provider) === 'elevenlabs' && (
              <>
                <div className={s.row}>
                  <div className={s.label}><span>ElevenLabs API key</span><small>Typed here once and kept on this computer, outside the vault. Never shown again.</small></div>
                  <div className={s.control}><VoiceKey /></div>
                </div>
                {rows(TTS_ELEVEN)}
              </>
            )}
            {rows(TTS_MORE)}
            <div className={s.row}>
              <div className={s.label}><span>Hear it</span><small>A short sample with the saved settings.</small></div>
              <div className={s.control}>
                {TTS_KEYS.some((k) => k in changes)
                  ? <p className={s.sub}>Save to hear a sample with these settings.</p>
                  : <ReadAloud key={view.version} fresh text="Good morning. Here is how your briefings will sound." label="Play a sample" />}
              </div>
            </div>
            {rows([VOICE])}
            {String(draft.voice) === 'on' && rows(VOICE_MORE)}
          </Section>

          <Section {...at('dayplan')} title="Day planning" aside="Optional: your routines around the calendar">{rows(DAY_PLAN)}</Section>

          <Section {...at('time')} title="Time tracking" aside="Used to size new blocks">
            {rows(TIME)}
            <div className={s.row}>
              <div className={s.label}><span>What it has learned</span><small>How long each kind of block really takes against what was planned.</small></div>
              <div className={s.control}><a className="btn" data-small href="/time">How long things take</a></div>
            </div>
          </Section>

          <Section {...at('connections')} title="Connections" aside="Connectors are set up inside Claude, not here">
            {inboxes.length === 0 ? (
              <>
                {rows([EMAIL_BACKEND])}
                {draft.email_backend === 'resend' && (
                  <>
                    {rows([RESEND_FROM])}
                    <div className={s.row}>
                      <div className={s.label}><span>API key</span><small>Typed here once and kept on this computer, outside the vault. Never shown again.</small></div>
                      <div className={s.control}><InboxKey inbox="" /></div>
                    </div>
                  </>
                )}
                <div className={s.row}>
                  <div className={s.label}><span>More inboxes</span><small>Triage several inboxes at once, such as Gmail through the connector and a work domain through Resend.</small></div>
                  <div className={s.control}>
                    <button type="button" className="btn" data-small onClick={() => {
                      const b = String(draft.email_backend);
                      const first: InboxDraft = { name: 'main', provider: b === 'resend' ? 'resend' : 'connector', from: b === 'resend' ? String(draft.resend_from ?? '') : '', addresses: '', server: '' };
                      setInboxes([first, { name: '', provider: 'connector', from: '', addresses: '', server: '' }]);
                    }}>Set up several inboxes</button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className={s.row} data-changed={'email_inboxes' in changes || undefined}>
                  <div className={s.label}>
                    <span id="inboxes-l">Email inboxes</span>
                    <small>Each inbox is triaged and briefed on, and replies go out from the inbox the email came to. A Resend inbox&rsquo;s API key is set under it once the inbox is saved, and is never shown again.</small>
                  </div>
                  <div className={s.control}>
                    <ul className={s.inboxes} aria-labelledby="inboxes-l">
                      {inboxes.map((ib, i) => (
                        <InboxEditor key={i} ib={ib} n={i} saved={(view.inboxes ?? []).some((x) => x.name === ib.name.trim().toLowerCase() && x.provider === ib.provider)}
                          onChange={(next) => setInboxes((all) => all.map((x, j) => (j === i ? next : x)))}
                          onRemove={() => setInboxes((all) => all.filter((_, j) => j !== i))} />
                      ))}
                    </ul>
                    <div className={s.inline}>
                      <button type="button" className="btn" data-small onClick={() => setInboxes((all) => [...all, { name: '', provider: 'connector', from: '', addresses: '', server: '' }])}>Add inbox</button>
                    </div>
                    <FieldErrors errors={fieldErrors.email_inboxes} />
                  </div>
                </div>
                {rows([{
                  key: 'email_default_inbox', label: 'Default inbox', hint: 'New emails (not replies) go out from this one.', kind: 'choice',
                  options: inboxes.map((x) => x.name.trim().toLowerCase()).filter(Boolean).map((n) => ({ value: n, label: n })),
                }])}
              </>
            )}
            {rows(CONNECTIONS)}
          </Section>
          {/* Bank setup lives here, folded (#103): Expenses links to it. */}
          <Section {...at('bank')} title="Bank sync" aside="Expenses straight from your bank or card, through Plaid">
            <div className={s.bankBody}><BankPanel compact bare /></div>
          </Section>
          <Section {...at('vault')} title="Vault and money">{rows(VAULT)}</Section>
          <Section {...at('look')} title="Dashboard look">{rows(LOOK)}</Section>

          <div className={s.bar} data-dirty={dirty.length > 0 || undefined}>
            <div className={s.status} role="status" aria-live="polite">
              {notice ? (
                <div data-tone={notice.tone}>
                  <p>{notice.text}</p>
                  {notice.errors && notice.errors.length > 0 && <ul className={s.errs}>{notice.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
                  {notice.reload && <button type="button" className={s.link} onClick={() => { setNotice(null); fetchView(); }}>Reload, keeping nothing from this page</button>}
                </div>
              ) : dirty.length ? (
                <p><b>{dirty.length} unsaved {dirty.length === 1 ? 'change' : 'changes'}:</b> {dirty.map((k) => LABEL[k] ?? k).join(', ')}</p>
              ) : (
                <p className={s.sub}>Everything here matches Settings.md.</p>
              )}
            </div>
            <div className={s.actions}>
              <button type="button" className="btn" data-small disabled={!dirty.length || saving} onClick={() => { reset(view); setNotice(null); }}>Discard</button>
              <button type="submit" className="btn" data-primary disabled={!dirty.length || saving}>{saving ? 'Saving…' : 'Save changes'}</button>
            </div>
          </div>
        </form>
      </main>
    </>
  );
}

function InboxEditor({ ib, n, saved, onChange, onRemove }: { ib: InboxDraft; n: number; saved: boolean; onChange: (i: InboxDraft) => void; onRemove: () => void }) {
  const id = `inbox-${n}`;
  const set = (k: keyof InboxDraft, v: string) => onChange({ ...ib, [k]: v });
  const name = ib.name.trim().toLowerCase();
  return (
    <li className={s.inboxCard}>
      <div className={s.inline}>
        <label className={s.sub} htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} className={`${s.input} ${s.inboxName}`} type="text" spellCheck={false} placeholder="work" value={ib.name} onChange={(e) => set('name', e.target.value)} />
        <button type="button" className={s.link} onClick={onRemove}>Remove</button>
      </div>
      {name === 'default' && <p className={s.warn}>&ldquo;default&rdquo; is reserved for the single-inbox setup. Pick another name.</p>}
      <div className={s.segment} role="radiogroup" aria-label={`Provider for ${name || 'this inbox'}`}>
        {PROVIDERS.map((o) => (
          <label key={o.value} className={s.seg}>
            <input type="radio" name={`${id}-provider`} value={o.value} checked={ib.provider === o.value} onChange={() => set('provider', o.value)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      <label className={s.sub} htmlFor={`${id}-addr`}>Its addresses, separated by commas</label>
      <input id={`${id}-addr`} className={s.input} type="text" spellCheck={false} placeholder="you@example.com" value={ib.addresses} onChange={(e) => set('addresses', e.target.value)} />
      {ib.provider === 'connector' ? (
        <>
          <label className={s.sub} htmlFor={`${id}-server`}>Connector name (optional), such as claude_ai_Gmail</label>
          <input id={`${id}-server`} className={s.input} type="text" spellCheck={false} value={ib.server} onChange={(e) => set('server', e.target.value)} />
        </>
      ) : (
        <>
          <label className={s.sub} htmlFor={`${id}-from`}>Send from: an address on a domain verified in Resend</label>
          <input id={`${id}-from`} className={s.input} type="text" spellCheck={false} placeholder="Your Name <you@your-domain.com>" value={ib.from} onChange={(e) => set('from', e.target.value)} />
          {saved ? <InboxKey inbox={name} state={ib.key} /> : <p className={s.sub}>Save your changes, then set this inbox&rsquo;s API key here.</p>}
        </>
      )}
    </li>
  );
}

// A section's state while /api/features is still loading: an empty slot of the state's size.
const PENDING: SectionState = { text: '', tone: undefined };

// One folded section (#103). Its row is the summary: the name and what it covers, its state in a
// word or two, and an "edited" mark while it holds unsaved edits. Folded content stays mounted,
// so a closed section's edits still count and save with the rest (one save, one version check).
function Section({ id, title, aside, state, open, changed, onToggle, children }: {
  id: string; title: string; aside?: string; state?: SectionState; open: boolean; changed: boolean;
  onToggle: (id: string, open: boolean) => void; children: React.ReactNode;
}) {
  return (
    <details className={`panel ${s.section}`} id={id} open={open} onToggle={(e) => onToggle(id, e.currentTarget.open)}>
      <summary className={s.sum} data-changed={changed || undefined}>
        <h2 className={s.h2}>{title}{aside && <small>{aside}</small>}</h2>
        {state === PENDING ? <span className={`tag ${s.state}`} data-pending aria-hidden="true">{'\u00a0'}</span>
          : state && state.text && <span className={`tag ${s.state}`} data-tone={state.tone}>{state.text}</span>}
      </summary>
      {children}
    </details>
  );
}

function ReadOnly({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className={s.row}>
      <div className={s.label}><span>{label}</span><small>{hint}</small></div>
      <div className={s.control}>{children}</div>
    </div>
  );
}

function FieldErrors({ errors }: { errors?: string[] }) {
  if (!errors?.length) return null;
  return <ul className={s.fieldErr}>{errors.map((e) => <li key={e}>{e}</li>)}</ul>;
}

function Row({ f, value, text, errors, changed, onValue, onText }: {
  f: Field; value: SettingValue; text?: string; errors?: string[]; changed: boolean;
  onValue: (k: string, v: SettingValue) => void; onText: (k: string, t: string) => void;
}) {
  const id = `f-${f.key}`;
  const hintId = f.hint ? `${id}-h` : undefined;
  const invalid = errors?.length ? true : undefined;
  let control: React.ReactNode;

  switch (f.kind) {
    case 'choice': {
      const cur = String(value);
      const picked = f.options.find((o) => o.value === cur);
      control = (
        <>
          <div className={s.segment} role="radiogroup" aria-labelledby={`${id}-l`} aria-describedby={hintId}>
            {f.options.map((o) => (
              <label key={o.value} className={s.seg} data-level={f.key.startsWith('permission_') ? o.value : undefined}>
                <input type="radio" name={f.key} value={o.value} checked={cur === o.value} onChange={() => onValue(f.key, o.value)} />
                <span>{o.swatch && <i className={s.swatch} style={{ background: `radial-gradient(circle, ${o.swatch[1]} 0 3px, ${o.swatch[0]} 3.5px)` }} aria-hidden="true" />}{o.label}</span>
              </label>
            ))}
          </div>
          {picked?.hint && <p className={s.sub}>{picked.hint}</p>}
          {OUTBOUND.includes(f.key) && cur === 'auto' && <p className={s.warn}>Claude will act for you on this without asking first.</p>}
        </>
      );
      break;
    }
    case 'days': {
      const days = (value as string[]) ?? [];
      control = (
        <div className={s.days} role="group" aria-labelledby={`${id}-l`} aria-describedby={hintId}>
          {DAYS.map((d) => (
            <label key={d} className={s.day}>
              <input type="checkbox" checked={days.includes(d)}
                onChange={(e) => onValue(f.key, e.target.checked ? DAYS.filter((x) => x === d || days.includes(x)) : days.filter((x) => x !== d))} />
              <span>{DAY_LABEL[d]}</span>
            </label>
          ))}
        </div>
      );
      break;
    }
    case 'multi': {
      const picked = (value as string[]) ?? [];
      control = (
        <div className={s.days} role="group" aria-labelledby={`${id}-l`} aria-describedby={hintId}>
          {f.options.map((o) => (
            <label key={o.value} className={s.day}>
              <input type="checkbox" checked={picked.includes(o.value)}
                onChange={(e) => onValue(f.key, e.target.checked ? [...picked, o.value] : picked.filter((x) => x !== o.value))} />
              <span>{o.label}</span>
            </label>
          ))}
        </div>
      );
      break;
    }
    case 'bool':
      control = (
        <label className={s.check}>
          <input id={id} type="checkbox" checked={value === true} aria-describedby={hintId} onChange={(e) => onValue(f.key, e.target.checked)} />
          <span>{value === true ? 'Yes' : 'No'}</span>
        </label>
      );
      break;
    case 'number':
      control = (
        <div className={s.inline}>
          <input id={id} className={`${s.input} ${s.num}`} type="number" min={0} step={1} inputMode="numeric" aria-describedby={hintId} aria-invalid={invalid}
            value={Number.isFinite(value as number) ? String(value) : ''} onChange={(e) => onValue(f.key, e.target.value === '' ? NaN : Number(e.target.value))} />
          <span className={s.unit}>{f.unit}</span>
        </div>
      );
      break;
    case 'list':
      control = <input id={id} className={s.input} type="text" aria-describedby={hintId} aria-invalid={invalid} value={text ?? ''} onChange={(e) => onText(f.key, e.target.value)} />;
      break;
    case 'time':
      control = (
        <div className={s.inline}>
          <input id={id} className={`${s.input} ${s.time}`} type="time" aria-describedby={hintId} aria-invalid={invalid} value={String(value ?? '')} onChange={(e) => onValue(f.key, e.target.value)} />
          {f.clearable && (value ? <button type="button" className={s.link} onClick={() => onValue(f.key, '')}>Turn off</button> : <span className={s.unit}>Off</span>)}
        </div>
      );
      break;
    case 'tz':
      control = (
        <>
          <input id={id} className={s.input} type="text" list={`${id}-list`} autoComplete="off" spellCheck={false} placeholder={f.placeholder} aria-describedby={hintId} aria-invalid={invalid}
            value={String(value ?? '')} onChange={(e) => onValue(f.key, e.target.value)} />
          <datalist id={`${id}-list`}>{timeZones().map((z) => <option key={z} value={z} />)}</datalist>
        </>
      );
      break;
    case 'voice':
      control = <VoicePicker id={id} className={s.input} describedBy={hintId} value={String(value ?? '')} onChange={(v) => onValue(f.key, v)} />;
      break;
    case 'rate': {
      const r = Number(value) || 1;
      control = (
        <div className={s.inline}>
          <input id={id} type="range" min={0.8} max={1.4} step={0.05} value={r} aria-describedby={hintId} aria-valuetext={`${r.toFixed(2)} times`}
            onChange={(e) => onValue(f.key, Number(e.target.value))} style={{ accentColor: 'var(--accent)', flex: '1 1 auto' }} />
          <output htmlFor={id} className={s.sub}>{r.toFixed(2)}×</output>
        </div>
      );
      break;
    }
    default:
      control = <input id={id} className={s.input} type="text" spellCheck={f.key === 'tone' || f.key === 'signature'} placeholder={f.placeholder} aria-describedby={hintId} aria-invalid={invalid}
        value={String(value ?? '')} onChange={(e) => onValue(f.key, e.target.value)} />;
  }

  const groupLike = f.kind === 'choice' || f.kind === 'days' || f.kind === 'multi';
  return (
    <div className={s.row} data-changed={changed || undefined}>
      <div className={s.label}>
        {groupLike ? <span id={`${id}-l`}>{f.label}</span> : <label id={`${id}-l`} htmlFor={id}>{f.label}</label>}
        {f.hint && <small id={hintId}>{f.hint}</small>}
      </div>
      <div className={s.control}>
        {control}
        <FieldErrors errors={errors} />
      </div>
    </div>
  );
}
