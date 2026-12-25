/**
 * LINE Messaging API — the 09:00 Asia/Bangkok digest.
 *
 * LINE Notify was terminated on 2025-03-31, so the Messaging API push endpoint
 * is the only remaining way to post into a group. That has three consequences
 * the rest of this file exists to handle:
 *
 *  1. Pushing requires an Official Account whose bot has been invited to the
 *     group. The bot can only post to groups it belongs to.
 *  2. The group id is not visible anywhere in the LINE app. It arrives in a
 *     webhook event as `source.groupId`, which is why `/line/webhook` exists —
 *     capture it once, store it, done. Later groups do not replace it.
 *  3. Push is metered, and LINE bills a group push as one message *per member*.
 *     A 20-person group posted to daily is 600 messages a month, which will
 *     exceed a free allowance. The scheduled handler therefore skips days with
 *     nobody on leave rather than posting "nobody is out today".
 */

import { addDays, describeRange, isWeekend, shortDate, weekdayName } from '../domain/dates.ts';
import { cleanDisplayName } from '../domain/people.ts';
import type { LeaveEntry } from '../types.ts';

export const LINE_PUSH_URL = 'https://api.line.me/v2/bot/message/push';

/** Longest a LINE text message may be. */
const TEXT_LIMIT = 4900;

/**
 * Compare two strings without leaking, through timing, how much of the prefix
 * matched. Relevant because the value being compared is an attacker-supplied
 * signature on a public endpoint.
 */
export function timingSafeEqual(a: string, b: string): boolean {
	// Length is not secret — it is visible from the header itself.
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/**
 * Verify `X-Line-Signature`: base64(HMAC-SHA256(raw request body, channel secret)).
 *
 * The body must be the exact bytes LINE sent. Re-serialising a parsed object
 * changes key order and whitespace and the signature will never match.
 */
export async function verifyLineSignature(rawBody: string, signature: string, channelSecret: string): Promise<boolean> {
	if (!signature || !channelSecret) return false;
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(channelSecret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
	const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
	return timingSafeEqual(expected, signature);
}

/** Far more than LINE sends in one delivery, and little enough to hold in memory. */
export const WEBHOOK_BODY_LIMIT = 256 * 1024;

/**
 * The webhook's raw body, or null once it passes the limit.
 *
 * Counted while it arrives, not from Content-Length: the caller is not known
 * to be LINE until the body has been read, so nothing it says is to be trusted.
 */
export async function readWebhookBody(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
	if (!body) return '';
	const reader = body.getReader();
	const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
	let text = '';
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		size += value.byteLength;
		if (size > WEBHOOK_BODY_LIMIT) {
			await reader.cancel();
			return null;
		}
		text += decoder.decode(value, { stream: true });
	}
}

/**
 * The group id carried by a webhook event, if this event came from a group the
 * bot is in — `leave` is sent as it is removed from one.
 */
export function groupIdFromWebhook(body: unknown): string | null {
	const events = (body as { events?: unknown })?.events;
	if (!Array.isArray(events)) return null;
	for (const event of events) {
		const { type, source } = (event ?? {}) as { type?: string; source?: { type?: string; groupId?: string } };
		if (type === 'leave') continue;
		if (source?.type === 'group' && typeof source.groupId === 'string' && source.groupId) {
			return source.groupId;
		}
	}
	return null;
}

function halfSuffix(entry: LeaveEntry, date: string): string {
	// Which half of *this* day the booking covers — a range's middle days are
	// always full even when its ends are not.
	if (entry.start_date === entry.end_date) {
		return entry.start_half === 'am' ? ' (morning)' : entry.start_half === 'pm' ? ' (afternoon)' : '';
	}
	if (date === entry.start_date && entry.start_half === 'pm') return ' (afternoon)';
	if (date === entry.end_date && entry.end_half === 'am') return ' (morning)';
	return '';
}

/**
 * The message body.
 *
 * Plain text rather than a Flex bubble on purpose: a Flex payload is a second
 * thing that can be rejected for schema reasons at 09:00 with nobody watching,
 * and it costs exactly the same as text under LINE's per-member billing. A text
 * message either sends or it does not.
 */
export function buildDigest(date: string, entries: readonly LeaveEntry[]): string {
	const lines = [`🌴 ลาวันนี้ / On leave today — ${date}`, ''];

	for (const e of entries) {
		const multiDay = e.start_date !== e.end_date;
		const span = multiDay ? `  · ${describeRange(e.start_date, e.end_date, e.start_half, e.end_half)}` : '';
		lines.push(`• ${cleanDisplayName(e.display_name)} — ${e.type_label_en}${halfSuffix(e, date)}${span}`);
	}

	lines.push('', `${entries.length} ${entries.length === 1 ? 'person' : 'people'} out.`);

	const text = lines.join('\n');
	return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT - 1)}…` : text;
}

/**
 * The Monday week-ahead post: one line per person and type of leave, with the days they are away.
 *
 * Grouped by person rather than listed by day, because the question on a Monday
 * morning is "who will I be missing this week", not "what does Thursday look
 * like" — and a day-by-day list of the same five names is four times longer for
 * no extra information.
 */
export interface WeekAwayPerson {
	email: string;
	name: string;
	type: string;
	days: string[];
}

/**
 * Who is away on which working days of the week.
 *
 * Shared by the message and by the count that goes with it, so the two cannot
 * disagree — a booking that covers only a Saturday belongs in neither.
 *
 * Weekends and public holidays are dropped: on a day the office is shut,
 * everyone is away, and saying so tells nobody anything.
 */
export function weekAway(
	from: string,
	to: string,
	entries: readonly LeaveEntry[],
	holidays: ReadonlySet<string> = new Set(),
): Map<string, WeekAwayPerson> {
	const byPerson = new Map<string, WeekAwayPerson>();
	for (const e of entries) {
		for (let d = e.start_date > from ? e.start_date : from; d <= to && d <= e.end_date; d = addDays(d, 1)) {
			if (isWeekend(d) || holidays.has(d)) continue;
			const key = `${e.user_email}|${e.type_label_en}`;
			const found = byPerson.get(key);
			if (found) found.days.push(d);
			else byPerson.set(key, { email: e.user_email, name: cleanDisplayName(e.display_name), type: e.type_label_en, days: [d] });
		}
	}
	return byPerson;
}

/** How many people that is: someone with two types of leave has two lines, and is one person. */
export function countAway(away: ReadonlyMap<string, WeekAwayPerson>): number {
	return new Set([...away.values()].map((p) => p.email)).size;
}

export function buildWeekAhead(
	from: string,
	to: string,
	entries: readonly LeaveEntry[],
	holidays: ReadonlySet<string> = new Set(),
): string {
	const lines = [`🌴 ลาสัปดาห์นี้ / Away this week — ${shortDate(from)} to ${shortDate(to)}`, ''];

	const byPerson = weekAway(from, to, entries, holidays);

	for (const person of byPerson.values()) {
		// A full working week reads better as "all week" than as five dates.
		const when = person.days.length >= 5 ? 'all week' : person.days.map((d) => weekdayName(d)).join(', ');
		lines.push(`• ${person.name} — ${person.type} · ${when}`);
	}

	const people = countAway(byPerson);
	lines.push('', `${people} ${people === 1 ? 'person' : 'people'} away.`);

	const text = lines.join('\n');
	return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT - 1)}…` : text;
}

