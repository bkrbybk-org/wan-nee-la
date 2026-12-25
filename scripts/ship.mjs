#!/usr/bin/env node
/**
 * Ship a commit CI has passed: check that it has, deploy, then check production.
 *
 * The order is the project's release rule. Each stage runs only if the one
 * before it passed, and the first failure stops everything with a non-zero
 * exit — a deploy never follows a red test, and a failed production check is
 * reported as exactly that rather than as a finished release. What comes before
 * and after (the branch, its pull request, the docs, moving main) is left to a
 * person on purpose: this script only proves the code works where it runs.
 *
 *   1. Tested  CI is green on this very commit (scripts/ci-gate.mjs). With
 *              --local-tests, run the same suites here instead: typecheck, lint,
 *              unit tests, colour contrast, route smoke tests, browser tests.
 *   2. Deploy  refuse a config that would open the app without Access; refuse
 *              if the live Worker's vars differ from the config file,
 *              since a deploy overwrites them (ISSUES #40); refuse if
 *              production D1 has migrations pending and --migrate was not
 *              given; with it, apply them first (scripts/migrate.mjs); then
 *              `npm run deploy`. Warn if the API Shield schema the spec now
 *              produces is not the one recorded as uploaded.
 *   3. Prod    the new version is the one serving, Access still fronts the
 *              hostname, production D1 answers a read, and API Shield still
 *              blocks every schema violation at the edge (`shield:probe`).
 *
 * The real config, `wrangler.local.jsonc`, is gitignored and lives only in the
 * main checkout. Run from a git worktree, this copies it in for the deploy and
 * removes it again afterwards, whatever happened.
 *
 * Usage:
 *   npm run ship
 *   npm run ship -- --migrate           apply production's pending migrations first
 *   npm run ship -- --local-tests       test here instead of asking CI, and allow
 *                                       uncommitted changes: for when GitHub is
 *                                       down, or a security fix that must be live
 *                                       before it is public
 *   npm run ship -- --local-only        run the suites here, and deploy nothing
 *   npm run ship -- --check-drift       compare live vars with the config, nothing else
 *   npm run ship -- --accept-var-changes
 *                                       deploy even though vars differ — for a
 *                                       change made in the config on purpose
 *
 * Migrations are tracked in production's `applied_migrations` table, so ship
 * knows which are pending — but it still applies them only when told to.
 * `--migrate` is the deliberate act: read a pending file first if it deletes
 * anything. Shipping code without its pending migration is refused, since the
 * code would meet a schema it does not expect.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LegacyError, applyPending, readState, wranglerTarget } from './migrate.mjs';
import { ciProblems } from './ci-gate.mjs';
import { fingerprint, recordedFingerprint, UPLOADED_RECORD } from './openapi-shield.mjs';
import { mainCheckout, NODE, npm, unsafeToDeploy, wrangler } from './tools.mjs';

const CONFIG = 'wrangler.local.jsonc';
const args = process.argv.slice(2);
const FLAGS = ['--local-only', '--local-tests', '--check-drift', '--accept-var-changes', '--migrate'];
const localOnly = args.includes('--local-only');
const localTests = localOnly || args.includes('--local-tests');
const checkDriftOnly = args.includes('--check-drift');
const acceptVarChanges = args.includes('--accept-var-changes');
const migrate = args.includes('--migrate');
for (const arg of args) {
	if (arg.endsWith('.sql')) fail(`migrations are tracked now: --migrate applies every pending one, so name no file (${arg})`);
	if (!FLAGS.includes(arg)) fail(`unknown argument: ${arg}`);
}

function fail(message) {
	console.error(`\n✗ ship: ${message}`);
	process.exit(1);
}

function stage(title) {
	console.log(`\n━━ ${title} ${'━'.repeat(Math.max(0, 60 - title.length))}`);
}

/** Run an npm script with its output streamed; stop the ship if it fails. */
function run(npmArgs, what) {
	console.log(`\n$ npm ${npmArgs.join(' ')}`);
	const res = npm(npmArgs, { stdio: 'inherit' });
	if (res.status !== 0) fail(`${what} failed`);
}

