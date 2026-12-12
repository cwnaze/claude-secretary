// Study plans: preview and booking, shared by `sec study plan` and the dashboard's Study tab.
// Booking is a calendar write: it passes checkGate('manage_calendar') first, touches only new
// events marked as ours (surgical addEvent, backup before every write), and logs each one.

import path from 'node:path';
import { checkGate } from './config.mjs';
import { createNote, setFields, findNotes, logAction } from './vault.mjs';
import { readMain, writeMain, backup, publish } from './calendar.mjs';
import { addEvent, newUid } from './ics.mjs';
import { formatLocal } from './tz.mjs';
import { proposePlan, findAssessment, findSession } from './study.mjs';
import { resolveEngramPlan, mapSessions, sessionLink, withLink } from './engram.mjs';

// Uploads the calendar file with the user's publish command and logs the result.
export function publishLogged(cfg, summary) {
  const s = cfg.settings;
  const pub = publish(s);
  logAction(cfg, { action: 'calendar_publish', target: s.calendar_bucket ? `${s.calendar_bucket}/${s.calendar_key}` : 'publish command', summary, status: pub.status === 0 ? 'done' : `failed (${pub.status})` });
  return pub;
}

// The sessions a plan would book, without writing anything.
export async function planPreview(cfg, ref, { units = null, engramPlan = '', now } = {}) {
  const tz = cfg.settings.timezone;
  const a = findAssessment(cfg, ref);
  if (a && a.plan) throw new Error(`${a.title} already has a plan (${a.plan}). Use \`sec study reschedule\` to move missed sessions.`);
  const p = await proposePlan(cfg, ref, { units, ...(now ? { now } : {}) });
  // Optional engram: each block links to its engram session (matched by phase and order).
  const en = resolveEngramPlan(cfg, p.assessment, { id: engramPlan || '' });
  const links = en ? mapSessions(p.sessions, en.plan.sessions).map((m) => (m ? sessionLink(en.eg, en.plan.id, m.id) : undefined)) : [];
  p.sessions.forEach((x, i) => { if (links[i]) x.description = withLink(x.description, links[i]); });
  const sessions = p.sessions.map((x, i) => ({ ...x, start: formatLocal(x.startMs, tz), end: formatLocal(x.endMs, tz), startMs: undefined, endMs: undefined, url: links[i] }));
  const view = { assessment: p.assessment.title, date: String(p.assessment.date), units: p.units, first_day: p.first_day, sessions, dropped: p.dropped, shortened: p.shortened, engram_plan: en ? en.plan.id : undefined, warnings: p.warnings };
  return { p, en, links, view };
}

// Books the plan: remote-ics writes the events here; connector returns them for Claude to create
// with the calendar connector. Throws GateError (off / ask without confirmation) before any write.
export async function bookPlan(cfg, ref, { units = null, engramPlan = '', confirmed = false, publish: doPublish = false, now } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const { p, en, links, view } = await planPreview(cfg, ref, { units, engramPlan, now });
  const connector = s.calendar_backend === 'connector';
  if (!connector && s.calendar_backend !== 'remote-ics') throw new Error('calendar_backend must be remote-ics or connector to book a plan.');
  if (!p.sessions.length) throw new Error('No free time before the exam for any session; nothing booked.');
  checkGate(s, 'manage_calendar', confirmed);
  const booked = p.sessions.map((x, i) => ({ id: x.id, phase: x.phase, title: x.title, summary: x.summary, calendar_uid: '', start: formatLocal(x.startMs, tz), minutes: x.minutes, status: 'planned', ...(links[i] ? { url: links[i] } : {}) }));
  let file = null; let bak = null;
  if (!connector) {
    const main = readMain(s, { create: true }); file = main.file;
    let next = main.text;
    p.sessions.forEach((x, i) => {
      booked[i].calendar_uid = newUid();
      next = addEvent(next, { uid: booked[i].calendar_uid, startMs: x.startMs, endMs: x.endMs, summary: x.summary, description: x.description });
    });
    bak = backup(file);
    writeMain(file, next);
    for (const b of booked) logAction(cfg, { action: 'calendar_add', target: `${p.assessment.title} · ${b.title}`, summary: `${b.start} (${b.minutes} min, study plan)` });
  } else logAction(cfg, { action: 'study_plan', target: p.assessment.title, summary: `${booked.length} sessions to create through the calendar connector` });
  const title = `${p.assessment.title} study plan`;
  const how = connector ? 'created through the calendar connector; `sec study booked` records each event ID' : 'booked by the secretary. The calendar holds the times; `sec study sync` copies moves back here';
  const body = `# ${title}\n\nStudy blocks for [[${p.assessment.title}]] (${String(p.assessment.date).replace('T', ' ')}), ${how}.\n\n${booked.map((b) => `- ${b.start.replace('T', ' ')} · ${b.title} (${b.minutes} min)`).join('\n')}\n${p.dropped.length ? `\nDidn't fit: ${p.dropped.join('; ')}.\n` : ''}`;
  const planFile = createNote(cfg, { type: 'study-plan', title, fields: { course: p.assessment.course, assessment: `[[${p.assessment.title}]]`, status: 'active', ...(en ? { engram_plan: en.plan.id } : {}), sessions: booked, dropped: p.dropped }, body });
  const planName = path.basename(planFile, '.md');
  setFields(cfg, p.assessment.path, { plan: `[[${planName}]]`, units: p.units });
  const planPath = path.relative(cfg.vault, planFile);
  if (connector) {
    const events = p.sessions.map((x) => ({ session_id: x.id, title: x.summary, start: formatLocal(x.startMs, tz), end: formatLocal(x.endMs, tz), start_utc: new Date(x.startMs).toISOString(), end_utc: new Date(x.endMs).toISOString(), timezone: tz, description: x.description }));
    return { booked: 0, plan: planPath, ...view, sessions: booked, events, connector: true };
  }
  // The events are booked either way; a failed upload is reported, not thrown.
  let pub = null; let publishError;
  if (doPublish) { try { pub = publishLogged(cfg, `study plan ${p.assessment.title}`); } catch (e) { publishError = e.message; } }
  return { booked: booked.length, plan: planPath, ...view, sessions: booked, file, backup: bak, published: pub ? pub.status === 0 : false, publish_error: publishError };
}

// Marks a session done or missed by hand. Drops status_from, so the time log never overrides it.
// `plan` (a plan note's vault path) pins the session when ids repeat across plans.
export function markSession(cfg, id, status, { plan = '' } = {}) {
  if (!['done', 'missed'].includes(status)) throw new Error('status must be done or missed');
  const hit = plan ? findPlanSession(cfg, plan, id) : findSession(cfg, id);
  if (!hit) throw new Error(`No study session with id or calendar UID "${id}". See \`sec study sessions\`.`);
  const sessions = hit.sessions.map((x, i) => { if (i !== hit.index) return x; const { status_from, ...rest } = x; return { ...rest, status }; });
  setFields(cfg, hit.plan.path, { sessions });
  return { updated: hit.plan.path, id: sessions[hit.index].id, status };
}

// Plan notes with a session id: the id is only unique within a plan, so the dashboard names both.
export function findPlanSession(cfg, planPath, id) {
  const plan = findNotes(cfg, { type: 'study-plan' }).find((p) => p.path === planPath);
  if (!plan) return null;
  const sessions = (Array.isArray(plan.sessions) ? plan.sessions : []).filter((x) => x && typeof x === 'object');
  const index = sessions.findIndex((x) => String(x.id) === String(id));
  return index >= 0 ? { plan, sessions, index } : null;
}
