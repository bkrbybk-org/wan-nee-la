#!/usr/bin/env node
// Tests for the writes in src/repo/db.ts that must hold when two people act at
// the same moment. The schema and the queries are real, in SQLite; the second
// person is a change slipped in between a function's read and its write.
//
// Run: npm run test:repo
import * as db from '../src/repo/db.ts';
import { d1, freshDatabase } from './d1-sqlite.mjs';

let failures = 0;
const eq = (name, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${ok ? '' : ` -> got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
	if (!ok) failures++;
};

function world(people = []) {
	const sqlite = freshDatabase();
	for (const [email, isAdmin, active] of people) {
		sqlite.prepare('INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES (?, ?, ?, ?, ?)').run(email, email, isAdmin, active, '2026-01-01');
	}
	return {
		sqlite,
		DB: d1(sqlite),
		/** The same database, with `sql` run by somebody else just before the next batch. */
		racing(sql) {
			const real = d1(sqlite);
			return {
				...real,
				batch(statements) {
					sqlite.exec(sql);
					return real.batch(statements);
				},
			};
		},
		book: (id, status = 'confirmed') =>
			sqlite.exec(`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
				VALUES ('${id}', 'ploy', 1, '2030-03-04', '2030-03-06', 'full', 'full', 3, 'a note', 1, '${status}', '2026-01-01')`),
		row: (id) => ({ ...sqlite.prepare('SELECT start_date, days_total, note, note_private, status FROM leave_requests WHERE id = ?').get(id) }),
		trail: (id) => sqlite.prepare('SELECT action, before, after FROM leave_audit WHERE leave_id = ? ORDER BY id').all(id),
		access: (email) => Object.values(sqlite.prepare('SELECT is_admin, active FROM users WHERE email = ?').get(email)),
	};
}

// --- the first admin ------------------------------------------------------------
{
	const w = world();
	await Promise.all(['a@example.com', 'b@example.com', 'c@example.com'].map((e) => db.ensureUser(w.DB, e, 2030)));
	eq('first admin: three arriving at once make one admin', w.sqlite.prepare('SELECT COUNT(*) AS n, SUM(is_admin) AS admins FROM users').get().admins, 1);
}

// --- the last admin -------------------------------------------------------------
{
	const w = world([['a', 1, 1], ['b', 1, 1], ['left', 1, 0], ['staff', 0, 1]]);
	const both = await Promise.all([db.setAccess(w.DB, 'a', { isAdmin: false }), db.setAccess(w.DB, 'b', { active: false })]);
	eq('last admin: two stepping down at once, one is refused', both, [true, false]);
	eq('last admin: and stays as they were', w.access('b'), [1, 1]);
	eq('last admin: someone who has left does not count as one', await db.setAccess(w.DB, 'b', { isAdmin: false }), false);
	eq('last admin: anyone else may still be changed', [await db.setAccess(w.DB, 'staff', { active: false }), w.access('staff')], [true, [0, 0]]);
	eq('last admin: only what is named is written', [await db.setAccess(w.DB, 'staff', { isAdmin: true }), w.access('staff')], [true, [1, 0]]);
	eq('last admin: with another in place they may go', [await db.setAccess(w.DB, 'a', { isAdmin: true }), await db.setAccess(w.DB, 'b', { isAdmin: false, active: false }), w.access('b')], [true, true, [0, 0]]);
}

// --- the trail records what happened, and only that -------------------------------
const CANCEL = "UPDATE leave_requests SET status = 'cancelled' WHERE id = 'x'";
const RESTORE = "UPDATE leave_requests SET status = 'confirmed' WHERE id = 'x'";
const EDIT = { leave_type_id: 1, start_date: '2030-03-05', end_date: '2030-03-05', start_half: 'full', end_half: 'full', days_total: 1, note: null, note_private: 1 };
for (const [name, status, meanwhile, act] of [
	['an edit', 'confirmed', CANCEL, (DB) => db.updateLeave(DB, 'x', EDIT, 'a')],
	['a cancel', 'confirmed', CANCEL, (DB) => db.cancelLeave(DB, 'x', 'a')],
	['a restore', 'cancelled', RESTORE, (DB) => db.restoreLeave(DB, 'x', 3, 'a')],
]) {
	const w = world([['ploy', 0, 1]]);
	w.book('x', status);
	eq(`trail: ${name} that came too late changes and records nothing`, [await act(w.racing(meanwhile)), w.row('x').start_date, w.trail('x').length], [false, '2030-03-04', 0]);
	const v = world([['ploy', 0, 1]]);
	v.book('x', status);
	eq(`trail: ${name} in time is recorded once`, [await act(v.DB), v.trail('x').length], [true, 1]);
}

// --- a restored booking is charged what it costs now ------------------------------
{
	const w = world([['ploy', 0, 1]]);
	w.book('x', 'cancelled');
	await db.restoreLeave(w.DB, 'x', 2, 'a');
	eq('restore: with the new day count, in the trail as well', [w.row('x').days_total, JSON.parse(w.trail('x')[0].after).days_total], [2, 2]);
}

// --- recounting after a holiday ---------------------------------------------------
{
	const w = world([['ploy', 0, 1]]);
	w.book('x');
	const counted = await db.getLeave(w.DB, 'x');
	eq('recount: a note edited meanwhile is kept', [await db.setLeaveDays(w.racing("UPDATE leave_requests SET note = 'new', note_private = 0"), counted, 2, 'a'), w.row('x')], [true, { start_date: '2030-03-04', days_total: 2, note: 'new', note_private: 0, status: 'confirmed' }]);
	const [entry] = w.trail('x');
	eq('recount: recorded, from three days to two', [entry.action, JSON.parse(entry.before).days_total, JSON.parse(entry.after).days_total], ['edited', 3, 2]);
	eq('recount: not applied to a booking moved meanwhile', [await db.setLeaveDays(w.racing("UPDATE leave_requests SET start_date = '2030-03-05'"), counted, 1, 'a'), w.row('x').days_total, w.trail('x').length], [false, 2, 1]);
}

console.log(failures === 0 ? '\nAll repo tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
