// What `npm run ship` refuses to deploy: a commit CI has not passed
// (scripts/ci-gate.mjs), and a config that opens a way round Access. Nothing
// here runs ship, or touches the network.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProblems, ciProblems, installDrift, repoSlug, REQUIRED_CHECKS } from './ci-gate.mjs';
import { unsafeToDeploy } from './tools.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
	console.log(ok ? `PASS: ${name}` : `FAIL: ${name} -> ${detail}`);
	if (!ok) failures++;
};
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

// --- the checks on the commit ---------------------------------------------------
const run = (name, over = {}) => ({ name, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, ...over });
const green = REQUIRED_CHECKS.map((n) => run(n));
const [first, ...rest] = REQUIRED_CHECKS;
const others = rest.map((n) => run(n));
eq('ci: every required check green passes', checkProblems(green), []);
eq('ci: another check failing does not matter', checkProblems([...green, run('SonarQube', { conclusion: 'failure' })]), []);
eq('ci: no runs is not a pass', checkProblems([]).length, REQUIRED_CHECKS.length);
for (const [name, runs, want] of [
	['one missing', others, 'has not run'],
	['one still running', [run(first, { status: 'in_progress', conclusion: null }), ...others], 'is still running'],
	['one failed', [run(first, { conclusion: 'failure' }), ...others], 'ended as failure'],
	['one cancelled', [run(first, { conclusion: 'cancelled' }), ...others], 'ended as cancelled'],
	['one skipped', [run(first, { conclusion: 'skipped' }), ...others], 'ended as skipped'],
	['green once and red once', [...green, run(first, { conclusion: 'failure' })], 'ended as failure'],
	['a pass posted by some other app', [run(first, { app: { slug: 'somebody' } }), ...others], 'has not run'],
]) eq(`ci: ${name} is refused, by name`, checkProblems(runs), [`"${first}" ${want}`]);

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
for (const name of REQUIRED_CHECKS) {
	check(`ci: "${name}" is a job in ci.yml`, workflow.includes(`\n    name: ${name}\n`), 'renamed? ship and the branch rule both go by the name');
}

// --- the repository, from its remote ----------------------------------------------
for (const remote of ['https://github.com/acme/app.git', 'https://github.com/acme/app', 'git@github.com:acme/app.git\n']) {
	eq(`repo: ${remote.trim()}`, repoSlug(remote), 'acme/app');
}
eq('repo: somewhere else is not one', repoSlug('https://gitlab.com/acme/app.git'), null);

// --- the installed packages ---------------------------------------------------------
{
	const lock = { packages: { '': { version: '1' }, 'node_modules/a': { version: '1.0.0' }, 'node_modules/b-linux': { version: '2.0.0', optional: true } } };
	const having = (packages) => installDrift(lock, { packages });
	eq('install: the lockfile, less another platform\'s binary, passes', having({ 'node_modules/a': { version: '1.0.0' } }), []);
	eq('install: another version is named', having({ 'node_modules/a': { version: '1.0.1' } }), ['node_modules/a is 1.0.1, not 1.0.0']);
	eq('install: so is a missing package', having({}), ['node_modules/a is not installed']);
}

// --- the whole question, with git and GitHub stood in for ----------------------------
{
	const dir = mkdtempSync(join(tmpdir(), 'wnl-ship-'));
	const lockfile = (version) => JSON.stringify({ packages: { 'node_modules/a': { version } } });
	mkdirSync(join(dir, 'node_modules'));
	writeFileSync(join(dir, 'package-lock.json'), lockfile('1.0.0'));
	const install = (version) => writeFileSync(join(dir, 'node_modules', '.package-lock.json'), lockfile(version));
	install('1.0.0');

	const SHA = 'abcdef0123456789';
	const done = (stdout = '') => ({ status: 0, stdout, stderr: '' });
	const failed = (stderr = '') => ({ status: 1, stdout: '', stderr });
	const passed = done(JSON.stringify({ check_runs: green }));
	/** A clean, pushed, up-to-date checkout with green checks; `over` answers a command differently. */
	const ask = (over = {}, response = () => Promise.reject(new Error('offline'))) => {
		const answers = {
			'git status': done(), 'git fetch': done(), 'git merge-base': done(), 'git remote': done('https://github.com/acme/app.git\n'),
			'git rev-parse': done(`${SHA}\n`), 'gh api': passed, ...over,
		};
		return ciProblems({ dir, ask: response, run: (program, args) => answers[`${program} ${args[0]}`] });
	};
	const web = (status, body) => () => Promise.resolve(new Response(body, { status }));
	const noGh = { 'gh api': failed('gh is not installed') };

	eq('gate: open when everything holds', await ask(), []);
	for (const [name, want, over, response] of [
		['no git checkout', /not a git checkout/, { 'git status': failed() }],
		['uncommitted changes', /uncommitted/, { 'git status': done(' M src/index.tsx\n') }],
		['no way to see main', /could not fetch/, { 'git fetch': failed() }],
		['a commit behind main', /rebase/, { 'git merge-base': failed() }],
		['another host', /not a GitHub/, { 'git remote': done('https://gitlab.com/acme/app.git') }],
		['a commit never pushed', /abcdef01: push it first/, { 'gh api': failed('gh: No commit found (HTTP 422)') }],
		['a red check', /ended as failure/, { 'gh api': done(JSON.stringify({ check_runs: [run(first, { conclusion: 'failure' }), ...others] })) }],
		['no gh, and too many unsigned requests', /gh auth login/, noGh, web(403, '{}')],
		['no gh, and a commit never pushed', /push it first/, noGh, web(422, '{}')],
		['no gh, and GitHub broken', /did not answer \(500\)/, noGh, web(500, '')],
		['no gh, and no network', /no connection/, noGh],
	]) {
		const got = await ask(over, response);
		check(`gate: closed for ${name}`, got.length === 1 && want.test(got[0]), JSON.stringify(got));
	}
	eq('gate: without gh, an unsigned answer will do', await ask(noGh, web(200, JSON.stringify({ check_runs: green }))), []);
	install('1.0.1');
	check('gate: closed when other packages are installed', /npm ci.*a is 1\.0\.1, not 1\.0\.0/.test((await ask())[0]), 'open');
	rmSync(join(dir, 'node_modules'), { recursive: true });
	check('gate: closed when none are', /node_modules is missing/.test((await ask())[0]), 'open');
	rmSync(dir, { recursive: true });
}

// --- the config -----------------------------------------------------------------
{
	const safe = { workers_dev: false, preview_urls: false, vars: { DEV_AUTH_BYPASS: '0' } };
	eq('config: closed on both counts passes', unsafeToDeploy(safe), []);
	eq('config: so does one without the bypass var', unsafeToDeploy({ ...safe, vars: {} }), []);
	for (const bad of [{ workers_dev: true }, { workers_dev: undefined }, { preview_urls: true }, { preview_urls: undefined }, { vars: { DEV_AUTH_BYPASS: '1' } }, { vars: { DEV_AUTH_BYPASS: 1 } }]) {
		const [[key, value]] = Object.entries(bad);
		eq(`config: refuses ${key} ${JSON.stringify(value)}`, unsafeToDeploy({ ...safe, ...bad }).length, 1);
	}
	const template = readFileSync('wrangler.jsonc', 'utf8');
	check('config: the template has both off', /^\t"workers_dev": false,$/m.test(template) && /^\t"preview_urls": false,$/m.test(template));
}

console.log(failures === 0 ? '\nAll ship tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