/** Run wrangler and return its stdout; stop the ship if it fails. */
function capture(wranglerArgs, what) {
	const res = wrangler(wranglerArgs);
	if (res.status !== 0) {
		process.stderr.write(res.stderr || res.stdout || '');
		fail(`${what} failed`);
	}
	return res.stdout;
}

/** JSON with comments and trailing commas, as wrangler writes it. Strings are respected. */
function parseJsonc(text) {
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
		} else if (ch === '/' && text[i + 1] === '*') {
			i = text.indexOf('*/', i + 2) + 1;
		} else {
			out += ch;
		}
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** Copy the real config in from the main checkout if this checkout lacks it. */
function borrowConfig() {
	if (existsSync(CONFIG)) return;
	const main = mainCheckout();
	if (!main) fail(`${CONFIG} is not here, and this is not a git checkout to find another from`);
	const source = join(main, CONFIG);
	if (!existsSync(source)) fail(`${CONFIG} is in neither this checkout nor the main one (${main})`);
	copyFileSync(source, CONFIG);
	console.log(`borrowed ${CONFIG} from the main checkout`);
	process.on('exit', () => rmSync(CONFIG, { force: true }));
	process.on('SIGINT', () => process.exit(130));
}

/** The version id taking all traffic right now. */
function servingVersion() {
	const deployments = JSON.parse(capture(['deployments', 'list', '--json', '--config', CONFIG], 'wrangler deployments list'));
	const latest = deployments.at(-1) ?? deployments[0];
	return latest?.versions?.find((v) => v.percentage === 100)?.version_id;
}

/**
 * Plain-text vars the deploy would change on the live Worker.
 *
 * `wrangler deploy` replaces every var with the config file's and only warns,
 * so a value set on the Worker some other way — the dashboard, `wrangler
 * versions` — is silently lost. That is how the push keypair came apart in
 * September (ISSUES #40). Secrets are not compared: a deploy keeps them.
 *
 * Names only in what this prints, never values: the log is pasted into chats
 * and issues, and a var is a var only by convention.
 */
function varDrift(config) {
	const version = servingVersion();
	if (!version) fail('could not tell which version is serving, so the vars cannot be compared');
	const view = JSON.parse(capture(['versions', 'view', version, '--json', '--config', CONFIG], 'wrangler versions view'));
	const live = new Map((view.resources?.bindings ?? []).filter((b) => b.type === 'plain_text').map((b) => [b.name, String(b.text ?? '')]));
	const want = new Map(Object.entries(config.vars ?? {}).map(([k, v]) => [k, String(v)]));
	const removed = [...live.keys()].filter((k) => !want.has(k));
	const changed = [...want.keys()].filter((k) => live.has(k) && live.get(k) !== want.get(k));
	const added = [...want.keys()].filter((k) => !live.has(k));
	return { version, removed, changed, added };
}

/** Report drift; true when the deploy may go ahead. */
function reportDrift({ version, removed, changed, added }) {
	console.log(`live version ${version}`);
	if (added.length) console.log(`  new in the config, added by this deploy: ${added.join(', ')}`);
	if (removed.length) console.log(`  set on the Worker but not in ${CONFIG} — this deploy would DELETE: ${removed.join(', ')}`);
	if (changed.length) console.log(`  different on the Worker — this deploy would OVERWRITE: ${changed.join(', ')}`);
	if (!removed.length && !changed.length) {
		console.log('✓ the config matches the live vars');
		return true;
	}
	return false;
}

if (checkDriftOnly) {
	stage('var drift');
	borrowConfig();
	const ok = reportDrift(varDrift(parseJsonc(readFileSync(CONFIG, 'utf8'))));
	process.exit(ok ? 0 : 1);
}

// ---------------------------------------------------------------------------
// 1. Tested
// ---------------------------------------------------------------------------

stage(localTests ? '1/3 local checks' : '1/3 CI');

// The test scripts import .ts directly, which needs the Node in .nvmrc. An
// older one fails several commands in with "bad option: --experimental-strip-
// types", which reads like a broken test rather than a shell on the wrong node.
const want = Number(readFileSync('.nvmrc', 'utf8').trim().split('.')[0]);
const have = Number(process.versions.node.split('.')[0]);
if (have < want) fail(`Node ${have} is too old: .nvmrc asks for ${want}. Try \`nvm use\`.`);

