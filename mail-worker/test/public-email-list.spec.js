import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { dbInit } from '../src/init/init';
import publicService from '../src/service/public-service';

let db, ctx, plan;
const list = (params) => publicService.emailList(ctx, { type: 0, isDel: 0, ...params });

beforeEach(async () => {
	db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE setting (auto_refresh INTEGER);
		CREATE TABLE email (email_id INTEGER PRIMARY KEY, to_email TEXT, type INTEGER DEFAULT 0,
			is_del INTEGER DEFAULT 0, create_time DATETIME, send_email TEXT, name TEXT, subject TEXT,
			to_name TEXT, recipient TEXT, content TEXT, text TEXT);
		CREATE INDEX idx_email_type_id ON email(type, email_id);
		CREATE INDEX idx_email_type_create_time ON email(type, create_time);
		CREATE INDEX idx_email_to_email_nocase ON email(to_email COLLATE NOCASE);
		INSERT INTO email (to_email,create_time) VALUES
			('Box-1@example.test','2026-12-11 23:59:59'),
			('box-1@example.test','2026-12-12 00:00:00'),
			('box-22@example.test','2026-12-12 00:00:01');
	`);
	ctx = { env: { db: {
		prepare(sql) {
			const statement = db.prepare(sql);
			return {
				run: () => statement.run(),
				bind(...args) {
					plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join(' ');
					statement.setReturnArrays(true);
					return { raw: async () => statement.all(...args) };
				}
			};
		},
		batch: statements => statements.map(statement => statement.run())
	} } };
	await dbInit.v3_6DB(ctx);
});

afterEach(() => db.close());

it('uses the composite index for case-insensitive exact addresses and preserves paging', async () => {
	const rows = await list({ toEmail: 'BOX-1@example.test', size: 1, num: 2 });
	expect(rows.map(row => row.emailId)).toEqual([1]);
	expect(plan).toContain('idx_email_to_type_del_id');
	expect(plan).not.toContain('TEMP B-TREE');
});

it('keeps LIKE wildcards and includes the UTC lower bound', async () => {
	const startTime = '2026-12-12 00:00:00';
	const rows = await list({ toEmail: 'box-%@example.test', startTime });
	expect(rows.map(row => row.emailId)).toEqual([3, 2]);
	expect(plan).toContain('idx_email_type_create_time');
	expect((await list({ toEmail: 'box-_@example.test', timeSort: 'asc' })).map(row => row.emailId)).toEqual([1, 2]);
	expect((await list({ startTime })).map(row => row.emailId)).toEqual([3, 2]);
});

it('rejects invalid dates instead of silently dropping the time filter', async () => {
	await expect(list({ startTime: '2026-02-30 12:00:00' })).rejects.toMatchObject({ code: 400 });
});
