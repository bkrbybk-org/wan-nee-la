/**
 * D1 access. Every query lives here so the route handlers stay free of SQL and
 * the domain modules stay free of bindings.
 *
 * All statements are parameterised — no string interpolation into SQL anywhere
 * in this file, including for values that "obviously" came from our own tables.
 */

import { addDays, bangkokNow } from '../domain/dates.ts';
import type { LeaveTypeInput } from '../domain/leaveTypes.ts';
import { carriedInto, carryRule, type Carried } from '../domain/carry.ts';
import { computeBalances } from '../domain/leave.ts';
import type { Balance, Holiday, LeaveEntry, LeaveRequest, LeaveType, Quota, User } from '../types.ts';

const ENTRY_COLUMNS = `
	r.id, r.user_email, r.leave_type_id, r.start_date, r.end_date,
	r.start_half, r.end_half, r.days_total, r.note, r.note_private, r.status,
	r.created_at, r.cancelled_at,
	COALESCE(u.display_name, r.user_email) AS display_name,
	t.code  AS type_code,
	t.label_en AS type_label_en,
	t.label_th AS type_label_th,
	t.color AS color
`;

const ENTRY_FROM = `
	FROM leave_requests r
	LEFT JOIN users u ON u.email = r.user_email
	JOIN leave_types t ON t.id = r.leave_type_id
`;

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export async function getUser(db: D1Database, email: string): Promise<User | null> {
	return await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<User>();
}

export async function listUsers(db: D1Database): Promise<User[]> {
	const res = await db.prepare('SELECT * FROM users ORDER BY active DESC, display_name').all<User>();
	return res.results ?? [];
}

/**
 * Ensure a row exists for an authenticated Access identity, and give them this
 * year's quotas.
 *
 * The very first user to sign in becomes an admin — otherwise a fresh
 * deployment has no way to reach /admin and no way to grant anyone access to
 * it. Every later user is a normal user.
 */
export async function ensureUser(db: D1Database, email: string, year: number): Promise<User> {
	const existing = await getUser(db, email);
	if (existing) {
		// Every authenticated page load comes through here, so an unconditional
		// ensureQuotas() would mean a write on every single request — the INSERT
		// OR IGNORE is cheap per-call, but it is still a write, and D1's write
		// throughput is the tighter budget. The seeding is only ever needed twice
		// in a user's lifetime: the moment they first sign in (handled below, on
		// the insert branch) and the moment the calendar rolls into a year we
		// have not seeded for them yet. hasQuotas() turns the common case (same
		// user, same year, already seeded) into a read, and only falls through to
		// the write on 1 January — or the first request of the year, whichever
		// comes first — when a row genuinely needs creating.
		if (!(await hasQuotas(db, email, year))) {
			await ensureQuotas(db, email, year);
		}
		return existing;
	}

	// "First" is decided inside the insert, so two people signing in to an empty
	// app at the same moment cannot both be it.
	await db
		.prepare(
			`INSERT OR IGNORE INTO users (email, display_name, is_admin, active, created_at)
			 SELECT ?, ?, NOT EXISTS (SELECT 1 FROM users), 1, ?`,
		)
		.bind(email, defaultDisplayName(email), bangkokNow())
		.run();

	await ensureQuotas(db, email, year);
	return (await getUser(db, email))!;
}

/** "chatchai.w" -> "Chatchai W" — a placeholder the user can correct on /me. */
export function defaultDisplayName(email: string): string {
	const local = email.split('@')[0] ?? email;
	return (
		local
			.split(/[._-]+/)
			.filter(Boolean)
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join(' ') || email
	);
}

export async function setDisplayName(db: D1Database, email: string, name: string): Promise<void> {
	await db.prepare('UPDATE users SET display_name = ? WHERE email = ?').bind(name, email).run();
}

export async function setWeekStart(db: D1Database, email: string, weekStart: number): Promise<void> {
	await db.prepare('UPDATE users SET week_start = ? WHERE email = ?').bind(weekStart, email).run();
}

/**
 * Change someone's role, status or both; a field left out stays as it is.
 *
 * Returns false, having written nothing, when it would leave no active admin:
 * nobody could undo that. The condition is in the statement, so two admins
 * stepping down at the same moment cannot both pass it.
 */
