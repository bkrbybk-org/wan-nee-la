/**
 * The parts of the coverage run that the test suites and the Node hook share.
 *
 * Counters are Istanbul's, written into a copy of the source as it is loaded or
 * bundled. V8's built-in coverage would need no rewriting, but the Workers
 * runtime does not offer it: `wrangler dev`'s inspector accepts
 * `Profiler.enable` and does nothing with it. One method for all three places
 * the code runs — Node, the Worker, Chrome — is also what lets the results be
 * added together line by line.
 *
 * Everything here does nothing unless COVERAGE_DIR is set, which only
 * scripts/coverage.mjs does.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, matchesGlob, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Where the counters are saved, or undefined on an ordinary test run. */
const DIR = process.env.COVERAGE_DIR;

/** Built by coverage.mjs: the Worker and the browser bundle, with counters in. */
export const buildDir = (dir = DIR) => join(dir, 'build');

/** The path the instrumented Worker answers its counters on. See coverage.mjs; src/ knows nothing of it. */
export const COUNTERS_PATH = '/__coverage__';

/** The files Sonar is told not to expect coverage for, so the two can never disagree. */
const excluded = /^sonar\.coverage\.exclusions=(.*)$/m
	.exec(readFileSync(join(ROOT, 'sonar-project.properties'), 'utf8'))[1]
	.split(',');

/** Is this file one whose coverage is reported? */
export function isMeasured(file) {
	const path = relative(ROOT, file).split(sep).join('/');
	return /^(src\/.+\.tsx?|scripts\/[^/]+\.mjs)$/.test(path) && !excluded.some((glob) => matchesGlob(path, glob));
}

let instrumenters;

/** The same source with counters in it. TypeScript stays TypeScript: whoever asked still strips it. */
export function instrument(source, file) {
	if (!instrumenters) {
		// Loaded on first use: the Node hook runs in every child process, and
		// most of them never load a measured file.
		const { createInstrumenter } = createRequire(import.meta.url)('istanbul-lib-instrument');
		const make = (parserPlugins) =>
			createInstrumenter({
				esModules: true,
				compact: false,
				parserPlugins,
				// The default finds the global object with `new Function`, which
				// the Workers runtime refuses.
				coverageGlobalScope: 'globalThis',
				coverageGlobalScopeFunc: false,
			});
		instrumenters = { '.ts': make(['typescript']), '.tsx': make(['typescript', 'jsx']), '.mjs': make([]) };
	}
	return instrumenters[extname(file)].instrumentSync(source, file);
}

/** Keep one set of counters; coverage.mjs adds them all up at the end. */
export function saveCounters(counters) {
	if (!DIR || !counters) return;
	const dir = join(DIR, 'raw');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${randomUUID()}.json`), typeof counters === 'string' ? counters : JSON.stringify(counters));
}

/** Extra `wrangler dev` arguments: on a coverage run, serve the instrumented build instead of src/. */
export const workerArgs = DIR ? [join(buildDir(), 'worker.js'), '--assets', join(buildDir(), 'public')] : [];

/** Fetch the Worker's counters. They live in its memory, so ask before stopping it. */
export async function saveWorkerCounters(base) {
	if (!DIR) return;
	const res = await fetch(`${base}${COUNTERS_PATH}`);
	if (!res.ok) throw new Error(`the Worker gave no coverage counters: ${res.status}`);
	saveCounters(await res.text());
}

/**
 * Save the counters of every page the browser suite visits, and return a
 * function that saves the page still open at the end. `browser` is
 * test-browser.mjs's client.
 *
 * A page's counters die with it, and a DevTools binding called while it is
 * being torn down is never delivered. So a page leaves its counters in
 * sessionStorage as it goes, and the next one hands them over on arrival,
 * before any of its own scripts run.
 */
export async function watchPageCounters(browser, sessionId) {
	if (!DIR) return async () => {};
	browser.on('Runtime.bindingCalled', ({ name, payload }) => {
		if (name === '__saveCoverage') saveCounters(payload);
	});
	const send = (method, params) => browser.send(method, params, sessionId);
	const source = `(() => {
		if (location.protocol !== 'http:') return;
		const left = sessionStorage.getItem('__coverage__');
		sessionStorage.removeItem('__coverage__');
		if (left) __saveCoverage(left);
		addEventListener('pagehide', () => {
			if (globalThis.__coverage__) sessionStorage.setItem('__coverage__', JSON.stringify(globalThis.__coverage__));
		});
	})()`;
	await send('Runtime.enable');
	await send('Page.enable');
	await send('Runtime.addBinding', { name: '__saveCoverage' });
	await send('Page.addScriptToEvaluateOnNewDocument', { source });
	return async () => {
		await send('Runtime.evaluate', { expression: '__saveCoverage(JSON.stringify(globalThis.__coverage__))' });
	};
}
