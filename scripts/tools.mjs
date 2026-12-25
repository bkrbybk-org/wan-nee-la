/**
 * How the scripts here start other programs, and find the main checkout.
 *
 * Everything is started by its own path, never by a bare name looked up in
 * PATH: this Node (`process.execPath`), and through it the wrangler in
 * node_modules and the npm that is running us. Partly so nothing earlier in
 * PATH can stand in for them, and partly because a shell whose default Node
 * had drifted to an older one did exactly that by accident.
 */

import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';

/** This very Node. */
export const NODE = process.execPath;

/** The installed wrangler's entry point, to be run with NODE. Found from here upwards, so a worktree may use the main checkout's. */
export const WRANGLER = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');

/** Every child gets our environment, minus wrangler's telemetry. */
export const childEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false' };

/** Run wrangler to completion and return spawnSync's result, output as text. */
export function wrangler(args, options = {}) {
	return spawnSync(NODE, [WRANGLER, ...args], { encoding: 'utf8', env: childEnv, ...options });
}

/** The arguments that make NODE run npm. `npm run` says where npm is; without that, it is beside this Node. */
export function npmCommand(args) {
	const beside = join(dirname(NODE), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
	return [process.env.npm_execpath ?? beside, ...args];
}

/** Run npm to completion. */
export function npm(args, options = {}) {
	return spawnSync(NODE, npmCommand(args), { encoding: 'utf8', env: childEnv, ...options });
}

/**
 * The main checkout's directory: this one, unless it is a git worktree, whose
 * `.git` is a file naming a directory inside the main checkout's.
 */
export function mainCheckout(dir = '.') {
	const git = join(dir, '.git');
	try {
		if (statSync(git).isDirectory()) return resolve(dir);
		const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(git, 'utf8'))?.[1];
		// <main>/.git/worktrees/<name>
		return gitdir ? resolve(dir, gitdir, '..', '..', '..') : null;
	} catch {
		return null; // not a git checkout at all
	}
}

/**
 * What in a wrangler config would put the app on the internet without Access in
 * front of it, as sentences; empty when it is safe to deploy. Both addresses
 * must be switched off in so many words, not left to wrangler's defaults.
 */
export function unsafeToDeploy(config) {
	const problems = [];
	for (const key of ['workers_dev', 'preview_urls']) {
		if (config[key] !== false) problems.push(`"${key}" must be false: Access does not cover a workers.dev address`);
	}
	if (String(config.vars?.DEV_AUTH_BYPASS ?? '0') !== '0') problems.push('DEV_AUTH_BYPASS must be "0": it skips sign-in');
	return problems;
}

/** The first of these programs found in PATH, as a full path. */
export function findProgram(names) {
	for (const name of names) {
		for (const dir of (process.env.PATH ?? '').split(delimiter)) {
			const path = join(dir, name);
			try {
				accessSync(path, constants.X_OK);
				return path;
			} catch {
				// not here
			}
		}
	}
	return null;
}
