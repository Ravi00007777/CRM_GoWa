// Class reminders.
// - Every minute, for batches where admin pressed "Send reminders" on the AlmaEd site: WhatsApp
//   4 hours, an hour and 10 minutes before each class (the site emails at the same times): the
//   teacher directly (from the teacher-facing number), and every student group of the batch (from
//   the student-facing number), each greeted by name with the time and Meet link (never the topic).
//   Each reminder is claimed in the site's class_alerts_sent table (kind wa-4h, wa-1h, wa-10m, with
//   the class time) before sending, so everyone gets it once even across restarts or overlapping
//   passes, and a moved class is reminded again for its new time. A window missed (server down) is
//   skipped rather than sent late with the wrong time.
// - Every 5 minutes: call the AlmaEd site's reminder job (phone pushes, weekly classes, Google
//   Calendar); Supabase's scheduler calls it too.
const cfg = require('./config');
const gowa = require('./gowa');
const people = require('./people');
const { toJid } = require('./redact');

const q = (sql, args) => people.pool.query(sql, args);

// WhatsApp reminders: minutes before the class, after `from` and up to `to`. Passes run every minute.
const WINDOWS = [
  { kind: 'wa-4h', from: 225, to: 240 },
  { kind: 'wa-1h', from: 45, to: 60 },
  { kind: 'wa-10m', from: 0, to: 10 },
];

// Classes in a window that haven't had this reminder for their current time: admin's "Send
// reminders" switch on.
const due = ({ kind, from, to }) => `
  SELECT c.id, c."batchId", c."scheduledAt", c.topic,
         COALESCE(c."meetLink", b."meetLink") AS "meetLink", t.name AS teacher, t.phone,
         (SELECT string_agg(s.name, ',' ORDER BY s.name) FROM "BatchStudent" bs JOIN "User" s ON s.id = bs."studentId"
          WHERE bs."batchId" = b.id AND s."isActive") AS students
  FROM "Class" c JOIN "Batch" b ON b.id = c."batchId" JOIN "User" t ON t.id = b."teacherId"
  WHERE c.status = 'SCHEDULED'
    AND c."scheduledAt" > now() + interval '${from} minutes' AND c."scheduledAt" <= now() + interval '${to} minutes'
    AND NOT EXISTS (SELECT 1 FROM class_alerts_sent a WHERE a."classId" = c.id AND a.kind = '${kind}' AND a.at = c."scheduledAt")
    AND t."isActive" AND b."archivedAt" IS NULL AND b."waReminders" -- admin's "Send reminders" switch
  ORDER BY c."scheduledAt" LIMIT 10`;
// The claim: one row per class, kind and class time (copied in SQL, so no time zone conversion).
const CLAIM = `INSERT INTO class_alerts_sent ("classId", kind, at) SELECT id, $2, "scheduledAt" FROM "Class" WHERE id = $1 ON CONFLICT DO NOTHING`;

const time = (d) => new Date(d).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' });
const firstName = (name) => String(name ?? '').trim().split(/\s+/)[0] || '';
const nameList = (names) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// The lines both messages share: when, what, and the link. A "Test: ..." topic reads as a test, but
// the topic itself is never sent: the planned topic often changes on the day.
function details(row, now) {
  const ms = new Date(row.scheduledAt).getTime() - now;
  const mins = Math.round(ms / 60000);
  const isTest = /^Test:/.test(row.topic ?? '');
  return {
    what: isTest ? 'test' : 'class',
    when: ms > 0 ? `starts in ${mins >= 90 ? `about ${Math.round(mins / 60)} hours` : `${Math.max(1, mins)} min`}, at ${time(row.scheduledAt)} IST.` : `started at ${time(row.scheduledAt)} IST.`,
    rest: `Join on Google Meet: ${row.meetLink}`,
  };
}

// To the teacher: their first name, and their students' first names (no batch name). `last`: the
// 2-minute last call.
function teacherText(row, now = Date.now(), last = false) {
  const d = details(row, now);
  const students = nameList(String(row.students ?? '').split(',').filter(Boolean).map(firstName));
  return `Hi ${firstName(row.teacher)},\nYour ${d.what}${students ? ` with ${students}` : ''} ${d.when}${last ? ' Please join now.' : ''}\n${d.rest}`;
}

// To one student's group (student, parent, admin): greets the student by first name.
function studentText(row, student, now = Date.now(), last = false) {
  const d = details(row, now);
  const hi = firstName(student);
  return `${hi ? `Hi ${hi}` : 'Hello'},\nYour ${d.what} ${d.when}\n${d.rest}\n${last ? 'Please join now.' : 'Please join a few minutes early.'}\n\nTeam AlmaED`;
}

// The batch's student groups (student, admin and the relay number), with whose group it is.
const GROUPS_OF_BATCH = `
  SELECT c."studentGroupJid", s.name AS student FROM "BatchStudent" bs
  JOIN "Batch" b ON b.id = bs."batchId"
  JOIN "User" s ON s.id = bs."studentId"
  JOIN "WaConversation" c ON c."teacherId" = b."teacherId" AND c."studentId" = bs."studentId"
  WHERE bs."batchId" = $1 AND c."studentGroupJid" IS NOT NULL AND NOT c."removeGroup"`;

// One reminder window: each due class is claimed before sending, so everyone gets it once even
// across restarts or overlapping passes.
async function remind(w) {
  for (const row of (await q(due(w))).rows) {
    const { rowCount } = await q(CLAIM, [row.id, w.kind]);
    if (rowCount !== 1) continue; // another pass got it
    if (row.phone) {
      try {
        await gowa.sendText(cfg.teacherDevice, toJid(row.phone, cfg.countryCode), teacherText(row));
      } catch (err) {
        console.error(`[reminders] teacher reminder for class ${row.id} failed:`, err.message);
      }
    }
    for (const g of (await q(GROUPS_OF_BATCH, [row.batchId])).rows) {
      await gowa.sendText(cfg.studentDevice, g.studentGroupJid, studentText(row, g.student))
        .catch((err) => console.error(`[reminders] group reminder for class ${row.id} failed:`, err.message));
    }
  }
}
// Every window, each pass (the teacher and the student groups).
const remindTeachers = async () => {
  for (const w of WINDOWS) await remind(w);
};

async function triggerSiteReminders() {
  if (!cfg.appUrl || !cfg.cronSecret) return;
  const res = await fetch(`${cfg.appUrl}/api/cron/class-reminders`, { headers: { Authorization: `Bearer ${cfg.cronSecret}` } });
  if (!res.ok) console.error(`[reminders] site reminder job -> HTTP ${res.status}`);
}

function start() {
  const every = (ms, fn, what) => setInterval(() => fn().catch((err) => console.error(`[reminders] ${what}:`, err.message)), ms).unref();
  every(60e3, remindTeachers, 'WhatsApp reminders');
  every(5 * 60e3, triggerSiteReminders, 'site reminder job');
  if (!cfg.appUrl || !cfg.cronSecret) console.warn('[reminders] APP_URL/CRON_SECRET not set: site reminder emails are not triggered from here');
}

module.exports = { start, remindTeachers, teacherText, studentText, WINDOWS };
