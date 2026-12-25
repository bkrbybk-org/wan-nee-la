/**
 * The daily digest job, shared by the 09:00 cron and the admin test button so
 * that what an admin previews is produced by exactly the code that posts at
 * 09:00 — a separate "test" path would drift and stop being a test.
 */

import { addDays, bangkokToday, dayOfWeek, isWeekend } from '../domain/dates.ts';
import { cleanDisplayName } from '../domain/people.ts';
import * as db from '../repo/db.ts';
import type { NotifyChannel, NotifyKind } from '../repo/db.ts';
import type { Env, LeaveEntry } from '../types.ts';
import { buildDigest, buildWeekAhead, countAway, lineRetryKey, pushText, weekAway } from './line.ts';
import { fitPayload, sendPush, type VapidKeys } from './push.ts';

export const GROUP_ID_KEY = 'line_group_id';

export type DigestStatus =
	| 'sent'
	| 'skipped_empty'
	| 'skipped_holiday'
	| 'skipped_weekend'
	| 'skipped_not_monday'
	| 'skipped_duplicate'
	| 'disabled'
	| 'not_configured'
	| 'no_subscribers'
	| 'dry_run'
	| 'failed';

export interface ChannelOutcome {
	channel: NotifyChannel;
	status: DigestStatus;
	/** Browsers reached, for push. Always 1 for LINE, which posts to one group. */
	recipients?: number;
	error?: string;
}

export interface DigestOutcome {
	date: string;
	/** The overall verdict, rolled up from `channels` — see `rollUp`. */
	status: DigestStatus;
	people: number;
	text?: string;
	/** The push notification's title — what a lock screen actually shows. */
	title?: string;
	error?: string;
	channels: ChannelOutcome[];
}

/**
 * The group to post to: pinned in config, or else captured by the webhook.
 *
 * The pin wins, because it is set by whoever deploys this. A captured id only
 * says that LINE sent an event from some group the bot is in.
 */
export async function resolveGroupId(env: Env): Promise<string | null> {
	return env.LINE_GROUP_ID || (await db.getConfig(env.DB, GROUP_ID_KEY));
}

/**
 * The LINE channel's on/off switch, separate from whether it is configured.
 *
 * Two different questions, and collapsing them would lose the answer an admin
 * needs: "no token" sends someone looking for a missing secret, "switched off"
 * tells them the secret is not the problem.
 *
 * Absent reads as off. LINE posts into a company group and bills per member, so
 * the variable going missing must not be what starts it sending.
 */
export function lineEnabled(env: Env): boolean {
	return env.LINE_ENABLED === '1';
}

export function lineConfigured(env: Env): boolean {
	return Boolean(env.LINE_CHANNEL_ACCESS_TOKEN);
}

