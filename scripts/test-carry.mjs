// Carry-over of unused leave: the rule (src/domain/carry.ts), what a booking may
// draw on because of it (leftFor), and the rows it is worked out from.
//
// Run: npm run test:carry
import { carriedInto, carriedOn, carryRule } from '../src/domain/carry.ts';
import { computeBalances, leftFor, validateBooking } from '../src/domain/leave.ts';
import { parseLeaveTypeForm } from '../src/domain/leaveTypes.ts';
import { unusedLeave } from '../src/domain/report.ts';
import { yearEndNotice } from '../src/notify/yearend.ts';
import * as db from '../src/repo/db.ts';
import { d1, freshDatabase } from './d1-sqlite.mjs';

let failures = 0;
const eq = (name, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	console.log(ok ? `PASS: ${name}` : `FAIL: ${name} -> got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	if (!ok) failures++;
};

/** Ten days a year; up to five carry over, for leave starting by the end of March, from 2027 on. */
const annual = { id: 1, code: 'annual', label_en: 'Annual', label_th: 'ลาพักร้อน', color: '#000000', default_days: 10, counts_quota: 1, sort_order: 1, active: 1, carry_max: 5, carry_until: 3, carry_from: 2027 };
const row = (year, days_allotted = 10, leave_type_id = 1) => ({ user_email: 'a', year, leave_type_id, days_allotted });
const into = (year, taken, rows = [row(2026), row(2027), row(2028)], type = annual) => carriedInto(type, year, rows, new Map(Object.entries(taken)));

// --- the rule ---------------------------------------------------------------------
eq('off: 0 days lets nothing in', carryRule({ ...annual, carry_max: 0 }, 2027), null);
eq('off: nor does a type without an allowance', carryRule({ ...annual, counts_quota: 0 }, 2027), null);
eq('off: nor a year before the first', carryRule(annual, 2026), null);
eq('on: how many, and until when', carryRule(annual, 2027), { max: 5, until: '2027-03-31' });
eq('on: the end of February in a leap year', carryRule({ ...annual, carry_until: 2 }, 2028)?.until, '2028-02-29');

// --- what comes in ----------------------------------------------------------------
eq('in: what was left, up to the most allowed', into(2027, { '2026-05': 2 })?.days, 5);
eq('in: less when less was left', into(2027, { '2026-05': 7.5 })?.days, 2.5);
eq('in: nothing after an overdrawn year', into(2027, { '2026-05': 12 })?.days, 0);
eq('in: nothing from a year without an allowance row, as for a newcomer', into(2027, {}, [row(2027)])?.days, 0);
eq('in: another type\'s row is not one', into(2027, {}, [row(2026, 10, 2)])?.days, 0);
eq('in: leave starting in time is counted as early', into(2027, { '2027-01': 1, '2027-03': 2, '2027-04': 4 })?.early, 3);
eq('chain: carried days not used do not carry on again', into(2028, { '2026-05': 5, '2027-06': 8 })?.days, 2);
eq('chain: used in time, they spare the year\'s own', into(2028, { '2026-05': 5, '2027-02': 5, '2027-06': 8 })?.days, 2);
eq('chain: leave after the date is all the year\'s own', into(2028, { '2027-04': 9 })?.days, 1);
eq('chain: years before the first carry nothing', into(2027, { '2026-05': 8 }, [row(2025), row(2026)])?.days, 2);

// --- which of them count ------------------------------------------------------------
const carried = { days: 5, early: 2, until: '2027-03-31' };
eq('count: all until the last day', carriedOn(carried, '2027-03-31'), 5);
eq('count: afterwards only those used', carriedOn(carried, '2027-04-01'), 2);
eq('count: never more than came in', carriedOn({ ...carried, early: 8 }, '2027-04-01'), 5);
eq('count: nothing where nothing carries', carriedOn(undefined, '2027-01-01'), 0);

// --- what a booking may draw on -------------------------------------------------------
const world = (used, early, days = 5) => ({ quotas: [row(2027)], used: new Map([[1, used]]), carried: new Map([[1, { days, early, until: '2027-03-31' }]]) });
const booking = (start_date, days_total) => ({ leave_type_id: 1, start_date, days_total });
eq('book: in time, both', leftFor(annual, '2027-03-31', world(0, 0)).left, 15);
eq('book: after it, the year\'s own', leftFor(annual, '2027-04-01', world(0, 0)).left, 10);
eq('book: what was taken in time came out of the carried days', leftFor(annual, '2027-06-01', world(4, 4)).left, 10);
eq('book: and beyond them, out of the year\'s own', leftFor(annual, '2027-06-01', world(7, 7)).left, 8);
eq('book: leave booked for later leaves the carried days alone', leftFor(annual, '2027-02-01', world(10, 0)).left, 5);
eq('edit: within the time, its days are credited', leftFor(annual, '2027-03-01', world(3, 3), booking('2027-02-01', 3)), { left: 15, credit: 3 });
eq('edit: moved past the date, it no longer has the carried days', leftFor(annual, '2027-06-01', world(13, 3), booking('2027-02-01', 3)), { left: 0, credit: 0 });
eq('edit: moved from later on, it is credited', leftFor(annual, '2027-06-01', world(10, 0), booking('2027-08-01', 2)), { left: 2, credit: 2 });
eq('edit: another year\'s booking is not credited', leftFor(annual, '2027-06-01', world(10, 0), booking('2026-12-01', 2)), { left: 0, credit: 0 });
{
	const move = (start) => {
		const own = leftFor(annual, start, world(13, 3), booking('2027-02-01', 3));
		const input = { leaveTypeId: 1, startDate: start, endDate: start, startHalf: 'full', endHalf: 'full', note: '', notePrivate: true };
		const got = validateBooking(input, { holidays: new Set(), existing: [], types: [annual], remaining: new Map([[1, own.left]]), today: '2027-01-15', credit: { typeId: 1, days: own.credit } });
		return got.ok ? 'ok' : got.error.key;
	};
	eq('edit: the rules refuse that move, and allow one in time', [move('2027-06-01'), move('2027-03-01')], ['error.noneLeft', 'ok']);
}

// --- what people are shown --------------------------------------------------------------
{
	const card = (on) => {
		const [b] = computeBalances([annual], [row(2027)], new Map([[1, 3]]), new Map([[1, { ...carried, early: 3 }]]), on);
		return [b.allotted, b.carried, b.carriedOpen, b.remaining];
	};
	eq('card: before the date, with what is still to use', card('2027-02-01'), [10, 5, { days: 2, until: '2027-03-31' }, 12]);
	eq('card: after it, what was not used is gone', card('2027-04-01'), [10, 3, null, 10]);
	const people = [{ email: 'a', display_name: 'A', active: 1 }];
	const [r] = unusedLeave(people, annual, [row(2027)], new Map([['a', new Map([[1, 3]])]]), new Map([['a', new Map([[1, carried]])]]), '2027-11-01');
	eq('report: carried days that lapsed are not reported as left', [r.allotted, r.left], [12, 9]);
	eq('reminder: says what carries over', yearEndNotice({ left: 6 }, annual, 2026, 'en').body, 'Book them before the year ends. Up to 5 days carry over, for leave starting by 31 Mar.');
	eq('reminder: and nothing when nothing does', yearEndNotice({ left: 6 }, { ...annual, carry_max: 0 }, 2026, 'en').body, 'Book them before the year ends.');
}

// --- the form ----------------------------------------------------------------------------
{
	const form = (o) => parseLeaveTypeForm({ label_th: 'ก', label_en: 'A', color: '#000000', default_days: '10', ...o }, false);
	const stored = (o) => { const r = form(o); return r.ok ? [r.value.carry_max, r.value.carry_until, r.value.carry_from] : r.error.key; };
	eq('form: without the fields, nothing carries', stored({})[0], 0);
	eq('form: with them, as typed, to a half day', stored({ carry_max: '4.6', carry_until: '6', carry_from: '2028' }), [4.5, 6, 2028]);
	eq('form: days out of range', stored({ carry_max: '400' }), 'flash.daysRange');
	for (const o of [{ carry_until: '13' }, { carry_until: '0' }, { carry_until: '2.5' }, { carry_from: '1999' }, { carry_from: 'soon' }]) eq(`form: refuses ${JSON.stringify(o)}`, stored(o), 'flash.typeBadCarry');
}

// --- from the database ---------------------------------------------------------------------
{
	const sqlite = freshDatabase();
	eq('database: every type starts with carry-over off', sqlite.prepare('SELECT COUNT(*) AS n FROM leave_types WHERE carry_max <> 0').get().n, 0);
	let queries = 0;
	const real = d1(sqlite);
	const DB = { ...real, prepare: (sql) => { queries++; return real.prepare(sql); } };
	const types = await db.listLeaveTypes(DB);
	queries = 0;
	eq('database: while it is off, nothing is asked and nothing comes in', [(await db.carriedForYear(DB, types, 2027, '2027-02-01')).size, queries], [0, 0]);

	const on = types.map((t) => (t.code === 'annual' ? { ...t, carry_max: 5, carry_until: 3, carry_from: 2027 } : t));
	const id = on.find((t) => t.code === 'annual').id;
	const book = (key, who, start, days, status = 'confirmed') =>
		sqlite.prepare(`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at) VALUES (?, ?, ?, ?, ?, 'full', 'full', ?, NULL, 1, ?, '2026-01-01')`).run(key, who, id, start, start, days, status);
	for (const who of ['a', 'b', 'new']) sqlite.prepare("INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES (?, ?, 0, 1, '2026-01-01')").run(who, who);
	for (const who of ['a', 'b']) await db.setQuota(DB, who, 2026, id, 10);
	await db.setQuota(DB, 'new', 2027, id, 10);
	book('1', 'a', '2026-06-01', 7);
	book('2', 'a', '2026-07-01', 2, 'cancelled');
	book('3', 'a', '2027-02-01', 1);
	const all = await db.carriedForYear(DB, on, 2027, '2027-02-01');
	eq('database: each person\'s own, cancelled leave aside', [all.get('a').get(id), all.get('b').get(id).days], [{ days: 3, early: 1, until: '2027-03-31' }, 5]);
	eq('database: a newcomer has none', all.has('new'), false);
	eq('database: asked for one person, the same answer', [...(await db.carriedForYear(DB, on, 2027, '2027-02-01', 'a'))], [['a', all.get('a')]]);
	eq('database: a year not begun receives none yet', (await db.carriedForYear(DB, on, 2027, '2026-12-31')).size, 0);
	eq('database: the balance adds up', (await db.balancesFor(DB, 'a', 2027, on, '2027-02-01')).filter((b) => b.type.id === id).map((b) => [b.allotted, b.carried, b.used, b.remaining]), [[10, 3, 1, 12]]);
}

console.log(failures === 0 ? '\nAll carry-over tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
