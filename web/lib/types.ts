// Shape of GET /api/home (skills/secretary/scripts/lib/dashboard.mjs).

export type Level = 'off' | 'ask' | 'auto';

export interface CalEvent {
  uid?: string;
  summary?: string;
  start: string; // local "YYYY-MM-DDTHH:MM", or "YYYY-MM-DD" when allDay
  end: string;
  allDay?: boolean;
  location?: string;
  source?: string;
  recurring?: boolean;
  ours?: boolean;
  busy: boolean;
  status?: string;
  deadline?: boolean; // an assignment or other due time, not a block of time
  due?: string; // local "YYYY-MM-DDTHH:MM"
  link?: string;
  join?: string; // video-call link
  description?: string;
  meeting?: { path: string; title: string; status?: string };
  tasks?: { path: string; title: string; kind: string; due: string | null }[];
  typical_min?: number; // how long blocks like this usually take (time log), once there's enough history
  typical_samples?: number;
}

// Start/finish times from the time log (timelog.mjs). `block` is the event's local start.
export interface TimeSession { summary: string; uid?: string; block?: string; start: string; planned_min: number | null }
export interface Timelog {
  enabled: boolean;
  open: (TimeSession & { elapsed_min: number })[];
  done: (TimeSession & { finish: string; actual_min: number })[];
}

export interface Draft { path: string; title: string; to?: string; subject?: string; channel: string; created?: string }
export interface LogRow { when: string; action: string; target: string; summary: string; status: string }
export interface Followup {
  path: string; title: string; kind: 'todo' | 'promise' | 'waiting_on' | string; status: string;
  due: string | null; counterpart?: string; overdue_days?: number;
}
export interface Category { category: string; spent: number; limit: number | null; remaining: number | null; moved?: number; regular_limit?: number }

export interface HomeData {
  date: string;
  now: string;
  timezone: string;
  name: string;
  work_start: string; // "HH:MM"
  work_end: string;
  break_words?: string[]; // dial_break_words: titles with these words are meals or breaks (#69)
  vault: string;
  root: string;
  settings_found: boolean;
  calendar_backend: 'remote-ics' | 'connector';
  events: CalEvent[];
  calendar_warnings: string[];
  calendar_as_of: string | null; // when the oldest calendar feed copy shown was downloaded, local "YYYY-MM-DDTHH:MM"
  google_calendar?: { synced_at: string | null; reauth: boolean }; // only with the Google Calendar API on (#78); synced_at is local
  // calendar_backend: connector (#64): the local copy of the connector's events. null otherwise.
  connector?: { label: string; server: string; as_of: string | null; events: number; error: string | null; error_text: string | null; stale: boolean; cache_minutes: number } | null;
  timelog: Timelog;
  briefing: { title: string; date: string; created: string | null; path: string; summary: string | null; body: string | null; spoken?: string | null } | null;
  triage: {
    title: string; date: string; created: string | null; path: string; summary: string | null;
    buckets: { name: string; count: number; items: { from: string; subject: string; summary: string; inbox?: string }[]; note?: string }[];
  } | null;
  drafts: Draft[];
  debts_due?: DebtDue[]; // #147
  inbox_links?: { name: string; url: string }[]; // #149: Open in inbox, per inbox with a link
  blocked: LogRow[];
  sent_today: number;
  followups: { today: string; due: Followup[]; waiting_on_others: number; undated_open: Followup[] };
  people: {
    birthdays: { path: string; name: string; date: string; in_days: number }[];
    reconnect: { path: string; name: string; last_contact: string | null; due: string; overdue_days: number }[];
  };
  invoices: { path: string; title: string; direction: string; amount: number; currency?: string; due: string; overdue: boolean; status: string }[];
  spend: {
    month: string; currency: string; count: number;
    totals_by_currency: Record<string, number>;
    categories: Category[];
    reimbursable_outstanding: number;
  };
  permissions: Record<'send_email' | 'send_invites' | 'contact_people' | 'manage_calendar', Level>;
  day_plan?: DayPlan; // only with day_planning: on
}