export async function setAccess(db: D1Database, email: string, change: { isAdmin?: boolean; active?: boolean }): Promise<boolean> {
	const flag = (v: boolean | undefined) => (v === undefined ? null : Number(v));
	const res = await db
		.prepare(
			`UPDATE users SET is_admin = COALESCE(?1, is_admin), active = COALESCE(?2, active)
			 WHERE email = ?3
			   AND (is_admin = 0 OR active = 0
			        OR (COALESCE(?1, is_admin) = 1 AND COALESCE(?2, active) = 1)
			        OR EXISTS (SELECT 1 FROM users o WHERE o.email <> ?3 AND o.is_admin = 1 AND o.active = 1))`,
		)
		.bind(flag(change.isAdmin), flag(change.active), email)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Leave types, holidays
// ---------------------------------------------------------------------------

export async function listLeaveTypes(db: D1Database): Promise<LeaveType[]> {
	const res = await db.prepare('SELECT * FROM leave_types ORDER BY sort_order, id').all<LeaveType>();
	return res.results ?? [];
}

/**
 * Bookings per leave type, in any status. Cancelled ones count: the audit trail
 * and undo both refer to them, and they are just as invisible as confirmed ones
 * once their type is gone. This is what decides whether a type may be deleted.
 */
export async function leaveTypeUsage(db: D1Database): Promise<Map<number, number>> {
	const res = await db
		.prepare('SELECT leave_type_id AS id, COUNT(*) AS n FROM leave_requests GROUP BY leave_type_id')
		.all<{ id: number; n: number }>();
	return new Map((res.results ?? []).map((r) => [r.id, r.n]));
}

/** Add a leave type. Returns false when the code is already taken. */
export async function createLeaveType(db: D1Database, t: LeaveTypeInput & { code: string }): Promise<boolean> {
	const res = await db
		.prepare(
			`INSERT OR IGNORE INTO leave_types (code, label_th, label_en, color, default_days, counts_quota, sort_order, active, carry_max, carry_until, carry_from)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
		)
		.bind(t.code, t.label_th, t.label_en, t.color, t.default_days, t.counts_quota, t.sort_order, t.carry_max, t.carry_until, t.carry_from)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

/** Everything but the code, which is fixed once a type exists — see src/domain/leaveTypes.ts. */
export async function updateLeaveType(db: D1Database, id: number, t: LeaveTypeInput): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE leave_types
			 SET label_th = ?, label_en = ?, color = ?, default_days = ?, counts_quota = ?, sort_order = ?, active = ?,
			     carry_max = ?, carry_until = ?, carry_from = ?
			 WHERE id = ?`,
		)
		.bind(t.label_th, t.label_en, t.color, t.default_days, t.counts_quota, t.sort_order, t.active, t.carry_max, t.carry_until, t.carry_from, id)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

/**
 * Delete a leave type that has never been booked, with its quota rows.
 *
 * The usage guard is in the statement itself, not only in the route that
 * checked it a moment earlier: someone could book the type in between, and
 * then this would hide their booking (the same reasoning as migration 0010).
 * The quota delete runs in the same batch and is scoped to "no such type", so
 * when the guard refuses, it matches nothing either.
 */
export async function deleteUnusedLeaveType(db: D1Database, id: number): Promise<boolean> {
	const [del] = await db.batch([
		db
			.prepare(
				`DELETE FROM leave_types
				 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM leave_requests WHERE leave_type_id = leave_types.id)`,
			)
			.bind(id),
		db.prepare('DELETE FROM quotas WHERE leave_type_id = ? AND leave_type_id NOT IN (SELECT id FROM leave_types)').bind(id),
	]);
	return (del.meta.changes ?? 0) > 0;
}

export async function listHolidays(db: D1Database, from: string, to: string): Promise<Holiday[]> {
	const res = await db
		.prepare('SELECT * FROM holidays WHERE date BETWEEN ? AND ? ORDER BY date')
		.bind(from, to)
		.all<Holiday>();
	return res.results ?? [];
}

export async function holidaySet(db: D1Database, from: string, to: string): Promise<Set<string>> {
	return new Set((await listHolidays(db, from, to)).map((h) => h.date));
}

export async function addHoliday(db: D1Database, date: string, label: string): Promise<void> {
	await db.prepare('INSERT OR REPLACE INTO holidays (date, label) VALUES (?, ?)').bind(date, label).run();
}

export async function removeHoliday(db: D1Database, date: string): Promise<void> {
	await db.prepare('DELETE FROM holidays WHERE date = ?').bind(date).run();
}

// ---------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------

export async function listQuotas(db: D1Database, email: string, year: number): Promise<Quota[]> {
	const res = await db
		.prepare('SELECT * FROM quotas WHERE user_email = ? AND year = ?')
		.bind(email, year)
		.all<Quota>();
	return res.results ?? [];
}

/**
 * All quota rows for a year, across every user, in one round trip.
 *
 * /admin needs exactly this — quotas for the whole staff list for one year —
 * and used to get there by calling listQuotas() once per user, which is one
 * D1 round trip per row in the users table. Filtering by year alone (rather
 * than also binding the user list) keeps this a single indexed WHERE clause;
 * the admin route already has the full user list to join against in memory,
 * and a deactivated or since-deleted user's leftover quota row is harmless
 * dead weight, not a correctness problem.
 */
export async function listQuotasForYear(db: D1Database, year: number): Promise<Quota[]> {
	const res = await db.prepare('SELECT * FROM quotas WHERE year = ?').bind(year).all<Quota>();
	return res.results ?? [];
}

/**
 * Whether this user already has a quota row for every leave type this year —
 * the check that lets the common path skip the seeding write. See the comment
 * in ensureUser().
 *
 * Counts rather than merely asking whether any row exists. `ensureQuotas` is an
 * INSERT OR IGNORE across every leave type, so it also filled the gap when a
 * new type appeared mid-year — which is exactly how planned medical leave
 * arrived in migration 0009, types being addable only by SQL. An existence
 * check would have skipped that case forever and left existing staff with no
 * allowance for the new type, silently, until the next January.
 *
 * Both counts are index lookups on a table of a handful of rows, and they ride
 * in one round trip, so this still costs less than the write it avoids.
 */
async function hasQuotas(db: D1Database, email: string, year: number): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT (SELECT COUNT(*) FROM quotas WHERE user_email = ? AND year = ?) AS have,
			        (SELECT COUNT(*) FROM leave_types) AS want`,
		)
		.bind(email, year)
		.first<{ have: number; want: number }>();
	return (row?.have ?? 0) >= (row?.want ?? 0);
}

/** Seed any missing quota rows for the year from `leave_types.default_days`. */
export async function ensureQuotas(db: D1Database, email: string, year: number): Promise<void> {
	await db
		.prepare(
			`INSERT OR IGNORE INTO quotas (user_email, year, leave_type_id, days_allotted)
			 SELECT ?, ?, id, default_days FROM leave_types`,
		)
		.bind(email, year)
		.run();
}

export async function setQuota(
	db: D1Database,
	email: string,
	year: number,
	leaveTypeId: number,
	days: number,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO quotas (user_email, year, leave_type_id, days_allotted) VALUES (?, ?, ?, ?)
			 ON CONFLICT (user_email, year, leave_type_id) DO UPDATE SET days_allotted = excluded.days_allotted`,
		)
		.bind(email, year, leaveTypeId, days)
		.run();
}

/**
 * Set one leave type's quota for every active user. `db.batch()` sends the
 * whole set as one round trip instead of N sequential awaits — a 40-person
 * team is 40 batched statements, not 40 network round trips.
 */