/**
 * The `X-Line-Retry-Key` for one post: a UUID, which is what LINE asks for,
 * made from what the post is, so the same post always gets the same one.
 */
export async function lineRetryKey(kind: string, date: string, groupId: string): Promise<string> {
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`wnl-${kind}-${date}-${groupId}`));
	const bytes = new Uint8Array(hash).slice(0, 16);
	// The version and variant bits every UUID carries.
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export type PushResult = { ok: true } | { ok: false; error: string };

/**
 * Push one text message to a group.
 *
 * `X-Line-Retry-Key` is LINE's own idempotency header: if the same key is
 * retried, LINE will not deliver a second copy. That is the outer guard against
 * a duplicate post; the inner one is the `notification_log` row the caller
 * claims before ever getting here.
 */
export async function pushText(
	channelAccessToken: string,
	groupId: string,
	text: string,
	retryKey: string,
): Promise<PushResult> {
	let res: Response;
	try {
		res = await fetch(LINE_PUSH_URL, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${channelAccessToken}`,
				'Content-Type': 'application/json',
				'X-Line-Retry-Key': retryKey,
			},
			body: JSON.stringify({ to: groupId, messages: [{ type: 'text', text }] }),
			// Browsers are told after LINE, so a LINE that never answers would
			// silence them too. Longer than a push gets: giving up on a post that
			// did arrive is how a group is told twice.
			signal: AbortSignal.timeout(30_000),
		});
	} catch (err) {
		return { ok: false, error: `network: ${err instanceof Error ? err.message : String(err)}` };
	}

	if (res.ok) return { ok: true };

	// LINE puts the useful reason in the body, not the status line.
	let detail = '';
	try {
		detail = (await res.text()).slice(0, 300);
	} catch {
		detail = '(no body)';
	}
	return { ok: false, error: `HTTP ${res.status}: ${detail}` };
}
