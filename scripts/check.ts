import assert from 'node:assert/strict';
import { Detector, THRESH } from '../src/engine/detect.ts';
import { streaks, totalMs, actualSlots, hourDist, dayBlocks, weekDays, stackedDays, weeklyTotals, weekdayAverage, pieData, contributionGrid, level, dailyTotals } from '../src/stats.ts';
import { schedule, previews, buildQueue, clozeCards } from '../src/engine/srs.ts';
import { weeklyReview } from '../src/weekly.ts';
import { planBlocks, blockTimes, inQuiet, nextSundays } from '../src/remindCore.ts';
import { rows } from '../src/locales/strings.ts';
import { rows2 } from '../src/locales/strings2.ts';
import { rows3 } from '../src/locales/strings3.ts';
import { planDay } from '../src/engine/planner.ts';
import { daysUntil, fmtClock, fmtDate, fmtDur } from '../src/util.ts';
import { ACCENTS, contrast, dark, light } from '../src/palette.ts';
import { calibrate } from '../src/engine/detect.ts';
import { black } from '../src/palette.ts';
import { focusScore, hourWeekGrid, movingAvg, periodSummary, scoreTrend } from '../src/stats.ts';
import { cardsTsv, parseCardsText, parseCsv, parseSessionsCsv, reportMd, sessionsCsv, sessionsIcs } from '../src/exportfmt.ts';
import { readFileSync } from 'node:fs';
import { busySlots, parseIcs } from '../src/ics.ts';
import { breakLen } from '../src/presets.ts';

// flip start after 1s flat face-down, then stop on lift
const d = new Detector(THRESH.medium);
let ev: string | null = null, t = 0;
for (; t < 1300 && ev !== 'start'; t += 100) ev = d.feed(t, 0.01, 0.02, -0.98, false);
assert.equal(ev, 'start', 'flip start');
assert.equal(d.feed(t, 0.5, 0.5, -0.1, false), null, 'no start when up');
ev = null;
for (let i = 0; i < 20 && !ev; i++, t += 100) ev = d.feed(t, 0, 0, -0.98, true);
assert.equal(ev, null, 'steady stays running');
for (let i = 0; i < 10 && !ev; i++, t += 100) ev = d.feed(t, 0, 0, 0.2, true);
assert.equal(ev, 'stop', 'lift stops');

// jitter stop
const j = new Detector(THRESH.medium); ev = null; t = 0;
for (let i = 0; i < 30 && !ev; i++, t += 100) ev = j.feed(t, (i % 2 ? 1 : -1) * 0.3, 0, -0.9, true);
assert.equal(ev, 'stop', 'jitter stops');

// stats
assert.deepEqual(streaks([{ ms: 1 }, { ms: 1 }, { ms: 0 }, { ms: 1 }, { ms: 1 }, { ms: 0 }]), { current: 2, best: 2 });
assert.deepEqual(streaks([{ ms: 1 }, { ms: 0 }]), { current: 1, best: 1 });
const ss = [{ task_id: 1, start_ts: 0, end_ts: 3600000, heartbeat_ts: null }];
assert.equal(totalMs(ss, 0, 1800000), 1800000);
assert.equal(hourDist(ss).reduce((a, b) => a + b, 0), 3600000);
assert.equal(actualSlots(ss, 0).size, 6);
// srs
const now = Date.now(), card = { due: now, ease: 2.5, interval: 0, reps: 0, lapses: 0, stability: null, difficulty: null };
assert.equal(schedule(card, 0, now).due, now + 600000, 'again = 10m');
assert.equal(schedule(card, 2, now).interval, 1, 'new good = 1d');
const g1 = schedule(card, 2, now), g2 = schedule(g1, 2, now), g3 = schedule(g2, 2, now);
assert.deepEqual([g1.interval, g2.interval, g3.interval], [1, 3, 8], 'good ladder');
assert.equal(schedule(g3, 0, now).reps, 0, 'lapse resets');
assert.ok(schedule(g3, 0, now).ease < g3.ease, 'lapse lowers ease');
assert.deepEqual(previews(card, now), ['10m', '1d', '1d', '4d']);