if (localTests) {
	run(['run', 'typecheck'], 'typecheck');
	run(['run', 'lint'], 'lint');
	run(['test'], 'unit tests');
	// Prints every palette on success; only the exit code and any complaint matter here.
	console.log('\n$ node scripts/palette.mjs > /dev/null');
	if (spawnSync(NODE, ['scripts/palette.mjs'], { stdio: ['ignore', 'ignore', 'inherit'] }).status !== 0) fail('colour contrast failed');
	run(['run', 'test:smoke'], 'smoke tests');
	run(['run', 'test:browser'], 'browser tests');
	console.log('\n✓ local checks passed');
} else {
	const problems = await ciProblems();
	if (problems.length) fail(`CI has not passed what is checked out here:\n  ${problems.join('\n  ')}\nTo test here instead: npm run ship -- --local-tests`);
	console.log('✓ CI is green on this commit, and the packages here are the ones it tested');
}
if (localOnly) process.exit(0);

// ---------------------------------------------------------------------------
// 2. Deploy
// ---------------------------------------------------------------------------

stage('2/3 deploy');

borrowConfig();

const config = parseJsonc(readFileSync(CONFIG, 'utf8'));
const host = config.routes?.[0]?.pattern?.replace(/\/.*$/, '');
const dbName = config.d1_databases?.[0]?.database_name;
if (!host || !dbName) fail(`${CONFIG} names no route or no D1 database`);

const unsafe = unsafeToDeploy(config);
if (unsafe.length) fail(`${CONFIG} is not safe to deploy:\n  ${unsafe.join('\n  ')}`);
console.log('✓ the config opens no way round Access');

// Before anything touches production, migrations included.
if (!reportDrift(varDrift(config))) {
	if (!acceptVarChanges) {
		fail(
			`the deploy would change vars on the live Worker. If the value on the Worker is the right one, put it in ${CONFIG}` +
				' (in the main checkout); if the config is right and the change is deliberate, re-run with -- --accept-var-changes',
		);
	}
	console.log('--accept-var-changes: deploying anyway');
}

// Production's migrations: pending ones block the deploy unless --migrate
// says to apply them, and are applied before the code that needs them.
const prodDb = wranglerTarget({ remote: true, config: CONFIG });
let dbState;
try {
	dbState = readState(prodDb);
} catch (err) {
	fail(err.message);
}
if (dbState.kind === 'legacy') fail(`${new LegacyError(prodDb.where).message} (node scripts/migrate.mjs --remote --baseline <file>)`);
if (dbState.pending.length === 0) {
	console.log(`✓ production D1 has every migration (${dbState.applied.length})`);
	if (migrate) console.log('--migrate: nothing to apply');
} else if (!migrate) {
	fail(`production D1 has pending migrations: ${dbState.pending.join(', ')}. Read them, then re-run with -- --migrate`);
} else {
	try {
		const applied = applyPending(prodDb);
		console.log(`✓ applied to production D1: ${applied.join(', ')}`);
	} catch (err) {
		fail(err.message);
	}
}

// The edge validates against whatever schema was last uploaded, and nothing
// fails when the spec moves on without it: operations it no longer matches
// just stop being checked, or real requests start getting 403s. Not a refusal
// — the upload usually follows the deploy that adds the route — but said where
// it cannot be missed.
const schemaPrint = fingerprint(readFileSync('public/openapi.yaml', 'utf8'));
const uploadedPrint = recordedFingerprint();
const schemaStale = schemaPrint !== uploadedPrint;
if (schemaStale) {
	console.log(`\n⚠ API Shield: the spec now validates differently (${schemaPrint}) from the schema recorded as uploaded (${uploadedPrint ?? 'none'}).`);
	console.log(`  After this deploy: npm run openapi:shield && npm run shield:upload — or upload by hand, then npm run openapi:shield -- --mark-uploaded. Commit ${UPLOADED_RECORD}.`);
	console.log('  To confirm what the edge really holds: npm run shield:check (with a token, or -- <the file downloaded from the dashboard>).');
} else {
	// The record agrees. Whether the edge does is shield:check's question; with
	// a token it can be asked here, without one it is a dashboard download away.
	console.log('✓ the API Shield schema recorded as uploaded matches the spec');
	if (process.env.CLOUDFLARE_API_TOKEN) {
		const check = spawnSync(NODE, ['scripts/shield-check.mjs'], { encoding: 'utf8' });
		if (check.status === 0) console.log('✓ API Shield holds that schema (shield:check)');
		else console.log(`⚠ API Shield does not hold the repo's schema:\n${check.stdout}`);
	}
}

