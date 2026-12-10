import crypto from 'node:crypto';
import fs from 'node:fs';

export interface KitConfig {
	out: string;
	schema: string;
}

export interface MigrationConfig {
	migrationsFolder: string;
	migrationsTable?: string;
	migrationsSchema?: string;
}

export interface MigrationMeta {
	sql: string[];
	folderMillis: number;
	hash: string;
	bps: boolean;
	/** Journal tag (migration file base name), when read from a journal. */
	tag?: string;
	/** Journal entry index, when read from a journal. */
	idx?: number;
}

export function readMigrationFiles(config: MigrationConfig): MigrationMeta[] {
	const migrationFolderTo = config.migrationsFolder;

	const migrationQueries: MigrationMeta[] = [];

	const journalPath = `${migrationFolderTo}/meta/_journal.json`;
	if (!fs.existsSync(journalPath)) {
		throw new Error(`Can't find meta/_journal.json file`);
	}

	const journalAsString = fs.readFileSync(`${migrationFolderTo}/meta/_journal.json`).toString();

	const journal = JSON.parse(journalAsString) as {
		entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
	};

	for (const journalEntry of journal.entries) {
		const migrationPath = `${migrationFolderTo}/${journalEntry.tag}.sql`;

		try {
			const query = fs.readFileSync(`${migrationFolderTo}/${journalEntry.tag}.sql`).toString();

			const result = query.split('--> statement-breakpoint').map((it) => {
				return it;
			});

			migrationQueries.push({
				sql: result,
				bps: journalEntry.breakpoints,
				folderMillis: journalEntry.when,
				hash: crypto.createHash('sha256').update(query).digest('hex'),
				tag: journalEntry.tag,
				idx: journalEntry.idx,
			});
		} catch {
			throw new Error(`No file ${migrationPath} found in ${migrationFolderTo} folder`);
		}
	}

	return migrationQueries;
}

/**
 * Picks the migrations that still have to be executed.
 *
 * Applied migrations are identified by the sha256 hash of their SQL file
 * contents - the same value that is stored in the migrations journal table.
 * Content based tracking is safe to repeat: running `migrate()` twice against
 * the same database executes nothing on the second pass, so a migration that
 * changes e.g. a column default can never be re-applied and revert the value.
 * It also keeps correct behavior when journal timestamps are equal or out of
 * order, where the previous "latest created_at" comparison could skip or
 * re-run migrations.
 */
export function filterPendingMigrations(
	migrations: readonly MigrationMeta[],
	appliedHashes: ReadonlySet<string>,
): MigrationMeta[] {
	return migrations.filter((migration) => !appliedHashes.has(migration.hash));
}

/** Returns the non-empty SQL statements of a migration file, in file order. */
export function getMigrationStatements(migration: MigrationMeta): string[] {
	const statements: string[] = [];
	for (const statement of migration.sql) {
		if (statement.trim().length > 0) {
			statements.push(statement);
		}
	}
	return statements;
}

export interface StatementBatchingOptions {
	/** Maximum number of statements merged into one query. */
	maxStatements?: number;
	/** Maximum encoded size (bytes) of one merged query. */
	maxBytes?: number;
}

/**
 * Merges migration statements into bounded batches so a migration that
 * contains tens of thousands of statements (for example a row-by-row data
 * backfill) does not pay one driver round trip per statement.
 *
 * Every batch is still executed inside the caller's transaction, so the
 * atomicity and rollback guarantees are unchanged. Statements are separated
 * with semicolons and a trailing semicolon is added when missing, which is
 * safe for the simple-query protocol used by PostgreSQL and SQLite's
 * multi-statement `exec`.
 */
export function batchMigrationStatements(
	statements: readonly string[],
	options: StatementBatchingOptions = {},
): string[] {
	const maxStatements = options.maxStatements ?? 256;
	const maxBytes = options.maxBytes ?? 256 * 1024;
	const batches: string[] = [];
	let current: string[] = [];
	let currentBytes = 0;

	const flush = () => {
		if (current.length === 0) {
			return;
		}
		batches.push(current.join('\n'));
		current = [];
		currentBytes = 0;
	};

	for (const rawStatement of statements) {
		let statement = rawStatement.trim();
		if (statement.length === 0) {
			continue;
		}
		if (!statement.endsWith(';')) {
			statement = `${statement};`;
		}
		const statementBytes = Buffer.byteLength(statement);
		if (current.length > 0 && (current.length >= maxStatements || currentBytes + statementBytes > maxBytes)) {
			flush();
		}
		current.push(statement);
		currentBytes += statementBytes + 1;
		if (current.length >= maxStatements || currentBytes >= maxBytes) {
			flush();
		}
	}
	flush();
	return batches;
}

/** Builds the set of applied migration hashes from journal query rows. */
export function migrationHashesFromRows(rows: ReadonlyArray<{ hash?: unknown }>): Set<string> {
	const appliedHashes = new Set<string>();
	for (const row of rows) {
		if (row && typeof row.hash === 'string' && row.hash.length > 0) {
			appliedHashes.add(row.hash);
		}
	}
	return appliedHashes;
}

/**
 * Normalizes rows returned by a driver `execute` call.
 *
 * The same `SELECT` is executed through different drivers: node-postgres and
 * PGlite return a result object with `rows`, `postgres-js` returns a row
 * array, while `mysql2` returns a `[rows, fields]` tuple.
 */
export function normalizeQueryRows<T extends Record<string, unknown> = Record<string, unknown>>(
	result: unknown,
): T[] {
	if (result == null) {
		return [];
	}
	if (Array.isArray(result)) {
		// mysql2 resolves raw queries as `[rows, fields]`.
		if (result.length === 2 && Array.isArray(result[0]) && !Array.isArray(result[0][0])) {
			return result[0] as T[];
		}
		return result as T[];
	}
	const rows = (result as { rows?: unknown }).rows;
	if (Array.isArray(rows)) {
		return rows as T[];
	}
	return [];
}

/**
 * Stable name for the MySQL/MariaDB named lock that serializes migration
 * runners targeting the same migrations table. The name is hashed because
 * named lock identifiers have a bounded length and may contain characters
 * that are awkward to quote.
 */
export function migrationNamedLockName(migrationsTable: string, migrationsSchema?: string): string {
	const scope = migrationsSchema ? `${migrationsSchema}.${migrationsTable}` : migrationsTable;
	const digest = crypto.createHash('sha256').update(`drizzle-migrations-lock:${scope}`).digest('hex');
	return `drizzle_mig_${digest.slice(0, 32)}`;
}
