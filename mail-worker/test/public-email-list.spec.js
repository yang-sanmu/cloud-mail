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

it('supports keyset pagination via afterEmailId and metadata-only includeBody=false', async () => {
	db.exec(`UPDATE email SET content = '<p>heavy html</p>', text = 'plain text body'`);
	const rows = await list({ afterEmailId: 1, includeBody: false, timeSort: 'asc', size: 10 });
	expect(rows.map(row => row.emailId)).toEqual([2, 3]);
	expect(plan).toContain('idx_email_type_id');
	expect(plan).not.toContain('TEMP B-TREE');
	expect(rows[0]).not.toHaveProperty('content');
	expect(rows[0]).not.toHaveProperty('text');
	expect(rows[0]).toHaveProperty('toEmail', 'box-1@example.test');
	expect(rows[0]).toHaveProperty('createTime', '2026-12-12 00:00:00');

	const fullRows = await list({ afterEmailId: 2, timeSort: 'asc', size: 10 });
	expect(fullRows.map(row => row.emailId)).toEqual([3]);
	expect(fullRows[0].content).toBe('<p>heavy html</p>');
	expect(fullRows[0].text).toBe('plain text body');
});

it('rejects invalid afterEmailId values with 400', async () => {
	await expect(list({ afterEmailId: -1 })).rejects.toMatchObject({ code: 400 });
	await expect(list({ afterEmailId: 'abc' })).rejects.toMatchObject({ code: 400 });
	await expect(list({ afterEmailId: '   ' })).rejects.toMatchObject({ code: 400 });
	await expect(list({ afterEmailId: [] })).rejects.toMatchObject({ code: 400 });
	await expect(list({ afterEmailId: 1.5 })).rejects.toMatchObject({ code: 400 });
	await expect(list({ afterEmailId: true })).rejects.toMatchObject({ code: 400 });
});