// planner: interleaves subjects, respects taken slots + budget
const topics = [{ id: 1, subjectId: 10, done: false, last: 0 }, { id: 2, subjectId: 10, done: false, last: 0 }, { id: 3, subjectId: 20, done: false, last: 0 }];
const plan = planDay(topics, [{ subjectId: 20, days: 3 }], new Map(), new Set([102]), { startSlot: 102, endSlot: 132, blockSlots: 5, budgetSlots: 15 });
assert.equal(plan.length, 15, 'budget respected');
assert.ok(plan.every((p) => p.slot !== 102), 'taken slot skipped');
assert.equal(plan[0].taskId, 3, 'urgent subject first');
assert.notEqual(plan[0].taskId, plan[5].taskId, 'no repeat back-to-back subject');
// fsrs: published first-review ladder at 90% retention, then growth and lapse behaviour
assert.deepEqual(previews(card, now, 'fsrs'), ['10m', '1d', '4d', '14d'], 'fsrs first review');
const f1 = schedule(card, 2, now, 'fsrs'), later = now + f1.interval * 86400000;
const f2 = schedule({ ...f1, last_review: now }, 2, later, 'fsrs'), f3 = schedule({ ...f2, last_review: later }, 2, later + f2.interval * 86400000, 'fsrs');
assert.ok(f2.interval > f1.interval && f3.interval > f2.interval, 'fsrs intervals grow when recalled on time');
const lapse = schedule({ ...f3, last_review: later }, 0, later + f3.interval * 86400000, 'fsrs');
assert.ok((lapse.stability ?? 99) < (f3.stability ?? 0) && lapse.interval === 0, 'fsrs lapse drops stability');
assert.ok(schedule({ ...f3, last_review: later }, 3, later + f3.interval * 86400000, 'fsrs').interval > f3.interval, 'easy grows more');
assert.ok(schedule({ ...f1, last_review: now }, 2, now + 3600000, 'fsrs').interval >= 1, 'early review stays valid');

// daily limits: reviews first, then new, each capped
const mk = (id: number, due: number, last: number | null, reps: number) => ({ id, due, last_review: last, reps });
const q = buildQueue([mk(1, now - 5, now - 1e6, 2), mk(2, now - 9, now - 1e6, 1), mk(3, now - 1, null, 0), mk(4, now - 2, null, 0), mk(5, now + 1e9, null, 0)], now, { newPerDay: 1, reviewsPerDay: 5 }, { reviewsToday: 0, newToday: 0 });
assert.deepEqual(q.map((c) => c.id), [2, 1, 3], 'oldest due first, new capped at 1, future excluded');
assert.equal(buildQueue([mk(1, now - 5, now - 1e6, 2)], now, { newPerDay: 5, reviewsPerDay: 3 }, { reviewsToday: 3, newToday: 0 }).length, 0, 'review cap reached');

// cloze
const cl = clozeCards('The {{c1::mitochondria}} makes {{c2::ATP}}', 'cell bio');
assert.equal(cl.length, 2);
assert.equal(cl[0].front, 'The [...] makes ATP');
assert.equal(cl[1].front, 'The mitochondria makes [...]');
assert.ok(cl[0].back.startsWith('The mitochondria makes ATP') && cl[0].back.endsWith('cell bio'));
assert.equal(clozeCards('Capital of France is {{Paris}}').length, 1);
assert.equal(clozeCards('no blanks here').length, 0);

