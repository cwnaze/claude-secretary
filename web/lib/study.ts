// Shape of GET /api/study (studyData in skills/secretary/scripts/lib/study.mjs).

export type SessionStatus = 'planned' | 'moved' | 'done' | 'missed' | 'canceled';

export interface Session {
  id: string; phase: 'learn' | 'reps' | 'exam' | 'debrief' | string; title: string;
  start: string; minutes: number; status: SessionStatus | string; calendar_uid?: string;
  url?: string; // engram session deep link, only when engram is installed
}
export interface Plan {
  path: string; title: string; course: string; assessment: string; status: string;
  sessions: Session[]; done: number; missed: number; total: number; dropped: string[];
}
export interface Exam {
  path: string; title: string; name: string; course: string; kind: string; date: string; end?: string; days: number;
  location?: string; units: string[]; format?: string; materials?: string; needs_units: boolean; followup?: string;
  plan?: { path: string; title: string; status: string; done: number; total: number; missed: number };
  engram?: EngramExam;
}
// Optional engram app (lib/engram.mjs). Scores and accuracy are fractions 0–1.
export interface Practice { title: string; url?: string; attempts: number; last?: number; best?: number; last_at?: string }
export interface EngramExam { plan: string; url?: string; reviews_due?: number; accuracy?: number; practice: Practice[] }
export interface Engram {
  url?: string; review_url?: string; live: 'api' | 'db' | null; reviews_due?: number;
  plans: { id: string; title: string; course: string; kind?: string; url?: string; sessions?: number; reviews_due?: number; accuracy?: number; done?: number; exam?: { title: string; date?: string }; practice?: Practice[] }[];
}
export interface WeekItem { date: string; start: string; end: string; all_day?: boolean; summary: string; course: string; kind: 'class' | 'study' | 'exam' | 'deadline' | 'other'; due?: string }
export interface Assignment { course: string; title: string; due: string; overdue: boolean }
export interface Meeting { days?: string[]; start?: string; end?: string; location?: string; who?: string }
export interface Course {
  code: string; name?: string; title: string; path: string; term?: string; meetings: Meeting[]; office_hours: Meeting[];
  instructor?: string; vault_hub?: string; next_assessment?: { title: string; date: string; days: number };
  engram?: { reviews_due?: number; practice: Practice[] };
}
export interface Workload { course: string; this_week: number; next_week: number }
export interface Needed { needed: number | null; reachable: boolean; secured: boolean }
export interface Grade {
  course: string; path?: string; mode: 'weighted' | 'points' | 'none'; current: number | null; letter: string | null; below_scale?: boolean;
  counted_weight: number; remaining_weight: number;
  range?: { min: number; max: number; min_letter: string; max_letter: string };
  next_letter?: Needed & { letter: string; min: number };
  keep_letter?: Needed & { letter: string; min: number };
  goal?: Needed & { target: string; pct: number };
  categories: { name: string; weight: number; average: number | null; graded: number; remaining: number }[];
  unknown_weight: number; assumptions: number;
}

export type StudyData =
  | { enabled: false; today: string }
  | {
    enabled: true; today: string; now: string; timezone: string; vault: string; root: string;
    school: string; term_name: string; term_start: string; term_end: string; lead_days: number; max_per_day: number;
    calendar_backend: string;
    next_session: (Session & { course: string; plan: string; plan_path: string; end: string; now: boolean }) | null;
    sessions_today: (Session & { course: string; plan: string; plan_path: string })[];
    exams: Exam[]; needs_units: string[]; plans: Plan[]; missed_sessions: number;
    week: WeekItem[]; assignments: Assignment[]; courses: Course[]; workload: Workload[];
    grades?: Grade[];
    engram?: Engram; // absent when engram isn't installed
    warnings: string[];
  };

// POST /api/study/plan preview (planPreview in lib/study-book.mjs).
export interface PlanPreview {
  preview: true; assessment: string; date: string; units: string[]; first_day?: string;
  sessions: { id: string; phase: string; title: string; summary: string; start: string; end: string; minutes: number; url?: string }[];
  dropped: string[]; shortened?: string[]; warnings: string[];
  permission: 'off' | 'ask' | 'auto'; backend: string; publishes: boolean;
}
export interface CoursePreview { pattern: string; default: boolean; events: number; exams: number; courses: { code: string; events: number; examples: string[] }[]; warnings: string[] }
export interface WhatIfResult { course: string; current: number | null; letter: string | null; target?: string; target_pct?: number; needed?: number | null; reachable?: boolean; secured?: boolean; note?: string }
