import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
	batchMigrationStatements,
	filterPendingMigrations,
	migrationHashesFromRows,
	type MigrationMeta,
	migrationNamedLockName,
	normalizeQueryRows,
	readMigrationFiles,
} from '~/migrator.ts';

const migration = (hash: string, overrides: Partial<MigrationMeta> = {}): MigrationMeta => ({
	sql: [],
	folderMillis: 1_700_000_000_000,
	hash,
	bps: true,
	...overrides,
});

describe('migration planning', () => {
	test('filters migrations by recorded content hash', () => {
		const migrations = [migration('a'), migration('b'), migration('c')];
		const pending = filterPendingMigrations(migrations, new Set(['b']));
		expect(pending.map((entry) => entry.hash)).toEqual(['a', 'c']);
	});

	test('treats an empty applied set as all pending', () => {
		const migrations = [migration('a'), migration('b')];
		expect(filterPendingMigrations(migrations, new Set()).map((entry) => entry.hash)).toEqual(['a', 'b']);
	});

	test('builds the applied hash set from driver rows', () => {
		const hashes = migrationHashesFromRows([
			{ hash: 'one' },
			{ hash: 'two' },
			{ hash: '' },
			{},
			null,
		] as { hash?: unknown }[]);
		expect([...hashes].sort()).toEqual(['one', 'two']);
	});
});

describe('batchMigrationStatements', () => {
	test('keeps statements ordered and adds missing semicolons', () => {
		const batches = batchMigrationStatements(['CREATE TABLE a (id int)', 'INSERT INTO a VALUES (1);']);
		expect(batches).toHaveLength(1);
		expect(batches[0]).toBe('CREATE TABLE a (id int);\nINSERT INTO a VALUES (1);');
	});

	test('splits by statement count', () => {
		const statements = Array.from({ length: 7 }, (_, index) => `INSERT INTO t VALUES (${index})`);
		const batches = batchMigrationStatements(statements, { maxStatements: 3, maxBytes: Number.MAX_SAFE_INTEGER });
		expect(batches).toHaveLength(3);
		expect(batches.map((batch) => (batch.match(/INSERT/g) ?? []).length)).toEqual([3, 3, 1]);
	});

	test('splits by encoded byte size', () => {
		const statements = ['x'.repeat(100), 'y'.repeat(100), 'z'.repeat(100)];
		const batches = batchMigrationStatements(statements, { maxStatements: 1000, maxBytes: 120 });
		expect(batches.length).toBeGreaterThan(1);
		for (const batch of batches) {
			expect(Buffer.byteLength(batch)).toBeLessThanOrEqual(120 + 100);
		}
	});

	test('skips whitespace-only chunks', () => {
		expect(batchMigrationStatements(['   ', '\n\t', 'SELECT 1'])).toEqual(['SELECT 1;']);
	});
});

describe('normalizeQueryRows', () => {
	test('reads node-postgres and pglite result objects', () => {
		expect(normalizeQueryRows<{ hash: string }>({ rows: [{ hash: 'a' }] })).toEqual([{ hash: 'a' }]);
	});

	test('reads postgres-js row arrays', () => {
		expect(normalizeQueryRows<{ hash: string }>([{ hash: 'a' }])).toEqual([{ hash: 'a' }]);
	});

	test('unwraps mysql2 [rows, fields] tuples', () => {
		const rows = [{ hash: 'a' }, { hash: 'b' }];
		const fields = [{ name: 'hash' }];
		expect(normalizeQueryRows<{ hash: string }>([rows, fields])).toBe(rows);
		expect(normalizeQueryRows<{ hash: string }>([[], [{ name: 'hash' }]])).toEqual([]);
	});

	test('returns an empty array for empty results', () => {
		expect(normalizeQueryRows(null)).toEqual([]);
		expect(normalizeQueryRows(undefined)).toEqual([]);
	});
});

describe('migrationNamedLockName', () => {
	test('is stable and scoped by table and schema', () => {
		expect(migrationNamedLockName('__drizzle_migrations')).toBe(migrationNamedLockName('__drizzle_migrations'));
		expect(migrationNamedLockName('__drizzle_migrations', 'drizzle')).not.toBe(
			migrationNamedLockName('__drizzle_migrations'),
		);
		expect(migrationNamedLockName('__drizzle_migrations').length).toBeLessThanOrEqual(64);
	});
});

describe('readMigrationFiles', () => {
	test('reads journal entries with tags and content hashes', () => {
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'drizzle-migrator-'));
		const tag = '0000_init';
		const sql =
			'CREATE TABLE "users" ("id" serial PRIMARY KEY);--> statement-breakpoint\nCREATE INDEX "users_idx" ON "users" ("id");';
		fs.mkdirSync(path.join(folder, 'meta'), { recursive: true });
		fs.writeFileSync(path.join(folder, `${tag}.sql`), sql);
		fs.writeFileSync(
			path.join(folder, 'meta', '_journal.json'),
			JSON.stringify({ version: '7', dialect: 'postgresql', entries: [{ idx: 0, when: 123, tag, breakpoints: true }] }),
		);

		const migrations = readMigrationFiles({ migrationsFolder: folder });
		expect(migrations).toHaveLength(1);
		expect(migrations[0]?.tag).toBe(tag);
		expect(migrations[0]?.idx).toBe(0);
		expect(migrations[0]?.folderMillis).toBe(123);
		expect(migrations[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(migrations[0]?.sql).toHaveLength(2);

		fs.rmSync(folder, { recursive: true, force: true });
	});
});