// Timer and study totals switch formats at an hour. Count exam days from local noon.
const D = 86400000, nowT = new Date(2026, 5, 10, 12).getTime();
assert.deepEqual([0, 59000, 3600000, 3661000].map(fmtClock), ['00:00', '00:59', '1:00:00', '1:01:01']);
assert.deepEqual([5, 60, 90].map(m => fmtDur(m * 60000)), ['5m', '1h 00m', '1h 30m']);
assert.equal(fmtDate('2026-10-18'), '18-10-2026');
assert.deepEqual(['2026-06-09', '2026-06-10', '2026-06-11'].map(day => daysUntil(day, nowT)), [-1, 0, 1]);
// weekly review: neglected subject near an exam wins, then goal gap, then growth
const mkS = (daysAgo: number, mins: number, task: number, extra = {}) => ({ task_id: task, start_ts: nowT - daysAgo * D, end_ts: nowT - daysAgo * D + mins * 60000, heartbeat_ts: null, ...extra });
const base = { now: nowT, weeklyGoalMs: 600 * 60000, rootOf: (id: number) => id, subjects: [{ id: 1, name: 'Maths' }, { id: 2, name: 'Physics' }], cardsReviewed: 0 };
const w1 = weeklyReview({ ...base, sessions: [mkS(0, 120, 1), mkS(1, 60, 1), mkS(2, 90, 2), mkS(9, 60, 1)], exams: [{ subjectId: 3, days: 5, name: 'Chem exam' }] });
assert.equal(w1.cur, 270 * 60000);
assert.equal(w1.prev, 60 * 60000);
assert.ok(w1.suggestion.includes('Plan a block') && w1.suggestion.includes('Chem exam') && !w1.suggestion.includes('{'), 'neglected subject with near exam');
const w2 = weeklyReview({ ...base, sessions: [mkS(0, 100, 1)], exams: [] });
assert.ok(w2.suggestion.includes('more minutes a day'), 'goal gap');
const w3 = weeklyReview({ ...base, sessions: [mkS(0, 700, 1), mkS(9, 100, 1)], exams: [] });
assert.ok(w3.suggestion.startsWith('Up '), 'growth');
assert.equal(w1.top?.id, 1);
assert.equal(weeklyReview({ ...base, sessions: [mkS(0, 60, 1, { quality: 4 }), mkS(1, 60, 1, { quality: 2, breaks: 1 })], exams: [] }).quality, 3);

// reminders: blocks, quiet hours (wrapping midnight), Sundays
const blocks = planBlocks([{ task_id: 1, date: '2026-06-10', slot: 110 }, { task_id: 1, date: '2026-06-10', slot: 111 }, { task_id: 1, date: '2026-06-10', slot: 112 }, { task_id: 2, date: '2026-06-10', slot: 113 }, { task_id: 1, date: '2026-06-11', slot: 60 }]);
assert.deepEqual(blocks.map((b) => [b.date, b.startSlot, b.taskId]), [['2026-06-10', 110, 1], ['2026-06-10', 113, 2], ['2026-06-11', 60, 1]], 'consecutive slots merge, task change splits');
assert.ok(inQuiet(23, 22, 7) && inQuiet(3, 22, 7) && !inQuiet(12, 22, 7) && !inQuiet(7, 22, 7) && !inQuiet(5, 5, 5), 'quiet hours wrap');
const bt = blockTimes(blocks, new Date(2026, 5, 10, 8).getTime(), 10, { start: 22, end: 7 });
assert.equal(bt.length, 3, 'future blocks kept');
assert.equal(new Date(bt[0].at).getHours() * 60 + new Date(bt[0].at).getMinutes(), 18 * 60 + 20 - 10, 'lead time applied (slot 110 = 18:20)');
assert.equal(blockTimes(blocks, new Date(2026, 5, 10, 19).getTime(), 10, { start: 22, end: 7 }).length, 1, 'past blocks dropped');
assert.equal(blockTimes(blocks, 0, 10, { start: 9, end: 11 }).filter((b) => b.date === '2026-06-11').length, 0, 'block at 10:00 inside quiet hours dropped');
const sundays = nextSundays(new Date(2026, 5, 10, 12).getTime(), 19, 2);
assert.deepEqual(sundays.map((d) => new Date(d).getDay()), [0, 0]);
assert.equal(new Date(sundays[0]).getDate(), 14);