export async function bulkSetQuota(db: D1Database, year: number, leaveTypeId: number, days: number): Promise<number> {
	const active = await db.prepare('SELECT email FROM users WHERE active = 1').all<{ email: string }>();
	const emails = (active.results ?? []).map((u) => u.email);
	if (emails.length === 0) return 0;

	const stmt = db.prepare(
		`INSERT INTO quotas (user_email, year, leave_type_id, days_allotted) VALUES (?, ?, ?, ?)
		 ON CONFLICT (user_email, year, leave_type_id) DO UPDATE SET days_allotted = excluded.days_allotted`,
	);
	await db.batch(emails.map((email) => stmt.bind(email, year, leaveTypeId, days)));
	return emails.length;
}

// ---------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------

/**
 * Confirmed leave overlapping [from, to], for the shared calendar / JSON feed /
 * LINE digest — the three surfaces that answer "who of us is out". A
 * deactivated user's leave is excluded here only; admin-facing queries
 * (listUserLeave, usedByType, confirmedRanges) are untouched so their history
 * and balances stay intact.
 *
 * `u` is a LEFT JOIN, so `u.active` is NULL when the user row is missing
 * entirely (never actually true today, but nothing guarantees it stays that
 * way). That absence has nothing to do with the active/inactive decision, so
 * treat NULL as "not deactivated" rather than filtering the row out for an
 * unrelated reason — only an explicit `active = 0` hides a row.
 */
/**
 * Confirmed leave overlapping a date range, optionally for one person.
 *
 * `email` narrows to that person and nothing else changes: deactivated people
 * stay out either way, because this is what the shared surfaces read and a
 * former colleague is not part of "who is out". Their history is still on
 * `/u/:email` for an admin.
 */
/**
 * Confirmed leave overlapping a range. Deactivated people are left out — the
 * shared surfaces never show them — unless `includeInactive`, which the HR
 * export sets: someone who left in June still took leave in March.
 */
export async function listLeaveInRange(
	db: D1Database,
	from: string,
	to: string,
	email?: string,
	opts: { includeInactive?: boolean } = {},
): Promise<LeaveEntry[]> {
	const res = await db
		.prepare(
			`SELECT ${ENTRY_COLUMNS} ${ENTRY_FROM}
			 WHERE r.status = 'confirmed' AND r.start_date <= ? AND r.end_date >= ?
			 AND (?4 = 1 OR u.active IS NULL OR u.active = 1)
			 AND (?3 IS NULL OR r.user_email = ?3)
			 ORDER BY r.start_date, display_name`,
		)
		.bind(to, from, email ?? null, opts.includeInactive ? 1 : 0)
		.all<LeaveEntry>();
	return res.results ?? [];
}

export async function listUserLeave(db: D1Database, email: string, year: number): Promise<LeaveEntry[]> {
	const res = await db
		.prepare(
			`SELECT ${ENTRY_COLUMNS} ${ENTRY_FROM}
			 WHERE r.user_email = ? AND r.start_date BETWEEN ? AND ?
			 ORDER BY r.start_date DESC`,
		)
		.bind(email, `${year}-01-01`, `${year}-12-31`)
		.all<LeaveEntry>();
	return res.results ?? [];
}

/**
 * Someone's confirmed leave from today on, soonest first, whatever year it
 * falls in — what /me leads with. A booking under way today is included.
 */
export async function listUpcomingFor(db: D1Database, email: string, today: string): Promise<LeaveEntry[]> {
	const res = await db
		.prepare(
			`SELECT ${ENTRY_COLUMNS} ${ENTRY_FROM}
			 WHERE r.user_email = ? AND r.status = 'confirmed' AND r.end_date >= ?
			 ORDER BY r.start_date ASC
			 LIMIT 100`,
		)
		.bind(email, today)
		.all<LeaveEntry>();
	return res.results ?? [];
}

/** Confirmed ranges for a user, for the overlap check. Cancelled rows do not block. */
export async function confirmedRanges(
	db: D1Database,
	email: string,
): Promise<{ id: string; start_date: string; end_date: string }[]> {
	const res = await db
		.prepare(`SELECT id, start_date, end_date FROM leave_requests WHERE user_email = ? AND status = 'confirmed'`)
		.bind(email)
		.all<{ id: string; start_date: string; end_date: string }>();
	return res.results ?? [];
}

/** Days used per leave type for a user in a year. Attributed by start date. */
/**
 * Days taken per person per leave type in a year, for everyone at once.
 *
 * One query rather than `usedByType` in a loop: the balances feed answers for
 * the whole roster, and a query per person is the shape that made `/admin` slow
 * enough to be worth fixing (PLAN 4.2).
 */
export async function usedByTypeForYear(db: D1Database, year: number): Promise<Map<string, Map<number, number>>> {
	const res = await db
		.prepare(
			`SELECT user_email, leave_type_id, SUM(days_total) AS days
			 FROM leave_requests
			 WHERE status = 'confirmed' AND start_date BETWEEN ? AND ?
			 GROUP BY user_email, leave_type_id`,
		)
		.bind(`${year}-01-01`, `${year}-12-31`)
		.all<{ user_email: string; leave_type_id: number; days: number }>();

	const byUser = new Map<string, Map<number, number>>();
	for (const row of res.results ?? []) {
		const forUser = byUser.get(row.user_email) ?? new Map<number, number>();
		forUser.set(row.leave_type_id, row.days);
		byUser.set(row.user_email, forUser);
	}
	return byUser;
}

export async function usedByType(db: D1Database, email: string, year: number): Promise<Map<number, number>> {
	const res = await db
		.prepare(
			`SELECT leave_type_id, SUM(days_total) AS days
			 FROM leave_requests
			 WHERE user_email = ? AND status = 'confirmed' AND start_date BETWEEN ? AND ?
			 GROUP BY leave_type_id`,
		)
		.bind(email, `${year}-01-01`, `${year}-12-31`)
		.all<{ leave_type_id: number; days: number }>();
	return new Map((res.results ?? []).map((r) => [r.leave_type_id, r.days]));
}

