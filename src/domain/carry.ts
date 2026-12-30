/**
 * Carry-over: unused days of one year added to the next. A rule each leave type
 * may have, off unless an admin sets `carry_max` (migration 0013). Pure, and
 * tested by `scripts/test-carry.mjs`.
 *
 *  - At most `carry_max` days come in, and never more than were left of the
 *    year's own allowance: days carried in do not carry on again.
 *  - They pay for leave that starts by the end of month `carry_until`, and are
 *    used before the year's own days. What is not used by then is gone.
 *  - Only a year that has begun receives any. Until then the old year can still
 *    be booked, and the same days would be spent twice.
 *  - Only from a year in which the person had an allowance row. The default that
 *    stands in for a missing row (`allottedFor`) is for years ahead; taken for a
 *    year past, it would give a newcomer days from before they joined.
 */

import { lastOfMonth } from './dates.ts';
import type { LeaveType, Quota } from '../types.ts';

export interface Carried {
	/** Days that came in from the year before. */
	days: number;
	/** Days of leave this year that start in time to be paid from them. */
	early: number;
	/** The last date leave may start on to use them. */
	until: string;
}

/** What this type lets into `year`, or null when nothing. */
export function carryRule(type: LeaveType, year: number): { max: number; until: string } | null {
	if (!type.counts_quota || !(type.carry_max > 0) || year < type.carry_from) return null;
	return { max: type.carry_max, until: lastOfMonth(year, type.carry_until) };
}

/**
 * One person's days of `type` carried into `year`. `byMonth` is what they took,
 * by the month ("2027-03") each booking starts in, and `quotas` their rows; both
 * from the year before `carry_from` on, since each year depends on the last.
 */
export function carriedInto(type: LeaveType, year: number, quotas: readonly Quota[], byMonth: ReadonlyMap<string, number>): Carried | null {
	const rule = carryRule(type, year);
	if (!rule) return null;
	const taken = (y: number, through: number) => {
		let days = 0;
		for (let m = 1; m <= through; m++) days += byMonth.get(`${y}-${String(m).padStart(2, '0')}`) ?? 0;
		return days;
	};
	let days = 0;
	for (let y = type.carry_from - 1; y < year; y++) {
		const row = quotas.find((q) => q.leave_type_id === type.id && q.year === y);
		const paidByCarry = Math.min(days, taken(y, type.carry_until));
		days = row ? Math.min(rule.max, Math.max(0, row.days_allotted - (taken(y, 12) - paidByCarry))) : 0;
	}
	return { days, early: taken(year, type.carry_until), until: rule.until };
}

/** How many carried days count towards leave starting on `date`: all of them in time, afterwards only those used. */
export function carriedOn(carried: Carried | null | undefined, date: string): number {
	if (!carried) return 0;
	return date <= carried.until ? carried.days : Math.min(carried.days, carried.early);
}