// The minute-by-minute day (#70): planDay() in lib/dayplan.mjs. Times are local "YYYY-MM-DDTHH:MM".
export interface DayPlanItem { kind: 'event' | 'routine' | 'travel' | 'block' | 'free' | 'sleep'; title: string; start: string; end: string; minutes: number; uid?: string; location?: string; add?: boolean; routine?: string }
// What the calendar needs for the plan (#101): events to add, flexible blocks to move or trim.
export type DayPlanChange =
  | { op: 'add'; kind: 'routine' | 'travel' | 'block'; title: string; start: string; end: string; for?: string; split_from?: string }
  | { op: 'update'; uid: string; event_id?: string; title: string; what: 'moved' | 'shortened'; from: { start: string; end: string }; to: { start: string; end: string }; reason?: string; source?: string };
export interface DayPlan {
  enabled: boolean; date?: string; wake?: string; bed?: string; items: DayPlanItem[];
  // Needs your input (#120): each conflict's id and its two fixes (or one fix and "leave it").
  conflicts: { id?: string; item: string; reason: string; suggestion?: string; options?: { label: string; changes: unknown[] }[] }[];
  changes?: DayPlanChange[]; change_id?: string; in_calendar?: boolean; changes_dismissed?: boolean;
  // permission auto (#122): the dashboard puts the plan on the calendar by itself.
  auto?: 'applying' | 'done' | 'failed';
  apply?: { permission: Level; backend: 'remote-ics' | 'connector'; how: string };
  free_min?: number; error?: string; incomplete?: boolean; note?: string;
}

export type HomeState = import('./useApi').ApiState<HomeData>;

// Shape of GET /api/contacts (contactsData in dashboard.mjs).
export interface Person {
  path: string; name: string; aliases: string[];
  email?: string; org?: string; role?: string; relationship?: string; bio?: string; source?: string;
  birthday?: string; next_birthday: string | null; birthday_in_days: number | null;
  last_contact: string | null; cadence_days: number | null; reconnect_due: string | null; overdue_days: number | null;
  followups: { path: string; title: string; kind: string; status: string; due: string | null; overdue: boolean }[];
  meetings: { path: string; title: string; date: string; status?: string }[];
  notes: string | null;
}

export interface ContactsData { today: string; vault: string; root: string; people: Person[] }

// Shape of GET /api/expenses (expensesData in dashboard.mjs).
export interface Expense {
  path: string; title: string; date: string | null; vendor: string; amount: number | null; currency: string;
  category: string; payment?: string; reimbursable: boolean; reimbursed: boolean; receipt: boolean;
  bank?: boolean; pending?: boolean; // bank?: imported by `sec plaid sync`
}
// Linked banks (Plaid) and when they last synced. Never tokens or ids.
export interface BankSync {
  linked: number; last_sync: string | null;
  institutions: { name: string; last_sync: string | null; accounts: { name: string; mask: string | null }[] }[];
}
export interface Invoice {
  path: string; title: string; direction: 'payable' | 'receivable'; counterparty?: string; number?: string;
  amount: number | null; currency: string; issued: string | null; due: string | null; status: string; overdue: boolean; days: number | null;
}
// A savings goal (#71): goalView() in lib/goals.mjs.
export interface GoalPayment { label: string; due: string | null; amount: number | null }
export interface Goal {
  name: string; target: number | null; saved: number; remaining: number | null; priority: number | null;
  status: 'active' | 'planned' | 'paused' | 'done'; due: string | null; start: string | null; note?: string;
  payments?: GoalPayment[]; next_payment: GoalPayment | null; monthly_needed: number | null; pace: number | null;
  state: 'on_track' | 'behind' | 'past_due' | 'reached' | 'no_target';
}
export interface ExpensesData {
  today: string; month: string; current_month: string; months: string[]; currency: string; vault: string; root: string;
  total: number; totals_by_currency: Record<string, number>;
  budget: { path: string; limit: number | null; spent: number } | null; // spent = spend in budgeted categories only
  categories: Category[];
  previous: { month: string; total: number; count: number };
  expenses: Expense[];
  unreadable: string[];
  reimbursements: { items: Expense[]; totals_by_currency: Record<string, number> };
  invoices: Invoice[];
  goals: Goal[]; goals_total_saved: number; goal_warnings: string[];
  bank_sync: BankSync | null;
  // #146: income learned from the bank, and the budget planned from it.
  income?: { state: 'learning' | 'estimate' | 'ready'; days: number; monthly: number | null; seen: number; sources: { source: string; amount: number }[] } | null;
  plan?: BudgetPlan | null;
  // #147: cards and loans, with statements when the bank allows it.
  debts?: Debt[];
  statements?: boolean;
  // #145: deposits Claude is still to place.
  credits_to_review?: number;
  // #148: this month's overages covered from the least important categories with room.
  reallocation?: { moves: { from: string; to: string; amount: number }[]; uncovered: number; key: string | null; move_keys?: string[] } | null;
}

