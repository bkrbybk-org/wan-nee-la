#!/usr/bin/env node
// Unit tests for src/notify/line.ts — webhook signature verification, group-id
// extraction, and the digest text. No network: pushText is not exercised here.
// Run: npm run test:line
import { existsSync, readFileSync } from 'node:fs';
import { buildDigest, buildWeekAhead, groupIdFromWebhook, readWebhookBody, timingSafeEqual, verifyLineSignature } from '../src/notify/line.ts';

let failures = 0;
const check = (name, cond, detail) => {
	console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond ? '' : ` -> ${detail}`}`);
	if (!cond) failures++;
};
const eq = (name, got, want) => check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// ---------------------------------------------------------------------------------------
// timingSafeEqual
// ---------------------------------------------------------------------------------------

eq('timingSafeEqual: identical', timingSafeEqual('abc123', 'abc123'), true);
eq('timingSafeEqual: differing last char', timingSafeEqual('abc123', 'abc124'), false);
eq('timingSafeEqual: differing first char', timingSafeEqual('abc123', 'zbc123'), false);
eq('timingSafeEqual: different length', timingSafeEqual('abc', 'abcd'), false);
eq('timingSafeEqual: both empty', timingSafeEqual('', ''), true);

// ---------------------------------------------------------------------------------------
// verifyLineSignature — the guard on the one publicly reachable route.
// ---------------------------------------------------------------------------------------

const SECRET = 'test-channel-secret';
const BODY = JSON.stringify({ events: [{ type: 'message', source: { type: 'group', groupId: 'Cabc123' } }] });

async function sign(body, secret) {
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
	return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

const good = await sign(BODY, SECRET);

eq('signature: valid', await verifyLineSignature(BODY, good, SECRET), true);
eq('signature: wrong secret', await verifyLineSignature(BODY, good, 'other-secret'), false);
eq('signature: tampered body', await verifyLineSignature(`${BODY} `, good, SECRET), false);
eq('signature: empty signature', await verifyLineSignature(BODY, '', SECRET), false);
eq('signature: garbage signature', await verifyLineSignature(BODY, 'not-base64!!', SECRET), false);
// An unconfigured deployment must not accept everything.
eq('signature: empty secret rejects', await verifyLineSignature(BODY, good, ''), false);
// Re-serialising the parsed body changes key order/whitespace and must fail —
// this is why the route reads the raw bytes exactly once.
eq('signature: reserialised body', await verifyLineSignature(JSON.stringify(JSON.parse(BODY)) + '\n', good, SECRET), false);

// ---------------------------------------------------------------------------------------
// groupIdFromWebhook
// ---------------------------------------------------------------------------------------

eq('groupId: from a group message', groupIdFromWebhook(JSON.parse(BODY)), 'Cabc123');
eq(
	'groupId: from a join event',
	groupIdFromWebhook({ events: [{ type: 'join', source: { type: 'group', groupId: 'Cjoin1' } }] }),
	'Cjoin1',
);
eq(
	'groupId: 1:1 chat has none',
	groupIdFromWebhook({ events: [{ type: 'message', source: { type: 'user', userId: 'U1' } }] }),
	null,
);
eq(
	'groupId: room is not a group',
	groupIdFromWebhook({ events: [{ type: 'message', source: { type: 'room', roomId: 'R1' } }] }),
	null,
);
eq(
	'groupId: not from a group the bot was just removed from',
	groupIdFromWebhook({ events: [{ type: 'leave', source: { type: 'group', groupId: 'Cleft' } }, { type: 'join', source: { type: 'group', groupId: 'Cjoin2' } }] }),
	'Cjoin2',
);
eq('groupId: an empty event', groupIdFromWebhook({ events: [null] }), null);
eq('groupId: empty events', groupIdFromWebhook({ events: [] }), null);
eq('groupId: no events key', groupIdFromWebhook({}), null);
eq('groupId: not an object', groupIdFromWebhook(null), null);
eq('groupId: events not an array', groupIdFromWebhook({ events: 'nope' }), null);
eq(
	'groupId: picks the group among mixed events',
	groupIdFromWebhook({
		events: [
			{ type: 'message', source: { type: 'user', userId: 'U1' } },
			{ type: 'message', source: { type: 'group', groupId: 'Cmixed' } },
		],
	}),
	'Cmixed',
);

// ---------------------------------------------------------------------------------------
// buildDigest
// ---------------------------------------------------------------------------------------

const entry = (over = {}) => ({
	id: 'e1',
	user_email: 'a@x.com',
	leave_type_id: 1,
	start_date: '2026-08-17',
	end_date: '2026-08-17',
	start_half: 'full',
	end_half: 'full',
	days_total: 1,
	note: null,
	status: 'confirmed',
	created_at: '',
	cancelled_at: null,
	display_name: 'Ann',
	type_code: 'annual',
	type_label_en: 'Annual',
	type_label_th: 'ลาพักร้อน',
	color: '#2563eb',
	...over,
});

const one = buildDigest('2026-08-17', [entry()]);
check('digest: names the date', one.includes('2026-08-17'), one);
check('digest: lists the person', one.includes('Ann'), one);
check('digest: names the leave type', one.includes('Annual'), one);
check('digest: singular wording', one.includes('1 person out.'), one);

const two = buildDigest('2026-08-17', [entry(), entry({ display_name: 'Bob' })]);
check('digest: plural wording', two.includes('2 people out.'), two);

// Half days have to be legible in the chat, or the message misleads about cover.
const am = buildDigest('2026-08-17', [entry({ start_half: 'am', end_half: 'am', days_total: 0.5 })]);
check('digest: morning-only marked', am.includes('(morning)'), am);
const pm = buildDigest('2026-08-17', [entry({ start_half: 'pm', end_half: 'pm', days_total: 0.5 })]);
check('digest: afternoon-only marked', pm.includes('(afternoon)'), pm);

// A multi-day booking shows its span, and its middle days read as full days.
const span = buildDigest('2026-08-18', [entry({ start_date: '2026-08-17', end_date: '2026-08-19', days_total: 3 })]);
check('digest: multi-day shows the range', span.includes('17 Aug') && span.includes('19 Aug'), span);
check('digest: middle day is not marked half', !span.includes('(morning)') && !span.includes('(afternoon)'), span);

// The last day of a range that ends at lunch is a morning on that day only.
const endsAm = buildDigest('2026-08-19', [
	entry({ start_date: '2026-08-17', end_date: '2026-08-19', end_half: 'am', days_total: 2.5 }),
]);
check('digest: range ending AM marks its last day', endsAm.includes('(morning)'), endsAm);

// LINE rejects anything past ~5000 characters, so a big day must not blow the limit.
const many = buildDigest('2026-08-17', Array.from({ length: 400 }, (_, i) => entry({ display_name: `Person ${i}` })));
check('digest: clamped below the LINE limit', many.length <= 4900, `length ${many.length}`);

// ---------------------------------------------------------------------------------------
// readWebhookBody
// ---------------------------------------------------------------------------------------
{
	const thai = new TextEncoder().encode('ลาพักร้อน');
	const pieces = new ReadableStream({ start(c) { for (const b of thai) c.enqueue(Uint8Array.of(b)); c.close(); } });
	eq('webhook body: put together again, letters split across chunks and all', await readWebhookBody(pieces), 'ลาพักร้อน');
	eq('webhook body: none is empty', await readWebhookBody(null), '');

	let pulled = 0;
	let cancelled = false;
	const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024)); }, cancel() { cancelled = true; } });
	eq('webhook body: an endless one is given up on', await readWebhookBody(endless), null);
	check('webhook body: soon after the limit, and told to stop', pulled <= 6 && cancelled, `${pulled} chunks, cancelled ${cancelled}`);
}

// ---------------------------------------------------------------------------------------
// buildWeekAhead — the Monday post.
// ---------------------------------------------------------------------------------------

// Monday 2026-08-17 to Sunday 2026-08-23.
const MON = '2026-08-17';
const SUN = '2026-08-23';

// Distinct addresses on purpose: people are grouped by who they are, not by
// what they are called, so fixtures sharing one email would merge into one.
const week = buildWeekAhead(MON, SUN, [
	entry({ user_email: 'mai@x.com', display_name: 'Mai', start_date: '2026-08-18', end_date: '2026-08-19', days_total: 2 }),
	entry({ user_email: 'bob@x.com', display_name: 'Bob', start_date: MON, end_date: '2026-08-21', days_total: 5 }),
]);
check('week: names everyone away', week.includes('Mai') && week.includes('Bob'), week);
check('week: a full working week reads as "all week"', /Bob.*all week/.test(week), week);
check('week: a two-day absence lists its days', /Mai.*Tue, Wed/.test(week), week);
check('week: counts people, not bookings', week.includes('2 people away'), week);

// Two bookings by the same person in one week is still one person away.
const twice = buildWeekAhead(MON, SUN, [
	entry({ user_email: 'mai@x.com', display_name: 'Mai', start_date: MON, end_date: MON, days_total: 1 }),
	entry({ user_email: 'mai@x.com', display_name: 'Mai', start_date: '2026-08-20', end_date: '2026-08-20', days_total: 1 }),
]);
check('week: two bookings by one person are one line', (twice.match(/Mai/g) ?? []).length === 1, twice);
check('week: and both days are on it', /Mai.*Mon, Thu/.test(twice), twice);
check('week: counted as one person', twice.includes('1 person away'), twice);

// Two types of leave are two lines, and still one person.
const mixed = buildWeekAhead(MON, SUN, [
	entry({ user_email: 'mai@x.com', display_name: 'Mai', start_date: MON, end_date: MON, type_label_en: 'Annual', days_total: 1 }),
	entry({ user_email: 'mai@x.com', display_name: 'Mai', start_date: '2026-08-20', end_date: '2026-08-20', type_label_en: 'Sick', days_total: 1 }),
]);
check('week: two types of leave are two lines', /Mai — Annual/.test(mixed) && /Mai — Sick/.test(mixed), mixed);
check('week: and one person', mixed.includes('1 person away'), mixed);

// Weekend days inside a range are not reported: nobody is "away" on a Saturday.
const overWeekend = buildWeekAhead(MON, SUN, [
	entry({ user_email: 'nok@x.com', display_name: 'Nok', start_date: '2026-08-21', end_date: SUN, days_total: 1 }),
]);
check('week: weekend days are dropped', !/Sat|Sun/.test(overWeekend), overWeekend);
check('week: the working part survives', /Nok.*Fri/.test(overWeekend), overWeekend);

const bigWeek = buildWeekAhead(
	MON,
	SUN,
	Array.from({ length: 400 }, (_, i) => entry({ user_email: `p${i}@x.com`, display_name: `P${i}`, start_date: MON, end_date: MON, days_total: 1 })),
);
check('week: clamped below the LINE limit', bigWeek.length <= 4900, `length ${bigWeek.length}`);

// ---------------------------------------------------------------------------------------
// The schedule. Cloudflare's weekdays run 1 = Sunday to 7 = Saturday, so a numeric
// "1-5" is Sunday to Thursday and Fridays go silent (docs/ISSUES.md #46). The local
// config is the one that deploys, so it is held to the same rule where it exists.
// ---------------------------------------------------------------------------------------

for (const file of ['wrangler.jsonc', 'wrangler.local.jsonc']) {
	if (!existsSync(file)) continue;
	const crons = /"crons":\s*\[([^\]]*)\]/.exec(readFileSync(file, 'utf8'))?.[1].trim();
	eq(`schedule: 09:00 Bangkok, Monday to Friday by name (${file})`, crons, '"0 2 * * MON-FRI"');
}

console.log(failures === 0 ? '\nAll LINE tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
