#!/usr/bin/env node
/**
 * Runs the test suites with coverage counters in the code and writes
 * coverage/lcov.info, which SonarQube reads.
 *
 *     npm run coverage
 *
 * The suites are the ordinary ones, assertions and all, and a failure in any of
 * them fails this. What differs is only the code under them: a copy with
 * counters, built into coverage/ (gitignored). `public/app.js` and everything
 * `wrangler deploy` reads are left alone, so a coverage build cannot ship.
 *
 * CI runs this beside the ordinary run, not instead of it: the ordinary run
 * tests the code as it deploys.
 */

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { buildDir, COUNTERS_PATH, instrument, isMeasured, ROOT } from './coverage-lib.mjs';
import { NODE, npmCommand } from './tools.mjs';

const require = createRequire(import.meta.url);
const { createCoverageMap } = require('istanbul-lib-coverage');
const { createContext } = require('istanbul-lib-report');
const reports = require('istanbul-reports');

const DIR = join(ROOT, 'coverage');
const BUILD = buildDir(DIR);

/** esbuild plugin: counters into every measured file it bundles. */
const counters = {
	name: 'coverage-counters',
	setup({ onLoad }) {
		onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
			if (!isMeasured(path)) return undefined;
			return { contents: instrument(readFileSync(path, 'utf8'), path), loader: path.endsWith('x') ? 'tsx' : 'ts' };
		});
	},
};

async function buildInstrumented() {
	mkdirSync(BUILD, { recursive: true });
	// The Worker, wrapped so it can be asked for its counters. The wrapper
	// exists only in this build.
	const entry = `
		import worker from ${JSON.stringify(join(ROOT, 'src', 'index.tsx'))};
		export default {
			...worker,
			fetch(request, env, ctx) {
				if (new URL(request.url).pathname === ${JSON.stringify(COUNTERS_PATH)}) return Response.json(globalThis.__coverage__);
				return worker.fetch(request, env, ctx);
			},
		};`;
	await build({
		stdin: { contents: entry, resolveDir: ROOT, sourcefile: 'coverage-entry.js' },
		bundle: true,
		format: 'esm',
		target: 'es2022',
		jsx: 'automatic',
		jsxImportSource: 'hono/jsx',
		packages: 'external', // wrangler bundles this again, and resolves them itself
		outfile: join(BUILD, 'worker.js'),
		plugins: [counters],
	});
	// The browser bundle, among a copy of the other static files.
	cpSync(join(ROOT, 'public'), join(BUILD, 'public'), { recursive: true });
	await build({
		entryPoints: [join(ROOT, 'src', 'client', 'app.ts')],
		bundle: true,
		format: 'iife',
		target: 'es2020',
		outfile: join(BUILD, 'public', 'app.js'),
		allowOverwrite: true,
		plugins: [counters],
	});
}

/** Run one suite, holding its output back so that two at once stay readable. */
function runSuite({ name, args }, env) {
	return new Promise((resolve) => {
		const started = Date.now();
		let output = '';
		const child = spawn(NODE, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
		child.stdout.on('data', (b) => (output += b));
		child.stderr.on('data', (b) => (output += b));
		child.on('close', (code) => {
			const took = `${Math.round((Date.now() - started) / 1000)}s`;
			console.log(code === 0 ? `PASS: ${name} (${took})` : `${output}\nFAIL: ${name} (${took}), exit code ${code}`);
			resolve(code === 0);
		});
	});
}

/** Every suite; returns the names of those that failed. */
async function runSuites() {
	const env = {
		...process.env,
		WRANGLER_SEND_METRICS: 'false',
		COVERAGE_DIR: DIR,
		NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(ROOT, 'scripts', 'coverage-hook.mjs'))}`.trim(),
	};
	const contrast = { name: 'contrast', args: ['scripts/palette.mjs'] };
	const unit = { name: 'unit', args: npmCommand(['test']) };
	const smoke = { name: 'smoke', args: npmCommand(['run', 'test:smoke']) };
	const browser = { name: 'browser', args: npmCommand(['run', 'test:browser']) };
	const failed = [];
	// The browser suite has the machine to itself: it waits on real timers and
	// compares screenshots, and a busy machine can fail it for neither reason.
	for (const together of [[contrast, unit, smoke], [browser]]) {
		const passed = await Promise.all(together.map((suite) => runSuite(suite, env)));
		failed.push(...together.filter((_, i) => !passed[i]).map(({ name }) => name));
	}
	return failed;
}

function report() {
	const map = createCoverageMap();
	const raw = join(DIR, 'raw');
	for (const f of readdirSync(raw)) map.merge(JSON.parse(readFileSync(join(raw, f), 'utf8')));

	// A place the code runs that reported nothing means the counters were lost,
	// not that the code went untested, and a low number would not say which.
	const files = map.files().map((f) => relative(ROOT, f));
	for (const [what, prefix] of [['Worker', 'src/routes/'], ['browser', 'src/client/'], ['scripts', 'scripts/']]) {
		if (!files.some((f) => f.startsWith(prefix))) throw new Error(`no coverage came back from the ${what}: nothing under ${prefix}`);
	}
	const context = createContext({ dir: DIR, coverageMap: map });
	reports.create('lcovonly', { projectRoot: ROOT }).execute(context);
	reports.create('text').execute(context);
}

rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR);
// Out of git, whatever is written in here.
writeFileSync(join(DIR, '.gitignore'), '*\n');
await buildInstrumented();
const failed = await runSuites();
if (failed.length > 0) {
	console.error(`\ncoverage: failed suites: ${failed.join(', ')}. No report written.`);
	process.exit(1);
}
report();
console.log('\nWrote coverage/lcov.info');
