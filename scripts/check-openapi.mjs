#!/usr/bin/env node
/**
 * Keeps public/openapi.yaml honest.
 *
 * The spec is hand-written, which is the only way it could carry the reasoning
 * it does — but a hand-written spec rots the moment someone adds a route and
 * forgets. This compares the JSON-answering routes in src/index.tsx and src/routes/ against
 * the paths the spec documents and fails when the two disagree.
 *
 * It checks that the two sets match, not that the schemas are right. Nothing
 * here can tell you a response gained a field; only that an endpoint exists
 * and is written down, or does not and is not.
 *
 * Run: node scripts/check-openapi.mjs
 */

import { readdirSync, readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';

// Every file that registers routes: the entry point, and one module per area.
const routeFiles = ['../src/index.tsx', ...readdirSync(new URL('../src/routes/', import.meta.url)).map((f) => `../src/routes/${f}`)];
const src = routeFiles.map((f) => readFileSync(new URL(f, import.meta.url), 'utf8')).join('\n');
const spec = readFileSync(new URL('../public/openapi.yaml', import.meta.url), 'utf8');

/**
 * Routes that answer in HTML or with a redirect, and are deliberately absent.
 *
 * The spec covers the JSON surface. Everything here is a browser flow: a page
 * render, or a form post that replies with a 303 and a flash cookie. Listing
 * them by name rather than by pattern means a new one has to be classified on
 * purpose — which is the point. A route that is neither documented nor named
 * here fails the check.
 */
const NOT_JSON = new Set([
	'GET /',
	'GET /book',
	'GET /docs',
	'GET /leave/:id/edit',
	'GET /me',
	'GET /u/:email',
	'GET /admin',
	'GET /admin/people',
	'GET /admin/people/:email',
	'POST /admin/people/:email',
	'GET /admin/types',
	'GET /admin/holidays',
	'GET /admin/notifications',
	'GET /admin/export',
	'GET /admin/activity',
	'GET /admin/year-end',
	// Form posts. These take application/x-www-form-urlencoded and answer 303.
	'POST /api/v1/leave',
	'POST /api/v1/leave/:id/edit',
	'POST /api/v1/leave/:id/cancel',
	'POST /api/v1/leave/:id/undo',
	'GET /me/settings',
	'POST /me/settings',
	'POST /admin/quotas/bulk',
	'POST /admin/notify/preview',
	'POST /admin/notify/send',
	'POST /admin/notify/forget-group',
	'POST /admin/year-end/remind',
	'GET /admin/export.csv',
	'POST /admin/holidays/preview',
	'POST /admin/holidays/import',
	'POST /admin/holiday',
	'POST /admin/holiday/delete',
	'POST /admin/type',
	'POST /admin/type/delete',
]);

// `app.get('/path'` / `app.post('/path'`, which is how every route is declared.
const routes = new Set();
for (const m of src.matchAll(/^app\.(get|post|put|delete)\('([^']+)'/gm)) {
	routes.add(`${m[1].toUpperCase()} ${m[2]}`);
}

/*
 * The spec's own paths. Deliberately a regex rather than a YAML parser: this
 * repository ships one runtime dependency and has no parser, and adding one to
 * read back a file we wrote ourselves is a poor trade. The shape being matched
 * is two-space-indented `/path:` under `paths:`, followed by the methods
 * indented under it — which is how the file is written and how it stays.
 */
const documented = new Set();
const pathsBlock = spec.slice(spec.indexOf('\npaths:'), spec.indexOf('\ncomponents:'));
let current = null;
for (const line of pathsBlock.split('\n')) {
	const path = /^ {2}(\/\S*):\s*$/.exec(line);
	if (path) {
		current = path[1];
		continue;
	}
	const method = /^ {4}(get|post|put|delete):\s*$/.exec(line);
	if (method && current) documented.add(`${method[1].toUpperCase()} ${current}`);
}

let bad = 0;

for (const route of routes) {
	if (documented.has(route) || NOT_JSON.has(route)) continue;
	console.error(`FAIL ${route} is in the routes but neither documented in openapi.yaml nor listed as non-JSON`);
	bad++;
}

for (const path of documented) {
	if (routes.has(path)) continue;
	console.error(`FAIL ${path} is documented in openapi.yaml but no such route exists`);
	bad++;
}

for (const route of NOT_JSON) {
	if (routes.has(route)) continue;
	console.error(`FAIL ${route} is listed as non-JSON but no such route exists — stale entry`);
	bad++;
}

// /docs reads the committed JSON copy, so it has to be this document exactly.
try {
	const { specJson } = await import('./spec-json.mjs');
	const committed = readFileSync(new URL('../public/openapi.json', import.meta.url), 'utf8');
	if (committed !== specJson(spec)) {
		console.error('FAIL public/openapi.json is out of date with public/openapi.yaml — run npm run build:spec');
		bad++;
	}
} catch (err) {
	console.error(`FAIL public/openapi.json cannot be checked: ${err.message}`);
	bad++;
}

// The API Shield copy is derived from this file, so a 3.1-only construct added
// here has to either convert cleanly or fail now — not at upload time, in a
// dashboard, where it last surfaced as "cannot unmarshal !!seq into string".
try {
	const { toShield } = await import('./openapi-shield.mjs');
	const shield = toShield(spec, 'api.example.com');
	const ops = Object.values(shield.paths).reduce((n, item) => n + Object.keys(item).length, 0);
	if (ops !== documented.size) {
		console.error(`FAIL the API Shield copy has ${ops} operations, the spec ${documented.size}`);
		bad++;
	}
} catch (err) {
	console.error(`FAIL the API Shield copy cannot be built: ${err.message}`);
	bad++;
}

// The fingerprint `ship` uses to say the uploaded schema is stale has to move
// when validation changes and stay put when only prose does — otherwise it
// either cries wolf on every doc edit or misses the change that matters. Not a
// check that the upload is current: that is `ship`'s warning, since a spec
// change lands here before anyone can upload it.
try {
	const { fingerprint } = await import('./openapi-shield.mjs');
	const doc = parse(spec);
	const base = fingerprint(spec);
	const prose = structuredClone(doc);
	prose.info.description = `${prose.info.description ?? ''} (edited)`;
	for (const item of Object.values(prose.paths)) for (const op of Object.values(item)) if (op && typeof op === 'object') op.description = 'reworded';
	const param = structuredClone(doc);
	const anyGet = Object.values(param.paths).find((item) => item.get)?.get;
	anyGet.parameters = [...(anyGet.parameters ?? []), { name: 'zz', in: 'query', schema: { type: 'string' } }];
	if (fingerprint(stringify(prose)) !== base) {
		console.error('FAIL the Shield fingerprint changes when only descriptions do');
		bad++;
	}
	if (fingerprint(stringify(param)) === base) {
		console.error('FAIL the Shield fingerprint does not notice a new query parameter');
		bad++;
	}
} catch (err) {
	console.error(`FAIL the Shield fingerprint cannot be checked: ${err.message}`);
	bad++;
}

if (bad === 0) {
	console.error(`ok   ${documented.size} documented, ${NOT_JSON.size} deliberately not, ${routes.size} routes in total`);
} else {
	console.error(`\n${bad} mismatch(es) between the routes and public/openapi.yaml`);
}

process.exitCode = bad === 0 ? 0 : 1;
