#!/usr/bin/env node
/**
 * Route-level smoke tests.
 *
 * The unit suites cover pure functions. This covers the HTTP layer: the CSRF
 * guard, ownership checks, booking rules as they are actually enforced over a
 * request, the digest's decisions, and the LINE webhook's signature check.
 * Those are the app's security guarantees, and none of them are reachable from
 * a pure-function test.
 *
 * Design notes, because the failure mode here is a suite that passes without
 * testing anything:
 *
 *  - The server is booted by this script and health-checked before a single
 *    assertion runs. If it does not come up, the run fails loudly with the
 *    server log rather than reporting zero failures.
 *  - Every assertion written in this file has to actually run. Each `check`
 *    records the lines of this file on its call stack, and at the end every
 *    line that calls `check(` or `eq(` must be among them. If a section throws
 *    early, the assertions after it never run and are named as missing, even
 *    though nothing explicitly reported a failure. This replaced a hand-kept
 *    minimum count, which had to be bumped every time a test was added and only
 *    ever said how many went missing, never which.
 *  - No secrets and no outbound network. It runs against the committed
 *    template config with vars injected on the command line, so it behaves
 *    identically on a laptop and on a CI runner with no .dev.vars. The digest
 *    is only exercised where it returns before contacting LINE.
 *  - State lives in a scratch --persist-to directory, wiped at start, so a
 *    developer's local database is never touched and runs are deterministic.
 *
 * Run: npm run test:smoke
 */

import { spawn } from 'node:child_process';
import { createHmac, randomInt } from 'node:crypto';
import { rmSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveWorkerCounters, workerArgs } from './coverage-lib.mjs';
import { childEnv, NODE, wrangler, WRANGLER } from './tools.mjs';

// Randomised per run so a stray worker left behind by an earlier run can never
// be mistaken for this one's server.
const PORT = Number(process.env.SMOKE_PORT ?? randomInt(8800, 9700));
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const CHANNEL_SECRET = 'smoke-channel-secret';
const ADMIN = 'admin@example.com';
const OTHER = 'other@example.com';
/** /me/settings takes all three settings at once; tests change one and pass the defaults for the rest. */
const settings = (over) => post('/me/settings', { displayName: 'Admin', weekStart: '1', lang: 'en', ...over });
const ADMIN_SECTIONS = ['/admin/people', '/admin/types', '/admin/holidays', '/admin/notifications', '/admin/year-end', '/admin/export', '/admin/activity'];
const STATE = mkdtempSync(join(tmpdir(), 'wnl-smoke-'));

let pass = 0;
let fail = 0;
const failures = [];

// Every request in this file goes through here (ISSUES #44).
//
// The suite pauses for a second or more at a time while `wrangler d1 execute`
// inspects the database, and a keep-alive connection left idle that long can be
// closed by the dev server just as the next request reuses it. The request then
// never reaches the worker and undici reports UND_ERR_SOCKET "other side
// closed" — on a slow CI runner often enough to fail the build twice running.
// A connection closed before the request was sent is safe to retry on a fresh
// one, which is what a browser does too; anything else is thrown, with the URL
// and undici's own reason, since "fetch failed" alone names neither.
let staleRetries = 0;
const rawFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	try {
		return await rawFetch(url, init);
	} catch (err) {
		// The same stale socket surfaces as either code, depending on whether
		// undici notices the close before or while writing the request.
		if (err?.cause?.code === 'UND_ERR_SOCKET' || err?.cause?.code === 'ECONNRESET') {
			staleRetries++;
			return await rawFetch(url, init);
		}
		const cause = err?.cause ? ` — ${err.cause.code ?? ''} ${err.cause.message ?? err.cause}`.trimEnd() : '';
		throw new Error(`${err.message}: ${init?.method ?? 'GET'} ${url}${cause}`, { cause: err });
	}
};

// Assertion sites that have run, as line numbers in this file. Deep enough to
// reach the call site through a helper or two.
const SELF = fileURLToPath(import.meta.url);
const ran = new Set();
Error.stackTraceLimit = 50;

function check(name, ok, detail = '') {
	for (const m of new Error().stack.matchAll(/smoke\.mjs:(\d+):\d+/g)) ran.add(Number(m[1]));
	if (ok) {
		pass++;
		console.log(`PASS: ${name}`);
	} else {
		fail++;
		failures.push(`${name} -> ${detail}`);
		console.log(`FAIL: ${name} -> ${detail}`);
	}
}

const eq = (name, got, want) => check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

const DEV_SERVER = [WRANGLER, 'dev', ...workerArgs, '--config', 'wrangler.jsonc', '--port', String(PORT), '--persist-to', STATE];
let server = null;
let serverLog = '';

/**
 * The scratch database, written and read directly.
 *
 * Every fixture used to go through `wrangler d1 execute --local`, a fresh
 * process — and a fresh local runtime — per statement: five to eight seconds
 * each, seventy-odd times, which was most of a twelve-minute run. That command
 * was already a second process opening the same SQLite file the dev server
 * holds, so opening it here with Node's own SQLite is the same arrangement
 * without the start-up cost. SQLite's file locking keeps the two honest.
 *
 * Wrangler still runs once, for the first migration, so the file is created
 * with exactly the name and layout the dev server will look for; everything
 * after that is direct.
 */
let sqlite = null;

function wranglerD1(file) {
	const args = ['d1', 'execute', 'wan-nee-la', '--local', '--persist-to', STATE, '--file', file];
	const res = wrangler(args);
	if (res.status !== 0) throw new Error(`d1 failed: ${(res.stderr || res.stdout || '').slice(0, 600)}`);
}

/** The one .sqlite file wrangler made under the persist directory. */
function localDatabase() {
	const found = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name.endsWith('.sqlite') && entry.name !== 'metadata.sqlite') found.push(path);
		}
	};
	walk(join(STATE, 'v3', 'd1'));
	if (found.length !== 1) throw new Error(`expected one local D1 file, found ${found.length}: ${found.join(', ')}`);
	const db = new DatabaseSync(found[0]);
	// The dev server may hold a write lock for a moment; wait rather than fail.
	db.exec('PRAGMA busy_timeout = 10000');
	return db;
}

function d1(sql, file) {
	if (!sqlite) {
		if (!file) throw new Error('the first d1 call must be a migration file, which creates the database');
		wranglerD1(file);
		sqlite = localDatabase();
		return;
	}
	sqlite.exec(file ? readFileSync(file, 'utf8') : sql);
}

/** Rows from a query, as plain objects. */
function d1Rows(sql) {
	if (!sqlite) throw new Error('no database yet: run the migrations first');
	return sqlite.prepare(sql).all();
}

async function startServer(devEmail, { serviceToken = '', pushKeys = false } = {}) {
	serverLog = '';
	server = spawn(
		NODE,
		[
			...DEV_SERVER,
			'--var', 'DEV_AUTH_BYPASS:1',
			'--var', `DEV_SERVICE_TOKEN:${serviceToken}`,
			// Placeholder keys, enough to make the app consider push configured
			// and draw the bell. Nothing can be signed with them, so a send is
			// attempted and fails before any request leaves — which is how the
			// owner-notice and year-end tests see the attempt without a network.
			...(pushKeys ? ['--var', 'VAPID_PUBLIC_KEY:smoke-public-key', '--var', 'VAPID_PRIVATE_KEY:smoke-private-key'] : []),
			'--var', `DEV_EMAIL:${devEmail}`,
			'--var', `LINE_CHANNEL_SECRET:${CHANNEL_SECRET}`,
			// Forced empty, overriding any real token a developer has in their
			// .dev.vars. Without this the digest tests would actually call
			// api.line.me from a laptop and not from CI, so the suite would test
			// two different things depending on where it ran — and would fail on
			// a machine with no outbound network.
			'--var', 'LINE_CHANNEL_ACCESS_TOKEN:',
		],
		{
			env: childEnv,
			stdio: ['ignore', 'pipe', 'pipe'],
			// Own process group. The command is a wrapper around wrangler, which itself
			// runs workerd as a child; signalling only the wrapper leaves workerd
			// alive and still holding the port, so the next boot in this suite
			// cannot bind. Killing the group takes the whole tree down.
			detached: true,
		},
	);
	server.stdout.on('data', (b) => (serverLog += b));
	server.stderr.on('data', (b) => (serverLog += b));

	for (let i = 0; i < 120; i++) {
		await new Promise((r) => setTimeout(r, 1000));
		try {
			const res = await fetch(`${BASE}/health`);
			if (res.ok) {
				// Prove the identity actually took effect, so a mis-injected var
				// cannot silently make every later assertion meaningless.
				const body = await res.json();
				if (!body.devAuthBypass) throw new Error('dev auth bypass did not take effect');

				// And prove this is a server running as the identity asked for,
				// not some other process answering on the port. Without this an
				// orphaned worker from an earlier session would quietly run the
				// authorisation tests as the wrong user — and pass them.
				const page = await fetch(`${BASE}/`);
				const text = await page.text();
				if (serviceToken) {
					// A machine session is proved by what it *cannot* reach: the
					// calendar is refused, by name.
					if (page.status !== 403 || !text.includes(serviceToken)) {
						throw new Error(`server on ${BASE} is not running as service token ${serviceToken}`);
					}
				} else if (!text.includes(`title="${devEmail}"`)) {
					throw new Error(`server on ${BASE} is not signed in as ${devEmail}`);
				}
				return;
			}
		} catch {
			// not up yet
		}
	}
	throw new Error(`server did not start on ${BASE} as ${devEmail}\n--- log ---\n${serverLog.slice(-3000)}`);
}

/** True while something is still answering on the port. */
async function portBusy() {
	try {
		await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
		return true;
	} catch {
		return false;
	}
}