// Shape of GET /api/inbox (inboxData in dashboard.mjs).
export interface TriageItem { from: string; subject: string; summary: string; action?: string; inbox?: string }
export interface TriageBucket { name: string; count: number; items: TriageItem[]; note?: string }
export interface MailFollowup {
  path: string; title: string; kind: string; status: string; due: string | null; overdue: boolean;
  counterpart?: string; thread?: string; last_nudged?: string; inbox?: string;
}
export interface InboxDraft extends Draft { cc?: string; in_reply_to?: string; inbox?: string }
export interface InboxInfo { name: string; provider: string; addresses: string[]; url?: string | null }
export interface InboxData {
  today: string; vault: string; root: string; days: number;
  permissions: { send_email: Level; contact_people: Level };
  inboxes: InboxInfo[];
  triage: { title: string; date: string; created: string | null; path: string; summary: string | null; buckets: TriageBucket[]; spoken?: string | null } | null;
  history: { title: string; date: string; created: string | null; path: string; summary?: string | null; buckets?: TriageBucket[]; counts: { name: string; count: number }[] }[];
  drafts: InboxDraft[];
  followups: { owe: MailFollowup[]; waiting: MailFollowup[] };
  blocked: LogRow[];
  sent: LogRow[];
}

// Shape of GET /api/settings (skills/secretary/scripts/lib/settings-api.mjs).
export type SettingValue = string | number | boolean | string[];

export interface SettingsView {
  vault: string;
  root: string;
  settings_path: string;
  settings_found: boolean;
  version: string;
  platform: string;
  values: Record<string, SettingValue>;
  calendar_feeds: string[]; // redacted
  inboxes: InboxSetting[]; // empty when the single email_backend is used
  read_only: { calendar_publish_command: string; publish_command_is_default: boolean; briefing_allowed_tools: string[] };
}

// One inbox on the Settings page. `key` says whether an API key is set, never the key.
export interface InboxSetting { name: string; provider: string; from: string; addresses: string[]; server: string; url?: string; key?: 'own' | 'shared' | 'missing' }

export interface SaveResult { changed: string[]; schedule_changed: boolean; settings: SettingsView }
export interface SaveError { error: string; message: string; errors?: string[] }

// GET /api/news (#105): what `sec news --cached` returns, from the cache the brief filled.
export type NewsCoverage = 'across' | 'mostly_left' | 'mostly_right' | 'center_only' | 'few_rated';
export interface NewsHeadline { title: string; domain: string; url: string; lean: string; seen: string | null }
export interface NewsStory {
  headline: string; outlets: number; coverage: NewsCoverage; latest: string | null;
  lean: { left: number; center: number; right: number; unrated: number }; headlines: NewsHeadline[];
}
export interface NewsTopic {
  key: string; label: string; custom: boolean; status: 'ok' | 'cached' | 'stale' | 'unavailable' | 'not_cached';
  fetched_at?: string; error?: string; articles?: number; stories: NewsStory[];
}
export interface NewsData {
  enabled: boolean; window_hours: number; generated_at: string; attribution: string[]; ratings_retrieved?: string;
  topics: NewsTopic[]; cache_only?: boolean; not_cached_line?: string;
}

export interface DebtDue { key: string; name: string; mask: string | null; due: string | null; days: number | null; overdue: boolean; minimum: number | null; statement_balance: number | null; balance: number | null; currency: string }
export interface BudgetPlan {
  state: 'learning' | 'estimate' | 'ready'; current: number; savings: number; debt_payments: number;
  cushion: number | null; spending: number | null; change?: number; short?: boolean; key: string | null;
  categories: { category: string; current: number | null; suggested: number }[];
}
export interface Debt {
  kind: 'card' | 'loan'; name: string; mask: string | null; institution: string; currency: string;
  balance: number | null; limit: number | null; statement_balance: number | null; minimum: number | null;
  due: string | null; days: number | null; overdue: boolean; apr: number | null; loan_kind?: string; as_of: string | null;
}