// timeline / pie / contribution helpers
const H = 3600000, base0 = new Date(2026, 5, 8).getTime(); // a Monday
const sess = [
  { task_id: 1, start_ts: base0 + 9 * H, end_ts: base0 + 10.5 * H, heartbeat_ts: null },
  { task_id: 2, start_ts: base0 + 23 * H, end_ts: base0 + 25 * H, heartbeat_ts: null }, // crosses midnight
  { task_id: 1, start_ts: base0 + 2 * 24 * H + 8 * H, end_ts: base0 + 2 * 24 * H + 9 * H, heartbeat_ts: null },
];
const wd = weekDays(sess, base0);
assert.equal(wd[0].blocks.length, 2); assert.equal(wd[1].blocks.length, 1, 'midnight-crossing session is split');
assert.equal(wd[0].ms, 2.5 * H); assert.equal(wd[1].ms, 1 * H);
assert.equal(dayBlocks(sess, base0)[1].b, 24 * H, 'clipped to the day end');
const sd = stackedDays(sess, base0, 3, (id) => id);
assert.deepEqual(sd[0].parts.map((p) => p[0]), [1, 2]);
assert.equal(sd[0].parts[0][1], 1.5 * H);
assert.equal(weeklyTotals(sess, base0, 2)[1].ms, 4.5 * H, 'this week total');
assert.equal(weeklyTotals(sess, base0, 2)[0].ms, 0, 'previous week empty');
const pie = pieData([[1, 50], [2, 40], [3, 30], [4, 20], [5, 10], [6, 5]], 4);
assert.equal(pie.length, 4); assert.deepEqual(pie[3], { id: -1, ms: 35 }, 'rest grouped as other');
assert.equal(pieData([[1, 5], [2, 0]]).length, 1, 'zeros dropped');
const dt = dailyTotals(sess, base0 + 6 * 24 * H, 14).map((d) => ({ ...d }));
const grid = contributionGrid(dt, 1);
assert.ok(grid.cols.every((c) => c.length === 7 || c === grid.cols[grid.cols.length - 1]), 'full weeks except the last');
assert.equal(grid.cols[0].findIndex((d) => d), (new Date(dt[0].ts).getDay() + 6) % 7, 'first column padded to the week start');
assert.deepEqual([level(0, 10), level(1, 10), level(5, 10), level(10, 10)], [0, 1, 2, 4]);
assert.equal(weekdayAverage(sess, base0 + 6 * 24 * H, 1)[1] > 0, true);

// explicit calendar-week window
const wkFrom = new Date(2026, 5, 8).getTime(), ww = weeklyReview({ ...base, now: wkFrom + 3 * D, range: { from: wkFrom, to: wkFrom + 7 * D }, sessions: [{ task_id: 1, start_ts: wkFrom + 2 * D + 3600000, end_ts: wkFrom + 2 * D + 7200000, heartbeat_ts: null }, { task_id: 1, start_ts: wkFrom - 2 * D, end_ts: wkFrom - 2 * D + 1800000, heartbeat_ts: null }], exams: [] });
assert.equal(ww.cur, 60 * 60000, 'only sessions inside the calendar week count');
assert.equal(ww.prev, 30 * 60000, 'previous calendar week');