async function stopServer() {
	if (!server) return;
	const child = server;
	// Not worth hiding a real failure for: if the server is already gone, the suite has said so.
	await saveWorkerCounters(BASE).catch((err) => console.log(`(coverage: ${err.message})`));
	server = null;

	const dead = new Promise((r) => child.once('exit', r));
	for (const signal of ['SIGTERM', 'SIGKILL']) {
		try {
			// Negative pid signals the whole process group — see `detached` above.
			process.kill(-child.pid, signal);
		} catch {
			// Already gone.
		}
		const exited = await Promise.race([dead.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
		if (exited) break;
	}

	// The next boot reuses this port, and a listener that has not finished
	// letting go yet fails the bind in a way that looks like "server did not
	// start". Wait for the port to actually go quiet.
	for (let i = 0; i < 20; i++) {
		if (!(await portBusy())) return;
		await new Promise((r) => setTimeout(r, 500));
	}
	throw new Error(`port ${PORT} still answering after the server was killed`);
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

/** POST a form the way a browser would: same-origin, with a Referer. */
function post(path, fields, { origin = ORIGIN, referer = `${BASE}/` } = {}) {
	const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
	if (origin) headers.Origin = origin;
	if (referer) headers.Referer = referer;
	return fetch(`${BASE}${path}`, {
		method: 'POST',
		headers,
		body: new URLSearchParams(fields).toString(),
		redirect: 'manual',
	});
}

/** POST JSON the way the push client does. */
function postJson(path, body, { origin = ORIGIN } = {}) {
	const headers = { 'Content-Type': 'application/json' };
	if (origin) headers.Origin = origin;
	return fetch(`${BASE}${path}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
		redirect: 'manual',
	});
}

/**
 * The flash message a redirect carries.
 *
 * Read straight off the Set-Cookie header rather than by following the
 * redirect and scraping HTML — fewer moving parts between the assertion and
 * the thing being asserted.
 */
function flashOf(res) {
	const raw = res.headers.get('set-cookie') ?? '';
	const m = /wnl_flash=([^;,\s]+)/.exec(raw);
	if (!m || !m[1]) return null;
	try {
		const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
		const json = Buffer.from(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='), 'base64').toString('utf8');
		const parsed = JSON.parse(json);
		// `d` is the rejected booking, carried back so the form can be redisplayed
		// holding it. Compact keys, same reason the message is base64: cookie room.
		return { kind: parsed.k, message: parsed.m, field: parsed.f ?? null, draft: parsed.d ?? null, undo: parsed.u ?? null };
	} catch {
		return null;
	}
}

const feed = async (from, to) => (await fetch(`${BASE}/api/v1/leave?from=${from}&to=${to}`)).json();

/**
 * A Monday about a month out whose whole working week is clear of holidays.
 *
 * Nearly every assertion downstream counts on Mon-Fri being five working days
 * and Mon-Wed being three. The offset is relative to today, so the window walks
 * through the calendar as the weeks pass, and Thailand has enough public
 * holidays that it lands on one several times a year — at which point the suite
 * goes red on a date rather than on a defect, which is the kind of red that
 * teaches people to ignore it. Asking the seeded holidays which week is clear
 * costs one query and removes the whole class of failure.
 *
 * Bounded at eight weeks of searching: the fixtures book up to a year and a
 * month past this date, and MAX_FUTURE_DAYS is 550.
 */
function clearFutureMonday(weeksAhead = 4) {
	const holidays = new Set(d1Rows('SELECT date FROM holidays').map((r) => r.date));
	for (let extra = 0; extra <= 8; extra++) {
		const mon = futureMonday(weeksAhead + extra);
		const week = Array.from({ length: 5 }, (_, i) => addDays(mon, i));
		if (!week.some((d) => holidays.has(d))) return mon;
	}
	throw new Error('no holiday-free working week within eight weeks of the usual offset');
}

/** A Monday about a month out — inside the booking window, never a weekend. */
function futureMonday(weeksAhead = 4) {
	const d = new Date();
	d.setUTCDate(d.getUTCDate() + weeksAhead * 7);
	while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
	return d.toISOString().slice(0, 10);
}
const addDays = (iso, n) => {
	const [y, m, d] = iso.split('-').map(Number);
	return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

// ---------------------------------------------------------------------------

async function main() {
	// Every migration, in filename order. Listing them individually meant a new
	// migration silently did not reach this database, and the feature it added
	// then failed here for a reason that looked nothing like a missing column.
	for (const file of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
		d1(null, `migrations/${file}`);
	}

	const MON = clearFutureMonday();
	const FRI = addDays(MON, 4);
	const SAT = addDays(MON, 5);

	// -----------------------------------------------------------------------
	// Session 1 — the first user to sign in, who therefore becomes admin.
	// -----------------------------------------------------------------------
	await startServer(ADMIN);

	const health = await (await fetch(`${BASE}/health`)).json();
	eq('health: db reachable', health.db, true);
	eq('health: reports Access unconfigured in this harness', health.accessConfigured, false);

	check('calendar renders', (await fetch(`${BASE}/`)).status === 200, 'expected 200');
	check('personal dashboard renders', (await fetch(`${BASE}/me`)).status === 200, 'expected 200');
	check('first user is admin', (await fetch(`${BASE}/admin`)).status === 200, 'expected 200');

	// --- API reference -----------------------------------------------------
	// /docs is a Worker route rather than a page under public/ precisely so it
	// carries the security headers, which assets served ahead of the Worker do
	// not get. Asserting the header is the point: moving the page to a static
	// file would still render, and would silently lose this.
	const docs = await fetch(`${BASE}/docs`);
	eq('docs: reference renders', docs.status, 200);
	check(
		'docs: carries the CSP, so it is served by the Worker and not as an asset',
		(docs.headers.get('Content-Security-Policy') ?? '').includes("script-src 'self'"),
		`got ${JSON.stringify(docs.headers.get('Content-Security-Policy'))}`,
	);
	// /docs loads the JSON copy: a zone rule refuses *.yaml at the edge.
	const spec = await fetch(`${BASE}/openapi.json`);
	eq('docs: the spec it loads is served', spec.status, 200);
	eq('docs: spec is the OpenAPI document', (await spec.json()).openapi, '3.1.0');
	const init = await (await fetch(`${BASE}/docs/init.js`)).text();
	check('docs: and it is the JSON copy /docs asks for', init.includes("fetch('/openapi.json')"), 'init.js points elsewhere');
	check('docs: "Try it out" targets this origin, not the example host', init.includes('url: location.origin'), 'servers not replaced');

	// --- CSRF guard --------------------------------------------------------
	let res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: MON }, { origin: 'https://evil.example' });
	eq('CSRF: cross-origin POST rejected', res.status, 403);

	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: MON }, { origin: 'null' });
	eq('CSRF: opaque (null) origin rejected', res.status, 403);

	// Absence is not permission: every browser sends Origin on a POST, so a
	// request without one is not coming from one of our pages.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: MON }, { origin: null });
	eq('CSRF: a missing origin is rejected', res.status, 403);

	// --- booking rules over HTTP -------------------------------------------
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: MON, endDate: FRI, note: 'smoke-private-note' });
	eq('book Mon-Fri: accepted', res.status, 303);
	eq('book Mon-Fri: charged 5 days', flashOf(res)?.message, 'Booked 5 days of annual leave.');

	let entries = (await feed(MON, FRI)).entries;
	eq('feed: booking present', entries.length, 1);
	eq('feed: days computed server-side', entries[0]?.days, 5);
	check('feed: no email leaked', !('email' in (entries[0] ?? {})), `keys: ${Object.keys(entries[0] ?? {})}`);
	const bookingId = entries[0]?.id;

	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: addDays(MON, 2) });
	eq('overlap rejected', flashOf(res)?.kind, 'err');
	check('overlap message names the clash', /already have leave/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: SAT });
	check('weekend rejected', /weekend|holiday/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: addDays(MON, 7), endDate: addDays(MON, 25) });
	check('over-quota rejected', /Not enough/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	// --- a rejected booking comes back to the form ---------------------------
	// A weekend, so this is refused whatever the quota looks like, and the leave
	// type is the one the suite never books — proof the draft is the submission
	// rather than the form's defaults.
	res = await post('/api/v1/leave', {
		leaveTypeId: '2', startDate: SAT, endDate: addDays(SAT, 1), startHalf: 'pm', endHalf: 'am',
		note: 'smoke-draft-note', noteVisibility: 'shared',
	});
	let draft = flashOf(res)?.draft;
	eq('rejected booking carries its leave type back', draft?.t, 2);
	eq('rejected booking carries its start date back', draft?.s, SAT);
	eq('rejected booking carries its end date back', draft?.e, addDays(SAT, 1));
	eq('rejected booking carries its half-days back', `${draft?.sh}/${draft?.eh}`, 'pm/am');
	eq('rejected booking carries its note back', draft?.n, 'smoke-draft-note');
	eq('rejected booking carries the note visibility back', draft?.p, false);

	// The marker and the draft ride the same cookie and are independent: the
	// marker says which input to look at, the draft is what to show in it.
	eq('and names the field the rejection was about', flashOf(res)?.field, 'startDate');

	// A booking that never parsed has no draft to give back, but the key still
	// names the field — half an answer beats none.
	res = await post('/api/v1/leave', { leaveTypeId: '', startDate: MON });
	eq('an unparseable booking still marks its field', flashOf(res)?.field, 'leaveTypeId');
	eq('and carries no draft', flashOf(res)?.draft, null);

	// The realistic worst case for cookie room: a full-length note in Thai, where
	// every character costs three bytes before base64 adds a third on top.
	const thaiNote = '\u0e25\u0e32'.repeat(250);
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: SAT, note: thaiNote });
	eq('a full-length Thai note still fits in the cookie', flashOf(res)?.draft?.n, thaiNote);

	// A note that does not fit is dropped whole rather than truncated, and the
	// rest of the draft still arrives. Control characters are what it takes:
	// JSON spends six bytes on each one.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: SAT, note: `x${'\u0001'.repeat(499)}` });
	draft = flashOf(res)?.draft;
	eq('an oversized note is dropped', draft?.n, undefined);
	eq('but the rest of the draft still comes back', draft?.s, SAT);
	for (const cookie of [res, await post('/api/v1/leave', { leaveTypeId: '1', startDate: SAT, note: thaiNote })]) {
		const header = cookie.headers.get('set-cookie') ?? '';
		const flashPart = header.split(/,(?=\s*wnl_)/)[0];
		check('the flash cookie stays inside the 4096-byte limit', flashPart.length < 4096, `${flashPart.length} bytes`);
	}

	// A booking that never parsed has nothing coherent to prefill with.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: 'not-a-date' });
	eq('an unparseable booking carries no draft', flashOf(res)?.draft, null);

	// --- next year draws on next year's allowance ----------------------------
	//
	// A booking is charged to the year it *starts* in. The check used to read
	// today's year instead, so leave booked for next January was measured
	// against this year's remaining days and then recorded against next year's
	// — spending this year's allowance stopped you booking next year's at all.
	//
	// The second Monday of next January, so every range below (up to +32 days)
	// stays inside that one year. It was MON + 364, which from a December MON
	// (2026-12-14) is 2027-12-13 — and +21 days from there is 2028, a year with
	// a fresh allowance of its own, so "runs out" never did.
	let NEXT_MON = `${Number(MON.slice(0, 4)) + 1}-01-08`;
	while (new Date(`${NEXT_MON}T00:00:00Z`).getUTCDay() !== 1) NEXT_MON = addDays(NEXT_MON, 1);
	eq('the next-year fixture really is a year on', Number(NEXT_MON.slice(0, 4)), Number(MON.slice(0, 4)) + 1);
	eq('and its ranges stay inside that year', addDays(NEXT_MON, 32).slice(0, 4), NEXT_MON.slice(0, 4));

	const annualUsed = (year) =>
		d1Rows(
			`SELECT COALESCE(SUM(days_total), 0) AS d FROM leave_requests
			 WHERE status = 'confirmed' AND leave_type_id = 1 AND user_email = '${ADMIN}'
			   AND start_date BETWEEN '${year}-01-01' AND '${year}-12-31'`,
		)[0]?.d;
	const usedThisYearBefore = annualUsed(Number(MON.slice(0, 4)));

	// Ten working days next year — more than this year has left, which is what
	// the old code measured it against and refused.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: NEXT_MON, endDate: addDays(NEXT_MON, 11) });
	eq('next year is booked against its own allowance', flashOf(res)?.kind, 'ok');
	const nextYearId = (await feed(NEXT_MON, addDays(NEXT_MON, 11))).entries[0]?.id;

	eq('and this year is untouched by it', annualUsed(Number(MON.slice(0, 4))), usedThisYearBefore);
	check(
		'while next year carries the days',
		annualUsed(Number(NEXT_MON.slice(0, 4))) > 0,
		`next year used: ${annualUsed(Number(NEXT_MON.slice(0, 4)))}`,
	);

	// The allowance still binds — against the right year now. Nobody has been
	// seeded for next year, so the type default is what stands in.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: addDays(NEXT_MON, 21), endDate: addDays(NEXT_MON, 32) });
	check('and next year runs out on its own quota', new RegExp(`Not enough|No annual leave left for ${NEXT_MON.slice(0, 4)}`).test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	await post(`/api/v1/leave/${nextYearId}/cancel`);
	eq('next-year fixture cleaned up', (await feed(NEXT_MON, addDays(NEXT_MON, 11))).entries.length, 0);

	// A booking moved across New Year is checked against the year it moves into,
	// and its own days are credited back only if they were already counted
	// there. They used to be credited unconditionally, so a booking moved into a
	// full year was measured against a balance inflated by exactly its own size,
	// and accepted.
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: NEXT_MON, endDate: addDays(NEXT_MON, 11) });
	eq('cross-year move: next year filled first', flashOf(res)?.kind, 'ok');
	const fullNextYearId = (await feed(NEXT_MON, addDays(NEXT_MON, 11))).entries[0]?.id;

	const MOVER = addDays(MON, 14);
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: MOVER, endDate: addDays(MOVER, 4) });
	eq('cross-year move: a booking this year to move', flashOf(res)?.kind, 'ok');
	const moverId = (await feed(MOVER, addDays(MOVER, 4))).entries[0]?.id;

	res = await post(`/api/v1/leave/${moverId}/edit`, {
		leaveTypeId: '1', startDate: addDays(NEXT_MON, 21), endDate: addDays(NEXT_MON, 25),
	});
	check('moving it into a full next year is refused', new RegExp(`Not enough|No annual leave left for ${NEXT_MON.slice(0, 4)}`).test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('and it stays where it was', (await feed(MOVER, addDays(MOVER, 4))).entries.length, 1);

	await post(`/api/v1/leave/${moverId}/cancel`);
	await post(`/api/v1/leave/${fullNextYearId}/cancel`);

	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: '2026-02-30' });
	eq('invalid calendar date rejected', flashOf(res)?.kind, 'err');

	// --- editing own booking ------------------------------------------------
	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: FRI, startHalf: 'full', endHalf: 'full', note: 'smoke-private-note',
	});
	check('edit with unchanged dates does not self-overlap', flashOf(res)?.kind === 'ok', flashOf(res)?.message);

	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'smoke-private-note',
	});
	eq('shortening credits its own days back', flashOf(res)?.message, 'Updated to 3 days of annual leave.');

	// --- a page left open does not undo a later change ------------------------
	{
		const row = () => d1Rows(`SELECT start_date AS s, note AS n, note_private AS p FROM leave_requests WHERE id = '${bookingId}'`)[0];
		const versionNow = async () => /name="version" value="([0-9a-z]+)"/.exec(await (await fetch(`${BASE}/leave/${bookingId}/edit`)).text())?.[1];
		const same = { leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2) };
		await post(`/api/v1/leave/${bookingId}/edit`, { ...same, note: 'smoke-private-note', noteVisibility: 'shared' });
		const old = await versionNow();
		check('stale page: the edit form says which version it holds', Boolean(old), 'no version field');
		res = await post(`/api/v1/leave/${bookingId}/edit`, { ...same, note: 'smoke-private-note', version: old });
		eq('stale page: the note is made private in one tab', [flashOf(res)?.kind, row().p].join(), 'ok,1');
		res = await post(`/api/v1/leave/${bookingId}/edit`, { ...same, note: 'smoke-private-note', noteVisibility: 'shared', version: old });
		check('stale page: saving the other tab is refused, and says why', /changed after you opened/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
		eq('stale page: the note is still private', row().p, 1);
		eq('stale page: and none of what it held comes back', flashOf(res)?.draft, null);
		res = await post(`/api/v1/leave/${bookingId}/edit`, { ...same, version: old, returnTo: '/' });
		eq('stale page: a drag from one is refused too', flashOf(res)?.kind, 'err');
		res = await post(`/api/v1/leave/${bookingId}/edit`, { ...same, version: await versionNow(), returnTo: '/' });
		eq('drag: sends no note, and the note and its privacy stay', [flashOf(res)?.kind, row().n, row().p].join(), 'ok,smoke-private-note,1');
	}

	// --- security headers ---------------------------------------------------
	{
		const headers = (await fetch(`${BASE}/me`)).headers;
		const csp = headers.get('content-security-policy') ?? '';
		check('CSP is set on HTML', csp.includes("default-src 'self'"), csp);
		check('CSP allows the inline theme script by hash only', /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/.test(csp), csp);
		check('CSP forbids framing', csp.includes("frame-ancestors 'none'"), csp);
		eq('HTML is not stored by shared caches', headers.get('cache-control'), 'private, no-store');
		eq('nor is a JSON feed', (await fetch(`${BASE}/api/v1/leave`)).headers.get('cache-control'), 'private, no-store');
		eq('MIME sniffing off', headers.get('x-content-type-options'), 'nosniff');
		// `same-origin`, not `no-referrer`: the app reads its own Referer to send
		// people back where they came from.
		eq('referrer stays inside the origin', headers.get('referrer-policy'), 'same-origin');
	}

	// --- the Referer header is a redirect target, so it is not trusted -------
	//
	// A page elsewhere can set its own Referrer-Policy and send us anything.
	// `//evil.example` is a valid URL *pathname*, and would be a
	// protocol-relative redirect off the site if it were used as given.
	res = await post('/api/v1/leave/1/cancel', {}, { referer: 'https://evil.example//evil.example' });
	eq('a cross-origin referrer is ignored', res.headers.get('location'), '/me');
	res = await post('/api/v1/leave/1/cancel', {}, { referer: `${BASE}//evil.example` });
	check(
		'a same-origin referrer with a protocol-relative path is refused',
		!(res.headers.get('location') ?? '').startsWith('//'),
		res.headers.get('location'),
	);
	res = await post('/api/v1/leave/1/cancel', {}, { referer: `${BASE}/?y=2026&m=9` });
	eq('an ordinary same-origin referrer is honoured', res.headers.get('location'), '/?y=2026&m=9');

	// --- open redirect ------------------------------------------------------
	for (const evil of ['//evil.example', 'https://evil.example', '/\\evil.example', '/\t/evil.example']) {
		res = await post(`/api/v1/leave/${bookingId}/edit`, {
			leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'Trip', returnTo: evil,
		});
		const loc = res.headers.get('location') ?? '';
		check(`returnTo rejects ${JSON.stringify(evil)}`, loc === '/me' || loc.startsWith('/me'), `Location: ${loc}`);
	}
	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'Trip', returnTo: '/?y=2026&m=9',
	});
	eq('returnTo accepts a same-origin path with its query', res.headers.get('location'), '/?y=2026&m=9');

	// --- a rejected edit comes back to the edit form -------------------------
	// SAT is a weekend, so this is refused whatever the quota looks like by now.
	res = await post(`/api/v1/leave/${bookingId}/edit`, { leaveTypeId: '2', startDate: SAT });
	eq('a rejected edit lands back on the edit page', res.headers.get('location'), `/leave/${bookingId}/edit`);
	eq('and carries the rejected leave type', flashOf(res)?.draft?.t, 2);
	eq('and the rejected date', flashOf(res)?.draft?.s, SAT);

	// A drag on the calendar posts the same endpoint with returnTo, and lands on
	// a month view whose booking form is a blank create form. Prefilling that
	// would drop the dragged booking into a form nobody opened.
	res = await post(`/api/v1/leave/${bookingId}/edit`, { leaveTypeId: '2', startDate: SAT, returnTo: '/?y=2026&m=9' });
	eq('a rejected drag still reports the error', flashOf(res)?.kind, 'err');
	eq('but carries no draft back to the calendar', flashOf(res)?.draft, null);

	// --- LINE webhook -------------------------------------------------------
	const body = JSON.stringify({ events: [{ type: 'message', source: { type: 'group', groupId: 'Csmoke123' } }] });
	const sign = (b, secret = CHANNEL_SECRET) => createHmac('sha256', secret).update(b).digest('base64');
	const hook = (b, sig) =>
		fetch(`${BASE}/line/webhook`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(sig === null ? {} : { 'X-Line-Signature': sig }) },
			body: b,
		});

	eq('webhook: unsigned rejected', (await hook(body, null)).status, 401);
	eq('webhook: wrong signature rejected', (await hook(body, 'AAAA')).status, 401);
	eq('webhook: signature from another secret rejected', (await hook(body, sign(body, 'other'))).status, 401);
	eq('webhook: tampered body rejected', (await hook(`${body} `, sign(body))).status, 401);
	eq('webhook: valid signature accepted', (await hook(body, sign(body))).status, 200);

	const cfg = d1Rows("SELECT value FROM app_config WHERE key = 'line_group_id'");
	eq('webhook: group id captured', cfg[0]?.value, 'Csmoke123');

	// The signature says LINE sent it, not that it is our group.
	const groupNow = () => d1Rows("SELECT value FROM app_config WHERE key = 'line_group_id'")[0]?.value;
	const outsider = JSON.stringify({ events: [{ type: 'join', source: { type: 'group', groupId: 'Coutsider' } }] });
	eq('webhook: a second group is acknowledged', (await hook(outsider, sign(outsider))).status, 200);
	eq('webhook: and does not replace the first', groupNow(), 'Csmoke123');
	check('line group: the admin page offers to forget it', (await (await fetch(`${BASE}/admin/notifications`)).text()).includes('action="/admin/notify/forget-group"'), 'no button');
	eq('line group: forgetting it', flashOf(await post('/admin/notify/forget-group', {}))?.kind, 'ok');
	eq('line group: leaves none', groupNow(), undefined);
	check('line group: and nothing more to forget', !(await (await fetch(`${BASE}/admin/notifications`)).text()).includes('/admin/notify/forget-group'), 'button still there');
	await hook(outsider, sign(outsider));
	eq('line group: so the next group heard from is taken', groupNow(), 'Coutsider');

	const padded = (n) => JSON.stringify({ events: [], pad: 'x'.repeat(n - JSON.stringify({ events: [], pad: '' }).length) });
	eq('webhook: a large body within the limit is read', (await hook(padded(256 * 1024), sign(padded(256 * 1024)))).status, 200);
	eq('webhook: one byte over is refused, even signed', (await hook(padded(256 * 1024 + 1), sign(padded(256 * 1024 + 1)))).status, 413);

	// --- digest decisions (never reaches LINE: no channel token is set) -----
	res = await post('/admin/notify/preview', { date: MON });
	check('digest preview: would post', /Would post about/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	check('digest preview: includes the person', /admin/i.test(flashOf(res)?.message ?? ''), 'name missing from preview');
	check(
		'digest preview: shows the push title a phone gets',
		/Notification title: วันนี้ .+ ลา/.test(flashOf(res)?.message ?? ''),
		flashOf(res)?.message,
	);

	res = await post('/admin/notify/preview', { date: MON, kind: 'week' });
	check(
		'week-ahead preview: shows its own push title',
		/Notification title: Away this week · \d+ (person|people)/.test(flashOf(res)?.message ?? ''),
		flashOf(res)?.message,
	);

	res = await post('/admin/notify/preview', { date: SAT });
	check('digest: weekend not posted', /would not post/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	res = await post('/admin/notify/send', { date: MON });
	check(
		'digest: refuses to send with no channel token',
		/no channel is configured/i.test(flashOf(res)?.message ?? ''),
		flashOf(res)?.message,
	);
	eq('digest: nothing logged when nothing was sent', d1Rows('SELECT COUNT(*) AS n FROM notification_runs')[0]?.n, 0);

	// LINE_ENABLED is not set in this harness, so the channel is switched off and
	// must not claim a run even though the webhook captured a group id above.
	// "Not configured" is what surfaces, because push is the one still fixable.
	eq(
		'a disabled LINE channel claims nothing',
		d1Rows("SELECT COUNT(*) AS n FROM notification_runs WHERE channel = 'line'")[0]?.n,
		0,
	);
	check(
		'and the admin page says LINE is switched off',
		(await (await fetch(`${BASE}/admin/notifications`)).text()).includes('switched off'),
		'admin page does not report the channel as off',
	);

	// --- note visibility ----------------------------------------------------
	//
	// The note in the booking above was written with the box unticked, so it is
	// private. The author can read it back; a colleague cannot, and that is
	// asserted from the other identity further down.
	// Found by id: the suite has booked more than one thing by now, and the feed
	// is ordered by date rather than by whatever was created last.
	const mine = async () => (await feed(MON, FRI)).entries.find((e) => e.id === bookingId);

	// Set the note here rather than relying on one written earlier — the
	// open-redirect tests above edit this same booking, and a test that depends
	// on another test's leftovers breaks the day that one changes.
	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'smoke-private-note',
	});
	eq('note set for the privacy checks', flashOf(res)?.kind, 'ok');

	// The booking sits about a month ahead, so ask for the month it is in rather
	// than the default view, which is today's.
	const bookedMonth = `${BASE}/?y=${MON.slice(0, 4)}&m=${Number(MON.slice(5, 7))}`;
	let page = await (await fetch(bookedMonth)).text();
	check('author sees their own private note in the calendar', page.includes('smoke-private-note'), 'own note missing');
	eq('and in the JSON feed', (await mine())?.note, 'smoke-private-note');

	// Sharing it puts the same note in front of everyone; the flag is what
	// changes, not the text.
	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'smoke-shared-note', noteVisibility: 'shared',
	});
	eq('note can be shared', flashOf(res)?.kind, 'ok');
	eq(
		'and the row records it',
		d1Rows(`SELECT note_private FROM leave_requests WHERE id = '${bookingId}'`)[0]?.note_private,
		0,
	);

	res = await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'smoke-private-note',
	});
	eq('and made private again by omitting the box', d1Rows(`SELECT note_private FROM leave_requests WHERE id = '${bookingId}'`)[0]?.note_private, 1);

	// --- audit trail --------------------------------------------------------
	const trail = d1Rows(`SELECT action, actor_email, subject_email FROM leave_audit WHERE leave_id = '${bookingId}' ORDER BY id`);
	eq('the booking was recorded as created', trail[0]?.action, 'created');
	eq('by its author', trail[0]?.actor_email, ADMIN);
	check('and every edit since was recorded', trail.filter((r) => r.action === 'edited').length >= 3, JSON.stringify(trail));
	const snapshots = d1Rows(`SELECT before, after FROM leave_audit WHERE leave_id = '${bookingId}' AND action = 'edited' ORDER BY id DESC LIMIT 1`);
	check('an edit records what changed', /"start_date"/.test(snapshots[0]?.before ?? ''), snapshots[0]?.before);
	// The trail must never become a second copy of private notes.
	eq(
		'no note text is copied into the trail',
		d1Rows(`SELECT COUNT(*) AS n FROM leave_audit WHERE before LIKE '%smoke-private-note%' OR after LIKE '%smoke-private-note%'`)[0]?.n,
		0,
	);

	// --- holidays and balances ------------------------------------------------
	const hol = await (await fetch(`${BASE}/api/v1/holidays?from=2026-01-01&to=2026-12-31`)).json();
	check('holidays: the seeded ones are listed', hol.holidays.length > 0, 'none');
	check('holidays: each has a date and a label', hol.holidays.every((h) => /^\d{4}-\d{2}-\d{2}$/.test(h.date) && h.label), JSON.stringify(hol.holidays[0]));
	eq('holidays: backwards range refused', (await fetch(`${BASE}/api/v1/holidays?from=2026-12-31&to=2026-01-01`)).status, 400);

	const bal = await (await fetch(`${BASE}/api/v1/balances?year=${Number(MON.slice(0, 4))}`)).json();
	check('balances: an admin may read them', bal.people.length > 0, JSON.stringify(bal));
	const adminRow = bal.people.find((p) => p.email === ADMIN);
	check('balances: the caller is in there', Boolean(adminRow), JSON.stringify(bal.people.map((p) => p.email)));
	const annual = adminRow?.balances.find((b) => b.leaveType === 'annual');
	eq('balances: a type with an allowance says so', annual?.countsQuota, true);
	check('balances: allotted is the enforced number, seeded or not', annual?.allotted > 0, JSON.stringify(annual));
	eq('balances: remaining is allotted minus used', annual?.remaining, Number((annual.allotted - annual.used).toFixed(1)));
	const medical = adminRow?.balances.find((b) => b.leaveType === 'medical');
	eq('balances: a type with no allowance is flagged', medical?.countsQuota, false);
	const one = await (await fetch(`${BASE}/api/v1/balances?user=${encodeURIComponent(ADMIN)}`)).json();
	eq('balances: narrowing to one person', one.people.length, 1);
	eq('balances: and echoing who', one.user, ADMIN);
	eq('balances: rubbish for user is refused', (await fetch(`${BASE}/api/v1/balances?user=nonsense`)).status, 400);

	// --- the feed, grouped by date ------------------------------------------
	//
	// The admin is booked MON..MON+2 at this point, full days.
	const byDateRes = await fetch(`${BASE}/api/v1/leave/by-date?from=${MON}&to=${FRI}`);
	eq('by-date: answers', byDateRes.status, 200);
	const byDateBody = await byDateRes.json();
	eq('by-date: echoes the range', `${byDateBody.from}..${byDateBody.to}`, `${MON}..${FRI}`);
	eq('by-date: one entry per date the booking touches', byDateBody.data.length, 3);
	eq('by-date: starting on the first of them', byDateBody.data[0]?.date, MON);
	eq('by-date: in ascending order', byDateBody.data[2]?.date, addDays(MON, 2));
	check('by-date: dates with nobody away are absent', !byDateBody.data.some((d) => d.employees.length === 0), JSON.stringify(byDateBody.data));
	const someone = byDateBody.data[0]?.employees[0];
	eq('by-date: carries the email', someone?.email, ADMIN);
	eq('by-date: and the display name', someone?.name, 'Admin');
	eq('by-date: and the leave type label', someone?.leave_type, 'Annual');
	eq('by-date: a full day says so', someone?.period, 'full_day');
	check('by-date: notes are never included', !JSON.stringify(byDateBody).includes('smoke-private-note'), 'note leaked');

	// Half days at the ends of a range, full in the middle — the expansion the
	// callers would otherwise each reimplement.
	await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), startHalf: 'pm', endHalf: 'am',
	});
	const halves = await (await fetch(`${BASE}/api/v1/leave/by-date?from=${MON}&to=${FRI}`)).json();
	eq('by-date: a range starting after lunch', halves.data[0]?.employees[0]?.period, 'afternoon');
	eq('by-date: its middle day is whole', halves.data[1]?.employees[0]?.period, 'full_day');
	eq('by-date: and it ends at lunch', halves.data[2]?.employees[0]?.period, 'morning');
	await post(`/api/v1/leave/${bookingId}/edit`, {
		leaveTypeId: '1', startDate: MON, endDate: addDays(MON, 2), note: 'smoke-private-note',
	});

	// Two people out on one day come back in name order, not in the order their
	// bookings happen to have started.
	const shared = addDays(MON, 1);
	d1(`INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES ('zoe@example.com', 'Zoe Zephyr', 0, 1, '2026-01-01')`);
	d1(
		`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
		 VALUES ('smoke-by-date-zoe', 'zoe@example.com', 1, '${shared}', '${shared}', 'full', 'full', 1, NULL, 1, 'confirmed', '${shared}')`,
	);
	const twoOut = await (await fetch(`${BASE}/api/v1/leave/by-date?from=${shared}&to=${shared}`)).json();
	eq('by-date: both people on the day', twoOut.data[0]?.employees.length, 2);
	eq('by-date: in name order', twoOut.data[0]?.employees.map((e) => e.name).join(', '), 'Admin, Zoe Zephyr');
	d1(`DELETE FROM leave_requests WHERE id = 'smoke-by-date-zoe'`);
	d1(`DELETE FROM users WHERE email = 'zoe@example.com'`);

	// The unversioned paths were dropped, not aliased, when /api/v1 arrived.
	eq('the unversioned feed is gone', (await fetch(`${BASE}/api/leave?from=${MON}&to=${FRI}`)).status, 404);
	eq('and so is the unversioned preview', (await fetch(`${BASE}/api/leave/preview?start=${MON}`)).status, 404);

	const emptyRange = await (await fetch(`${BASE}/api/v1/leave/by-date?from=2030-06-01&to=2030-06-30`)).json();
	eq('by-date: a range with no leave is an empty list', emptyRange.data.length, 0);
	const backwards = await fetch(`${BASE}/api/v1/leave/by-date?from=${FRI}&to=${MON}`);
	eq('by-date: backwards range refused', backwards.status, 400);
	eq('by-date: in the shared error shape', (await backwards.json()).error?.message, 'from is after to');
	const tooLong = await fetch(`${BASE}/api/v1/leave?from=2030-01-01&to=2031-06-01`);
	eq('feed: a range over a year is refused too', tooLong.status, 400);
	check('feed: and says how long is allowed', /366/.test((await tooLong.json()).error?.message ?? ''), 'no limit in the message');
	eq('by-date: a range over a year refused', (await fetch(`${BASE}/api/v1/leave/by-date?from=2030-01-01&to=2031-06-01`)).status, 400);

	{
		const end = await fetch(`${BASE}/api/v1/leave/by-date?from=9999-12-30&to=9999-12-31`);
		eq('by date: the last day there is, is not an error', [end.status, (await end.json()).data?.length].join(), '200,0');
		eq('person page: an address of one percent sign is a 404, not an error', (await fetch(`${BASE}/u/%25`)).status, 404);
	}

	// --- coverage warning ---------------------------------------------------
	let preview = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${MON}&end=${MON}`)).json();
	eq('preview still returns a day count', preview.days, 1);
	check('and says nothing about coverage when only you are out', preview.coverage === null, JSON.stringify(preview.coverage));
	// A refused preview carries the sentence the form shows, not just a key —
	// printing the bare object is how "[object Object]" appeared on weekends.
	const refused = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${SAT}&end=${SAT}`)).json();
	eq('a refused preview keeps its key', refused.error?.key, 'error.notAWorkingDay');
	eq('and carries the message the form shows', refused.error?.message, 'That day is a weekend or a public holiday.');

	// --- the form's balance line, and its two shapes --------------------------
	check(
		'preview: says what the booking leaves of the allowance',
		preview.balance?.type === 'Annual' && typeof preview.balance.remaining === 'number' && preview.balance.after === preview.balance.remaining - 1,
		JSON.stringify(preview.balance),
	);
	const medicalId = d1Rows("SELECT id FROM leave_types WHERE code = 'medical'")[0]?.id;
	const medicalPreview = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=${medicalId}&start=${MON}&end=${MON}`)).json();
	eq('preview: and nothing for a type without an allowance', medicalPreview.balance, null);
	{
		const bookHtml = await (await fetch(`${BASE}/book?date=${MON}`)).text();
		check('form: leave types are radio chips', /class="type-chip"><input type="radio" name="leaveTypeId"/.test(bookHtml), 'no chips');
		check('form: opens on One day', /name="mode" value="one" checked/.test(bookHtml) && bookHtml.includes('name="dayPart"'), 'not One day');
		check('form: several days say what a half day means', bookHtml.includes('From noon') && bookHtml.includes('Until noon'), 'half-day wording missing');
		check('form: the summary sits above the button', bookHtml.indexOf('data-summary') < bookHtml.indexOf('data-submit'), 'summary after the button');
		// One day ignores the hidden range fields, whatever they still hold.
		const ONE = clearFutureMonday(13);
		res = await post('/api/v1/leave', { leaveTypeId: '2', mode: 'one', startDate: ONE, endDate: addDays(ONE, 3), dayPart: 'pm', startHalf: 'full', endHalf: 'am' });
		check('form: a One day booking is accepted', flashOf(res)?.kind === 'ok', flashOf(res)?.message);
		const stored = d1Rows(`SELECT end_date, start_half, end_half, days_total FROM leave_requests WHERE user_email = '${ADMIN}' AND start_date = '${ONE}' AND status = 'confirmed'`)[0];
		eq('form: and is one afternoon, whatever the To field held', `${stored?.end_date} ${stored?.start_half}/${stored?.end_half} ${stored?.days_total}`, `${ONE} pm/pm 0.5`);
		d1(`DELETE FROM leave_requests WHERE user_email = '${ADMIN}' AND start_date = '${ONE}'`);
	}

	// --- holiday import -----------------------------------------------------
	res = await post('/admin/holidays/import', { list: '2027-01-01 New Year\n2027-04-13 Songkran' });
	eq('holiday import accepted', flashOf(res)?.kind, 'ok');
	// Counted by the two dates imported, not by year: the seed already carries a
	// set of Thai holidays, and asserting on a total would be asserting on those.
	eq(
		'both holidays stored',
		d1Rows("SELECT COUNT(*) AS n FROM holidays WHERE date IN ('2027-01-01','2027-04-13')")[0]?.n,
		2,
	);

	res = await post('/admin/holidays/import', { list: '2028-01-01 Good\nnonsense line' });
	eq('a bad line rejects the whole import', flashOf(res)?.kind, 'err');
	eq('and nothing from it was written', d1Rows("SELECT COUNT(*) AS n FROM holidays WHERE date LIKE '2028-%'")[0]?.n, 0);

	// --- holiday import preview ---------------------------------------------
	//
	// A booking across Mon–Wed of the clear week, then a list that adds the
	// Tuesday, repeats one held holiday and renames another.
	{
		const TUE = addDays(MON, 1);
		d1(
			`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
			 VALUES ('smoke-hol', '${ADMIN}', 1, '${MON}', '${addDays(MON, 2)}', 'full', 'full', 3, NULL, 1, 'confirmed', '${MON}')`,
		);
		const list = `${TUE} Smoke Day\n2027-01-01 New Year\n2027-04-13 Songkran Renamed`;
		const previewRes = await post('/admin/holidays/preview', { list });
		const html = await previewRes.text();
		eq('import preview: a page, not a redirect', previewRes.status, 200);
		check('import preview: a new date says new', html.includes('<span>Smoke Day</span><span class="tag">new<'), 'no "new" row');
		check('import preview: a held date says so', /New Year<\/span><span class="tag">already there</.test(html), 'no "already there" row');
		check('import preview: a new name says what it replaces', html.includes('renames “Songkran”'), 'no rename row');
		check('import preview: names the booking charged for the new holiday', html.includes('href="/leave/smoke-hol/edit"') && html.includes('1 day charged'), 'affected booking missing');
		check('import preview: offers to import the two that change', html.includes('Import 2 holidays') && html.includes('action="/admin/holidays/import"'), 'no confirm button');
		eq('import preview: and has written nothing', d1Rows(`SELECT COUNT(*) AS n FROM holidays WHERE date = '${TUE}'`)[0]?.n, 0);

		const badHtml = await (await post('/admin/holidays/preview', { list: `${TUE} Fine\nnonsense line` })).text();
		check('import preview: a bad line is shown with its number', badHtml.includes('Line 2:'), 'no line number');
		check('import preview: and there is nothing to confirm', !badHtml.includes('action="/admin/holidays/import"'), 'confirm offered despite errors');
		check('import preview: the list comes back to be fixed', badHtml.includes('nonsense line</textarea>'), 'text lost');
		// Other fixtures in the same week may cross the Tuesday too, so the
		// count is not pinned; smoke-hol itself is checked by its row below.
		check('import preview: offers to recount, ticked', /name="recount" value="1" checked/.test(html) && /Also recount (\d+ booking|these \d+ bookings)/.test(html), 'no recount box');

		// Confirm with the box ticked: the Tuesday becomes a holiday and the
		// Mon–Wed booking drops from three days to two, on the record.
		const imported = await post('/admin/holidays/import', { list: `${TUE} Smoke Day`, recount: '1' });
		check('recount: the import says what it recounted', /Recounted \d+ bookings? that crossed/.test(flashOf(imported)?.message ?? ''), flashOf(imported)?.message);
		eq('recount: the booking now costs two days, not three', d1Rows("SELECT days_total AS n FROM leave_requests WHERE id = 'smoke-hol'")[0]?.n, 2);
		eq('recount: recorded as an edit by the admin', d1Rows("SELECT actor_email AS a FROM leave_audit WHERE leave_id = 'smoke-hol' AND action = 'edited'")[0]?.a, ADMIN);

		// Without the box, nothing is touched.
		d1(`DELETE FROM holidays WHERE date = '${TUE}'`);
		d1(`UPDATE leave_requests SET days_total = 3 WHERE id = 'smoke-hol'`);
		await post('/admin/holidays/import', { list: `${TUE} Smoke Day` });
		eq('recount: only when asked', d1Rows("SELECT days_total AS n FROM leave_requests WHERE id = 'smoke-hol'")[0]?.n, 3);

		d1(`DELETE FROM holidays WHERE date = '${TUE}'`);
		d1(`DELETE FROM leave_requests WHERE id = 'smoke-hol'`);
		d1(`DELETE FROM leave_audit WHERE leave_id = 'smoke-hol'`);
	}

	// --- the HR export ------------------------------------------------------
	//
	// Someone who has since left, with a name a spreadsheet would run, away
	// Mon–Fri of the clear week; the export asks for Wednesday to Friday.
	{
		d1(`INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES ('gone@example.com', '=GONE()', 0, 0, '2026-01-01')`);
		d1(
			`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
			 VALUES ('smoke-export', 'gone@example.com', 1, '${MON}', '${FRI}', 'full', 'full', 5, 'secret note', 1, 'confirmed', '${MON}')`,
		);
		const WED = addDays(MON, 2);
		const sumRes = await fetch(`${BASE}/admin/export.csv?from=${WED}&to=${FRI}&kind=summary`);
		// Bytes first: `text()` decodes as UTF-8 and quietly drops the BOM.
		const sumBytes = new Uint8Array(await sumRes.arrayBuffer());
		const sum = new TextDecoder().decode(sumBytes);
		eq('export: a CSV', sumRes.headers.get('content-type'), 'text/csv; charset=utf-8');
		check('export: downloaded as a file', /attachment; filename="wan-nee-la-summary-/.test(sumRes.headers.get('content-disposition') ?? ''), sumRes.headers.get('content-disposition'));
		eq('export: never cached', sumRes.headers.get('cache-control'), 'private, no-store');
		check('export: starts with a byte order mark, for Excel', sumBytes[0] === 0xef && sumBytes[1] === 0xbb && sumBytes[2] === 0xbf, String(sumBytes.slice(0, 3)));
		check('export: a header row', sum.includes('"name","email","leave_type","leave_type_th","days","bookings"'), sum.slice(0, 120));
		check('export: someone who has left is still counted, for the days in range', sum.includes('"gone@example.com","Annual Leave","ลาพักร้อน","3","1"') || /"gone@example\.com","[^"]*","[^"]*","3","1"/.test(sum), sum);
		check('export: a formula in a name is defused', sum.includes('"\'=GONE()"'), sum);
		check('export: notes never leave', !sum.includes('secret note'), 'note exported');

		const rows = await (await fetch(`${BASE}/admin/export.csv?from=${WED}&to=${FRI}&kind=bookings`)).text();
		check('export: per booking, days in range beside days charged', new RegExp(`"${MON}","${FRI}","full","full","3","5"`).test(rows), rows);

		const backwards = await fetch(`${BASE}/admin/export.csv?from=${FRI}&to=${MON}`, { redirect: 'manual' });
		eq('export: a backwards range is refused', backwards.status, 303);
		d1(`DELETE FROM leave_requests WHERE id = 'smoke-export'`);
		d1(`DELETE FROM users WHERE email = 'gone@example.com'`);
	}

	// --- days off by month on /me ---------------------------------------------
	{
		const mePage = await (await fetch(`${BASE}/me`)).text();
		check('me: shows days off by month', mePage.includes('class="card month-use"') && mePage.includes('Days off by month'), 'section missing');
		check('me: no booking form of its own — the Book button goes to /book', !mePage.includes('class="booking') && mePage.includes('class="next-leave"') && mePage.includes('href="/book"'), 'form still there, or no next-leave card');
		check('me: settings are a link away, not on the page', mePage.includes('href="/me/settings"') && !mePage.includes('name="weekStart"'), 'settings still inline');
	}

	// --- my leave: soonest first, and what is next ----------------------------
	{
		// Three of the admin's own, out of order, in the coming weeks, and one
		// cancelled one earlier this year.
		const soon = addDays(MON, 200);
		const later = addDays(MON, 210);
		const latest = addDays(MON, 220);
		for (const [id, start, status] of [['me-latest', latest, 'confirmed'], ['me-soon', soon, 'confirmed'], ['me-later', later, 'confirmed']]) {
			d1(`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
				VALUES ('${id}', '${ADMIN}', 2, '${start}', '${start}', 'full', 'full', 1, 'smoke note', 1, '${status}', '${MON}')`);
		}
		const html = await (await fetch(`${BASE}/me`)).text();
		const order = ['me-soon', 'me-later', 'me-latest'].map((id) => html.indexOf(`href="/leave/${id}/edit"`));
		check('me: upcoming is soonest first', order.every((at, i) => at > 0 && (i === 0 || order[i - 1] < at)), JSON.stringify(order));
		check('me: a row shows its note and that it is private', /smoke note · private/.test(html), 'note line missing');
		check('me: rows open the booking, rather than carrying their own buttons', !html.includes('/cancel"') , 'a cancel form is still on /me');
		// No sick allowance that year, so those three days overdraw it.
		const soonYear = soon.slice(0, 4);
		d1(`INSERT OR REPLACE INTO quotas (user_email, year, leave_type_id, days_allotted) VALUES ('${ADMIN}', ${soonYear}, 2, 0)`);
		const overHtml = await (await fetch(`${BASE}/me?y=${soonYear}`)).text();
		check('me: an overdrawn balance says so, as days over', /class="balance-card over"[^]*?Sick[^]*?days over/.test(overHtml), 'no overdrawn card');
		// Overdrawn, a booking can still be edited as long as it asks for no
		// more days: here, just its note. Lengthening it is still refused.
		res = await post('/api/v1/leave/me-soon/edit', { leaveTypeId: '2', startDate: soon, endDate: soon, note: 'smoke note, edited' });
		eq('overdrawn: editing only the note still saves', flashOf(res)?.kind, 'ok');
		res = await post('/api/v1/leave/me-soon/edit', { leaveTypeId: '2', startDate: soon, endDate: addDays(soon, 7), note: 'smoke note' });
		check('overdrawn: but lengthening the booking is refused', /No sick leave left/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
		d1(`DELETE FROM quotas WHERE user_email = '${ADMIN}' AND year = ${soonYear} AND leave_type_id = 2`);
		d1("DELETE FROM leave_requests WHERE id IN ('me-soon', 'me-later', 'me-latest')");
	}

	// --- language -----------------------------------------------------------
	page = await (await fetch(`${BASE}/me/settings`)).text();
	check('settings: one form with all three', page.includes('action="/me/settings"') && ['name="displayName"', 'name="weekStart"', 'name="lang"'].every((s) => page.includes(s)), 'a field is missing');
	res = await settings({ lang: 'th' });
	eq('language can be set to Thai', flashOf(res)?.kind, 'ok');
	eq('and the confirmation is already in Thai', flashOf(res)?.message, 'บันทึกการตั้งค่าแล้ว');
	page = await (await fetch(`${BASE}/me`)).text();
	check('the interface is in Thai', page.includes('การลาของฉัน'), 'Thai heading missing');
	check('and the document says so', page.includes('<html lang="th"'), 'lang attribute not switched');
	res = await settings({ lang: 'kr' });
	eq('an unoffered language is refused', flashOf(res)?.kind, 'err');
	res = await settings({ lang: 'en', displayName: '   ' });
	eq('one bad field refuses the whole form', flashOf(res)?.kind, 'err');
	eq('and saves none of it — still Thai', d1Rows(`SELECT lang FROM users WHERE email = '${ADMIN}'`)[0]?.lang, 'th');
	// A line break in a name would start a line of its own in the digests.
	res = await settings({ lang: 'th', displayName: 'Admin\r\nSomchai W — Sick' });
	eq('a name is saved as one line', d1Rows(`SELECT display_name FROM users WHERE email = '${ADMIN}'`)[0]?.display_name, 'Admin Somchai W — Sick');
	await settings({ lang: 'th' });
	res = await settings({ lang: 'en' });
	page = await (await fetch(`${BASE}/me`)).text();
	check('and back to English', page.includes('My leave'), 'English heading missing');

	// --- browser push ------------------------------------------------------
	//
	// No VAPID pair is configured here, so nothing is ever sent: what is under
	// test is the subscription store and its ownership rules, plus the digest's
	// decision not to attempt a channel it cannot sign for.

	// A real-looking subscription: the key sizes are checked on the way in, so
	// these are the RFC 8291 example's, which are the right shape.
	const P256DH = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
	const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';
	const endpointOf = (id) => `https://updates.push.services.mozilla.com/wpush/v2/smoke-${id}`;
	const sub = (id) => ({ endpoint: endpointOf(id), keys: { p256dh: P256DH, auth: AUTH } });

	eq('push: subscribe accepted', (await postJson('/api/v1/push/subscribe', sub('admin-laptop'))).status, 200);
	eq(
		'push: subscription stored against the caller',
		d1Rows(`SELECT user_email FROM push_subscriptions WHERE endpoint = '${endpointOf('admin-laptop')}'`)[0]?.user_email,
		ADMIN,
	);

	// Re-subscribing the same browser must not create a second row — the
	// endpoint is the identity, and duplicates would push twice to one device.
	await postJson('/api/v1/push/subscribe', sub('admin-laptop'));
	eq('push: re-subscribing updates rather than duplicates', d1Rows('SELECT COUNT(*) AS n FROM push_subscriptions')[0]?.n, 1);

	eq(
		'push: rejects a non-https endpoint',
		// Plain http is the point of this check: it must be refused.
		(await postJson('/api/v1/push/subscribe', { endpoint: 'http://updates.push.services.mozilla.com/x', keys: { p256dh: P256DH, auth: AUTH } })).status, // NOSONAR
		400,
	);
	eq(
		'push: rejects an endpoint that is not a push service',
		(await postJson('/api/v1/push/subscribe', { endpoint: 'https://collector.example.net/wpush/v2/x', keys: { p256dh: P256DH, auth: AUTH } })).status,
		400,
	);
	eq(
		'push: rejects a wrong-sized key',
		(await postJson('/api/v1/push/subscribe', { endpoint: endpointOf('bad'), keys: { p256dh: 'AAAA', auth: AUTH } })).status,
		400,
	);
	eq('push: rejects an empty body', (await postJson('/api/v1/push/subscribe', {})).status, 400);
	eq(
		'push: cross-origin subscribe rejected',
		(await postJson('/api/v1/push/subscribe', sub('evil'), { origin: 'https://evil.example' })).status,
		403,
	);
	// One person's browsers are limited, and the longest silent makes room.
	{
		const mine = () => d1Rows(`SELECT endpoint FROM push_subscriptions WHERE user_email = '${ADMIN}'`).map((r) => r.endpoint);
		d1(`UPDATE push_subscriptions SET created_at = '2020-01-01T00:00:00+07:00', last_seen = '2099-01-01T00:00:00+07:00' WHERE endpoint = '${endpointOf('admin-laptop')}'`);
		d1(`INSERT INTO push_subscriptions (endpoint, user_email, p256dh, auth, created_at) VALUES ('${endpointOf('neighbour')}', 'neighbour@example.com', '${P256DH}', '${AUTH}', '2019-01-01T00:00:00+07:00')`);
		for (let i = 1; i <= 9; i++) {
			await postJson('/api/v1/push/subscribe', sub(`cap-${i}`));
			d1(`UPDATE push_subscriptions SET created_at = '2021-01-0${i}T00:00:00+07:00' WHERE endpoint = '${endpointOf(`cap-${i}`)}'`);
		}
		eq('push cap: ten browsers are kept', mine().length, 10);
		await postJson('/api/v1/push/subscribe', sub('cap-1'));
		eq('push cap: registering one of them again drops none', mine().length, 10);
		await postJson('/api/v1/push/subscribe', sub('cap-10'));
		eq('push cap: an eleventh does not make eleven', mine().length, 10);
		check('push cap: the new one is in', mine().includes(endpointOf('cap-10')), mine().join());
		check('push cap: the longest silent is out', !mine().includes(endpointOf('cap-1')), mine().join());
		check('push cap: an old one still being reached stays', mine().includes(endpointOf('admin-laptop')), mine().join());
		eq("push cap: nobody else's is touched", d1Rows(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = '${endpointOf('neighbour')}'`)[0]?.n, 1);
		d1(`DELETE FROM push_subscriptions WHERE endpoint != '${endpointOf('admin-laptop')}'`);
	}
	eq('push: nothing stored by the rejected calls', d1Rows('SELECT COUNT(*) AS n FROM push_subscriptions')[0]?.n, 1);

	const noVapid = await postJson('/api/v1/push/test', {});
	eq('push: test send refused with no VAPID pair', noVapid.status, 503);
	eq('push: and refused in the shared error shape', (await noVapid.json()).error?.message, 'Push is not configured on the server.');

	// A subscription exists, but the server cannot sign a push without a VAPID
	// pair, so the digest must report that rather than claiming the date.
	res = await post('/admin/notify/send', { date: MON });
	check(
		'digest: still not configured for push',
		/no channel is configured/i.test(flashOf(res)?.message ?? ''),
		flashOf(res)?.message,
	);
	eq('digest: no run claimed for an unsendable channel', d1Rows('SELECT COUNT(*) AS n FROM notification_runs')[0]?.n, 0);

	// --- admin actions ------------------------------------------------------
	res = await post('/admin/quotas/bulk', { year: '2027', leaveTypeId: '1', days: '12' });
	eq('bulk quota accepted', flashOf(res)?.kind, 'ok');
	res = await post('/admin/quotas/bulk', { year: '2027', leaveTypeId: '1', days: '999' });
	eq('bulk quota rejects out-of-range days', flashOf(res)?.kind, 'err');
	res = await post('/admin/quotas/bulk', { year: '2027', leaveTypeId: '99', days: '5' });
	eq('bulk quota rejects unknown leave type', flashOf(res)?.kind, 'err');

	// --- the admin area: an overview, and a page per section -----------------
	const overview = await (await fetch(`${BASE}/admin`)).text();
	check('admin overview: the four figures', ['Away today', 'Notifications on', '09:00 notification', 'Changes, 7 days'].every((s) => overview.includes(s)), 'a figure is missing');
	for (const href of ADMIN_SECTIONS) {
		check(`admin overview: links to ${href}`, overview.includes(`href="${href}"`), 'link missing');
		const html = await (await fetch(`${BASE}${href}`)).text();
		check(`admin section: ${href} renders, marked as the current tab`, html.includes(`href="${href}" class="admin-tab on" aria-current="page"`), html.slice(0, 200));
	}
	res = await fetch(`${BASE}/admin?audit_action=created`, { redirect: 'manual' });
	eq('admin: an old filtered-trail link goes on to Activity, filter and all', res.headers.get('location'), '/admin/activity?audit_action=created');

	// --- one way of doing each thing, everywhere --------------------------------
	{
		const lost = await fetch(`${BASE}/no/such/page`);
		const lostHtml = await lost.text();
		eq('consistency: a missing page is a 404', lost.status, 404);
		check('consistency: inside the app, with a way back', lostHtml.includes('class="topbar"') && lostHtml.includes('>Go to the calendar<'), 'a dead end');
		const anan = await (await fetch(`${BASE}/admin/people/${encodeURIComponent(ADMIN)}`)).text();
		check('consistency: one person\'s page is headed with their name, and links back to People', /<h1>Admin<\/h1>/.test(anan) && /class="back-link"[^>]*>[^]*?People<\/a>/.test(anan), 'heading or back link wrong');
		check('consistency: Cancel before Save, on the right', /class="actions form-actions">\s*<a class="btn text"[^>]*>Cancel<\/a>\s*<button type="submit" class="btn primary">Save/.test(anan), 'button order');
		const hol = await (await fetch(`${BASE}/admin/holidays?y=2026`)).text();
		check('consistency: removing a holiday asks first', !hol.includes('action="/admin/holiday/delete"') || /<details class="ask-once">[^]*?action="\/admin\/holiday\/delete"/.test(hol), 'one-click delete');
		// Without the footer: its build id is random hex, and one ending in a digit
		// and a "d" reads as "3d" about one run in 25 (docs/ISSUES.md #47).
		const meBody = (await (await fetch(`${BASE}/me`)).text()).replace(/<footer[^]*?<\/footer>/, '');
		check('consistency: days are written out, never "3d"', !/\d(\.\d)?d</.test(meBody), '"Nd" on /me');
		check('consistency: /book has one way back, above the heading', (await (await fetch(`${BASE}/book`)).text()).match(/class="back-link"/g)?.length === 1, 'back links');
	}

	// One person, one form: role, status and allowances saved together.
	const personUrl = `/admin/people/${encodeURIComponent(ADMIN)}`;
	const personHtml = await (await fetch(`${BASE}${personUrl}?y=2027`)).text();
	check(
		'person page: allowances and role in one form',
		personHtml.includes(`action="${personUrl}"`) && personHtml.includes('name="q_1"') && personHtml.includes('name="isAdmin"') && personHtml.includes('name="active"'),
		'form incomplete',
	);
	const quota2027 = () => d1Rows(`SELECT days_allotted AS d FROM quotas WHERE user_email = '${ADMIN}' AND year = 2027 AND leave_type_id = 1`)[0]?.d;
	res = await post(personUrl, { year: '2027', isAdmin: '1', active: '1', q_1: '14', q_2: '999' });
	eq('person save: an out-of-range allowance refuses the whole save', flashOf(res)?.kind, 'err');
	eq('person save: and writes none of it', quota2027(), 12);
	res = await post(personUrl, { year: '2027', isAdmin: '1', active: '1', q_1: '14' });
	eq('person save: accepted', flashOf(res)?.kind, 'ok');
	eq('person save: back to People, for that year', res.headers.get('location'), '/admin/people?y=2027');
	eq('person save: the allowance is written', quota2027(), 14);
	res = await post(personUrl, { year: '2027', active: '1', q_1: '15' });
	check('last admin cannot demote itself', /only admin/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('and the allowance in the same form is not saved either', quota2027(), 14);
	eq('and is still an admin', d1Rows(`SELECT is_admin FROM users WHERE email = '${ADMIN}'`)[0]?.is_admin, 1);
	res = await fetch(`${BASE}/admin/people/${encodeURIComponent('nobody@example.com')}`, { redirect: 'manual' });
	check('person page: an unknown address goes back to People', /^\/admin\/people\?y=\d{4}$/.test(res.headers.get('location') ?? ''), res.headers.get('location'));

	// --- a booking's page, seen by an admin -----------------------------------
	{
		const PG = clearFutureMonday(20);
		d1(`INSERT OR IGNORE INTO users (email, display_name, is_admin, active, created_at) VALUES
			('pane@example.com', 'Pane Owner', 0, 1, '2026-01-01'), ('twice@example.com', 'Twice Person', 0, 1, '2026-01-01')`);
		d1(`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at) VALUES
			('pg-owner', 'pane@example.com', 1, '${PG}', '${addDays(PG, 2)}', 'full', 'full', 3, NULL, 1, 'confirmed', '${PG}'),
			('pg-dup-a', 'twice@example.com', 2, '${PG}', '${PG}', 'am', 'am', 0.5, NULL, 1, 'confirmed', '${PG}'),
			('pg-dup-b', 'twice@example.com', 2, '${PG}', '${PG}', 'pm', 'pm', 0.5, NULL, 1, 'confirmed', '${PG}')`);
		d1(`INSERT INTO leave_audit (leave_id, actor_email, subject_email, action, at) VALUES ('pg-owner', 'pane@example.com', 'pane@example.com', 'created', '2026-01-02T09:00:00+07:00')`);

		const pageRes = await fetch(`${BASE}/leave/pg-owner/edit`, { headers: { Referer: `${BASE}/?y=2030&m=3` } });
		const html = await pageRes.text();
		check('booking page: the booking and its owner first', /class="booking-head"[^]*?Pane Owner/.test(html), 'no owner in the heading');
		check('booking page: its history, by name', /class="leave-list booking-history"[^]*?>Created<[^]*?Pane Owner/.test(html), 'no history');
		check('booking page: Edit and Remove are disclosures, the form inside Edit', /<details class="booking-edit"[^>]*>[^]*?data-booking/.test(html) && html.includes('class="booking-remove"'), 'actions missing');
		check('booking page: Back goes where the reader came from', html.includes('href="/?y=2030&amp;m=3" class="back-link"'), 'back link wrong');
		const fromForm = await (await fetch(`${BASE}/leave/pg-owner/edit`, { headers: { Referer: `${BASE}/leave/pg-owner/edit` } })).text();
		check('booking page: but not back to itself', fromForm.includes('href="/me" class="back-link"'), 'back to itself');
		const away = /<dt>Also away<\/dt>\s*<dd>([^]*?)<\/dd>/.exec(html)?.[1] ?? '';
		eq('booking page: someone with two bookings that day is listed once', (away.match(/Twice Person/g) ?? []).length, 1);

		// The form's preview, as the admin, for Pane's booking.
		const pv = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${PG}&end=${PG}&exclude=pg-owner`)).json();
		eq('preview: an admin editing someone else is told whose booking it is', pv.coverage?.with, 'Pane Owner');
		eq('preview: and the count is from the owner, each person once', `${pv.coverage?.out} ${pv.coverage?.names?.join('+')}`, '2 Twice Person');
		const same = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${PG}&end=${addDays(PG, 2)}&exclude=pg-owner`)).json();
		check('preview: an unchanged edit leaves the balance where it is', same.balance && same.balance.after === same.balance.remaining, JSON.stringify(same.balance));
		d1("DELETE FROM leave_requests WHERE id IN ('pg-owner', 'pg-dup-a', 'pg-dup-b')");
		d1("DELETE FROM leave_audit WHERE leave_id = 'pg-owner'");
	}

	// --- unused leave, for the year end --------------------------------------
	{
		const ye = await (await fetch(`${BASE}/admin/year-end`)).text();
		const rows = [...ye.matchAll(/<tr class="(?:inactive)?">\s*<td>[^]*?<strong>([^<]+)<\/strong>[^]*?<td class="num">([\d.]+)<\/td>\s*<td class="num">([\d.]+)<\/td>\s*<td class="num[^"]*">\s*<strong>(-?[\d.]+)<\/strong>/g)].map((m) => ({ name: m[1], allotted: +m[2], booked: +m[3], left: +m[4] }));
		check('year end: a row per active person', rows.length >= 3 && !rows.some((r) => r.name === 'Left Already'), JSON.stringify(rows.map((r) => r.name)));
		check('year end: left is the allowance less what is booked', rows.every((r) => Math.abs(r.allotted - r.booked - r.left) < 1e-9), JSON.stringify(rows));
		check('year end: the most left first', rows.every((r, i) => i === 0 || rows[i - 1].left >= r.left), JSON.stringify(rows.map((r) => r.left)));
		check('year end: says the reminder needs notifications set up', ye.includes('Notifications are not set up on the server'), 'no notice');
		check('year end: the overview shows what is unbooked', /href="\/admin\/year-end"[^]*?days of Annual unbooked/.test(await (await fetch(`${BASE}/admin`)).text()), 'no tile');
	}

	// --- an admin books for someone else ----------------------------------------
	{
		const FOR = clearFutureMonday(24);
		d1(`INSERT OR IGNORE INTO users (email, display_name, is_admin, active, created_at) VALUES ('left@example.com', 'Left Already', 0, 0, '2026-01-01')`);
		// The second session's user, before they have signed in, under the name a
		// first sign-in would give them.
		d1(`INSERT OR IGNORE INTO users (email, display_name, is_admin, active, created_at) VALUES ('${OTHER}', 'Other', 0, 1, '2026-01-01')`);
		const bookHtml = await (await fetch(`${BASE}/book?date=${FOR}`)).text();
		check('book for: an admin\'s form asks who it is for, themselves first', /<select[^>]*name="for"[^>]*>\s*<option value="[0-9a-z]+" selected="">Me \(/.test(bookHtml), 'no For field');
		check('book for: everyone active is offered, nobody who has left', bookHtml.includes('>Pane Owner</option>') && !bookHtml.includes('>Left Already<'), 'wrong people');
		check('book for: by key, never by address', !/<option value="[^"]*@/.test(bookHtml), 'an address in the options');
		const keyOf = (name) => new RegExp(`<option value="([0-9a-z]+)">${name}</option>`).exec(bookHtml)?.[1];
		const otherKey = keyOf('Other');
		check('book for: the calendar\'s dialog has it too', /data-create-dialog[^]*?name="for"/.test(await (await fetch(`${BASE}/`)).text()), 'not in the dialog');

		const pv = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${FOR}&end=${FOR}&for=${otherKey}`)).json();
		check('book for: the preview is the other person\'s', pv.balance?.type === 'Annual' && pv.balance.remaining !== undefined, JSON.stringify(pv));
		const nobody = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${FOR}&end=${FOR}&for=zzzz`)).json();
		check('book for: a key that is nobody is ignored in the preview', !nobody.coverage?.with, JSON.stringify(nobody.coverage));

		res = await post('/api/v1/leave', { for: otherKey, leaveTypeId: '1', mode: 'one', startDate: FOR, dayPart: 'full' });
		check('book for: says who it was booked for', /for Other\./.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
		const made = d1Rows(`SELECT r.user_email, a.actor_email FROM leave_requests r JOIN leave_audit a ON a.leave_id = r.id AND a.action = 'created' WHERE r.start_date = '${FOR}' AND r.status = 'confirmed'`);
		eq('book for: it is theirs, and the history says the admin did it', made.map((r) => `${r.user_email} by ${r.actor_email}`).join(), `${OTHER} by ${ADMIN}`);

		res = await post('/api/v1/leave', { for: 'zzzz', leaveTypeId: '1', mode: 'one', startDate: addDays(FOR, 1), dayPart: 'full' });
		const refused = flashOf(res);
		eq('book for: not for a key that is nobody active', refused?.field, 'for');
		eq('book for: and the form comes back holding who it was for', refused?.draft?.f, 'zzzz');
		res = await post('/api/v1/leave', { for: otherKey, leaveTypeId: '1', mode: 'one', startDate: FOR, dayPart: 'full' });
		check('book for: checked against their bookings, not the admin\'s', /overlap|already/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

		// --- the admin sees it: People's used / allowance, the person's changes --
		const forYear = FOR.slice(0, 4);
		const otherRow = (html) => /<tr[^>]*>(?:(?!<\/tr>)[^])*other@example\.com(?:(?!<\/tr>)[^])*<\/tr>/.exec(html)?.[0] ?? '';
		let people = await (await fetch(`${BASE}/admin/people?y=${forYear}`)).text();
		check('people: a cell is used / allowance', /<td class="num ">\s*<span aria-hidden="true">1<span class="of"> \/ \d+(\.5)?<\/span><\/span>/.test(otherRow(people)), otherRow(people).slice(0, 900));
		check('people: and says it in words', otherRow(people).includes('1 of ') && otherRow(people).includes(' days used'), 'no words');
		// An allowance of zero for the year: the day booked for them is over it.
		d1(`INSERT OR REPLACE INTO quotas (user_email, year, leave_type_id, days_allotted) VALUES ('${OTHER}', ${forYear}, 1, 0)`);
		people = await (await fetch(`${BASE}/admin/people?y=${forYear}`)).text();
		check('people: over the allowance is marked, and says by how much', /<td class="num over">/.test(otherRow(people)) && otherRow(people).includes('1 over'), otherRow(people).slice(0, 900));
		d1(`DELETE FROM quotas WHERE user_email = '${OTHER}' AND year = ${forYear}`);

		const otherPage = await (await fetch(`${BASE}/admin/people/${encodeURIComponent(OTHER)}`)).text();
		const heading = /Changes others made to Other(?:'|&#39;|&#x27;)s leave/;
		const changes = otherPage.slice(otherPage.search(heading));
		check('person: lists the changes others made to their leave', heading.test(otherPage), 'no section');
		check('person: the admin booking it for them is one', /<ul class="leave-list">[^]*?Created/.test(changes), changes.slice(0, 600));
		check('person: with the way to everything in Activity', changes.includes(`href="/admin/activity?audit_who=${encodeURIComponent(OTHER)}"`), 'no Activity link');
		const ownPage = await (await fetch(`${BASE}/admin/people/${encodeURIComponent(ADMIN)}`)).text();
		check('person: their own changes are not "by others"', ownPage.includes('Nobody else has changed their leave.'), 'the admin\'s own changes listed');
	}

	await stopServer();

	// -----------------------------------------------------------------------
	// Session 2 — a different, non-admin identity against the same database.
	// A second sign-in is the only honest way to test authorisation; poking
	// is_admin in SQL would test the query, not the route.
	// -----------------------------------------------------------------------
	await startServer(OTHER);

	eq('second user is not admin', (await fetch(`${BASE}/admin`)).status, 403);
	check('and is told so inside the app, with a way back', (await (await fetch(`${BASE}/admin`)).text()).includes('>Go to the calendar<'), 'a bare error page');
	for (const href of ADMIN_SECTIONS) eq(`second user cannot open ${href}`, (await fetch(`${BASE}${href}`)).status, 403);
	eq('second user cannot change anyone', (await post(`/admin/people/${encodeURIComponent(OTHER)}`, { year: '2027', isAdmin: '1', active: '1' })).status, 403);
	eq('and did not make themselves an admin', d1Rows(`SELECT is_admin FROM users WHERE email = '${OTHER}'`)[0]?.is_admin, 0);
	check('the holiday reminder is for admins only', !(await (await fetch(`${BASE}/`)).text()).includes('holidays-due'), 'shown to a non-admin');
	eq('second user cannot reach an admin action', (await post('/admin/quotas/bulk', { year: '2027', leaveTypeId: '1', days: '1' })).status, 403);
	eq('second user cannot import holidays', (await post('/admin/holidays/import', { list: '2030-01-01 Sneaky' })).status, 403);
	eq('or preview an import', (await post('/admin/holidays/preview', { list: '2030-01-01 Sneaky' })).status, 403);
	eq('or download the HR export', (await fetch(`${BASE}/admin/export.csv`)).status, 403);
	eq('and nothing was imported', d1Rows("SELECT COUNT(*) AS n FROM holidays WHERE date LIKE '2030-%'")[0]?.n, 0);
	eq('second user cannot read balances', (await fetch(`${BASE}/api/v1/balances`)).status, 403);
	check(
		'and is told who may',
		/admin or an allowlisted service token/.test((await (await fetch(`${BASE}/api/v1/balances`)).json()).error?.message ?? ''),
		'unhelpful refusal',
	);
	eq('second user may still read holidays', (await fetch(`${BASE}/api/v1/holidays`)).status, 200);
	eq('second user cannot forget the LINE group', (await post('/admin/notify/forget-group', {})).status, 403);
	eq('second user cannot add a leave type', (await post('/admin/type', { code: 'sneaky', label_th: 'x', label_en: 'x', color: '#000000', default_days: '1' })).status, 403);
	eq('second user cannot retire one', (await post('/admin/type', { id: '1', label_th: 'x', label_en: 'x', color: '#000000', default_days: '1' })).status, 403);
	eq('second user cannot delete one', (await post('/admin/type/delete', { id: '5' })).status, 403);
	eq('and every type is untouched', d1Rows("SELECT COUNT(*) AS n FROM leave_types WHERE code = 'sneaky' OR active = 0 OR label_en = 'x'")[0]?.n, 0);

	// --- per-person page: schedule is shared, balances are not ---------------
	// The fixtures' own year, not today's: they are booked about four weeks out,
	// so from early December they are next January's, and this year's page is
	// rightly without them (docs/ISSUES.md #47).
	const otherViewsAdmin = await (await fetch(`${BASE}/u/${encodeURIComponent(ADMIN)}?y=${MON.slice(0, 4)}`)).text();
	check('a colleague can see someone\'s schedule', otherViewsAdmin.includes('my-row'), 'schedule missing');
	check('but a colleague\'s rows do not open their bookings', !otherViewsAdmin.includes('class="my-link" href='), 'rows link to someone else\'s booking');
	check('but not their balances', !otherViewsAdmin.includes('class="balances"'), 'balances leaked to a colleague');
	check('and never their note', !otherViewsAdmin.includes('smoke-private-note'), 'note leaked');

	const ownPage = await (await fetch(`${BASE}/u/${encodeURIComponent(OTHER)}`)).text();

	// What the shared calendar does not hold, a colleague's page does not either.
	{
		const seed = (id, email, status) =>
			d1(`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
				VALUES ('${id}', '${email}', 1, '2031-03-04', '2031-03-04', 'full', 'full', 1, NULL, 1, '${status}', '2026-01-01')`);
		d1(`INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES ('former@example.com', 'Former Colleague', 0, 0, '2026-01-01')`);
		seed('u-former', 'former@example.com', 'confirmed');
		seed('u-admin-cancelled', ADMIN, 'cancelled');
		seed('u-own-cancelled', OTHER, 'cancelled');
		const rows = async (email) => ((await (await fetch(`${BASE}/u/${encodeURIComponent(email)}?y=2031`)).text()).match(/my-row/g) ?? []).length;
		eq('person page: a colleague gets a 404 for someone who has left', (await fetch(`${BASE}/u/former%40example.com`)).status, 404);
		eq("person page: a colleague's cancelled leave is not shown", await rows(ADMIN), 0);
		check('person page: your own is', (await rows(OTHER)) > 0, 'own cancelled booking missing');
	}

	// --- leave an admin booked for them ---------------------------------------
	{
		check('book for: My leave says who booked it for them', /data-by-other[^>]*>Booked for you by /.test(await (await fetch(`${BASE}/me`)).text()), 'no marker on /me');
		const bookedFor = d1Rows(`SELECT id FROM leave_requests WHERE user_email = '${OTHER}' AND status = 'confirmed' AND id IN (SELECT leave_id FROM leave_audit WHERE actor_email = '${ADMIN}')`)[0]?.id;
		const theirs = await (await fetch(`${BASE}/leave/${bookedFor}/edit`)).text();
		check('book for: the owner\'s page says who booked it for them', /data-by-other[^>]*>[^<]*booked this for you/.test(theirs), theirs.slice(theirs.indexOf('booking-head'), theirs.indexOf('booking-head') + 900));
		check('book for: a non-admin\'s form has no For field', !(await (await fetch(`${BASE}/book`)).text()).includes('name="for"'), 'For field shown');
		// Anyone's key but their own: refused before it is even looked up.
		const adminKey = 'zzzz';
		res = await post('/api/v1/leave', { for: adminKey, leaveTypeId: '1', mode: 'one', startDate: clearFutureMonday(25), dayPart: 'full' });
		check('book for: only an admin may book for someone else', /only an admin/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
		const pv = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${clearFutureMonday(25)}&for=${adminKey}`)).json();
		check('book for: and a non-admin\'s preview stays their own', !pv.coverage?.with, JSON.stringify(pv.coverage));
	}
	check('a person sees their own balances', ownPage.includes('class="balances"'), 'own balances missing');

	eq('unknown person 404s', (await fetch(`${BASE}/u/nobody%40example.com`)).status, 404);

	// --- undo ---------------------------------------------------------------
	//
	// Booked here rather than reusing a booking from earlier: undo acts on the
	// *last* thing that happened to a row, so a test that inherited one would
	// depend on whatever the previous section did to it last.
	const undoStart = addDays(MON, 28);
	res = await post('/api/v1/leave', { leaveTypeId: '1', startDate: undoStart, note: 'smoke-undo-note' });
	eq('a booking to undo was made', flashOf(res)?.kind, 'ok');
	const undoId = (await feed(undoStart, undoStart)).entries[0]?.id;

	// A cancel offers an undo; the id it offers is the booking's own.
	res = await post(`/api/v1/leave/${undoId}/cancel`);
	eq('cancelling offers an undo', flashOf(res)?.undo, undoId);
	eq('and the booking is gone from the feed', (await feed(undoStart, undoStart)).entries.length, 0);

	res = await post(`/api/v1/leave/${undoId}/undo`);
	eq('undo restores the booking', flashOf(res)?.kind, 'ok');
	eq('and it is back in the feed', (await feed(undoStart, undoStart)).entries.length, 1);
	// Cancelling never deleted the row, so the note was never rebuilt from the
	// audit snapshot — which deliberately does not carry note text.
	eq('with its note intact', (await feed(undoStart, undoStart)).entries[0]?.note, 'smoke-undo-note');
	eq('and recorded as restored', d1Rows(`SELECT action FROM leave_audit WHERE leave_id = '${undoId}' ORDER BY id DESC LIMIT 1`)[0]?.action, 'restored');

	// Nothing left to undo: the last action is now the restore itself.
	res = await post(`/api/v1/leave/${undoId}/undo`);
	eq('a restore is not itself undoable', flashOf(res)?.kind, 'err');

	// An edit offers an undo, and undoing it puts the old dates back.
	res = await post(`/api/v1/leave/${undoId}/edit`, { leaveTypeId: '1', startDate: undoStart, endDate: addDays(undoStart, 1), note: 'smoke-undo-note' });
	eq('editing offers an undo', flashOf(res)?.undo, undoId);
	eq('and the edit took', (await feed(undoStart, addDays(undoStart, 1))).entries[0]?.end, addDays(undoStart, 1));

	res = await post(`/api/v1/leave/${undoId}/undo`);
	eq('undo reverts the edit', flashOf(res)?.kind, 'ok');
	eq('and the end date is back', (await feed(undoStart, addDays(undoStart, 1))).entries[0]?.end, undoStart);
	eq('the note survived the revert', (await feed(undoStart, undoStart)).entries[0]?.note, 'smoke-undo-note');

	// Cancelled before a holiday was entered, restored after it: charged for the
	// days it costs now.
	{
		const from = clearFutureMonday(33);
		await post('/api/v1/leave', { leaveTypeId: '2', startDate: from, endDate: addDays(from, 2) });
		const { id, days } = (await feed(from, from)).entries[0];
		await post(`/api/v1/leave/${id}/cancel`);
		d1(`INSERT INTO holidays (date, label) VALUES ('${addDays(from, 1)}', 'Smoke Late Holiday')`);
		res = await post(`/api/v1/leave/${id}/undo`);
		eq('undo: a restored booking is not charged for a holiday added since', [days, flashOf(res)?.kind, (await feed(from, from)).entries[0]?.days].join(), '3,ok,2');
		d1(`DELETE FROM holidays WHERE label = 'Smoke Late Holiday'`);
		await post(`/api/v1/leave/${id}/cancel`);
	}

	// Undo re-runs the booking rules. Cancel, book the freed day with something
	// else, then try to undo: the restore would now overlap and must be refused.
	await post(`/api/v1/leave/${undoId}/cancel`);
	const blockerRes = await post('/api/v1/leave', { leaveTypeId: '2', startDate: undoStart });
	eq('the freed day was taken by another booking', flashOf(blockerRes)?.kind, 'ok');
	res = await post(`/api/v1/leave/${undoId}/undo`);
	eq('undo is refused when the dates are no longer free', flashOf(res)?.kind, 'err');
	check('and says why', /already have leave/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('the booking stays cancelled', d1Rows(`SELECT status FROM leave_requests WHERE id = '${undoId}'`)[0]?.status, 'cancelled');

	// Tidy up so the sections after this one see the roster they expect.
	const blockerId = (await feed(undoStart, undoStart)).entries[0]?.id;
	await post(`/api/v1/leave/${blockerId}/cancel`);

	// --- a colleague cannot read a private note -----------------------------
	const colleagueView = await (await fetch(`${BASE}/?y=${MON.slice(0, 4)}&m=${Number(MON.slice(5, 7))}`)).text();
	check('a private note is absent from a colleague\'s calendar', !colleagueView.includes('smoke-private-note'), 'private note leaked');
	const colleagueFeed = (await feed(MON, FRI)).entries;
	const theirs = colleagueFeed.find((e) => e.id === bookingId);
	eq('and absent from their JSON feed', theirs?.note ?? null, null);
	check('though the booking itself is still visible', Boolean(theirs), 'booking hidden entirely');

	// --- the feed, narrowed to one person -----------------------------------
	//
	// Both identities have leave in this window, so a filter that silently
	// ignored its argument would still look right on one person's own range.
	const byAdmin = await (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}&user=${encodeURIComponent(ADMIN)}`)).json();
	eq('feed by user: echoes who was asked for', byAdmin.user, ADMIN);
	check('feed by user: returns their leave', byAdmin.entries.length > 0, 'no entries');
	check('feed by user: and nobody else\'s', byAdmin.entries.every((e) => e.name === 'Admin'), JSON.stringify(byAdmin.entries.map((e) => e.name)));
	check('feed by user: still no email in the response', !JSON.stringify(byAdmin.entries).includes(ADMIN), 'email leaked');
	// The same window, asked about the other identity: the filter has to
	// discriminate, not just echo whatever the range happens to hold.
	const byOther = await (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}&user=${encodeURIComponent(OTHER)}`)).json();
	eq('feed by user: another person in the same range is separate', byOther.entries.length, 0);
	const unnarrowed = (await feed(MON, FRI)).entries;
	eq('feed by user: and the unfiltered feed still answers', unnarrowed.length, byAdmin.entries.length);
	const upper = await (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}&user=${encodeURIComponent(ADMIN.toUpperCase())}`)).json();
	eq('feed by user: an address is matched case-insensitively', upper.entries.length, byAdmin.entries.length);
	eq('feed by user: and echoed back lowercased', upper.user, ADMIN);
	const nobody = await (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}&user=nobody@example.com`)).json();
	eq('feed by user: an address nobody has is an empty list, not an error', nobody.entries.length, 0);
	const notAnEmail = await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}&user=not-an-email`);
	eq('feed by user: rubbish is refused', notAnEmail.status, 400);
	// One failure shape across the whole API: { error: { message, key? } }.
	eq('feed by user: and refused in the shared error shape', (await notAnEmail.json()).error?.message, 'user is not an email address');
	const unfiltered = await (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}`)).json();
	check('feed by user: an unfiltered request says nothing about a user', !('user' in unfiltered), JSON.stringify(Object.keys(unfiltered)));

	// --- coverage warning, seen from the other side -------------------------
	//
	// The admin is booked off MON..MON+2, so a colleague previewing the same
	// days must be told — by name, since the calendar shows those anyway.
	const withCoverage = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${MON}&end=${MON}`)).json();
	check('coverage reports the colleague already away', withCoverage.coverage?.out === 2, JSON.stringify(withCoverage.coverage));
	check('and names them', (withCoverage.coverage?.names ?? []).includes('Admin'), JSON.stringify(withCoverage.coverage));
	check('two of two people out is flagged as busy', withCoverage.coverage?.busy === true, JSON.stringify(withCoverage.coverage));

	// --- push subscriptions belong to someone -------------------------------
	const adminEndpoint = 'https://updates.push.services.mozilla.com/wpush/v2/smoke-admin-laptop';
	await postJson('/api/v1/push/unsubscribe', { endpoint: adminEndpoint });
	eq(
		"cannot unsubscribe another user's browser",
		d1Rows(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = '${adminEndpoint}'`)[0]?.n,
		1,
	);
	eq(
		'and it still belongs to them',
		d1Rows(`SELECT user_email FROM push_subscriptions WHERE endpoint = '${adminEndpoint}'`)[0]?.user_email,
		ADMIN,
	);

	// Re-subscribing the same browser as a different person reassigns it. That
	// is deliberate — a shared machine where the previous person signed out must
	// not keep sending their colleague's digest to them.
	await postJson('/api/v1/push/subscribe', {
		endpoint: adminEndpoint,
		keys: {
			p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
			auth: 'BTBZMqHH6r4Tts7J_aSIgg',
		},
	});
	eq(
		'a browser re-subscribed by someone else changes hands',
		d1Rows(`SELECT user_email FROM push_subscriptions WHERE endpoint = '${adminEndpoint}'`)[0]?.user_email,
		OTHER,
	);
	eq('and is still one row', d1Rows('SELECT COUNT(*) AS n FROM push_subscriptions')[0]?.n, 1);

	res = await post(`/api/v1/leave/${bookingId}/cancel`);
	eq("cannot cancel another user's booking", flashOf(res)?.message, 'That is not your booking.');

	res = await post(`/api/v1/leave/${bookingId}/edit`, { leaveTypeId: '1', startDate: MON, endDate: FRI });
	eq("cannot edit another user's booking", flashOf(res)?.message, 'That is not your booking.');

	entries = (await feed(MON, FRI)).entries;
	eq("the other user's booking survived both attempts", entries.length, 1);
	eq('and still has its original owner', entries[0]?.name, 'Admin');

	// The shared calendar is shared: everyone sees who is out.
	check('second user can see the calendar', (await fetch(`${BASE}/`)).status === 200, 'expected 200');

	// --- cancellation is idempotent ----------------------------------------
	await stopServer();
	await startServer(ADMIN);

	{
		const former = await fetch(`${BASE}/u/former%40example.com?y=2031`);
		eq('person page: an admin still opens that of someone who has left', former.status, 200);
		check('person page: with their history', (await former.text()).includes('my-row'), 'no rows');
		check("person page: an admin sees anyone's cancelled leave", (await (await fetch(`${BASE}/u/${encodeURIComponent(OTHER)}?y=2031`)).text()).includes('my-row'), 'no rows');
		d1("DELETE FROM leave_requests WHERE id IN ('u-former', 'u-admin-cancelled', 'u-own-cancelled')");
		d1("DELETE FROM users WHERE email = 'former@example.com'");
	}

	res = await post(`/api/v1/leave/${bookingId}/cancel`);
	eq('owner can cancel', flashOf(res)?.kind, 'ok');
	res = await post(`/api/v1/leave/${bookingId}/cancel`);
	check('second cancel is a no-op, not a second write', /already cancelled/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	entries = (await feed(MON, FRI)).entries;
	eq('cancelled leave leaves the calendar', entries.length, 0);

	res = await post(`/api/v1/leave/${bookingId}/edit`, { leaveTypeId: '1', startDate: MON, endDate: FRI });
	check('a cancelled booking cannot be edited back', /cancelled/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);

	eq('unknown booking id is not an error page', (await fetch(`${BASE}/leave/does-not-exist/edit`, { redirect: 'manual' })).status, 303);
	eq('unknown page 404s', (await fetch(`${BASE}/no-such-page`)).status, 404);

	// --- deactivated users drop off the shared surfaces --------------------
	// Inserted directly because the point is the read path, and going through
	// the booking form would just re-test rules already covered above.
	const otherLeave = `smoke-inactive-${Date.now()}`;
	d1(
		`INSERT INTO leave_requests (id,user_email,leave_type_id,start_date,end_date,start_half,end_half,days_total,note,status,created_at)
		 VALUES ('${otherLeave}','${OTHER}',1,'${addDays(MON, 35)}','${addDays(MON, 35)}','full','full',1,NULL,'confirmed','x')`,
	);
	let far = (await feed(addDays(MON, 35), addDays(MON, 35))).entries;
	eq("an active colleague's leave is on the shared calendar", far.length, 1);

	d1(`UPDATE users SET active = 0 WHERE email = '${OTHER}'`);
	far = (await feed(addDays(MON, 35), addDays(MON, 35))).entries;
	eq('a deactivated user drops off the shared calendar', far.length, 0);

	// A form opened before that, saved now for an allowance.
	{
		const url = `/admin/people/${encodeURIComponent(OTHER)}`;
		check('person save: the form says how it was loaded', (await (await fetch(`${BASE}${url}`)).text()).includes('name="wasActive" value="0"'), 'no wasActive');
		const active = () => d1Rows(`SELECT active FROM users WHERE email = '${OTHER}'`)[0]?.active;
		res = await post(url, { year: '2027', active: '1', wasActive: '1', wasAdmin: '0', q_1: '11' });
		eq('person save: an old form does not let someone back in', [flashOf(res)?.kind, active()].join(), 'ok,0');
		eq('person save: though its allowance is saved', d1Rows(`SELECT days_allotted AS d FROM quotas WHERE user_email = '${OTHER}' AND year = 2027 AND leave_type_id = 1`)[0]?.d, 11);
		await post(url, { year: '2027', active: '1', wasActive: '0', wasAdmin: '0' });
		eq('person save: ticking the box does', active(), 1);
		await post(url, { year: '2027', wasActive: '1', wasAdmin: '0' });
		eq('person save: and unticking it takes it away', active(), 0);
	}

	const adminHtml = await (await fetch(`${BASE}/admin/people`)).text();
	check('but admin still lists them', adminHtml.includes(OTHER), 'deactivated user missing from /admin/people');
	const leftAt = adminHtml.indexOf(`person-email">${OTHER}<`);
	check('and marks them as having left', adminHtml.slice(adminHtml.lastIndexOf('<tr', leftAt), leftAt).includes('>Left</span>'), 'not marked as left');

	const stillThere = d1Rows(`SELECT status FROM leave_requests WHERE id = '${otherLeave}'`);
	eq('and their leave row is hidden, not deleted', stillThere[0]?.status, 'confirmed');

	d1(`UPDATE users SET active = 1 WHERE email = '${OTHER}'`);

	// --- week start ---------------------------------------------------------
	// Presentation only, but the route builds its query range from the same
	// grid, so a wrong setting would silently empty the first column.
	let cal = await (await fetch(`${BASE}/`)).text();
	check('calendar defaults to Monday first', cal.indexOf('>Mon<') < cal.indexOf('>Sun<'), 'column order not Monday-first');

	res = await settings({ weekStart: '0' });
	eq('week start can be set to Sunday', flashOf(res)?.kind, 'ok');
	cal = await (await fetch(`${BASE}/`)).text();
	check('calendar now renders Sunday first', cal.indexOf('>Sun<') < cal.indexOf('>Mon<'), 'column order did not rotate');

	res = await settings({ weekStart: '3' });
	eq('week start rejects a day that is not offered', flashOf(res)?.kind, 'err');
	res = await settings({ weekStart: '' });
	eq('week start rejects an empty value', flashOf(res)?.kind, 'err');

	res = await settings({ weekStart: '1' });
	eq('week start can be set back to Monday', flashOf(res)?.kind, 'ok');
	cal = await (await fetch(`${BASE}/`)).text();
	check('calendar back to Monday first', cal.indexOf('>Mon<') < cal.indexOf('>Sun<'), 'did not rotate back');

	// --- "out today / next 7 days" summary ----------------------------------
	//
	// Rows are inserted straight into D1 rather than booked over HTTP: this is
	// about what the summary renders, and a booking would be refused or not
	// depending on which day of the week the suite happens to run.
	const TODAY = (await (await fetch(`${BASE}/health`)).json()).bangkokToday;
	const MONTH_NAMES = [
		'January', 'February', 'March', 'April', 'May', 'June',
		'July', 'August', 'September', 'October', 'November', 'December',
	];
	const SOON = addDays(TODAY, 2);
	const insertLeave = (id, email, date) =>
		d1(
			`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
			 VALUES ('${id}', '${email}', 1, '${date}', '${date}', 'full', 'full', 1, NULL, 1, 'confirmed', '${date}')`,
		);

	// --- "+N more" opens the whole day ----------------------------------------
	//
	// Six people on one day overflows a week's five rows of bars. The button has
	// to name its panel, and the panel has to list everyone — the whole answer to
	// "who is out that day", not only the ones the week had no room for.
	const busyDay = addDays(TODAY, 45);
	for (const who of ['a', 'b', 'c', 'd', 'e', 'f']) {
		d1(
			`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
			 VALUES ('smoke-busy-${who}', 'busy-${who}@example.com', 1, '${busyDay}', '${busyDay}', 'full', 'full', 1, NULL, 1, 'confirmed', '${busyDay}')`,
		);
	}
	const busyHtml = await (await fetch(`${BASE}/?y=${busyDay.slice(0, 4)}&m=${Number(busyDay.slice(5, 7))}`)).text();
	check('+N more: is a button wired to its panel', busyHtml.includes(`popovertarget="more-${busyDay}"`), 'no popovertarget');
	check('+N more: counts the ones the cell hid', busyHtml.includes('+1 more'), 'wrong count');
	const panel = busyHtml.slice(busyHtml.indexOf(`id="more-${busyDay}"`), busyHtml.indexOf('</ul>', busyHtml.indexOf(`id="more-${busyDay}"`)));
	check('+N more: the panel is a native popover', /popover="auto"/.test(busyHtml.slice(busyHtml.indexOf(`id="more-${busyDay}"`) - 20, busyHtml.indexOf(`id="more-${busyDay}"`) + 80)), 'not a popover');
	eq('+N more: and lists every person that day', (panel.match(/class="day-more-item"/g) ?? []).length, 6);
	check('+N more: each row opens the detail popup like a chip', (panel.match(/data-entry="smoke-busy-/g) ?? []).length === 6, 'rows lack data-entry');
	check('+N more: rows are not chips, so drag-to-move leaves them alone', !/class="chip[ "]/.test(panel), 'a row is a .chip');
	const quietDay = addDays(TODAY, 46);
	check('+N more: absent where everyone fits', !busyHtml.includes(`popovertarget="more-${quietDay}"`), 'rendered on a quiet day');
	d1(`DELETE FROM leave_requests WHERE id LIKE 'smoke-busy-%'`);

	// --- bars, badges, and the Upcoming list one booking at a time ------------
	//
	// A three-day booking is one bar across three columns, not three chips, with
	// the person's badge on it. In the Upcoming list it is one row, not three.
	const barMon = clearFutureMonday(7);
	d1(`INSERT INTO users (email, display_name, is_admin, active, created_at) VALUES ('bar-person@example.com', 'Barbara Personwonglong', 0, 1, '2026-01-01')`);
	d1(
		`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
		 VALUES ('smoke-bar-1', 'bar-person@example.com', 1, '${barMon}', '${addDays(barMon, 2)}', 'full', 'full', 3, NULL, 1, 'confirmed', '${barMon}')`,
	);
	const barHtml = await (await fetch(`${BASE}/?y=${barMon.slice(0, 4)}&m=${Number(barMon.slice(5, 7))}`)).text();
	const bars = barHtml.match(/<a class="chip bar[^"]*"[^>]*data-entry="smoke-bar-1"[^>]*>/g) ?? [];
	eq('bars: a three-day booking is one bar', bars.length, 1);
	check('bars: across three days', /span 3/.test(bars[0] ?? ''), bars[0]);
	check('bars: in the week layer', barHtml.includes('class="week-bars"'), 'no bar layer');
	const barAt = barHtml.indexOf(bars[0] ?? '<none>');
	check('bars: carries the person\'s badge', /class="badge" style="--who: #[0-9a-f]{6}"/.test(barHtml.slice(barAt, barAt + 900)), 'no badge');
	// The short name on screen, then the whole range for a screen reader.
	check('bars: read aloud with the whole range, not one day', /<span class="visually-hidden">, [^<]*–[^<]*<\/span>/.test(barHtml.slice(barAt, barAt + 1200)), barHtml.slice(barAt, barAt + 1200));
	check('bars: each cell still has its phone dot', (barHtml.match(/<a class="chip [^"]*"[^>]*data-entry="smoke-bar-1"/g) ?? []).length >= 3, 'phone dots gone');
	{
		// Friday to the next Monday: two one-day pieces, nothing across the weekend.
		d1(
			`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
			 VALUES ('smoke-bar-2', 'bar-person@example.com', 1, '${addDays(barMon, 4)}', '${addDays(barMon, 7)}', 'full', 'full', 2, NULL, 1, 'confirmed', '${barMon}')`,
		);
		const wkHtml = await (await fetch(`${BASE}/?y=${barMon.slice(0, 4)}&m=${Number(barMon.slice(5, 7))}`)).text();
		const pieces = wkHtml.match(/<a class="chip bar[^"]*"[^>]*data-entry="smoke-bar-2"[^>]*>/g) ?? [];
		check('bars: no bar across a weekend nobody took', pieces.length > 0 && pieces.every((p) => /span 1\b/.test(p)), JSON.stringify(pieces.map((p) => /span \d/.exec(p)?.[0])));
		d1(`DELETE FROM leave_requests WHERE id = 'smoke-bar-2'`);
	}

	const homeHtml = await (await fetch(`${BASE}/`)).text();
	// The calendar's layout: Book leave in the header, the day panel in the
	// sidebar ahead of Upcoming, a + on every day of the month.
	check('calendar: Book leave sits in the month header', /class="month-head"[^]*?class="btn primary book-head"/.test(homeHtml), 'not in the header');
	check('calendar: the old actions row is gone', !homeHtml.includes('calendar-actions'), 'still rendered');
	{
		const side = homeHtml.indexOf('<aside class="cal-side"');
		const panel = homeHtml.indexOf('data-agenda');
		const upcomingAt = homeHtml.indexOf('class="cal-upcoming"');
		check('calendar: the day card is the panel, in the sidebar, ahead of Upcoming', side > 0 && side < panel && panel < upcomingAt, `${side} ${panel} ${upcomingAt}`);
		const inMonth = (homeHtml.match(/class="cell-day"/g) ?? []).length;
		check('calendar: a + to book every day of the month', (homeHtml.match(/class="cell-plus"/g) ?? []).length >= 28 && inMonth >= 28, String(inMonth));
	}
	const upcoming = homeHtml.slice(homeHtml.indexOf('class="cal-upcoming"'), homeHtml.indexOf('</section>', homeHtml.indexOf('class="cal-upcoming"')));
	eq('upcoming: a three-day booking is one row, not three', (upcoming.match(/data-entry="smoke-bar-1"/g) ?? []).length, 1);
	check('upcoming: and says how long', /3 days/.test(upcoming), 'no day count');
	check('upcoming: with the badge', upcoming.includes('class="badge"'), 'no badge');
	check('day card: a multi-day booking says how long it runs', /class="agenda-span"> · [^<]*–/.test(barHtml), 'no span on the day row');

	// --- past days fade; a booking still running does not ------------------
	const longAgo = addDays(TODAY, -40);
	d1(
		`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
		 VALUES ('smoke-past-1', 'bar-person@example.com', 1, '${longAgo}', '${longAgo}', 'full', 'full', 1, NULL, 1, 'confirmed', '${longAgo}'),
		        ('smoke-run-1', 'bar-person@example.com', 1, '${addDays(TODAY, -1)}', '${addDays(TODAY, 1)}', 'full', 'full', 3, NULL, 1, 'confirmed', '${TODAY}')`,
	);
	const pastHtml = await (await fetch(`${BASE}/?y=${longAgo.slice(0, 4)}&m=${Number(longAgo.slice(5, 7))}`)).text();
	const pastBar = (pastHtml.match(/<a class="chip bar[^"]*"[^>]*data-entry="smoke-past-1"/) ?? [''])[0];
	check('past: a finished booking\'s bar fades', /class="chip bar[^"]* past/.test(pastBar), pastBar);
	const nowHtml = await (await fetch(`${BASE}/`)).text();
	const todayCell = /<td class="([^"]*)"[^>]*aria-current="date"/.exec(nowHtml)?.[1] ?? '';
	check('past: today is not faded', todayCell.includes('today') && !/\bpast\b/.test(todayCell), todayCell);
	const runBars = nowHtml.match(/<a class="chip bar[^"]*"[^>]*data-entry="smoke-run-1"/g) ?? [];
	check('past: a booking running through today stays at full strength', runBars.some((b) => !/class="chip bar[^"]* past/.test(b)), JSON.stringify(runBars));
	const nextMonth = new Date(Date.UTC(Number(TODAY.slice(0, 4)), Number(TODAY.slice(5, 7)), 15));
	const futureHtml = await (await fetch(`${BASE}/?y=${nextMonth.getUTCFullYear()}&m=${nextMonth.getUTCMonth() + 1}`)).text();
	const futureCells = futureHtml.match(/<td class="cell[^"]*"/g) ?? [];
	const afterToday = futureCells.filter((c) => !/\bpast\b/.test(c)).length;
	check('past: next month\'s own days are not faded', afterToday >= 28, `${afterToday} of ${futureCells.length}`);
	d1(`DELETE FROM leave_requests WHERE id IN ('smoke-past-1', 'smoke-run-1')`);

	// --- the month heading carries a short form for phones ------------------
	const sepHtml = await (await fetch(`${BASE}/?y=2026&m=9`)).text();
	const heading = /<h1>([\s\S]*?)<\/h1>/.exec(sepHtml.slice(sepHtml.indexOf('class="month-head"')))?.[1] ?? '';
	check('month head: the full name for a wide screen', /<span class="m-long">September<\/span>/.test(heading), heading);
	check('month head: the short name for a phone', /<span class="m-short">Sep<\/span>/.test(heading), heading);

	// --- the mark: one drawing, from src/views/logo.ts, everywhere ----------
	check('logo: the header draws the mark, not an emoji', /<span class="brand-mark"[^>]*><svg[^>]*viewBox="0 0 96 96"/.test(sepHtml) && !sepHtml.includes('🌴'), 'header mark missing');
	check('logo: the tab icon is the same SVG, inline', /<link rel="icon" href="data:image\/svg\+xml,%3Csvg[^"]*" type="image\/svg\+xml"/.test(sepHtml), 'svg favicon missing');
	const png32 = await fetch(`${BASE}/icon-32.png`);
	check('logo: with a PNG for browsers that ignore SVG icons', png32.status === 200 && png32.headers.get('content-type') === 'image/png', `${png32.status} ${png32.headers.get('content-type')}`);

	// U5: the bar shows "First L.", the tooltip and popup the full name.
	const barTag = bars[0] ?? '';
	check('bars: show a short name', barHtml.slice(barAt, barAt + 900).includes('Barbara P.'), 'full name in the bar');
	check('bars: keep the full name in the tooltip', /title="Barbara Personwonglong/.test(barTag), barTag);
	check('bars: and for the popup', /data-name="Barbara Personwonglong"/.test(barTag), barTag);
	check('upcoming: keeps the full name', upcoming.includes('Barbara Personwonglong'), 'shortened in the list');

	// U2: one key per person ties their bar to their Upcoming row, and it is not
	// their address — the calendar keeps those out of its HTML.
	const barKey = /data-who="([^"]+)"/.exec(barTag)?.[1];
	const rowKey = /data-who="([^"]+)"[^>]*data-entry="smoke-bar-1"|data-entry="smoke-bar-1"[^>]*data-who="([^"]+)"/.exec(upcoming);
	check('follow: each bar names its person', Boolean(barKey), barTag);
	eq('follow: the same key on their Upcoming row', rowKey?.[1] ?? rowKey?.[2], barKey);
	check('follow: the key is not the address', !/data-who="[^"]*@/.test(barHtml) && !barHtml.includes('bar-person'), 'address in the page');
	d1(`DELETE FROM leave_requests WHERE id = 'smoke-bar-1'`);
	d1(`DELETE FROM users WHERE email = 'bar-person@example.com'`);

	// The phone's day card: the row the page opens on, today's in this month.
	const selectedRow = (html) => /<div class="agenda-row[^"]*\bselected\b[^"]*"[\s\S]*?<\/div><\/div>/.exec(html)?.[0] ?? '';

	// Nothing booked today: the card says so rather than vanishing — or, on a
	// public holiday, names the holiday instead (found on Chulalongkorn Day).
	const quietHtml = await (await fetch(`${BASE}/`)).text();
	check('day card: a quiet today says nobody is away', /Nobody is away\.|class="holiday-tag block"/.test(selectedRow(quietHtml)), selectedRow(quietHtml));

	insertLeave('smoke-today', ADMIN, TODAY);
	const outTodayHtml = await (await fetch(`${BASE}/`)).text();
	check('day card: names who is out today', selectedRow(outTodayHtml).includes('Admin'), selectedRow(outTodayHtml));
	check('and no longer says nobody', !selectedRow(outTodayHtml).includes('Nobody is away.'), 'empty line still rendered');

	// Someone else, a couple of days on: the Upcoming list carries them.
	insertLeave('smoke-soon', OTHER, SOON);
	const forwardHtml = await (await fetch(`${BASE}/`)).text();
	const forwardUpcoming = forwardHtml.slice(forwardHtml.indexOf('class="cal-upcoming"'));
	check('upcoming: names who is out later', forwardUpcoming.includes('Other'), 'forward name missing');

	d1("DELETE FROM leave_requests WHERE id IN ('smoke-today', 'smoke-soon')");

	// --- the month grid on a phone ------------------------------------------
	//
	// The grid is rendered at every width and CSS decides how it reads, so what
	// is checked here is the markup a phone depends on: a day with something on
	// it gets a whole-cell link into the list below, and a day without one
	// keeps the booking link.
	insertLeave('smoke-grid', ADMIN, TODAY);
	const gridHtml = await (await fetch(`${BASE}/`)).text();
	check('a busy day links into the day list', gridHtml.includes(`href="#d-${TODAY}"`), 'day link missing');
	check('and the list carries the matching anchor', gridHtml.includes(`id="d-${TODAY}"`), 'anchor missing');
	// A day with nothing on it is never linked into the list, where its row is
	// hidden without the script; a tap without the script books it instead.
	const emptyDay = addDays(TODAY, 300);
	check(
		'an empty day has no day link',
		!gridHtml.includes(`href="#d-${emptyDay}"`),
		'empty day linked into the list',
	);
	check('and still offers booking', gridHtml.includes(`/book?date=${TODAY}`), 'booking link missing');

	// One day at a time: the list carries a row for every day of the month,
	// opens on today, and says how long each absence runs.
	const monthDays = new Date(Date.UTC(Number(TODAY.slice(0, 4)), Number(TODAY.slice(5, 7)), 0)).getUTCDate();
	eq('day card: a row for every day of the month', (gridHtml.match(/class="agenda-row[^"]*" id="d-/g) ?? []).length, monthDays);
	check('day card: opens on today', new RegExp(`class="agenda-row[^"]*\\bselected\\b[^"]*" id="d-${TODAY}"`).test(gridHtml), 'today not selected');
	check('day card: and the grid marks the same day', /<td class="cell[^"]*\bselected\b[^"]*" aria-current="date"/.test(gridHtml), 'cell not marked');
	const emptyRow = [...gridHtml.matchAll(/class="agenda-row([^"]*)" id="d-([\d-]+)"/g)].find((m) => /\bempty\b/.test(m[1]));
	check('day card: a quiet day says nobody is away', Boolean(emptyRow) && gridHtml.includes('Nobody is away.'), 'no empty-day row');
	check(
		'day card: every in-month cell is a tap target',
		emptyRow ? gridHtml.includes(`href="/book?date=${emptyRow[2]}" data-day="${emptyRow[2]}"`) : false,
		'quiet day has no cell link',
	);
	check('the who-is-out card is gone, the Upcoming list carries it', !gridHtml.includes('who-summary') && gridHtml.includes('cal-upcoming'), 'old card still rendered');

	// --- the reminder to enter next year's holidays (admin) -----------------
	//
	// Whether it shows depends on today's date, which the suite does not
	// control, so the expectation is worked out from the same counts the
	// route uses; the rule itself is pinned in test-holidays.mjs.
	{
		const thisYear = Number(TODAY.slice(0, 4));
		const month = Number(TODAY.slice(5, 7));
		const target = month >= 10 ? thisYear + 1 : month === 1 ? thisYear : null;
		const fixed = new Set(['01-01', '04-06', '04-13', '04-14', '04-15', '05-01', '05-04', '06-03', '07-28', '08-12', '10-13', '10-23', '12-05', '12-10', '12-31']);
		const announcedIn = (y) => d1Rows(`SELECT date FROM holidays WHERE date LIKE '${y}-%'`).some((r) => !fixed.has(r.date.slice(5)));
		const expected = target !== null && !announcedIn(target);
		eq('holiday reminder: on the calendar exactly when the rule says', gridHtml.includes('class="banner holidays-due"'), expected);
		eq('holiday reminder: and as a chip in the month header, for a laptop', gridHtml.includes('class="due-chip"'), expected);
		const adminHtml = await (await fetch(`${BASE}/admin`)).text();
		eq('holiday reminder: and on /admin, by the importer', adminHtml.includes('class="banner holidays-due"'), expected);
		if (target !== null) {
			// One announced holiday and it goes quiet. 30 February is inside the
			// year's range but no real date, so it cannot collide with a seeded
			// holiday or land on any grid.
			d1(`INSERT INTO holidays (date, label) VALUES ('${target}-02-30', 'Smoke announced')`);
			check('holiday reminder: quiet once an announced holiday is in', !(await (await fetch(`${BASE}/`)).text()).includes('holidays-due'), 'still shown');
			d1(`DELETE FROM holidays WHERE date = '${target}-02-30'`);
		}
	}
	d1("DELETE FROM leave_requests WHERE id = 'smoke-grid'");

	// --- display name -------------------------------------------------------
	res = await settings({ displayName: 'Renamed Admin' });
	eq('display name can be changed', flashOf(res)?.kind, 'ok');
	check(
		'and the new name reaches the shared calendar',
		(await (await fetch(`${BASE}/`)).text()).includes('Renamed Admin'),
		'new name missing',
	);
	res = await settings({ displayName: '   ' });
	eq('an empty display name is refused', flashOf(res)?.kind, 'err');
	eq(
		'and the old one survives',
		d1Rows(`SELECT display_name FROM users WHERE email = '${ADMIN}'`)[0]?.display_name,
		'Renamed Admin',
	);
	await settings({ displayName: 'Admin' });

	// --- removing a holiday --------------------------------------------------
	await post('/admin/holiday', { date: '2031-03-04', label: 'Smoke Day' });
	eq('holiday added', d1Rows("SELECT COUNT(*) AS n FROM holidays WHERE date = '2031-03-04'")[0]?.n, 1);
	res = await post('/admin/holiday/delete', { date: '2031-03-04' });
	eq('holiday removed', flashOf(res)?.kind, 'ok');
	eq('and it is gone', d1Rows("SELECT COUNT(*) AS n FROM holidays WHERE date = '2031-03-04'")[0]?.n, 0);

	// --- leave types: add, retire, delete (0011) -----------------------------
	//
	// Retiring is the whole point: a type with bookings cannot be deleted
	// without hiding them, so it has to be possible to stop offering it while
	// its history stays intact and editable.
	const typeFields = (o = {}) => ({ label_th: 'ลาทดสอบ', label_en: 'Smoke type', color: '#0891B2', default_days: '0', sort_order: '9', ...o });
	res = await post('/admin/type', typeFields({ code: 'smoketype' }));
	eq('a leave type can be added', flashOf(res)?.kind, 'ok');
	const smokeType = d1Rows("SELECT id, active, color FROM leave_types WHERE code = 'smoketype'")[0];
	eq('and it is offered', smokeType?.active, 1);
	eq('and its colour is stored lowercase', smokeType?.color, '#0891b2');
	res = await post('/admin/type', typeFields({ code: 'smoketype' }));
	check('a taken code is refused', /already used/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	res = await post('/admin/type', typeFields({ code: 'badcolour', color: 'red' }));
	eq('a bad colour is refused', flashOf(res)?.kind, 'err');
	eq('and nothing was added for it', d1Rows("SELECT COUNT(*) AS n FROM leave_types WHERE code = 'badcolour'")[0]?.n, 0);
	check('the new type is on the booking form', (await (await fetch(`${BASE}/book`)).text()).includes('Smoke type'), 'not offered');

	const TYPE_MON = clearFutureMonday(66);
	res = await post('/api/v1/leave', { leaveTypeId: String(smokeType.id), startDate: TYPE_MON, endDate: TYPE_MON });
	eq('the new type can be booked', flashOf(res)?.kind, 'ok');
	const typedId = d1Rows(`SELECT id FROM leave_requests WHERE leave_type_id = ${smokeType.id} AND status = 'confirmed'`)[0]?.id;

	// No `active` field: an unticked checkbox submits nothing, which is how the
	// form retires a type.
	res = await post('/admin/type', typeFields({ id: String(smokeType.id) }));
	eq('the type can be retired', flashOf(res)?.kind, 'ok');
	eq('and is stored as retired', d1Rows(`SELECT active FROM leave_types WHERE id = ${smokeType.id}`)[0]?.active, 0);
	check('a retired type leaves the booking form', !(await (await fetch(`${BASE}/book`)).text()).includes('Smoke type'), 'still offered');
	check('a retired type leaves the quota editor', !(await (await fetch(`${BASE}/admin/people/${encodeURIComponent(ADMIN)}`)).text()).includes(`q_${smokeType.id}`), 'still in the quota editor');
	res = await post('/api/v1/leave', { leaveTypeId: String(smokeType.id), startDate: addDays(TYPE_MON, 1), endDate: addDays(TYPE_MON, 1) });
	check('a retired type refuses a new booking', /no longer offered/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('and the refusal points at the type field', flashOf(res)?.field, 'leaveTypeId');

	eq('its existing booking still shows', (await feed(TYPE_MON, TYPE_MON)).entries.some((e) => e.id === typedId), true);
	check('its edit page still offers the retired type', (await (await fetch(`${BASE}/leave/${typedId}/edit`)).text()).includes('Smoke type'), 'retired type missing from its own edit page');
	res = await post(`/api/v1/leave/${typedId}/edit`, { leaveTypeId: String(smokeType.id), startDate: addDays(TYPE_MON, 1), endDate: addDays(TYPE_MON, 1) });
	eq('its existing booking can still be moved', flashOf(res)?.kind, 'ok');
	check('the month it sits in still explains its colour', (await (await fetch(`${BASE}/?y=${TYPE_MON.slice(0, 4)}&m=${Number(TYPE_MON.slice(5, 7))}`)).text()).includes('Smoke type'), 'legend dropped it');

	res = await post('/admin/type/delete', { id: String(smokeType.id) });
	check('a type with bookings cannot be deleted', /retire it instead/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('and it is still there', d1Rows(`SELECT COUNT(*) AS n FROM leave_types WHERE id = ${smokeType.id}`)[0]?.n, 1);
	res = await post(`/api/v1/leave/${typedId}/cancel`);
	res = await post('/admin/type/delete', { id: String(smokeType.id) });
	eq('a cancelled booking still counts as use', flashOf(res)?.kind, 'err');

	res = await post('/admin/type', typeFields({ code: 'smokeunused', active: '1' }));
	const unusedId = d1Rows("SELECT id FROM leave_types WHERE code = 'smokeunused'")[0]?.id;
	await fetch(`${BASE}/me`); // seeds this year's quota rows, including one for the new type
	eq('a new type is seeded a quota row', d1Rows(`SELECT COUNT(*) AS n FROM quotas WHERE leave_type_id = ${unusedId}`)[0]?.n > 0, true);
	res = await post('/admin/type/delete', { id: String(unusedId) });
	eq('an unused type can be deleted', flashOf(res)?.kind, 'ok');
	eq('and it is gone', d1Rows(`SELECT COUNT(*) AS n FROM leave_types WHERE id = ${unusedId}`)[0]?.n, 0);
	eq('with its quota rows', d1Rows(`SELECT COUNT(*) AS n FROM quotas WHERE leave_type_id = ${unusedId}`)[0]?.n, 0);

	// --- carry-over (0013): off, then on, then off again ----------------------
	//
	// A type with no allowance of its own, so the only days there are to book
	// are the ones carried in.
	{
		const now = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
		const year = Number(now.slice(0, 4));
		res = await post('/admin/type', typeFields({ code: 'smokecarry', label_en: 'Smoke carry', counts_quota: '1' }));
		const id = d1Rows("SELECT id FROM leave_types WHERE code = 'smokecarry'")[0]?.id;
		eq('carry-over: a new type starts with it off', d1Rows(`SELECT carry_max FROM leave_types WHERE id = ${id}`)[0]?.carry_max, 0);
		d1(`INSERT OR REPLACE INTO quotas (user_email, year, leave_type_id, days_allotted) VALUES ('${ADMIN}', ${year - 1}, ${id}, 5)`);
		// A working day of this year near today that is free, whatever today is.
		const taken = d1Rows(`SELECT start_date AS a, end_date AS b FROM leave_requests WHERE user_email = '${ADMIN}' AND status = 'confirmed' UNION ALL SELECT date, date FROM holidays`);
		const free = Array.from({ length: 41 }, (_, i) => addDays(now, i - 20)).find((d) => d.startsWith(`${year}-`) && ![0, 6].includes(new Date(d).getUTCDay()) && !taken.some((t) => t.a <= d && d <= t.b));
		const bookIt = () => post('/api/v1/leave', { leaveTypeId: String(id), startDate: free, endDate: free });
		const mine = async () => (await (await fetch(`${BASE}/api/v1/balances?year=${year}&user=${encodeURIComponent(ADMIN)}`)).json()).people[0].balances.find((b) => b.leaveType === 'smokecarry');

		eq('carry-over: off, last year\'s days are not there', [(await mine()).carried, (await mine()).remaining].join(), '0,0');
		eq('carry-over: off, nor to book', flashOf(await bookIt())?.kind, 'err');

		const rule = { id: String(id), label_en: 'Smoke carry', active: '1', counts_quota: '1', carry_max: '2', carry_until: '12', carry_from: String(year) };
		eq('carry-over: a bad month is refused', flashOf(await post('/admin/type', typeFields({ ...rule, carry_until: '13' })))?.kind, 'err');
		eq('carry-over: an admin turns it on', flashOf(await post('/admin/type', typeFields(rule)))?.kind, 'ok');
		eq('carry-over: on, up to the most allowed comes in', [(await mine()).allotted, (await mine()).carried, (await mine()).remaining].join(), '0,2,2');
		check('carry-over: My leave says so, and by when', /data-carried[^>]*>\s*2 carried over · use 2 by 31 Dec/.test(await (await fetch(`${BASE}/me`)).text()), 'not on the card');
		check('carry-over: so does the person\'s page for admins', (await (await fetch(`${BASE}/admin/people/${encodeURIComponent(ADMIN)}`)).text()).includes(`+ 2 carried over from ${year - 1}`), 'not under the field');
		check('carry-over: and the list of types', (await (await fetch(`${BASE}/admin/types`)).text()).includes('up to 2 carried over'), 'not in the row');
		const preview = await (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=${id}&start=${free}`)).json();
		eq('carry-over: the form counts them', `${preview.balance?.remaining},${preview.balance?.after}`, '2,1');
		eq('carry-over: and they can be booked', flashOf(await bookIt())?.kind, 'ok');
		eq('carry-over: which uses them', (await mine()).remaining, 1);

		eq('carry-over: turned off again', flashOf(await post('/admin/type', typeFields({ ...rule, carry_max: '0' })))?.kind, 'ok');
		eq('carry-over: they are gone', [(await mine()).carried, (await mine()).remaining].join(), '0,-1');
		d1(`DELETE FROM leave_audit WHERE leave_id IN (SELECT id FROM leave_requests WHERE leave_type_id = ${id})`);
		for (const table of ['leave_requests', 'quotas']) d1(`DELETE FROM ${table} WHERE leave_type_id = ${id}`);
		d1(`DELETE FROM leave_types WHERE id = ${id}`);
	}

	// The last offered type cannot be retired: the booking form would be empty.
	d1(`UPDATE leave_types SET active = 0 WHERE id <> 1`);
	res = await post('/admin/type', typeFields({ id: '1' }));
	check('the last offered type cannot be retired', /at least one/i.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
	eq('and it stays offered', d1Rows('SELECT active FROM leave_types WHERE id = 1')[0]?.active, 1);
	d1(`UPDATE leave_types SET active = 1 WHERE id <> ${smokeType.id}`);

	// --- housekeeping: old history is pruned by the cron ----------------------
	d1(`INSERT INTO notification_runs (date, kind, channel, sent_at, people, status) VALUES
		('2020-01-06', 'daily', 'push', '2020-01-06T09:00:00+07:00', 1, 'sent'),
		('${addDays(TODAY, -10)}', 'daily', 'push', '${addDays(TODAY, -10)}T09:00:00+07:00', 1, 'sent')`);
	d1(`INSERT INTO leave_audit (leave_id, actor_email, subject_email, action, at) VALUES
		('smoke-old-audit', '${ADMIN}', '${ADMIN}', 'created', '2020-01-06T09:00:00+07:00'),
		('smoke-new-audit', '${ADMIN}', '${ADMIN}', 'created', '${addDays(TODAY, -400)}T09:00:00+07:00')`);
	eq('the cron can be triggered', (await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status, 200);
	eq('a notification run past 90 days is pruned', d1Rows("SELECT COUNT(*) AS n FROM notification_runs WHERE date = '2020-01-06'")[0]?.n, 0);
	eq('a recent one is kept', d1Rows(`SELECT COUNT(*) AS n FROM notification_runs WHERE date = '${addDays(TODAY, -10)}'`)[0]?.n, 1);
	eq('an audit row past three years is pruned', d1Rows("SELECT COUNT(*) AS n FROM leave_audit WHERE leave_id = 'smoke-old-audit'")[0]?.n, 0);
	eq('a year-old audit row is kept', d1Rows("SELECT COUNT(*) AS n FROM leave_audit WHERE leave_id = 'smoke-new-audit'")[0]?.n, 1);

	// --- jumping to a month -------------------------------------------------
	//
	// A plain GET form, so what is checked is that the URL it produces lands on
	// the right month and that a crafted one cannot take the grid somewhere
	// absurd.
	const jumpHtml = await (await fetch(`${BASE}/`)).text();
	check('the month can be jumped to', jumpHtml.includes('month-jump-form'), 'jump form missing');

	const jan = await (await fetch(`${BASE}/?y=2027&m=1`)).text();
	check('jumping lands on the month asked for', jan.includes('<title>January 2027'), 'wrong month');
	check('and the picker shows where it landed', jan.includes('value="1" selected'), 'month not preselected');

	// Out of range falls back to the current month rather than rendering a
	// grid for the year 1200.
	const silly = await (await fetch(`${BASE}/?y=1200&m=99`)).text();
	check('a nonsense month falls back to today\'s', silly.includes(`<title>${MONTH_NAMES[Number(TODAY.slice(5, 7)) - 1]}`), 'not clamped');

	// --- the sidebar's upcoming list ----------------------------------------
	//
	// It answers "what is coming up", anchored to today, so it must survive
	// paging to another month — that is the whole reason it is fetched
	// separately from the grid.
	insertLeave('smoke-soon-2', OTHER, addDays(TODAY, 3));
	const sideHtml = await (await fetch(`${BASE}/`)).text();
	check('the sidebar lists what is coming up', sideHtml.includes('cal-upcoming'), 'sidebar missing');
	check('and names who', sideHtml.includes('upcoming-name'), 'upcoming entries missing');

	const otherMonth = await (await fetch(`${BASE}/?y=2030&m=6`)).text();
	check(
		'the upcoming list stays anchored to today when paging months',
		otherMonth.includes('upcoming-name'),
		'sidebar emptied by paging',
	);
	d1("DELETE FROM leave_requests WHERE id = 'smoke-soon-2'");

	// Browsing a month that cannot contain today: the card opens on that
	// month's first busy day, or its first day when nobody is away at all.
	const farMonth = await (await fetch(`${BASE}/?y=2030&m=6`)).text();
	check('day card: another month opens on its own first day', /class="agenda-row[^"]*\bselected\b[^"]*" id="d-2030-06-01"/.test(farMonth), 'wrong day selected');

	// -----------------------------------------------------------------------
	// Session 4 — a machine. An Access service token has no email and so no
	// employee record; it may read the two feeds and nothing else.
	// -----------------------------------------------------------------------
	// Something to read: session 3 cancelled the bookings it made. A shared note
	// too, so "never a note" is a real check and not an empty range passing.
	d1(
		`INSERT INTO leave_requests (id, user_email, leave_type_id, start_date, end_date, start_half, end_half, days_total, note, note_private, status, created_at)
		 VALUES ('smoke-bot-visible', '${ADMIN}', 1, '${MON}', '${MON}', 'full', 'full', 1, 'shared with the team', 0, 'confirmed', '${MON}')`,
	);

	await stopServer();
	await startServer(ADMIN, { serviceToken: 'rota-bot' });

	const feedAsBot = await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}`);
	eq('service token: may read the feed', feedAsBot.status, 200);
	const botEntries = (await feedAsBot.json()).entries;
	check('service token: and gets the bookings', botEntries.length > 0, 'no entries');
	check('service token: but never a note, shared or not', botEntries.every((e) => e.note === null), JSON.stringify(botEntries.map((e) => e.note)));
	eq('service token: may read the by-date feed', (await fetch(`${BASE}/api/v1/leave/by-date?from=${MON}&to=${FRI}`)).status, 200);
	eq('service token: may read holidays', (await fetch(`${BASE}/api/v1/holidays`)).status, 200);
	const botBalances = await fetch(`${BASE}/api/v1/balances`);
	eq('service token: may read balances, which an ordinary employee may not', botBalances.status, 200);
	check('service token: and they carry the roster', (await botBalances.json()).people.length > 0, 'empty');

	// Everything else is refused, including reads that cost somebody's quota.
	eq('service token: cannot preview a booking', (await fetch(`${BASE}/api/v1/leave/preview?leaveTypeId=1&start=${MON}`)).status, 403);
	eq('service token: cannot see the calendar page', (await fetch(`${BASE}/`)).status, 403);
	eq('service token: cannot see a person', (await fetch(`${BASE}/u/${encodeURIComponent(ADMIN)}`)).status, 403);
	eq('service token: cannot reach admin', (await fetch(`${BASE}/admin`)).status, 403);
	eq('service token: cannot book', (await post('/api/v1/leave', { leaveTypeId: '1', startDate: MON, endDate: MON })).status, 403);
	eq('service token: cannot cancel', (await post(`/api/v1/leave/${bookingId}/cancel`)).status, 403);
	eq('service token: cannot subscribe a browser', (await postJson('/api/v1/push/subscribe', { endpoint: 'https://example.com/x' })).status, 403);
	const refusal = await (await fetch(`${BASE}/admin`)).json();
	check('service token: the refusal names the token', /rota-bot/.test(refusal.error?.message ?? ''), JSON.stringify(refusal));
	eq('service token: and nothing was written', d1Rows("SELECT COUNT(*) AS n FROM users WHERE email = 'rota-bot'")[0]?.n, 0);
	eq('service token: no booking was created', d1Rows(`SELECT COUNT(*) AS n FROM leave_requests WHERE start_date = '${MON}' AND user_email = 'rota-bot'`)[0]?.n, 0);

	// -----------------------------------------------------------------------
	// Session 5 — push configured. The notifications bell lives in the header,
	// beside the theme toggle, on every page; the card it replaced on /me is
	// gone. Every earlier session runs without push keys, where it must be absent.
	// -----------------------------------------------------------------------
	const noKeysPage = await (await fetch(`${BASE}/health`)).json();
	check('bell: the earlier sessions ran without push keys', noKeysPage.db === true, 'health unreadable');
	const noKeysAdminHtml = await (await fetch(`${BASE}/admin/people`)).text();

	await stopServer();
	await startServer(ADMIN, { pushKeys: true });

	for (const path of ['/', '/me', '/admin']) {
		const html = await (await fetch(`${BASE}${path}`)).text();
		check(`bell: in the header on ${path}`, /data-push-bell/.test(html), 'no bell');
	}
	const calendarHtml = await (await fetch(`${BASE}/`)).text();
	// In the trailing group of the app bar, just ahead of the theme toggle. The
	// panel's own markup sits between the two in the HTML, invisible until opened.
	const endAt = calendarHtml.indexOf('class="topbar-end"');
	// Searched from the app bar on: the theme script in <head> names the same attribute.
	const bellAt = calendarHtml.indexOf('data-push-bell', endAt);
	const toggleAt = calendarHtml.indexOf('data-theme-toggle', endAt);
	check('bell: sits in the app bar, just before the theme toggle', endAt >= 0 && endAt < bellAt && bellAt < toggleAt, `${endAt} ${bellAt} ${toggleAt}`);
	check('bell: hidden until the script has run', /<button[^>]*data-push-bell[^>]*hidden/.test(calendarHtml), 'visible without JS');
	check('bell: opens a native popover panel', calendarHtml.includes('popovertarget="push-panel"') && /id="push-panel"[^>]*popover="auto"|popover="auto"[^>]*id="push-panel"/.test(calendarHtml), 'not a popover');
	check('bell: carries all three state icons', ['push-icon-off', 'push-icon-on', 'push-icon-blocked'].every((c) => calendarHtml.includes(c)), 'icon missing');
	check('bell: the panel has the controls', ['data-push-enable', 'data-push-disable', 'data-push-test', 'data-push-status'].every((a) => calendarHtml.includes(a)), 'controls missing');
	check('bell: the panel carries the public key', calendarHtml.includes('data-vapid-key="smoke-public-key"'), 'no key');
	const meHtml = await (await fetch(`${BASE}/me`)).text();
	eq('bell: exactly one panel on /me, so the old card is gone', (meHtml.match(/data-push-card/g) ?? []).length, 1);

	// The invitation: calendar only, hidden until the script decides this
	// browser should see it, with the iPhone wording handed over as data.
	check('nudge: on the calendar, hidden until the script has run', /<div class="banner nudge"[^>]*data-push-nudge[^>]*hidden/.test(calendarHtml), 'missing or visible without JS');
	check('nudge: carries both wordings', calendarHtml.includes('Get a notification at 09:00') && /data-ios-text="[^"]*Home Screen/.test(calendarHtml), 'wording missing');
	check('nudge: not on /me, where the bell is a click away anyway', !meHtml.includes('data-push-nudge'), 'nudge on /me');

	// --- who has notifications on, for an admin -------------------------------
	// One subscription is left from session 1, re-subscribed by OTHER.
	const pushAdminHtml = await (await fetch(`${BASE}/admin/people`)).text();
	const rowOf = (html, email) => {
		const end = html.indexOf(`<span class="muted mono person-email">${email}</span>`);
		return end < 0 ? '' : html.slice(html.lastIndexOf('<tr', end), end);
	};
	check('admin push: a person with a subscription shows as on, with a count', /push-state on[^]*Notifications on · 1 browser/.test(rowOf(pushAdminHtml, OTHER)), rowOf(pushAdminHtml, OTHER).slice(0, 300));
	check('admin push: a person without one shows as off', /push-state muted[^]*Notifications off/.test(rowOf(pushAdminHtml, ADMIN)), rowOf(pushAdminHtml, ADMIN).slice(0, 300));
	check('admin push: no endpoint reaches the page', !pushAdminHtml.includes('updates.push.services.mozilla.com'), 'endpoint in /admin/people');
	check('admin push: absent where push is not configured', !noKeysAdminHtml.includes('push-state'), 'push column without keys');

	// --- the audit trail, filtered and paged ------------------------------------
	const trailOf = (html) => {
		const at = html.indexOf('id="audit"');
		const section = html.slice(at, html.indexOf('</section>', at));
		return { section, items: section.split('<li class="leave-row">').slice(1) };
	};
	let audits = trailOf(await (await fetch(`${BASE}/admin/activity?audit_who=${encodeURIComponent(OTHER)}`)).text());
	check('audit filter: by person keeps only their rows', audits.items.length > 0 && audits.items.every((li) => li.includes(OTHER)), `${audits.items.length} rows`);
	check('audit filter: the person stays chosen', audits.section.includes(`<option value="${OTHER}" selected`), 'not selected');
	audits = trailOf(await (await fetch(`${BASE}/admin/activity?audit_action=cancelled`)).text());
	check('audit filter: by action keeps only that action', audits.items.length > 0 && audits.items.every((li) => li.includes('>Cancelled</span>')), `${audits.items.length} rows`);
	res = await fetch(`${BASE}/admin/activity?audit_action=drop%20table&audit_who=nobody&audit_page=-4`);
	audits = trailOf(await res.text());
	check('audit filter: nonsense is ignored, not refused', res.status === 200 && audits.items.length > 0, `${res.status}, ${audits.items.length} rows`);

	const PAGER = 'pager@example.com';
	sqlite.exec('BEGIN');
	for (let i = 0; i < 35; i++) {
		d1(`INSERT INTO leave_audit (leave_id, actor_email, subject_email, action, at) VALUES ('smoke-pager', '${PAGER}', '${PAGER}', 'edited', '2026-01-01T09:00:00+07:00')`);
	}
	sqlite.exec('COMMIT');
	audits = trailOf(await (await fetch(`${BASE}/admin/activity?audit_who=${encodeURIComponent(PAGER)}`)).text());
	eq('audit pages: thirty to a page', audits.items.length, 30);
	check('audit pages: an Older link to page 2, keeping the filter', audits.section.includes(`href="/admin/activity?audit_who=${encodeURIComponent(PAGER)}&amp;audit_page=2"`), audits.section.slice(-600));
	check('audit pages: no Newer link on page 1', !audits.section.includes('rel="prev"'), 'Newer on page 1');
	audits = trailOf(await (await fetch(`${BASE}/admin/activity?audit_who=${encodeURIComponent(PAGER)}&audit_page=2`)).text());
	eq('audit pages: the rest on page 2', audits.items.length, 5);
	check('audit pages: page 2 links back, and not on', audits.section.includes('rel="prev"') && !audits.section.includes('rel="next"'), 'links wrong');
	d1("DELETE FROM leave_audit WHERE leave_id = 'smoke-pager'");

	// --- the owner is told when someone else changes their booking -----------
	// OTHER has a subscription from session 1. Every route that can change
	// someone else's booking must try to tell them; the admin's own must not.
	{
		const notices = () =>
			serverLog
				.split('\n')
				.filter((l) => l.includes('"owner-notified"'))
				.map((l) => JSON.parse(l.slice(l.indexOf('{'))));
		const settle = async (n) => {
			for (let i = 0; i < 50 && notices().length < n; i++) await new Promise((r) => setTimeout(r, 100));
			return notices();
		};
		const N = clearFutureMonday(30);
		const otherName = d1Rows(`SELECT display_name FROM users WHERE email = '${OTHER}'`)[0]?.display_name;
		const bookHtml = await (await fetch(`${BASE}/book`)).text();
		const otherKey = new RegExp(`<option value="([0-9a-z]+)">${otherName}</option>`).exec(bookHtml)?.[1];
		const start = notices().length;

		await post('/api/v1/leave', { for: otherKey, leaveTypeId: '1', mode: 'one', startDate: N, dayPart: 'full' });
		const id = d1Rows(`SELECT id FROM leave_requests WHERE user_email = '${OTHER}' AND start_date = '${N}' AND status = 'confirmed'`)[0]?.id;
		await settle(start + 1);
		await post(`/api/v1/leave/${id}/edit`, { leaveTypeId: '1', mode: 'one', startDate: addDays(N, 1), dayPart: 'full' });
		await settle(start + 2);
		// A drag posts to the same route with somewhere to return to.
		await post(`/api/v1/leave/${id}/edit`, { leaveTypeId: '1', mode: 'one', startDate: addDays(N, 2), dayPart: 'full', returnTo: '/' });
		await settle(start + 3);
		await post(`/api/v1/leave/${id}/cancel`, {});
		await settle(start + 4);
		await post(`/api/v1/leave/${id}/undo`, {});
		const seen = (await settle(start + 5)).slice(start);
		eq('owner notice: book, edit, drag, remove and undo each tell the owner', seen.map((n) => n.action).join(), 'created,edited,edited,cancelled,restored');
		check('owner notice: about that booking, to their browsers', seen.every((n) => n.leave === id && n.browsers >= 1), JSON.stringify(seen));
		check('owner notice: and the log names no address', !serverLog.split('\n').some((l) => l.includes('"owner-notified"') && l.includes('@')), 'address in the log');

		const mine = clearFutureMonday(31);
		await post('/api/v1/leave', { leaveTypeId: '1', mode: 'one', startDate: mine, dayPart: 'full' });
		const ownId = d1Rows(`SELECT id FROM leave_requests WHERE user_email = '${ADMIN}' AND start_date = '${mine}' AND status = 'confirmed'`)[0]?.id;
		await post(`/api/v1/leave/${ownId}/cancel`, {});
		await new Promise((r) => setTimeout(r, 1000));
		eq('owner notice: nobody is told about their own change', notices().length, start + 5);
		d1(`DELETE FROM leave_audit WHERE leave_id IN ('${id}', '${ownId}')`);
		d1(`DELETE FROM leave_requests WHERE id IN ('${id}', '${ownId}')`);
	}

	// --- the year-end reminder, sent early by an admin ------------------------
	{
		const thisYear = TODAY.slice(0, 4);
		const yeHtml = await (await fetch(`${BASE}/admin/year-end`)).text();
		check('year end: an admin can send the reminder now', yeHtml.includes('action="/admin/year-end/remind"'), 'no button');
		const claim = () => d1Rows(`SELECT status FROM notification_runs WHERE kind = 'yearend' AND date = '${thisYear}-11-01'`)[0]?.status;
		// The placeholder keys cannot sign, so every browser refuses: people to
		// reach and nobody reached is a failure, not a quiet year.
		res = await post('/admin/year-end/remind', {});
		check('year end: nobody reached is reported as a failure', /could not be sent/.test(flashOf(res)?.message ?? ''), flashOf(res)?.message);
		eq('year end: claimed for the year, not the day — as failed', claim(), 'failed');
		const failedPage = await (await fetch(`${BASE}/admin/year-end`)).text();
		check('year end: the page offers to try again', failedPage.includes('name="retry"'), 'no retry');
		res = await post('/admin/year-end/remind', { retry: '1' });
		check('year end: a retry tries again', /could not be sent/.test(flashOf(res)?.message ?? '') && claim() === 'failed', `${flashOf(res)?.message} ${claim()}`);
		// One that went out is this year's reminder, retry or not.
		d1(`UPDATE notification_runs SET status = 'sent', people = 3 WHERE kind = 'yearend'`);
		res = await post('/admin/year-end/remind', { retry: '1' });
		check('year end: and a sent one is never sent again', /already gone out/.test(flashOf(res)?.message ?? '') && claim() === 'sent', `${flashOf(res)?.message} ${claim()}`);
		check('year end: the page says it went', (await (await fetch(`${BASE}/admin/year-end`)).text()).includes('data-reminder-sent'), 'no sent line');
		d1(`DELETE FROM notification_runs WHERE kind = 'yearend'`);
	}

	// --- an unhandled error ---------------------------------------------------
	// Taken away from under the running server, so real routes throw the way a
	// D1 outage or a missed migration would.
	d1('ALTER TABLE leave_requests RENAME TO leave_requests_gone');
	try {
		res = await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}`);
		eq('error: an API route answers 500', res.status, 500);
		check('error: in the one JSON error shape', typeof (await res.json()).error?.message === 'string', 'no error.message');
		eq('error: and keeps the security headers', res.headers.get('x-content-type-options'), 'nosniff');
		res = await fetch(`${BASE}/u/${encodeURIComponent(OTHER)}`);
		eq('error: a page answers 500', res.status, 500);
		check('error: as a page, not a bare string', (await res.text()).includes('Something went wrong'), 'no error page');
		await new Promise((r) => setTimeout(r, 500));
		const logged = serverLog.split('\n').filter((l) => l.includes('"unhandled-error"'));
		// The cron as well: one job failing must not take the next with it.
		const from = serverLog.length;
		await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
		await new Promise((r) => setTimeout(r, 500));
		const jobs = serverLog.slice(from).split('\n').filter((l) => l.includes('"job":')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
		eq('cron: the week-ahead post is still tried when the daily one fails', jobs.filter((j) => /digest$/.test(j.job)).map((j) => `${j.job} ${j.status}`).join(), 'daily-leave-digest error,week-ahead-digest error');
		check('error: logged as one JSON line per failure', logged.length >= 2, `${logged.length} lines`);
		check('error: naming the route pattern', logged.some((l) => l.includes('"route":"/api/v1/leave"')) && logged.some((l) => l.includes('"route":"/u/:email"')), logged.join('\n').slice(0, 600));
		check('error: the address in the path is never logged', logged.every((l) => !l.includes(OTHER) && !l.includes('other%40')), 'address in the error log');
	} finally {
		d1('ALTER TABLE leave_requests_gone RENAME TO leave_requests');
	}
	eq('error: and the app recovers once the table is back', (await fetch(`${BASE}/api/v1/leave?from=${MON}&to=${FRI}`)).status, 200);
}

let exitCode = 0;
try {
	await main();
} catch (err) {
	fail++;
	failures.push(`harness: ${err.message}`);
	console.log(`\nFAIL: harness error -> ${err.message}`);
	// "fetch failed" on its own says nothing about *why* the connection went:
	// a crashed worker, a killed child and a closed socket all read the same.
	// Whatever the server said last is the only evidence there is (ISSUES #44).
	console.log(
		`\nserver: pid ${server?.pid ?? '-'}, exitCode ${server?.exitCode ?? 'still running'}, signal ${server?.signalCode ?? '-'}, killed ${server?.killed ?? '-'}`,
	);
	console.log('last of the server log:');
	for (const line of serverLog.split('\n').slice(-25)) console.log(`  | ${line}`);
} finally {
	await stopServer();
	sqlite?.close();
	rmSync(STATE, { recursive: true, force: true });
}

// Every line of this file that calls check( or eq( — skipping comments and the
// two definitions themselves — must have run at least once.
const sites = readFileSync(SELF, 'utf8')
	.split('\n')
	.map((text, i) => ({ text, line: i + 1 }))
	.filter(({ text }) => /\b(check|eq)\(/.test(text))
	.filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text))
	.filter(({ text }) => !/^(function check\(|const eq = )/.test(text));
const missed = sites.filter(({ line }) => !ran.has(line));
if (sites.length === 0) {
	console.log('\nFAIL: found no assertion sites in this file — the site check itself is broken.');
	exitCode = 1;
} else if (missed.length > 0) {
	console.log(`\nFAIL: ${missed.length} of ${sites.length} assertion sites never ran — the suite exited early or a branch skipped them:`);
	for (const { line, text } of missed.slice(0, 20)) console.log(`  smoke.mjs:${line}  ${text.trim().slice(0, 100)}`);
	exitCode = 1;
}
if (fail > 0) {
	console.log(`\n${fail} failure(s):`);
	for (const f of failures) console.log(`  - ${f}`);
	exitCode = 1;
}
if (exitCode === 0) console.log(`\nAll ${pass} smoke assertions passed; all ${sites.length} assertion sites ran.`);
// Said out loud so a rising count is noticed rather than absorbed.
if (staleRetries > 0) console.log(`(${staleRetries} request(s) retried after the dev server closed an idle connection — ISSUES #44)`);
process.exit(exitCode);
