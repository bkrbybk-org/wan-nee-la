/**
 * Loaded into every Node process of a coverage run, through NODE_OPTIONS: puts
 * counters in the measured files as they are imported, and saves what they
 * counted when the process ends. See coverage.mjs.
 */

import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { instrument, isMeasured, saveCounters } from './coverage-lib.mjs';

registerHooks({
	load(url, context, nextLoad) {
		const loaded = nextLoad(url, context);
		if (!url.startsWith('file:') || !loaded.source) return loaded;
		const file = fileURLToPath(url);
		if (!isMeasured(file)) return loaded;
		return { ...loaded, source: instrument(Buffer.from(loaded.source).toString('utf8'), file) };
	},
});

process.on('exit', () => saveCounters(globalThis.__coverage__));
