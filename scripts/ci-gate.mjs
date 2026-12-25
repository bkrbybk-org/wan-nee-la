/**
 * Has CI passed for exactly what is about to be deployed? `npm run ship` asks,
 * instead of running every suite here a second time.
 *
 * "Exactly" is four things: the commit CI tested is checked out, with nothing
 * changed since; it holds everything on main, so a deploy cannot take back
 * somebody else's release; every required check passed on it; and the packages
 * installed here, which the deploy bundles, are the ones in the lockfile CI
 * installed from.
 *
 * GitHub is asked through `gh` when it is there and signed in, as anyone: the
 * repository is public. Without it the question goes unsigned, which GitHub
 * allows 60 times an hour for a whole office's address, so it may be refused.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findProgram } from './tools.mjs';

/** The CI jobs that must be green, by the names GitHub shows. The same three protect `main`. */
export const REQUIRED_CHECKS = ['typecheck, tests, build', 'nothing sensitive committed', 'vulnerabilities, secrets, misconfiguration'];

/** `owner/name` from a GitHub remote address, or null. */
export function repoSlug(remote) {
	return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim())?.[1] ?? null;
}

/** Why these check runs do not amount to a pass, one sentence each; empty when they do. */
export function checkProblems(runs, required = REQUIRED_CHECKS) {
	return required.flatMap((name) => {
		// Only GitHub Actions' own: any app may post a check by any name.
		const mine = runs.filter((r) => r.name === name && r.app?.slug === 'github-actions');
		if (mine.length === 0) return [`"${name}" has not run`];
		if (mine.some((r) => r.status !== 'completed')) return [`"${name}" is still running`];
		const bad = mine.find((r) => r.conclusion !== 'success');
		return bad ? [`"${name}" ended as ${bad.conclusion}`] : [];
	});
}

/** Packages whose installed version is not the lockfile's. Both arguments are parsed lockfiles. */
export function installDrift(lock, installed) {
	return Object.entries(lock.packages ?? {}).flatMap(([path, want]) => {
		if (path === '') return [];
		const have = installed.packages?.[path];
		// Another platform's binary is rightly absent.
		if (!have) return want.optional || want.peer ? [] : [`${path} is not installed`];
		return have.version === want.version ? [] : [`${path} is ${have.version}, not ${want.version}`];
	});
}

/** Run a program found in PATH; a missing one answers as a failed one. */
function runProgram(name, args) {
	const program = findProgram([name]);
	if (!program) return { status: 127, stdout: '', stderr: `${name} is not installed` };
	return spawnSync(program, args, { encoding: 'utf8', timeout: 60_000 });
}

/** The check runs on a commit, or `{ problem }` saying why they could not be read. */
async function checkRuns(slug, sha, run, ask) {
	const path = `repos/${slug}/commits/${sha}/check-runs?per_page=100`;
	const unknown = { problem: `GitHub does not have ${sha.slice(0, 8)}: push it first` };

	const gh = run('gh', ['api', path]);
	if (gh.status === 0) return { runs: JSON.parse(gh.stdout).check_runs };
	if (/HTTP (404|422)/.test(gh.stderr)) return unknown;

	const res = await ask(`https://api.github.com/${path}`, {
		headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ship' },
		signal: AbortSignal.timeout(20_000),
	}).catch(() => null);
	if (res?.ok) return { runs: (await res.json()).check_runs };
	if (res?.status === 422 || res?.status === 404) return unknown;
	if (res?.status === 403 || res?.status === 429) return { problem: 'GitHub refused an unsigned request, most likely one too many this hour: sign in with `gh auth login`' };
	return { problem: `GitHub did not answer (${res?.status ?? 'no connection'})` };
}

/** Whether the installed packages are the lockfile's, as at most one sentence. */
function installProblems(dir) {
	const installed = join(dir, 'node_modules', '.package-lock.json');
	if (!existsSync(installed)) return ['node_modules is missing: run `npm ci`'];
	const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
	const drift = installDrift(read(join(dir, 'package-lock.json')), read(installed));
	if (drift.length === 0) return [];
	const more = drift.length > 3 ? `; and ${drift.length - 3} more` : '';
	return [`the installed packages are not the ones CI tested, run \`npm ci\`: ${drift.slice(0, 3).join('; ')}${more}`];
}

/**
 * Everything that stands between this checkout and a deploy; empty when nothing
 * does. The arguments are for the tests, which stand in for git and GitHub.
 */
export async function ciProblems({ run = runProgram, ask = fetch, dir = '.' } = {}) {
	const git = (...args) => run('git', args);

	const status = git('status', '--porcelain');
	if (status.status !== 0) return ['this is not a git checkout'];
	if (status.stdout.trim()) return ['there are uncommitted changes, which CI has not seen'];
	if (git('fetch', '--quiet', 'origin', 'main').status !== 0) return ['could not fetch origin/main'];
	if (git('merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD').status !== 0) return ['this commit lacks something that is on main: rebase, push, and let CI run again'];

	const slug = repoSlug(git('remote', 'get-url', 'origin').stdout);
	if (!slug) return ['origin is not a GitHub repository'];
	const { runs, problem } = await checkRuns(slug, git('rev-parse', 'HEAD').stdout.trim(), run, ask);
	return problem ? [problem] : [...checkProblems(runs), ...installProblems(dir)];
}
