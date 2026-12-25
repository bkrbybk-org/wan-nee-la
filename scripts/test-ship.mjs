// What `npm run ship` refuses to deploy: a commit CI has not passed
// (scripts/ci-gate.mjs), and a config that opens a way round Access. Nothing
// here runs ship, or touches the network.

import { readFileSync } from 'node:fs';
import { checkProblems, installDrift, repoSlug, REQUIRED_CHECKS } from './ci-gate.mjs';
import { unsafeToDeploy } from './tools.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${ok ? '' : ` -> ${detail}`}`);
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

// --- the config -----------------------------------------------------------------
{
	const safe = { workers_dev: false, preview_urls: false, vars: { DEV_AUTH_BYPASS: '0' } };
	eq('config: closed on both counts passes', unsafeToDeploy(safe), []);
	eq('config: so does one without the bypass var', unsafeToDeploy({ ...safe, vars: {} }), []);
	for (const bad of [{ workers_dev: true }, { workers_dev: undefined }, { preview_urls: true }, { preview_urls: undefined }, { vars: { DEV_AUTH_BYPASS: '1' } }, { vars: { DEV_AUTH_BYPASS: 1 } }]) {
		eq(`config: refuses ${Object.entries(bad).map(([k, v]) => `${k} ${JSON.stringify(v)}`)}`, unsafeToDeploy({ ...safe, ...bad }).length, 1);
	}
	const template = readFileSync('wrangler.jsonc', 'utf8');
	check('config: the template has both off', /^\t"workers_dev": false,$/m.test(template) && /^\t"preview_urls": false,$/m.test(template));
}

console.log(failures === 0 ? '\nAll ship tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