/** Both halves of the VAPID pair, or push cannot be signed. */
export function pushConfigured(env: Env): boolean {
	return Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

export function vapidKeys(env: Env): VapidKeys {
	return {
		// The contact a push service can reach if this application starts
		// misbehaving. RFC 8292 wants a mailto: or https: URL.
		subject: env.VAPID_SUBJECT || 'mailto:admin@example.com',
		publicKey: env.VAPID_PUBLIC_KEY,
		privateKey: env.VAPID_PRIVATE_KEY,
	};
}

/**
 * One verdict for the whole run.
 *
 * A send on any channel makes the run a send — the digest reached people. Only
 * when nothing was even attempted does the run report why, and 'not_configured'
 * is the answer only when that is true of every channel.
 */
function rollUp(channels: ChannelOutcome[]): { status: DigestStatus; error?: string } {
	if (channels.some((c) => c.status === 'sent')) return { status: 'sent' };
	const failed = channels.find((c) => c.status === 'failed');
	if (failed) return { status: 'failed', error: failed.error };
	const duplicate = channels.find((c) => c.status === 'skipped_duplicate');
	if (duplicate) return { status: 'skipped_duplicate' };
	// Nothing was sent and nothing failed. Report the most specific reason
	// available rather than flattening "nobody has subscribed" into "not
	// configured", which would send an admin looking for a missing secret.
	//
	// A channel that is switched off or unconfigured was never in play, so
	// neither can be the most specific answer while another channel has a real
	// one. Between those two, "not configured" wins: it names something that can
	// be fixed, where "disabled" is a decision already taken.
	const specific = channels.find((c) => c.status !== 'not_configured' && c.status !== 'disabled');
	if (specific) return { status: specific.status };
	if (channels.some((c) => c.status === 'not_configured')) return { status: 'not_configured' };
	return { status: channels.length > 0 ? 'disabled' : 'not_configured' };
}

/** How many names the push title lists before it counts the rest. */
const TITLE_NAMES = 3;

/**
 * The notification's one line: วันนี้ <names> ลา.
 *
 * Thai only, unlike the digest body, which carries both languages. A push title
 * is a single line on a lock screen and it is competing with every other app
 * for it; pairing each name list with an English translation would push the
 * names themselves out of view, and the names are the whole message.
 *
 * Long lists are counted rather than spelled out for the same reason — three
 * names and a remainder fits, eight names is a title nobody sees the end of.
 * The body below still lists everyone with their leave type.
 *
 * Never called with an empty list: runDigest returns `skipped_empty` before
 * this, because a notification saying nobody is away is one people switch off.
 */
export function buildPushTitle(entries: readonly LeaveEntry[]): string {
	const names = entries.map((e) => cleanDisplayName(e.display_name));
	const rest = names.length - TITLE_NAMES;
	const who = rest > 0 ? `${names.slice(0, TITLE_NAMES).join(', ')} และอีก ${rest} คน` : names.join(', ');
	return `วันนี้ ${who} ลา`;
}

/**
 * The week-ahead notification's title. It keeps its own wording: "วันนี้ … ลา"
 * is about today, and this one is not.
 */
export function buildWeekTitle(people: number): string {
	return `Away this week · ${people} ${people === 1 ? 'person' : 'people'}`;
}

/**
 * Post to the LINE group.
 *
 * Unchanged in substance from when it was the only channel: claim the date,
 * then send, so a crash cannot produce a second message in a company group.
 */
async function runLine(
	env: Env,
	date: string,
	kind: NotifyKind,
	text: string,
	people: number,
	force: boolean,
): Promise<ChannelOutcome> {
	// Before the configuration check, not after: a channel that is switched off
	// should not report a missing token, or the first thing an admin does is go
	// hunting for a secret that was never the reason.
	if (!lineEnabled(env)) return { channel: 'line', status: 'disabled' };

	const groupId = await resolveGroupId(env);
	if (!lineConfigured(env) || !groupId) return { channel: 'line', status: 'not_configured' };

	if (force) await db.clearNotification(env.DB, date, kind, 'line');
	if (!(await db.claimNotification(env.DB, date, kind, 'line', people))) {
		return { channel: 'line', status: 'skipped_duplicate' };
	}

	// The retry key carries the kind too: LINE would otherwise treat Monday's
	// week-ahead post as a duplicate of Monday's daily digest and drop it. A
	// forced send gets a new key: LINE remembers one for 24 hours and would
	// refuse the very post the admin asked to have again.
	const retryKey = force ? crypto.randomUUID() : await lineRetryKey(kind, date, groupId);
	const res = await pushText(env.LINE_CHANNEL_ACCESS_TOKEN, groupId, text, retryKey);
	if (!res.ok) {
		await db.finishNotification(env.DB, date, kind, 'line', 'failed', res.error);
		return { channel: 'line', status: 'failed', error: res.error };
	}
	await db.finishNotification(env.DB, date, kind, 'line', 'sent');
	return { channel: 'line', status: 'sent', recipients: 1 };
}

/**
 * Push to every subscribed browser.
 *
 * Unlike LINE, this fans out to many endpoints and some of them will be dead —
 * a browser profile that was wiped, a subscription the user revoked. Those come
 * back as 404 or 410 and the row is deleted; anything else may be transient and
 * is left in place to be retried tomorrow.
 *
 * The whole fan-out is one claim: a partial failure does not re-send to the
 * browsers that already got it.
 */
async function runPush(
	env: Env,
	date: string,
	kind: NotifyKind,
	text: string,
	title: string,
	people: number,
	force: boolean,
): Promise<ChannelOutcome> {
	if (!pushConfigured(env)) return { channel: 'push', status: 'not_configured' };

	const subs = await db.activeSubscriptions(env.DB);
	if (subs.length === 0) return { channel: 'push', status: 'no_subscribers', recipients: 0 };

	if (force) await db.clearNotification(env.DB, date, kind, 'push');
	if (!(await db.claimNotification(env.DB, date, kind, 'push', people))) {
		return { channel: 'push', status: 'skipped_duplicate' };
	}

	const payload = fitPayload({
		title,
		// The service worker cannot fetch this from behind Access when it wakes,
		// so the message travels inside the encrypted payload.
		body: text,
		url: '/',
		tag: `wnl-${kind}-${date}`,
		// How many are away today, for the installed app's icon. The daily
		// digest only: the week-ahead one counts a week, not a day.
		...(kind === 'daily' ? { badge: people } : {}),
	});

	const results = await Promise.all(subs.map((s) => sendPush(s, payload, vapidKeys(env))));

	const delivered = results.filter((r) => r.ok).length;
	await Promise.all([
		...results.filter((r) => r.gone).map((r) => db.deleteSubscriptionByEndpoint(env.DB, r.endpoint)),
		...results.filter((r) => r.ok).map((r) => db.markSubscriptionSeen(env.DB, r.endpoint)),
	]);

	if (delivered === 0) {
		const error = results.find((r) => r.error)?.error ?? 'no subscription accepted the push';
		await db.finishNotification(env.DB, date, kind, 'push', 'failed', error);
		return { channel: 'push', status: 'failed', recipients: 0, error };
	}

	await db.finishNotification(env.DB, date, kind, 'push', 'sent');
	return { channel: 'push', status: 'sent', recipients: delivered };
}

/**
 * Decide and (unless `dryRun`) send today's digest.
 *
 * `force` re-sends a date that already has a log row. It exists for the admin
 * "retry" path after a failure; the cron never sets it.
 */
export async function runDigest(
	env: Env,
	date: string = bangkokToday(),
	opts: { dryRun?: boolean; force?: boolean } = {},
): Promise<DigestOutcome> {
	const [entries, holidays] = await Promise.all([
		db.listLeaveInRange(env.DB, date, date),
		db.holidaySet(env.DB, date, date),
	]);

	// Nothing is posted on days nobody works, and nothing is posted when nobody
	// is out. Both are silence rather than a "nobody is on leave" message. For
	// LINE that is also a cost decision — it bills a group push per member, see
	// notify/line.ts — but a browser notification that says nothing is just as
	// unwelcome, so the rule is the same for both channels.
	if (isWeekend(date)) return { date, status: 'skipped_weekend', people: 0, channels: [] };
	if (holidays.has(date)) return { date, status: 'skipped_holiday', people: 0, channels: [] };
	if (entries.length === 0) return { date, status: 'skipped_empty', people: 0, channels: [] };

	const text = buildDigest(date, entries);
	const title = buildPushTitle(entries);
	if (opts.dryRun) return { date, status: 'dry_run', people: entries.length, text, title, channels: [] };

	const people = entries.length;
	const force = Boolean(opts.force);

	// Sequential, not Promise.all: both channels write to notification_runs, and
	// D1 is happier with two small statements in a row than with a race for the
	// same page. Neither can throw — each returns its own outcome.
	const channels: ChannelOutcome[] = [
		await runLine(env, date, 'daily', text, people, force),
		await runPush(env, date, 'daily', text, title, people, force),
	];

	return { date, people, text, title, channels, ...rollUp(channels) };
}

/**
 * The Monday week-ahead post.
 *
 * Monday only, and skipped when Monday is a public holiday — a notification
 * about next week's cover, sent to people who are not working today, is a
 * notification nobody wanted. Skipped too when nobody is away: silence carries
 * the same information for free.
 *
 * Two separate escape hatches, because they are not the same permission:
 *
 *  - `allowAnyDay` runs the job on a day that is not Monday. The admin preview
 *    and "send now" buttons need it; the cron never does.
 *  - `force` discards an existing claim so the post goes out again. That is the
 *    "resend if already logged" tick box, and nothing else may set it — the
 *    claim is the only thing standing between a stuck admin and two identical
 *    posts in a company group.
 *
 * Conflating the two is how the manual send came to ignore the duplicate guard
 * entirely.
 */
export async function runWeekAhead(
	env: Env,
	date: string = bangkokToday(),
	opts: { dryRun?: boolean; force?: boolean; allowAnyDay?: boolean } = {},
): Promise<DigestOutcome> {
	const to = addDays(date, 6);
	const [entries, mondayHoliday, weekHolidays] = await Promise.all([
		db.listLeaveInRange(env.DB, date, to),
		db.holidaySet(env.DB, date, date),
		db.holidaySet(env.DB, date, to),
	]);

	if (dayOfWeek(date) !== 1 && !opts.allowAnyDay) {
		// Its own status rather than "weekend": an admin looking at a Tuesday log
		// should not be told the day was a weekend.
		return { date, status: 'skipped_not_monday', people: 0, channels: [] };
	}
	if (mondayHoliday.has(date)) return { date, status: 'skipped_holiday', people: 0, channels: [] };

	// Counted from the same filtered view the message is built from, so a
	// booking that covers only a Saturday is absent from both.
	const away = weekAway(date, to, entries, weekHolidays);
	if (away.size === 0) return { date, status: 'skipped_empty', people: 0, channels: [] };

	const text = buildWeekAhead(date, to, entries, weekHolidays);
	const people = countAway(away);
	const title = buildWeekTitle(people);
	if (opts.dryRun) return { date, status: 'dry_run', people, text, title, channels: [] };

	const force = Boolean(opts.force);
	const channels: ChannelOutcome[] = [
		await runLine(env, date, 'week', text, people, force),
		await runPush(env, date, 'week', text, title, people, force),
	];

	return { date, people, text, title, channels, ...rollUp(channels) };
}