// translations: every row has all 6 languages and keeps the {placeholders} of the English text
const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).filter((x) => !/^\{\{/.test(x)).sort().join(',');
const old = new Set([...rows, ...rows2].map((r) => r[0]));
for (const r of rows3) assert.ok(!old.has(r[0]), `row already in strings/strings2: ${r[0]}`);
for (const r of [...rows, ...rows2, ...rows3]) {
  assert.equal(r.length, 7, `row needs 7 columns: ${r[0]}`);
  for (let i = 1; i < 7; i++) {
    assert.ok(r[i].trim().length > 0, `empty translation ${i} for: ${r[0]}`);
    assert.equal(ph(r[i].replace(/\{\{.*?\}\}/g, '')), ph(r[0].replace(/\{\{.*?\}\}/g, '')), `placeholders differ (col ${i}) for: ${r[0]}`);
  }
}

// WCAG AA (4.5:1) for every text colour on every surface it is drawn on, both themes
for (const [name, p] of Object.entries({ dark, light })) {
  for (const fg of ['text', 'muted', 'accentText', 'danger'] as const) {
    for (const bg of ['bg', 'surface', 'surface2'] as const) {
      assert.ok(contrast(p[fg], p[bg]) >= 4.5, `${name}: ${fg} on ${bg} = ${contrast(p[fg], p[bg]).toFixed(2)}`);
    }
  }
  for (const bg of ['accentA', 'accentB'] as const) assert.ok(contrast('#1A1206', p[bg]) >= 4.5, `${name}: button text on ${bg}`);
}

// every accent preset stays readable in both themes
for (const [id, a] of Object.entries(ACCENTS)) {
  for (const bg of ['bg', 'surface', 'surface2'] as const) {
    assert.ok(contrast(a.textDark, dark[bg]) >= 4.5, `${id}: text on dark ${bg}`);
    assert.ok(contrast(a.textLight, light[bg]) >= 4.5, `${id}: text on light ${bg} = ${contrast(a.textLight, light[bg]).toFixed(2)}`);
  }
  assert.ok(contrast('#1A1206', a.a) >= 4.5 && contrast('#1A1206', a.b) >= 4.5, `${id}: button text`);
}

// calibration
const still = (z: number) => Array.from({ length: 30 }, (_, i) => ({ x: 0.02, y: -0.03, z: z + (i % 2 ? 0.002 : -0.002) }));
const cal = calibrate(still(-0.93), still(0.4));
assert.ok(typeof cal === 'object' && cal.zStart > -0.95 && cal.zStart < -0.7 && cal.zStop > -0.5 && cal.zStop < 0.1, 'calibration thresholds sane');
assert.equal(typeof calibrate(still(0.1), still(0.4)), 'string', 'rejects not-face-down');
assert.equal(typeof calibrate(still(-0.95), still(-0.9)), 'string', 'rejects no lift');

// streak rest day: one zero day per week is forgiven
const wk = (ms: number[]) => ms.map((v, i) => ({ ms: v, ts: new Date(2026, 0, 5 + i).getTime() })); // starts on a Monday
assert.deepEqual(streaks(wk([1, 1, 0, 1, 1, 1, 1]), true), { current: 6, best: 6 }, 'one rest day forgiven');
assert.deepEqual(streaks(wk([1, 1, 0, 0, 1, 1, 1]), true), { current: 3, best: 3 }, 'second zero breaks');
assert.deepEqual(streaks(wk([1, 1, 0, 1, 1, 1, 1]), false), { current: 4, best: 4 }, 'rest off = plain');
// export / import formats
const xt = [{ id: 1, name: 'Maths', parent_id: null }, { id: 2, name: 'Calc, "II"', parent_id: 1 }];
const xs = [{ task_id: 2, start_ts: new Date(2026, 0, 5, 9, 0).getTime(), end_ts: new Date(2026, 0, 5, 9, 50).getTime(), heartbeat_ts: null, mode: 'pomodoro', quality: 4, note: 'line1\nline2' }];
const csv = sessionsCsv(xs, xt);
assert.deepEqual(parseCsv(csv)[1], ['2026-01-05 09:00', '2026-01-05 09:50', '50', 'Maths', 'Calc, "II"', 'pomodoro', '4', 'line1\nline2'], 'csv round trip with quotes/newlines');
const back = parseSessionsCsv(csv)[0];
assert.ok(back.start === xs[0].start_ts && back.end === xs[0].end_ts && back.subject === 'Maths' && back.topic === 'Calc, "II"' && back.quality === 4, 'own csv re-import');
const toggl = parseSessionsCsv('User,Project,Description,Start date,Start time,End date,End time\nme,Physics,Optics,2026-01-05,10:00:00,2026-01-05,11:30:00');
assert.equal(toggl[0].end - toggl[0].start, 90 * 60000); assert.equal(toggl[0].subject, 'Physics'); assert.equal(toggl[0].topic, 'Optics');
const forest = parseSessionsCsv('Start Time,End Time,Tag,Note\n2026-01-05 08:00,2026-01-05 08:25,Study,x\n2026-01-05 09:00,2026-01-05 09:00:05,Study,');
assert.equal(forest.length, 1, 'forest csv, <10s dropped'); assert.equal(forest[0].subject, 'Study');
assert.throws(() => parseSessionsCsv('a,b\n1,2'), /start and end/);
const tsv = cardsTsv([{ front: 'Q\t1', back: 'A', task_id: 2 }], xt);
assert.deepEqual(parseCardsText(tsv), [{ front: 'Q 1', back: 'A', tag: 'Maths' }], 'anki txt round trip');
assert.deepEqual(parseCardsText('<b>H2O</b>;water &amp; ice\nbad line'), [{ front: 'H2O', back: 'water & ice', tag: '' }], 'html stripped, semicolons');
const ics = sessionsIcs(xs, xt, 0);
assert.ok(ics.includes('BEGIN:VEVENT') && ics.includes('SUMMARY:Focus: Maths / Calc\\, "II"') && ics.includes('DESCRIPTION:line1\\nline2') && ics.split('\r\n').length > 8, 'ics');
assert.ok(reportMd(xs, xt, 0).includes('| Maths | 50m | 100% |'), 'markdown report');

// insights
assert.deepEqual(movingAvg([2, 4, 6, 8], 2), [2, 3, 5, 7]);
const hw = hourWeekGrid([{ task_id: 1, start_ts: new Date(2026, 0, 5, 9, 30).getTime(), end_ts: new Date(2026, 0, 5, 10, 30).getTime(), heartbeat_ts: null }]);
assert.equal(hw[1][9], 30 * 60000); assert.equal(hw[1][10], 30 * 60000, 'monday 9 and 10 split');
const fs0 = (q: number | null, breaks: number, min: number) => ({ task_id: 1, start_ts: 0, end_ts: min * 60000, heartbeat_ts: null, quality: q, breaks });
assert.equal(focusScore([fs0(5, 0, 50)]), 100); assert.equal(focusScore([fs0(1, 1, 0)]), 0); assert.equal(focusScore([]), null);
assert.ok(focusScore([fs0(null, 0, 25)])! > 40 && focusScore([fs0(null, 0, 25)])! < 70, 'unrated is neutral');
{ const w = Date.UTC(2026, 0, 5), tt = scoreTrend([{ task_id: 1, start_ts: w + 1000, end_ts: w + 3000000, heartbeat_ts: null, quality: 5, breaks: 0 }], w, 3); assert.deepEqual(tt, [null, null, 100], 'scoreTrend: last slot is the given week'); }

// black theme readable; app never asks for network
for (const fg of ['text', 'muted', 'accentText', 'danger'] as const) for (const bg of ['bg', 'surface', 'surface2'] as const) assert.ok(contrast(black[fg], black[bg]) >= 4.5, `black: ${fg} on ${bg}`);
assert.ok(/blockedPermissions:[^\]]*'android\.permission\.INTERNET'/.test(readFileSync('app.config.ts', 'utf8')), 'INTERNET permission must stay blocked');
// calendar import
{
  const D0 = new Date(2026, 0, 5).getTime(); // Monday
  const cal = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'DTSTART;TZID=Asia/Kolkata:20260105T090000', 'DTEND;TZID=Asia/Kolkata:20260105T103000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4', 'EXDATE;TZID=Asia/Kolkata:20260107T090000', 'SUMMARY:Lecture\, Aero', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20260106', 'SUMMARY:Holiday', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART:20260106T060000Z', 'DTEND:20260106T070000Z', 'SUMMARY:Lab', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const ev = parseIcs(cal, D0 - 1, D0 + 30 * D);
  assert.equal(ev.filter((e) => e.title === 'Lecture, Aero').length, 3, 'weekly Mon/Wed x4 minus one exdate');
  assert.deepEqual(ev.filter((e) => e.title === 'Lecture, Aero').map((e) => new Date(e.start_ts).getDay()), [1, 1, 3], 'mon, (wed skipped), mon, wed');
  assert.ok(!ev.some((e) => e.title === 'Holiday'), 'all-day skipped');
  assert.equal(ev.find((e) => e.title === 'Lab')!.start_ts, Date.UTC(2026, 0, 6, 6), 'utc time');
  const bs = busySlots([{ start_ts: D0 + 9 * 3600000, end_ts: D0 + 10.5 * 3600000 }], D0);
  assert.equal(bs.size, 9); assert.ok(bs.has(54) && bs.has(62) && !bs.has(63), '09:00-10:30 = slots 54..62');
  assert.equal(parseIcs(sessionsIcs(xs, xt, 0), 0, Infinity)[0].start_ts, xs[0].start_ts, 'own ics re-reads');
}

// wrapped + long breaks
{
  const ps = periodSummary(sess, base0, base0 + 7 * D, (id) => id);
  assert.equal(ps.total, 4.5 * H); assert.equal(ps.count, 3); assert.equal(ps.activeDays, 3); assert.equal(ps.streak, 3); assert.equal(ps.top[0][0], 1);
  const c = { breakMin: 5, longBreakMin: 15, longEvery: 4 };
  assert.deepEqual([1, 2, 3, 4, 8].map((n) => breakLen(c, n)), [5, 5, 5, 15, 15]);
  assert.equal(breakLen({ ...c, longEvery: 0 }, 4), 5, 'long break off');
}
console.log('pass');