export async function insertLeave(db: D1Database, row: LeaveRequest, actor: string): Promise<void> {
	await db.batch([
		db
			.prepare(
				`INSERT INTO leave_requests
				 (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?)`,
			)
			.bind(
				row.id,
				row.user_email,
				row.leave_type_id,
				row.start_date,
				row.end_date,
				row.start_half,
				row.end_half,
				row.days_total,
				row.note,
				row.note_private,
				row.created_at,
			),
		auditStatement(db, row.id, actor, row.user_email, 'created', null, row),
	]);
}

export async function getLeave(db: D1Database, id: string): Promise<LeaveRequest | null> {
	return await db.prepare('SELECT * FROM leave_requests WHERE id = ?').bind(id).first<LeaveRequest>();
}

/** The same row as `getLeave`, with the display fields the edit page renders. */
export async function getLeaveEntry(db: D1Database, id: string): Promise<LeaveEntry | null> {
	return await db
		.prepare(`SELECT ${ENTRY_COLUMNS} ${ENTRY_FROM} WHERE r.id = ?`)
		.bind(id)
		.first<LeaveEntry>();
}

/**
 * Rewrite a booking in place.
 *
 * The `status = 'confirmed'` guard means a cancelled booking cannot be edited
 * back into existence — cancelling is the way out, and re-booking is the way
 * back in, so the balance arithmetic only ever has one path to reason about.
 */
export async function updateLeave(
	db: D1Database,
	id: string,
	row: Pick<
		LeaveRequest,
		'leave_type_id' | 'start_date' | 'end_date' | 'start_half' | 'end_half' | 'days_total' | 'note' | 'note_private'
	>,
	actor: string,
): Promise<boolean> {
	// Read the old values here rather than trusting the caller to pass them.
	// A trail with holes in it is worse than no trail, and the hole would
	// always be the route that forgot.
	const before = await getLeave(db, id);
	if (!before || before.status !== 'confirmed') return false;

	const [, update] = await db.batch([
		auditStatement(db, id, actor, before.user_email, 'edited', before, { ...before, ...row }, 'confirmed'),
		db
			.prepare(
				`UPDATE leave_requests
				 SET leave_type_id = ?, start_date = ?, end_date = ?, start_half = ?, end_half = ?, days_total = ?, note = ?, note_private = ?
				 WHERE id = ? AND status = 'confirmed'`,
			)
			.bind(
				row.leave_type_id,
				row.start_date,
				row.end_date,
				row.start_half,
				row.end_half,
				row.days_total,
				row.note,
				row.note_private,
				id,
			),
	]);
	return ((update.meta as { changes?: number }).changes ?? 0) > 0;
}

/**
 * Correct what a booking is charged, and nothing else about it.
 *
 * `counted` is the booking the new total was worked out from. If its dates have
 * moved since, that total is about some other booking, and nothing is written.
 */
export async function setLeaveDays(db: D1Database, counted: LeaveRequest, days: number, actor: string): Promise<boolean> {
	const same = `id = ? AND status = 'confirmed' AND start_date = ? AND end_date = ? AND start_half = ? AND end_half = ?`;
	const values = [counted.id, counted.start_date, counted.end_date, counted.start_half, counted.end_half];
	const [, update] = await db.batch([
		db
			.prepare(
				`INSERT INTO leave_audit (leave_id, actor_email, subject_email, action, at, before, after)
				 SELECT ?, ?, ?, 'edited', ?, ?, ? WHERE EXISTS (SELECT 1 FROM leave_requests WHERE ${same})`,
			)
			.bind(
				counted.id,
				actor,
				counted.user_email,
				bangkokNow(),
				JSON.stringify(snapshot(counted)),
				JSON.stringify(snapshot({ ...counted, days_total: days })),
				...values,
			),
		db.prepare(`UPDATE leave_requests SET days_total = ? WHERE ${same}`).bind(days, ...values),
	]);
	return (update.meta.changes ?? 0) > 0;
}

/**
 * Cancel a request. Returns false when nothing was cancelled — a wrong id, or a
 * row already cancelled. The status guard in the WHERE clause makes a double
 * submit a no-op rather than rewriting `cancelled_at`.
 */
export async function cancelLeave(db: D1Database, id: string, actor: string): Promise<boolean> {
	const before = await getLeave(db, id);
	if (!before || before.status !== 'confirmed') return false;

	const [, cancel] = await db.batch([
		auditStatement(db, id, actor, before.user_email, 'cancelled', before, null, 'confirmed'),
		db
			.prepare(`UPDATE leave_requests SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'confirmed'`)
			.bind(bangkokNow(), id),
	]);
	return ((cancel.meta as { changes?: number }).changes ?? 0) > 0;
}

/**
 * Put a cancelled booking back.
 *
 * Cancelling sets a status; it never deleted the row, so everything the booking
 * had — the note included — is still here and nothing has to be rebuilt from
 * the audit snapshot, which deliberately does not carry note text.
 *
 * The caller re-checks the booking rules first: days spent while it was
 * cancelled, or leave booked over the same dates, are both possible and both
 * mean the booking cannot simply come back. `days` is that check's count, since
 * a holiday may have been added or removed while it was away.
 */
