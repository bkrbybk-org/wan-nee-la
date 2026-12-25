#!/usr/bin/env node
// Tests for sending the digest: src/notify/digest.ts, from the database to the
// request that leaves for LINE or a browser's push service.
//
// What is real: the schema (every migration, in SQLite), the queries, the
// encryption and the signatures. What is stood in for: `fetch`. Each fake
// browser holds its own keys, so a push is read the way a phone reads it, by
// decrypting it, and a message a phone could not open fails here.
//
// Run: npm run test:digest
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { GROUP_ID_KEY, runDigest, runWeekAhead } from '../src/notify/digest.ts';
import { fitPayload } from '../src/notify/push.ts';
import { LINE_PUSH_URL, lineRetryKey } from '../src/notify/line.ts';

let failures = 0;
const check = (name, cond, detail) => {
	console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond ? '' : ` -> ${detail}`}`);
	if (!cond) failures++;
};
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// A plain week with no holiday in the seed data.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MON = '2030-03-04';
const TUE = '2030-03-05';
const WED = '2030-03-06';
const FRI = '2030-03-08';
const SAT = '2030-03-09';

// ---------------------------------------------------------------------------
// D1, as far as src/repo/db.ts uses it here, over Node's SQLite
// ---------------------------------------------------------------------------

function d1(sqlite) {
	return {
		prepare(sql) {
			// Node's SQLite reads `?3` as a name and `?` as a position and will not
			// take both; D1 numbers them all. Name every one.
			let last = 0;
			const named = sql.replace(/\?(\d*)/g, (_, n) => {
				const i = n ? Number(n) : last + 1;
				last = Math.max(last, i);
				return `:p${i}`;
			});
			const statement = sqlite.prepare(named);
			const bound = (values) => {
				const params = Object.fromEntries(values.map((v, i) => [`p${i + 1}`, v]));
				return {
					all: async () => ({ results: statement.all(params) }),
					first: async () => statement.get(params) ?? null,
					run: async () => ({ meta: { changes: Number(statement.run(params).changes) } }),
				};
			};
			return { bind: (...values) => bound(values), ...bound([]) };
		},
	};
}

// ---------------------------------------------------------------------------
// The outside world
// ---------------------------------------------------------------------------

const b64 = (bytes) => Buffer.from(bytes).toString('base64url');

/** A subscribed browser: its keys, and the way to open what it is sent (RFC 8291). */
function browser(name) {
	const ecdh = createECDH('prime256v1');
	ecdh.generateKeys();
	const auth = randomBytes(16);
	return {
		endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
		p256dh: b64(ecdh.getPublicKey()),
		auth: b64(auth),
		open(body) {
			const salt = body.subarray(0, 16);
			const sender = body.subarray(21, 21 + body[20]);
			const sealed = body.subarray(21 + body[20]);
			const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender]);
			const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(sender), auth, info, 32));
			const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
			const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
			const decipher = createDecipheriv('aes-128-gcm', key, nonce);
			decipher.setAuthTag(sealed.subarray(-16));
			const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
			return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'));
		},
	};
}

const vapid = createECDH('prime256v1');
vapid.generateKeys();
const VAPID = { VAPID_PUBLIC_KEY: b64(vapid.getPublicKey()), VAPID_PRIVATE_KEY: b64(vapid.getPrivateKey()), VAPID_SUBJECT: 'mailto:test@example.com' };
const LINE = { LINE_ENABLED: '1', LINE_CHANNEL_ACCESS_TOKEN: 'line-token', LINE_GROUP_ID: 'C-pinned' };

/** Requests sent since the last world() or sent.length = 0, and how the far end answers them. */
const sent = [];
let answer;
globalThis.fetch = async (url, init) => {
	const request = { url: String(url), headers: init.headers, body: Buffer.from(init.body) };
	sent.push(request);
	return answer(request);
};
const status = (code, body = '') => new Response(code === 204 ? null : body, { status: code });

const SCHEMA = readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(`migrations/${f}`, 'utf8'));

/** A fresh database with five people in it, everything answering "delivered", and nothing configured but `vars`. */
function world(vars = VAPID) {
	const sqlite = new DatabaseSync(':memory:');
	for (const sql of SCHEMA) sqlite.exec(sql);
	for (const [email, name] of [['ploy', 'Ploy'], ['mai', 'Mai'], ['nok', 'Nok'], ['pim', 'Pim'], ['anan', 'Anan']]) {
		sqlite.prepare('INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES (?, ?, 0, 1, ?)').run(`${email}@example.com`, name, '2026-01-01');
	}
	sent.length = 0;
	answer = () => status(201);
	return {
		env: { DB: d1(sqlite), LINE_ENABLED: '0', LINE_GROUP_ID: '', ...vars },
		sqlite,
		away(who, start, end = start, { type = 'annual', half = 'full' } = {}) {
			sqlite
				.prepare(
					`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
					 VALUES (?, ?, (SELECT id FROM leave_types WHERE code = ?), ?, ?, ?, ?, 1, 'private note', 1, 'confirmed', '2026-01-01')`,
				)
				.run(randomBytes(8).toString('hex'), `${who}@example.com`, type, start, end, half, half);
		},
		subscribe(who, name = who) {
			const b = browser(name);
			sqlite.prepare('INSERT INTO push_subscriptions (endpoint, user_email, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)').run(b.endpoint, `${who}@example.com`, b.p256dh, b.auth, '2026-01-01');
			return b;
		},
		log: () => sqlite.prepare('SELECT date, kind, channel, status, people, error FROM notification_runs ORDER BY kind, channel').all().map((r) => ({ ...r })),
		endpoints: () => sqlite.prepare('SELECT endpoint FROM push_subscriptions ORDER BY endpoint').all().map((r) => r.endpoint.split('/').pop()),
	};
}
const channel = (outcome, name) => outcome.channels.find((c) => c.channel === name);

// ---------------------------------------------------------------------------
// Push: what arrives
// ---------------------------------------------------------------------------
{
	const w = world();
	w.away('ploy', TUE, FRI);
	w.away('mai', WED, WED, { half: 'am', type: 'sick' });
	const phone = w.subscribe('nok');
	const laptop = w.subscribe('pim');
	const out = await runDigest(w.env, WED);
	eq('push: the run is a send', [out.status, out.people, channel(out, 'push').recipients], ['sent', 2, 2]);
	eq('push: one request per browser', [phone, laptop].map((b) => sent.filter((r) => r.url === b.endpoint).length), [1, 1]);
	eq('push: and no others', sent.length, 2);
	const got = phone.open(sent.find((r) => r.url === phone.endpoint).body);
	eq('push: the phone reads who is away in the title', got.title, 'วันนี้ Ploy, Mai ลา');
	check('push: and each one in the body', /• Ploy — Annual/.test(got.body) && /• Mai — Sick.* \(morning\)/.test(got.body), got.body);
	check('push: a private note is never in it', !JSON.stringify(got).includes('private note'), JSON.stringify(got));
	eq('push: icon count, page and tag', [got.badge, got.url, got.tag], [2, '/', `wnl-daily-${WED}`]);
	eq('push: the other browser gets the same message, under its own key', laptop.open(sent.find((r) => r.url === laptop.endpoint).body), got);

	const [, jwt, k] = /^vapid t=(.+), k=(.+)$/.exec(sent[0].headers.Authorization);
	const [head, claims, sig] = jwt.split('.');
	const pub = vapid.getPublicKey();
	const key = await crypto.subtle.importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
	const signed = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(sig, 'base64url'), Buffer.from(`${head}.${claims}`));
	eq('push: signed with our key', [signed, k], [true, b64(pub)]);
	const { aud, sub } = JSON.parse(Buffer.from(claims, 'base64url'));
	eq('push: for that push service, with our contact', [aud, sub], ['https://fcm.googleapis.com', 'mailto:test@example.com']);
	eq('push: expires the same day', sent[0].headers.TTL, String(8 * 60 * 60));
	eq('push: logged as sent', w.log(), [{ date: WED, kind: 'daily', channel: 'push', status: 'sent', people: 2, error: null }]);
	eq('push: and the browsers marked as seen', w.sqlite.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE last_seen IS NOT NULL').get().n, 2);
}

// ---------------------------------------------------------------------------
// When nothing is sent
// ---------------------------------------------------------------------------
for (const [name, date, want, prepare] of [
	['on a Saturday', SAT, 'skipped_weekend', (w) => w.away('ploy', FRI, '2030-03-11')],
	['on a public holiday', WED, 'skipped_holiday', (w) => {
		w.away('ploy', WED);
		w.sqlite.prepare('INSERT INTO holidays (date, label) VALUES (?, ?)').run(WED, 'Test Day');
	}],
	['when nobody is away', WED, 'skipped_empty', (w) => w.away('ploy', TUE)],
	['for a cancelled booking', WED, 'skipped_empty', (w) => {
		w.away('ploy', WED);
		w.sqlite.exec("UPDATE leave_requests SET status = 'cancelled'");
	}],
	['for someone who has left', WED, 'skipped_empty', (w) => {
		w.away('ploy', WED);
		w.sqlite.exec("UPDATE users SET active = 0 WHERE email = 'ploy@example.com'");
	}],
]) {
	const w = world({ ...VAPID, ...LINE });
	prepare(w);
	w.subscribe('nok');
	const out = await runDigest(w.env, date);
	eq(`silent: ${name}`, [out.status, sent.length, w.log().length], [want, 0, 0]);
}
{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', FRI);
	w.subscribe('nok');
	eq('silent: a Friday is a working day', (await runDigest(w.env, FRI)).status, 'sent');
}
{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', WED);
	w.subscribe('nok');
	const out = await runDigest(w.env, WED, { dryRun: true });
	eq('silent: a preview sends and logs nothing', [out.status, out.title, sent.length, w.log().length], ['dry_run', 'วันนี้ Ploy ลา', 0, 0]);
}
{
	const w = world();
	w.away('ploy', WED);
	const out = await runDigest(w.env, WED);
	eq('silent: with no browsers subscribed, and the day is not used up', [out.status, w.log().length], ['no_subscribers', 0]);
	w.subscribe('nok');
	eq('silent: so a send later that day still works', (await runDigest(w.env, WED)).status, 'sent');
}
{
	const w = world();
	w.away('ploy', WED);
	w.subscribe('nok');
	w.sqlite.exec("UPDATE users SET active = 0 WHERE email = 'nok@example.com'");
	eq('silent: a browser of someone who has left gets nothing', [(await runDigest(w.env, WED)).status, sent.length], ['no_subscribers', 0]);
}
for (const [name, vars, want] of [
	['LINE off, no push keys', {}, 'not_configured'],
	['half a key pair', { VAPID_PUBLIC_KEY: VAPID.VAPID_PUBLIC_KEY }, 'not_configured'],
	['LINE on without a token', { LINE_ENABLED: '1', LINE_GROUP_ID: 'C1' }, 'not_configured'],
	['LINE on without a group', { ...LINE, LINE_GROUP_ID: '' }, 'not_configured'],
]) {
	const w = world(vars);
	w.away('ploy', WED);
	w.subscribe('nok');
	const out = await runDigest(w.env, WED);
	eq(`unconfigured: ${name}`, [out.status, sent.length, w.log().length], [want, 0, 0]);
}

// ---------------------------------------------------------------------------
// Never twice
// ---------------------------------------------------------------------------
{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', WED);
	w.subscribe('nok');
	await runDigest(w.env, WED);
	const first = sent.length;
	const again = await runDigest(w.env, WED);
	eq('once: a second run the same day sends nothing', [first, again.status, sent.length], [2, 'skipped_duplicate', 2]);
	eq('once: unless an admin forces it', [(await runDigest(w.env, WED, { force: true })).status, sent.length], ['sent', 4]);
	eq('once: which leaves one log row a channel', w.log().length, 2);
	w.away('ploy', '2030-03-07');
	eq('once: the next day is its own', (await runDigest(w.env, '2030-03-07')).status, 'sent');
}
{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', WED);
	w.subscribe('nok');
	const both = await Promise.all([runDigest(w.env, WED), runDigest(w.env, WED)]);
	eq('once: two runs at the same moment send one between them', [both.flatMap((o) => o.channels).filter((c) => c.status === 'sent').length, sent.length], [2, 2]);
}
{
	// The date is claimed before anything leaves, so a crash mid-send cannot repeat it.
	const w = world();
	w.away('ploy', WED);
	w.subscribe('nok');
	let during;
	answer = () => {
		during = w.log();
		return status(201);
	};
	await runDigest(w.env, WED);
	eq('once: the day is claimed before the request leaves', during?.map((r) => r.status), ['pending']);
}

// ---------------------------------------------------------------------------
// Browsers that do not answer
// ---------------------------------------------------------------------------
{
	const w = world();
	w.away('ploy', WED);
	for (const name of ['ok', 'gone-404', 'gone-410', 'busy-503', 'offline']) w.subscribe('nok', name);
	answer = ({ url }) => {
		if (url.endsWith('offline')) throw new Error('connection refused');
		return status(Number(/-(\d+)$/.exec(url)?.[1] ?? 201), 'no');
	};
	const out = await runDigest(w.env, WED);
	eq('failing: one browser reached is a send, counted as one', [out.status, channel(out, 'push').recipients], ['sent', 1]);
	eq('failing: browsers that are gone for good are forgotten, the rest kept', w.endpoints(), ['busy-503', 'offline', 'ok']);
	eq('failing: only the one reached is marked as seen', w.sqlite.prepare('SELECT endpoint FROM push_subscriptions WHERE last_seen IS NOT NULL').all().map((r) => r.endpoint.split('/').pop()), ['ok']);
}
{
	const w = world();
	w.away('ploy', WED);
	w.subscribe('nok');
	answer = () => status(503, 'try later');
	const out = await runDigest(w.env, WED);
	eq('failing: nobody reached is a failure, with the reason', [out.status, out.error], ['failed', '503 try later']);
	eq('failing: logged as one', w.log().map((r) => [r.status, r.error]), [['failed', '503 try later']]);
	answer = () => status(201);
	eq('failing: the next run does not retry by itself', (await runDigest(w.env, WED)).status, 'skipped_duplicate');
	eq('failing: an admin can', (await runDigest(w.env, WED, { force: true })).status, 'sent');
	eq('failing: which clears the error', w.log().map((r) => [r.status, r.error]), [['sent', null]]);
}

// ---------------------------------------------------------------------------
// LINE
// ---------------------------------------------------------------------------
{
	const w = world(LINE);
	w.away('ploy', WED);
	const out = await runDigest(w.env, WED);
	eq('line: a send on LINE alone is a send', [out.status, channel(out, 'push').status], ['sent', 'not_configured']);
	const [req] = sent;
	eq('line: to the LINE API, with the token', [req.url, req.headers.Authorization], [LINE_PUSH_URL, 'Bearer line-token']);
	const body = JSON.parse(req.body);
	eq('line: to the pinned group', body.to, 'C-pinned');
	check('line: one text message, naming who is away', body.messages.length === 1 && body.messages[0].text.includes('• Ploy — Annual'), JSON.stringify(body));
	check('line: without the private note', !String(req.body).includes('private note'), String(req.body));
	const key = req.headers['X-Line-Retry-Key'];
	check('line: with a retry key that is a UUID, as LINE asks', UUID.test(key), key);
	eq('line: the same for the same post, so LINE can recognise a repeat', key, await lineRetryKey('daily', WED, 'C-pinned'));
	eq('line: and different for another kind, day or group', new Set([key, await lineRetryKey('week', WED, 'C-pinned'), await lineRetryKey('daily', FRI, 'C-pinned'), await lineRetryKey('daily', WED, 'C-other')]).size, 4);
	await runDigest(w.env, WED, { force: true });
	const again = sent[1].headers['X-Line-Retry-Key'];
	check('line: a forced send has a new one, or LINE would refuse it', UUID.test(again) && again !== key, again);
}
{
	const w = world(LINE);
	w.away('ploy', WED);
	w.sqlite.prepare('INSERT INTO app_config (key, value) VALUES (?, ?)').run(GROUP_ID_KEY, 'C-captured');
	await runDigest(w.env, WED);
	eq('line: the pinned group wins over one captured by the webhook', JSON.parse(sent[0].body).to, 'C-pinned');
	sent.length = 0;
	await runDigest({ ...w.env, LINE_GROUP_ID: '' }, WED, { force: true });
	eq('line: which is used when none is pinned', JSON.parse(sent[0].body).to, 'C-captured');
}
{
	const w = world({ ...VAPID, ...LINE, LINE_ENABLED: undefined });
	w.away('ploy', WED);
	const phone = w.subscribe('nok');
	const out = await runDigest(w.env, WED);
	eq('line: switched off, only the browser is told', [channel(out, 'line').status, sent.map((r) => r.url)], ['disabled', [phone.endpoint]]);
}
for (const [name, reply, error] of [
	['refused', () => status(400, 'bad group'), 'HTTP 400: bad group'],
	['unreachable', () => { throw new Error('no route'); }, 'network: no route'],
]) {
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', WED);
	w.subscribe('nok');
	answer = ({ url }) => (url === LINE_PUSH_URL ? reply() : status(201));
	const out = await runDigest(w.env, WED);
	eq(`line: ${name}, the browsers are still told`, [out.status, channel(out, 'line').error, channel(out, 'push').status], ['sent', error, 'sent']);
	eq(`line: ${name}, and logged`, w.log().map((r) => [r.channel, r.status, r.error]), [['line', 'failed', error], ['push', 'sent', null]]);
}

// ---------------------------------------------------------------------------
// The Monday week-ahead post
// ---------------------------------------------------------------------------
{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', TUE, WED);
	w.away('mai', MON, FRI);
	w.away('pim', SAT);
	w.away('anan', '2030-03-11');
	const phone = w.subscribe('nok');
	await runDigest(w.env, MON);
	sent.length = 0;
	const out = await runWeekAhead(w.env, MON);
	eq('week: goes out on a Monday, beside the daily one', [out.status, out.people, sent.length], ['sent', 2, 2]);
	const got = phone.open(sent.find((r) => r.url === phone.endpoint).body);
	eq('week: title counts the people', got.title, 'Away this week · 2 people');
	check('week: says which days', /• Ploy — Annual.* · Tue\w*, Wed\w*/.test(got.body) && /• Mai — Annual.* · all week/.test(got.body), got.body);
	check('week: leaves out a Saturday and the week after', !/Pim|Anan/.test(got.body), got.body);
	eq('week: does not touch the icon count, and replaces nothing of the daily one', ['badge' in got, got.tag], [false, `wnl-week-${MON}`]);
	eq('week: LINE is given a retry key of its own', sent.find((r) => r.url === LINE_PUSH_URL).headers['X-Line-Retry-Key'], await lineRetryKey('week', MON, 'C-pinned'));
	eq('week: and a log row of its own', w.log().map((r) => `${r.kind} ${r.channel} ${r.status}`), ['daily line sent', 'daily push sent', 'week line sent', 'week push sent']);
	eq('week: not twice', [(await runWeekAhead(w.env, MON)).status, sent.length], ['skipped_duplicate', 2]);
}
{
	const w = world();
	w.away('ploy', WED);
	w.subscribe('nok');
	eq('week: silent on a Tuesday', [(await runWeekAhead(w.env, TUE)).status, sent.length], ['skipped_not_monday', 0]);
	eq('week: unless an admin sends it', (await runWeekAhead(w.env, TUE, { allowAnyDay: true })).status, 'sent');
	eq('week: which still may not repeat it', [(await runWeekAhead(w.env, TUE, { allowAnyDay: true })).status, sent.length], ['skipped_duplicate', 1]);
	eq('week: except by force', (await runWeekAhead(w.env, TUE, { allowAnyDay: true, force: true })).status, 'sent');
	eq('week: a preview sends nothing', [(await runWeekAhead(w.env, MON, { dryRun: true })).status, sent.length], ['dry_run', 2]);
	w.sqlite.prepare('INSERT INTO holidays (date, label) VALUES (?, ?)').run(MON, 'Test Day');
	eq('week: silent when the Monday is a holiday', (await runWeekAhead(w.env, MON)).status, 'skipped_holiday');
}
{
	const w = world();
	w.away('ploy', WED);
	w.sqlite.prepare('INSERT INTO holidays (date, label) VALUES (?, ?)').run(WED, 'Test Day');
	w.subscribe('nok');
	eq('week: silent when the only day away is a holiday', [(await runWeekAhead(w.env, MON)).status, sent.length], ['skipped_empty', 0]);
}

{
	const w = world({ ...VAPID, ...LINE });
	w.away('ploy', MON);
	w.away('ploy', WED, WED, { type: 'sick' });
	const phone = w.subscribe('nok');
	const out = await runWeekAhead(w.env, MON);
	const got = phone.open(sent.find((r) => r.url === phone.endpoint).body);
	eq('week: two types of leave are one person, in the count, the title and the log', [out.people, got.title, w.log().map((r) => r.people)], [1, 'Away this week · 1 person', [1, 1]]);
	check('week: and in the message, on a line each', /• Ploy — Annual/.test(got.body) && /• Ploy — Sick/.test(got.body) && got.body.endsWith('1 person away.'), got.body);
}

// ---------------------------------------------------------------------------
// More than a push can carry
// ---------------------------------------------------------------------------
{
	const w = world();
	const crowd = (n) => {
		for (let i = 0; i < n; i++) {
			const who = `crowd${i}`;
			w.sqlite.prepare('INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES (?, ?, 0, 1, ?)').run(`${who}@example.com`, `สมชาย "ชาย" ใจดี ${i}`, '2026-01-01');
			w.away(who, WED);
		}
	};
	crowd(80);
	const phone = w.subscribe('nok');
	const out = await runDigest(w.env, WED);
	const size = sent[0].body.length;
	check('large: the whole encrypted body is within what push services accept', size <= 4096, `${size} bytes`);
	check('large: and most of the room is used', size > 3900, `${size} bytes`);
	const got = phone.open(sent[0].body);
	const lines = got.body.split('\n');
	eq('large: the text ends with a mark that there is more', lines.at(-1), '…');
	check('large: after a whole line', /^• สมชาย "ชาย" ใจดี \d+ — Annual/.test(lines.at(-2)), lines.at(-2));
	eq('large: everyone is still counted', [out.people, got.badge], [80, 80]);
}
{
	// The limit itself: one byte more is one too many.
	const room = 4096 - 86 - 1 - 16;
	const at = (n) => ({ title: 't', body: 'x'.repeat(n - JSON.stringify({ title: 't', body: '' }).length) });
	eq('large: a payload that just fits is left alone', fitPayload(at(room)), JSON.stringify(at(room)));
	eq('large: one byte over is cut', JSON.parse(fitPayload(at(room + 1))).body, '…');
}

console.log(failures === 0 ? '\nAll digest tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