const deployOut = npm(['run', 'deploy']);
process.stdout.write(deployOut.stdout ?? '');
process.stderr.write(deployOut.stderr ?? '');
if (deployOut.status !== 0) fail('deploy failed');
const version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(deployOut.stdout ?? '')?.[1];
if (!version) fail('deploy printed no version id, so there is nothing to check production against');
console.log(`\n✓ deployed version ${version}`);

// ---------------------------------------------------------------------------
// 3. Production
// ---------------------------------------------------------------------------

stage('3/3 production checks');
let problems = 0;
const ok = (msg) => console.log(`✓ ${msg}`);
const bad = (msg) => {
	problems++;
	console.log(`✗ ${msg}`);
};

// The version now taking 100% of traffic has to be the one just uploaded.
// Another session deploying in the same minute is the case this catches.
const serving = servingVersion();
if (serving === version) ok('the new version serves all traffic');
else bad(`the version serving traffic is ${serving ?? 'unknown'}, not ${version}`);

// /health is either behind Access (302 to the login page) or, once the uptime
// monitor's Bypass rule exists, open — in which case it must be the new version
// answering, with D1 up and the dev auth bypass off.
const probe = await fetch(`https://${host}/health`, { redirect: 'manual' }).catch(() => ({ status: 0, headers: new Headers() }));
if (probe.status === 302 && /cloudflareaccess\.com/.test(probe.headers.get('location') ?? '')) {
	ok('/health is behind Access (302 to the login page)');
} else if (probe.status === 200) {
	const h = await probe.json().catch(() => ({}));
	if (h.version === version && h.db === true && h.devAuthBypass === false) ok('/health is open (Bypass rule) and reports the new version, D1 up');
	else bad(`/health is open but reports ${JSON.stringify({ version: h.version, db: h.db, devAuthBypass: h.devAuthBypass }).replace(/[\r\n]/g, ' ').slice(0, 200)}`);
} else {
	bad(`/health answered ${probe.status} to an anonymous request`);
}
const root = await fetch(`https://${host}/`, { redirect: 'manual' }).catch(() => ({ status: 0 }));
// The pages that carry people's leave must never be open, Bypass rule or not.
if (root.status === 302) ok('the calendar is behind Access');
else bad(`/ answered ${root.status} to an anonymous request`);

// A read against production D1, through the same binding config the Worker uses.
const rows = JSON.parse(
	capture(
		['d1', 'execute', dbName, '--remote', '--json', '--config', CONFIG, '--command', 'SELECT COUNT(*) AS n FROM leave_types'],
		'production D1 read',
	),
);
const types = rows?.[0]?.results?.[0]?.n;
if (typeof types === 'number' && types > 0) ok(`production D1 answers (${types} leave types)`);
else bad('production D1 returned no leave types');

// The edge, which a deploy cannot change but a dashboard edit can — and on
// 2026-10-19 two edits in a row switched enforcement off without anything in
// the dashboard looking wrong. Anonymous and read-only; see the script.
console.log('\n$ npm run shield:probe');
const shield = spawnSync(NODE, ['scripts/shield-probe.mjs', '--host', host], { encoding: 'utf8' });
const verdict = (shield.stdout ?? '').trim().split('\n').filter((l) => /^[✓✗~-] /.test(l) || /^ {4}/.test(l));
if (shield.status === 0) ok('API Shield blocks every schema violation at the edge');
else {
	for (const line of verdict) console.log(`  ${line}`);
	bad('API Shield is not blocking every schema violation — run `npm run shield:probe` for the table');
}

if (problems > 0) fail(`${problems} production check(s) failed — version ${version} is live; roll back with \`npx wrangler rollback\` if it is at fault`);
if (schemaStale) console.log(`\n⚠ reminder: upload the API Shield schema (fingerprint ${schemaPrint}) — see above.`);
console.log(`\n✓ shipped ${version}. Next: update the docs on the branch and, once CI passes, move main to it.`);