export async function restoreLeave(db: D1Database, id: string, days: number, actor: string): Promise<boolean> {
	const row = await getLeave(db, id);
	if (!row || row.status !== 'cancelled') return false;

	const [, restore] = await db.batch([
		// `before` is null: what it is being restored from is an absence, which is
		// exactly what a cancel records as its own `after`.
		auditStatement(db, id, actor, row.user_email, 'restored', null, { ...row, days_total: days }, 'cancelled'),
		db
			.prepare(`UPDATE leave_requests SET status = 'confirmed', cancelled_at = NULL, days_total = ? WHERE id = ? AND status = 'cancelled'`)
			.bind(days, id),
	]);
	return ((restore.meta as { changes?: number }).changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

/**
 * `restored` is its own action rather than an `edited` with a status in the
 * snapshot. Undoing a cancellation is the one change that puts a booking back
 * into the calendar, and an admin reading the trail should not have to infer
 * that from two rows either side of it.
 */
export type AuditAction = 'created' | 'edited' | 'cancelled' | 'restored';

export interface AuditRow {
	id: number;
	leave_id: string;
	actor_email: string;
	subject_email: string;
	action: AuditAction;
	at: string;
	before: string | null;
	after: string | null;
}

/** What a snapshot records. Deliberately not the whole row — see below. */
export interface LeaveSnapshot {
	leave_type_id: number;
	start_date: string;
	end_date: string;
	start_half: string;
	end_half: string;
	days_total: number;
	note_private: number;
	/**
	 * Whether a note existed, not what it said.
	 *
	 * An audit trail that copied the text would put private notes in a second
	 * table, readable by every admin looking at the change log, and would keep
	 * them there after the booking was cancelled. Recording that the note
	 * changed is enough to answer the question the trail exists for.
	 */
	has_note: boolean;
}

function snapshot(row: {
	leave_type_id: number;
	start_date: string;
	end_date: string;
	start_half: string;
	end_half: string;
	days_total: number;
	note: string | null;
	note_private: number;
}): LeaveSnapshot {
	return {
		leave_type_id: row.leave_type_id,
		start_date: row.start_date,
		end_date: row.end_date,
		start_half: row.start_half,
		end_half: row.end_half,
		days_total: row.days_total,
		note_private: row.note_private,
		has_note: Boolean(row.note),
	};
}

/**
 * One audit row, as a statement to be batched with the change it describes.
 *
 * Returned rather than executed so the write and its record go to D1 together:
 * the mutation functions above batch them, which is as close to atomic as D1
 * offers, and means no code path can perform a change without recording it.
 */
/**
 * The most recent thing that happened to one booking — what an undo acts on.
 *
 * By id rather than by `at`: two changes inside the same second are possible,
 * and the autoincrement is the only ordering that cannot tie.
 */
export async function latestAudit(db: D1Database, leaveId: string): Promise<AuditRow | null> {
	return await db
		.prepare('SELECT * FROM leave_audit WHERE leave_id = ? ORDER BY id DESC LIMIT 1')
		.bind(leaveId)
		.first<AuditRow>();
}

function auditStatement(
	db: D1Database,
	leaveId: string,
	actor: string,
	subject: string,
	action: AuditAction,
	before: Parameters<typeof snapshot>[0] | null,
	after: Parameters<typeof snapshot>[0] | null,
	/**
	 * The status the change itself requires. Batch this *ahead* of the change:
	 * both then see the same row, so a change that finds nothing to do leaves no
	 * record of having happened.
	 */
	onlyIf: LeaveRequest['status'] | null = null,
): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO leave_audit (leave_id, actor_email, subject_email, action, at, before, after)
			 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
			 WHERE ?8 IS NULL OR EXISTS (SELECT 1 FROM leave_requests WHERE id = ?1 AND status = ?8)`,
		)
		.bind(
			leaveId,
			actor,
			subject,
			action,
			bangkokNow(),
			before ? JSON.stringify(snapshot(before)) : null,
			after ? JSON.stringify(snapshot(after)) : null,
			onlyIf,
		);
}

/** How many changes the trail holds, in all and since `since` — for the admin overview. */
export async function auditCounts(db: D1Database, since: string): Promise<{ total: number; since: number }> {
	const row = await db
		.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(at >= ?), 0) AS since FROM leave_audit')
		.bind(since)
		.first<{ total: number; since: number }>();
	return { total: row?.total ?? 0, since: row?.since ?? 0 };
}

export const AUDIT_ACTIONS: readonly AuditAction[] = ['created', 'edited', 'cancelled', 'restored'];

/** Everything that happened to one booking, newest first — its page's History. */
/**
 * Someone's bookings whose latest change was made by somebody else — an admin
 * who booked, moved or removed it — with that person's name. For My leave, so
 * the owner sees it without opening each booking.
 */
export async function changedByOthers(db: D1Database, email: string): Promise<Map<string, { name: string; action: AuditAction }>> {
	const res = await db
		.prepare(
			`SELECT a.leave_id, a.action, COALESCE(u.display_name, a.actor_email) AS name
			   FROM leave_audit a
			   JOIN (SELECT leave_id, MAX(id) AS id FROM leave_audit WHERE subject_email = ? GROUP BY leave_id) latest ON latest.id = a.id
			   LEFT JOIN users u ON u.email = a.actor_email
			  WHERE a.actor_email <> ?`,
		)
		.bind(email, email)
		.all<{ leave_id: string; action: AuditAction; name: string }>();
	return new Map((res.results ?? []).map((r) => [r.leave_id, { name: r.name, action: r.action }]));
}

/**
 * The latest changes made to someone's leave by anyone but them, newest first:
 * the admin person page's "Changes others made". Served by the subject index
 * (migration 0012).
 */
export async function auditByOthers(db: D1Database, email: string, limit: number): Promise<AuditRow[]> {
	const res = await db
		.prepare('SELECT * FROM leave_audit WHERE subject_email = ?1 AND actor_email <> ?1 ORDER BY id DESC LIMIT ?2')
		.bind(email, limit)
		.all<AuditRow>();
	return res.results ?? [];
}

export async function auditForLeave(db: D1Database, leaveId: string): Promise<AuditRow[]> {
	const res = await db.prepare('SELECT * FROM leave_audit WHERE leave_id = ? ORDER BY id DESC LIMIT 50').bind(leaveId).all<AuditRow>();
	return res.results ?? [];
}

export interface AuditFilter {
	/** Rows where this address is the actor or the subject — "what happened around this person". */
	who?: string;
	action?: AuditAction;
	/** 1-based. */
	page: number;
}

/**
 * One page of the trail, newest first, plus whether an older page exists.
 *
 * Asks for one row more than a page to learn that, rather than counting the
 * table: the admin page needs "is there an Older link", not a total. Ordered by
 * id, which cannot tie, so a page boundary never drops or repeats a row.
 */
export async function listAudit(db: D1Database, filter: AuditFilter, pageSize = 30): Promise<{ rows: AuditRow[]; more: boolean }> {
	const res = await db
		.prepare(
			`SELECT * FROM leave_audit
			  WHERE (?1 IS NULL OR actor_email = ?1 OR subject_email = ?1)
			    AND (?2 IS NULL OR action = ?2)
			  ORDER BY id DESC LIMIT ?3 OFFSET ?4`,
		)
		.bind(filter.who ?? null, filter.action ?? null, pageSize + 1, (filter.page - 1) * pageSize)
		.all<AuditRow>();
	const rows = res.results ?? [];
	return { rows: rows.slice(0, pageSize), more: rows.length > pageSize };
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

export interface DayCoverage {
	date: string;
	names: string[];
}

/**
 * Who else is already booked off across a range, by day.
 *
 * `exclude` is the person doing the booking — a warning that counts you against
 * yourself is noise — and `excludeId` drops the booking being edited, so moving
 * a booking by a day does not warn about the booking it is replacing.
 */
export async function coverageInRange(
	db: D1Database,
	from: string,
	to: string,
	exclude: string,
	excludeId?: string,
): Promise<Map<string, string[]>> {
	const res = await db
		.prepare(
			`SELECT r.start_date, r.end_date, r.user_email, COALESCE(u.display_name, r.user_email) AS display_name
			   FROM leave_requests r
			   LEFT JOIN users u ON u.email = r.user_email
			  WHERE r.status = 'confirmed'
			    AND r.start_date <= ? AND r.end_date >= ?
			    AND r.user_email <> ?
			    AND (u.active IS NULL OR u.active = 1)
			    AND (? = '' OR r.id <> ?)`,
		)
		.bind(to, from, exclude, excludeId ?? '', excludeId ?? '')
		.all<{ start_date: string; end_date: string; user_email: string; display_name: string }>();

	// Expanded here rather than in SQL: SQLite has no generate_series in D1, and
	// a range is at most a few weeks. A person counts once per day however many
	// bookings they hold on it — a morning and an afternoon booked separately
	// had listed them, and counted them, twice.
	const byDate = new Map<string, string[]>();
	const seen = new Set<string>();
	for (const row of res.results ?? []) {
		for (let d = row.start_date > from ? row.start_date : from; d <= to && d <= row.end_date; d = addDays(d, 1)) {
			if (seen.has(`${d} ${row.user_email}`)) continue;
			seen.add(`${d} ${row.user_email}`);
			const names = byDate.get(d) ?? [];
			names.push(row.display_name);
			byDate.set(d, names);
		}
	}
	return byDate;
}

/**
 * Add or replace many holidays at once.
 *
 * One batch, so a paste of a whole year either lands or does not — a partial
 * import would leave someone guessing which half of the list is in.
 */
export async function bulkUpsertHolidays(db: D1Database, rows: Holiday[]): Promise<number> {
	if (rows.length === 0) return 0;
	await db.batch(
		rows.map((h) =>
			db
				.prepare(
					`INSERT INTO holidays (date, label) VALUES (?, ?)
					 ON CONFLICT (date) DO UPDATE SET label = excluded.label`,
				)
				.bind(h.date, h.label),
		),
	);
	return rows.length;
}

export async function setLanguage(db: D1Database, email: string, lang: string): Promise<void> {
	await db.prepare('UPDATE users SET lang = ? WHERE email = ?').bind(lang, email).run();
}

/** Active headcount, for judging what "a lot of people are out" means. */
export async function activeUserCount(db: D1Database): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').first<{ n: number }>();
	return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// App config (LINE group id)
// ---------------------------------------------------------------------------

/**
 * The salt behind `personKeys`: random, made on first use, and never sent
 * anywhere. INSERT OR IGNORE then a read, so two first requests racing agree
 * on one salt rather than each keeping its own.
 */
export async function personKeySalt(db: D1Database): Promise<string> {
	const existing = await getConfig(db, 'person_key_salt');
	if (existing) return existing;
	const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
	await setConfigOnce(db, 'person_key_salt', fresh);
	return (await getConfig(db, 'person_key_salt')) ?? fresh;
}

export async function getConfig(db: D1Database, key: string): Promise<string | null> {
	const row = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind(key).first<{ value: string }>();
	return row?.value ?? null;
}

/** Store a value unless there already is one: the first writer wins, however many arrive at once. */
export async function setConfigOnce(db: D1Database, key: string, value: string): Promise<void> {
	await db.prepare('INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)').bind(key, value).run();
}

export async function deleteConfig(db: D1Database, key: string): Promise<void> {
	await db.prepare('DELETE FROM app_config WHERE key = ?').bind(key).run();
}

// ---------------------------------------------------------------------------
// Notification log
// ---------------------------------------------------------------------------

export type NotifyChannel = 'line' | 'push';

export type NotifyKind = 'daily' | 'week' | 'yearend';

export interface NotificationRun {
	date: string;
	kind: NotifyKind;
	channel: NotifyChannel;
	sent_at: string;
	people: number;
	status: string;
	error: string | null;
}

/**
 * Claim the right to notify for `date` on `channel`.
 *
 * Returns false when a row already exists, which means some earlier run already
 * handled this date on this channel. This is the guard against posting twice to
 * a company group chat — cron can fire more than once, and a manual re-run is
 * one curl away.
 *
 * The row is claimed *before* the push is attempted, so a crash mid-send fails
 * closed (no message) rather than open (two messages). A genuinely failed send
 * is visible in /admin and can be retried deliberately via `clearNotification`.
 *
 * Per channel, not per date: a LINE failure must not stop the browsers being
 * told, and a LINE success must not claim the date out from under them.
 */
export async function claimNotification(
	db: D1Database,
	date: string,
	kind: NotifyKind,
	channel: NotifyChannel,
	people: number,
): Promise<boolean> {
	const res = await db
		.prepare(
			`INSERT OR IGNORE INTO notification_runs (date, kind, channel, sent_at, people, status)
			 VALUES (?, ?, ?, ?, ?, 'pending')`,
		)
		.bind(date, kind, channel, bangkokNow(), people)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

export async function finishNotification(
	db: D1Database,
	date: string,
	kind: NotifyKind,
	channel: NotifyChannel,
	status: 'sent' | 'skipped_empty' | 'failed',
	error?: string,
): Promise<void> {
	await db
		.prepare(
			'UPDATE notification_runs SET status = ?, error = ?, sent_at = ? WHERE date = ? AND kind = ? AND channel = ?',
		)
		.bind(status, error ?? null, bangkokNow(), date, kind, channel)
		.run();
}

/** How many people a run reached, once it knows. */
export async function setNotificationPeople(db: D1Database, date: string, kind: NotifyKind, channel: NotifyChannel, people: number): Promise<void> {
	await db.prepare('UPDATE notification_runs SET people = ? WHERE date = ? AND kind = ? AND channel = ?').bind(people, date, kind, channel).run();
}

/** One run's row, if it exists. */
export async function getNotification(db: D1Database, date: string, kind: NotifyKind, channel: NotifyChannel): Promise<NotificationRun | null> {
	return await db
		.prepare('SELECT * FROM notification_runs WHERE date = ? AND kind = ? AND channel = ?')
		.bind(date, kind, channel)
		.first<NotificationRun>();
}

/** Drop a log row so a failed run can be retried. */
export async function clearNotification(
	db: D1Database,
	date: string,
	kind: NotifyKind,
	channel?: NotifyChannel,
): Promise<void> {
	if (channel) {
		await db
			.prepare('DELETE FROM notification_runs WHERE date = ? AND kind = ? AND channel = ?')
			.bind(date, kind, channel)
			.run();
		return;
	}
	await db.prepare('DELETE FROM notification_runs WHERE date = ? AND kind = ?').bind(date, kind).run();
}

export async function recentNotifications(db: D1Database, limit = 14): Promise<NotificationRun[]> {
	const res = await db
		.prepare('SELECT * FROM notification_runs ORDER BY date DESC, kind, channel LIMIT ?')
		.bind(limit)
		.all<NotificationRun>();
	return res.results ?? [];
}

/**
 * How long each kind of history is kept. Both tables were append-only, so they
 * grew for as long as the app ran (docs/ISSUES.md #26).
 *
 * The notification log answers "did this morning's post go out?" and /admin
 * shows its last 14 rows; three months is far more than that ever needs, and it
 * is never a claim that matters again once its day is past.
 *
 * The audit trail is a record of who changed whose leave, and it is kept much
 * longer on purpose: three full years covers the year being worked in, the two
 * before it, and any question about a balance that crossed New Year. Anything
 * the app can still change is inside that window by a wide margin — backdating
 * stops at 90 days and undo at 10 minutes.
 */
export const NOTIFICATION_KEEP_DAYS = 90;
export const AUDIT_KEEP_YEARS = 3;

/**
 * Drop history older than the retention above. Returns how many rows went, for
 * the cron's log line.
 *
 * Cut-offs are Bangkok dates, and both columns start with one, so a plain string
 * comparison is a date comparison. Rows *on* the cut-off day are kept.
 */
export async function pruneHistory(db: D1Database, today: string): Promise<{ notifications: number; audit: number }> {
	const runsBefore = addDays(today, -NOTIFICATION_KEEP_DAYS);
	const auditBefore = `${Number(today.slice(0, 4)) - AUDIT_KEEP_YEARS}${today.slice(4)}`;
	const [runs, audit] = await db.batch([
		db.prepare('DELETE FROM notification_runs WHERE date < ?').bind(runsBefore),
		db.prepare('DELETE FROM leave_audit WHERE at < ?').bind(auditBefore),
	]);
	return { notifications: runs.meta.changes ?? 0, audit: audit.meta.changes ?? 0 };
}

// ---------------------------------------------------------------------------
// Push subscriptions
// ---------------------------------------------------------------------------

/** Browsers one person can have notifications on in. */
const MAX_SUBSCRIPTIONS = 10;

export interface StoredSubscription {
	endpoint: string;
	user_email: string;
	p256dh: string;
	auth: string;
}

/**
 * Store a browser's subscription.
 *
 * Keyed on the endpoint, and the owner is overwritten along with the keys: the
 * same browser profile re-subscribing after a different person signed in must
 * end up owned by whoever is signed in now, not by whoever registered it first.
 *
 * Past MAX_SUBSCRIPTIONS the person's longest-silent browser makes room. Every
 * row is a request the digest makes, so one person must not be able to add them
 * without end; and replacing beats refusing, since the one that goes is most
 * likely a browser they no longer have.
 */
export async function saveSubscription(
	db: D1Database,
	sub: { endpoint: string; p256dh: string; auth: string },
	email: string,
): Promise<void> {
	await db.batch([
		db
			.prepare(
				`INSERT INTO push_subscriptions (endpoint, user_email, p256dh, auth, created_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(endpoint) DO UPDATE SET user_email = excluded.user_email,
				                                     p256dh = excluded.p256dh,
				                                     auth = excluded.auth`,
			)
			.bind(sub.endpoint, email, sub.p256dh, sub.auth, bangkokNow()),
		// The one just saved is never the one to go, however old its row is.
		db
			.prepare(
				`DELETE FROM push_subscriptions
				  WHERE user_email = ?1 AND endpoint != ?2
				    AND endpoint NOT IN (
				        SELECT endpoint FROM push_subscriptions
				         WHERE user_email = ?1 AND endpoint != ?2
				         ORDER BY COALESCE(last_seen, created_at) DESC, created_at DESC
				         LIMIT ?3)`,
			)
			.bind(email, sub.endpoint, MAX_SUBSCRIPTIONS - 1),
	]);
}

/** Remove one subscription. Scoped to its owner so an endpoint cannot be unsubscribed by someone else. */
export async function deleteSubscription(db: D1Database, endpoint: string, email: string): Promise<boolean> {
	const res = await db
		.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_email = ?')
		.bind(endpoint, email)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

/** Dropped by the sender when a push service reports the subscription gone. */
export async function deleteSubscriptionByEndpoint(db: D1Database, endpoint: string): Promise<void> {
	await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
}

export async function subscriptionsFor(db: D1Database, email: string): Promise<StoredSubscription[]> {
	const res = await db
		.prepare('SELECT endpoint, user_email, p256dh, auth FROM push_subscriptions WHERE user_email = ?')
		.bind(email)
		.all<StoredSubscription>();
	return res.results ?? [];
}

/**
 * Every subscription belonging to someone still active.
 *
 * Deactivated people drop off the digest the same way they drop off the shared
 * calendar — one rule, applied in the query rather than remembered at each call
 * site.
 */
export async function activeSubscriptions(db: D1Database): Promise<StoredSubscription[]> {
	const res = await db
		.prepare(
			`SELECT s.endpoint, s.user_email, s.p256dh, s.auth
			   FROM push_subscriptions s
			   JOIN users u ON u.email = s.user_email
			  WHERE u.active = 1`,
		)
		.all<StoredSubscription>();
	return res.results ?? [];
}

/**
 * How many browsers each person has notifications on in — for `/admin`, so an
 * admin knows whom to ask. Counts only: an endpoint names a push service and
 * a device, which is nobody's business on a roster page.
 */
export async function subscriptionCounts(db: D1Database): Promise<Map<string, number>> {
	const res = await db
		.prepare('SELECT user_email, COUNT(*) AS n FROM push_subscriptions GROUP BY user_email')
		.all<{ user_email: string; n: number }>();
	return new Map((res.results ?? []).map((r) => [r.user_email, r.n]));
}

export async function markSubscriptionSeen(db: D1Database, endpoint: string): Promise<void> {
	await db.prepare('UPDATE push_subscriptions SET last_seen = ? WHERE endpoint = ?').bind(bangkokNow(), endpoint).run();
}

// ---------------------------------------------------------------------------
// Composites
// ---------------------------------------------------------------------------

/**
 * Days carried into `year`, per person per leave type; for one person when
 * `email` is given. Nobody and no queries while no type carries over, and for a
 * year that has not begun (src/domain/carry.ts says why).
 */
export async function carriedForYear(
	db: D1Database,
	types: readonly LeaveType[],
	year: number,
	today: string,
	email?: string,
): Promise<Map<string, Map<number, Carried>>> {
	const carrying = year > Number(today.slice(0, 4)) ? [] : types.filter((t) => carryRule(t, year));
	if (carrying.length === 0) return new Map();

	const first = Math.min(...carrying.map((t) => t.carry_from)) - 1;
	const [quotas, taken] = await Promise.all([
		db
			.prepare('SELECT * FROM quotas WHERE year BETWEEN ?1 AND ?2 AND (?3 IS NULL OR user_email = ?3)')
			.bind(first, year - 1, email ?? null)
			.all<Quota>(),
		db
			.prepare(
				`SELECT user_email, leave_type_id, substr(start_date, 1, 7) AS month, SUM(days_total) AS days
				   FROM leave_requests
				  WHERE status = 'confirmed' AND start_date BETWEEN ?1 AND ?2 AND (?3 IS NULL OR user_email = ?3)
				  GROUP BY user_email, leave_type_id, month`,
			)
			.bind(`${first}-01-01`, `${year}-12-31`, email ?? null)
			.all<{ user_email: string; leave_type_id: number; month: string; days: number }>(),
	]);

	const rows = new Map<string, Quota[]>();
	for (const q of quotas.results ?? []) rows.set(q.user_email, [...(rows.get(q.user_email) ?? []), q]);
	const months = new Map<string, Map<string, number>>();
	const key = (who: string, typeId: number) => `${who}\u0000${typeId}`;
	for (const r of taken.results ?? []) {
		const k = key(r.user_email, r.leave_type_id);
		months.set(k, (months.get(k) ?? new Map<string, number>()).set(r.month, r.days));
	}

	// Nobody without an allowance row in an earlier year has anything to carry.
	const all = new Map<string, Map<number, Carried>>();
	for (const [who, own] of rows) {
		const mine = new Map<number, Carried>();
		for (const type of carrying) {
			const carried = carriedInto(type, year, own, months.get(key(who, type.id)) ?? new Map());
			if (carried) mine.set(type.id, carried);
		}
		all.set(who, mine);
	}
	return all;
}

/** One person's year: allowance rows, days taken and days carried in. What every balance is made from. */
export async function yearOf(db: D1Database, email: string, year: number, types: readonly LeaveType[], today: string) {
	const [quotas, used, carried] = await Promise.all([
		listQuotas(db, email, year),
		usedByType(db, email, year),
		carriedForYear(db, types, year, today, email),
	]);
	return { quotas, used, carried: carried.get(email) ?? new Map<number, Carried>() };
}

/** Everything the personal dashboard needs, in one place. */
export async function balancesFor(
	db: D1Database,
	email: string,
	year: number,
	types: readonly LeaveType[],
	today: string,
): Promise<Balance[]> {
	const { quotas, used, carried } = await yearOf(db, email, year, types, today);
	return computeBalances(types, quotas, used, carried, today);
}
