/**
 * D1, as far as src/repo/db.ts uses it, over Node's own SQLite: the real schema
 * and the real queries, without a Worker around them.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(`migrations/${f}`, 'utf8'));

/** An empty in-memory database with every migration applied. */
export function freshDatabase() {
	const sqlite = new DatabaseSync(':memory:');
	for (const sql of SCHEMA) sqlite.exec(sql);
	return sqlite;
}

export function d1(sqlite) {
	return {
		prepare(sql) {
			// Node's SQLite reads `?3` as a name and `?` as a position and will not
			// take both; D1 numbers them all. Name every one.
			let last = 0;
			const named = sql.replace(/\?(\d*)/g, (_, n) => {
				const i = n ? Number(n) : last + 1;
				last = Math.max(last, i);
				return `:p${i}`;
			});
			const statement = sqlite.prepare(named);
			const bound = (values) => {
				const params = Object.fromEntries(values.map((v, i) => [`p${i + 1}`, v]));
				const run = () => ({ meta: { changes: Number(statement.run(params).changes) } });
				return {
					all: async () => ({ results: statement.all(params) }),
					first: async () => statement.get(params) ?? null,
					run: async () => run(),
					runNow: run,
				};
			};
			return { bind: (...values) => bound(values), ...bound([]) };
		},
		/** One transaction, as on D1: nothing else runs between the statements. */
		async batch(statements) {
			sqlite.exec('BEGIN');
			try {
				const results = statements.map((s) => s.runNow());
				sqlite.exec('COMMIT');
				return results;
			} catch (err) {
				sqlite.exec('ROLLBACK');
				throw err;
			}
		},
	};
}
