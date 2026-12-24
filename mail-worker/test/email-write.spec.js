import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { email as receive } from '../src/email/email';
import { dbInit } from '../src/init/init';
import emailService from '../src/service/email-service';
import settingService from '../src/service/setting-service';
import attService from '../src/service/att-service';
import accountService from '../src/service/account-service';
import userService from '../src/service/user-service';
import { verifyCachedPublicToken, invalidatePublicKeyCache } from '../src/lib/public-key-cache';
import { notifyMailWs } from '../src/websocket/notify';
import aiService from '../src/service/ai-service';
import jwtUtils from '../src/utils/jwt-utils';

// Use the D1 simulator bundled with the project's Wrangler, without a remote binding.
const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler/package.json'))('miniflare');
const options = {
	modules: true, script: 'export default {fetch(){return new Response()}}',
	d1Databases: ['DB'], d1Persist: false, host: '127.0.0.1', compatibilityDate: '2025-06-04'
};
let mf, db, ctx;
const run = (sql, ...params) => db.prepare(sql).bind(...params).all();
const rows = async sql => (await run(sql)).results;
const indexes = () => rows("SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='email' ORDER BY name");
const migrate = async (dir, fileName = '0001_email_write_indexes.sql') => {
	const file = new URL(`../${dir}/${fileName}`, import.meta.url);
	const sql = readFileSync(file, 'utf8').replace(/^--.*$/gm, '').split(';').filter(s => s.trim());
	await db.batch(sql.map(s => db.prepare(s)));
};

beforeAll(async () => {
	mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
	db = await mf.getD1Database('DB');
	ctx = { env: { db, admin: 'owner@example.test' } };
	vi.spyOn(userService, 'initAdmin').mockResolvedValue();
	await dbInit.init(ctx);
	await run("INSERT INTO account (account_id, user_id, email) VALUES (5, 3, 'box@example.test')");
});

beforeEach(async () => {
	vi.restoreAllMocks();
	vi.spyOn(settingService, 'query').mockResolvedValue({ receive: 0, noRecipient: 0, autoCleanDays: 1 });
	vi.spyOn(accountService, 'selectByEmailIncludeDel').mockResolvedValue(null);
	await run('DELETE FROM email');
});
afterAll(async () => {
	vi.restoreAllMocks();
	await mf?.dispose();
});

async function deliver(attachment = false, opts = {}) {
	const from = opts.from || 'sender@example.test';
	const to = opts.to || 'box@example.test';
	const subject = opts.subject || 'Local mail test';
	const text = [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`,
		...(attachment ? ['Content-Type: multipart/mixed; boundary=X', '', '--X',
			'Content-Type: text/plain', '', 'Hello', '--X', 'Content-Type: application/octet-stream',
			'Content-Disposition: attachment; filename="demo.txt"', '', 'example', '--X--'] : ['', 'Hello'])];
	const raw = new Response(text.join('\r\n')).body;
	const setReject = vi.fn();
	const env = opts.env ? { ...ctx.env, ...opts.env } : ctx.env;
	await receive({ raw, from, to, setReject }, env, {});
	return { setReject };
}

it('matches the fresh schema after reversible, repeatable migrations and slashes insert+delete writes', async () => {
	const fresh = await indexes();
	expect(fresh).toHaveLength(6);
	await run("INSERT INTO email(user_id,account_id,status,subject) VALUES(0,0,7,'keep')");
	await migrate('rollback', '0003_drop_redundant_email_indexes.sql');
	expect(await indexes()).toHaveLength(8);
	await migrate('rollback', '0002_drop_unused_email_indexes.sql');
	expect(await indexes()).toHaveLength(13);
	await migrate('rollback', '0001_email_write_indexes.sql');
	expect(await indexes()).toHaveLength(15);
	const insert = 'INSERT INTO email(user_id,account_id,status,is_del) VALUES(0,0,?,?) RETURNING email_id';
	const pending = await run(insert, 6, 1);
	const finish = await run('UPDATE email SET status=7,is_del=0 WHERE email_id=?', pending.results[0].email_id);
	expect(pending.meta.rows_written + finish.meta.rows_written).toBe(21);
	await migrate('migrations', '0001_email_write_indexes.sql');
	await migrate('migrations', '0002_drop_unused_email_indexes.sql');
	await migrate('migrations', '0003_drop_redundant_email_indexes.sql');
	await migrate('migrations', '0003_drop_redundant_email_indexes.sql');
	expect(await indexes()).toEqual(fresh);
	const saved = await run(insert, 7, 0);
	expect(saved.meta.rows_written).toBe(4);
	const removed = await run('DELETE FROM email WHERE email_id=?', saved.results[0].email_id);
	expect(removed.meta.rows_written).toBe(1);
	expect(await rows("SELECT subject FROM email WHERE subject='keep'")).toEqual([{ subject: 'keep' }]);
});

it('silently drops OpenAI marketing and non-OTP notifications without rejecting or writing D1', async () => {
	const cases = [
		{ from: 'noreply@email.openai.com', subject: 'Your personal coach is just one chat away' },
		{ from: 'noreply_at_email_openai_com_abc123@icloud.com', subject: 'Welcome to ChatGPT' },
		{ from: 'noreply@tm.openai.com', subject: 'New sign-in to your OpenAI account' },
		{ from: 'noreply_at_tm_openai_com_xyz789@icloud.com', subject: 'Your multi-factor authentication settings have been changed' },
		{ from: 'noreply_at_tm1_openai_com_5qfg9rd@icloud.com', subject: 'Your ChatGPT email address was changed' },
		{ from: 'noreply_at_tm_openai_com_5qfg9rd@icloud.com', subject: 'You can’t change your email yet' },
		{ from: 'noreply@tm.openai.com', subject: "You can't reset your password yet" },
		{ from: 'noreply@tm.openai.com', subject: 'A new security key or passkey was added to your account' },
		{ from: 'noreply@tm.openai.com', subject: 'A password was added' },
		{ from: 'noreply_at_tm_openai_com_hr9acjfejd8bjy_922y6057@icloud.com', subject: 'パスワードが追加されました' },
		{ from: 'noreply@tm.openai.com', subject: 'Your password has been changed' },
		{ from: 'noreply@tm.openai.com', subject: 'Пароль добавлен' },
		{ from: 'noreply@tm.openai.com', subject: '[Task Update] 每五小时打招呼' }
	];
	for (const item of cases) {
		const { setReject } = await deliver(false, item);
		expect(setReject).not.toHaveBeenCalled();
	}
	expect(await rows('SELECT count(*) AS n FROM email')).toEqual([{ n: 0 }]);

	// OTP (multilingual), ban notices, Plus confirmations, non-OpenAI, admin mailbox, and disabled-toggle mails must still be stored.
	const keepCases = [
		{ from: 'noreply@tm.openai.com', subject: 'Your temporary ChatGPT login code' },
		{ from: 'noreply@tm.openai.com', subject: 'Your OpenAI code is 654321' },
		{ from: 'noreply@tm.openai.com', subject: 'ChatGPT 用の一時ログインコード' },
		{ from: 'noreply@tm.openai.com', subject: 'Ваш временный код входа в ChatGPT' },
		{ from: 'noreply@tm.openai.com', subject: '你的临时 ChatGPT 登录代码' },
		{ from: 'noreply_at_tm_openai_com_kcf126a@icloud.com', subject: 'رمز التحقق المؤقت الخاص بك لتطبيق ChatGPT' },
		{ from: 'trustandsafety@openai.com', subject: 'OpenAI - Access Deactivated [C-123456]' },
		{ from: 'noreply@tm.openai.com', subject: 'ChatGPT - Your new plan' },
		{ from: 'noreply@tm.openai.com', subject: 'ChatGPT: seu novo plano' },
		{ from: 'noreply@apple.com', subject: '验证你的电子邮件地址' },
		{ from: 'support@digitalocean.com', subject: 'Your New Droplet: vpn-01' },
		{ from: 'noreply@email.openai.com', to: ctx.env.admin, subject: 'Welcome to ChatGPT' },
		{
			from: 'noreply@tm.openai.com',
			subject: 'New sign-in to your OpenAI account',
			env: { silent_drop_openai_noise: false }
		}
	];
	for (const item of keepCases) {
		await deliver(false, item);
	}
	expect(await rows('SELECT count(*) AS n FROM email')).toEqual([{ n: keepCases.length }]);
});

it.each([false, true])('publishes a plain message in the initial insert (owned=%s)', async owned => {
	if (owned) {
		accountService.selectByEmailIncludeDel.mockResolvedValue({ accountId: 5, userId: 3 });
		vi.spyOn(userService, 'selectByIdIncludeDel').mockResolvedValue({ email: ctx.env.admin });
	}
	const complete = vi.spyOn(emailService, 'completeReceive');
	await deliver();
	expect(complete).not.toHaveBeenCalled();
	expect(await rows('SELECT status,is_del,user_id FROM email')).toEqual([
		{ status: owned ? 0 : 7, is_del: 0, user_id: owned ? 3 : 0 }
	]);
});

it('keeps the message hidden until the attachment has an email ID and has been stored', async () => {
	let pending;
	vi.spyOn(attService, 'addAtt').mockImplementation(async (c, attachments) => {
		pending = (await run('SELECT status,is_del FROM email WHERE email_id=?', attachments[0].emailId)).results;
	});
	await deliver(true);
	expect(pending).toEqual([{ status: 6, is_del: 1 }]);
	expect(await rows('SELECT status,is_del FROM email')).toEqual([{ status: 7, is_del: 0 }]);
});

it('recovers only stale incoming saves, leaving deleted mail and active uploads alone', async () => {
	await run(`INSERT INTO email(user_id,account_id,status,is_del,type,create_time) VALUES
		(0,0,6,1,0,'2025-01-01'),(3,5,6,1,0,'2025-01-01'),(0,0,7,1,0,'2025-01-01'),
		(0,0,6,1,0,CURRENT_TIMESTAMP),(3,5,6,1,1,'2025-01-01')`);
	const capture = { env: { db: { prepare(sql) {
		return { run: async () => {
			const plan = await rows('EXPLAIN QUERY PLAN ' + sql);
			expect(plan.some(row => row.detail.includes('idx_email_saving_account'))).toBe(true);
			return run(sql);
		} };
	} } } };
	await emailService.completeReceiveAll(capture);
	await emailService.completeReceiveAll(ctx);
	expect((await rows('SELECT status,is_del FROM email ORDER BY email_id')).map(r => [r.status,r.is_del]))
		.toEqual([[7,0],[0,0],[7,1],[6,1],[6,1]]);
});

it('uses the new indexes for address searches, inboxes and time filters while preserving mixed user counts', async () => {
	await run(`INSERT INTO email(user_id,account_id,to_email,send_email) VALUES
		(3,5,'Box@example.test','else@example.test'),(0,0,'else@example.test','BOX@example.test')`);
	const queries = [];
	const capture = { env: { db: { prepare(sql) {
		const stmt = db.prepare(sql);
		return { bind(...args) { queries.push([sql, ...args]); return stmt.bind(...args); } };
	} } } };
	for (const allReceive of [0, 1]) {
		const result = await emailService.list(capture, { accountId: 5, allReceive, full: 0, startDate: '2020-01-01' }, 3);
		expect(result.total).toBe(1);
	}
	const search = await emailService.allList(capture, { accountEmail: 'box', full: 0 });
	expect(search.total).toBe(2);
	const plans = await Promise.all(queries.map(([sql,...args]) => run('EXPLAIN QUERY PLAN ' + sql, ...args)));
	const details = plans.flatMap(p => p.results.map(row => row.detail)).join(' ');
	for (const index of ['owned_account','owned_user','owned_time','to_type_del_id']) {
		expect(details).toContain('idx_email_' + index);
	}
	const counts = await emailService.selectUserEmailCountList(ctx, [0,3], 0);
	expect(counts.map(row => row.userId).sort()).toEqual([0,3]);
});

it('cleans expired messages without deleting fresh ones', async () => {
	await run("INSERT INTO email(user_id,account_id,create_time) VALUES(0,0,'2025-01-01'),(0,0,CURRENT_TIMESTAMP)");
	await emailService.autoClean(ctx);
	expect(await rows("SELECT count(*) AS n FROM email WHERE create_time > '2025-01-01'")).toEqual([{ n: 1 }]);
	expect(await rows('SELECT count(*) AS n FROM email')).toEqual([{ n: 1 }]);
});

it('caches setting and public token per KV namespace without leaking mutations and respects ws_notify=false', async () => {
	vi.restoreAllMocks();
	const kvGet = vi.fn(async (key) => {
		if (key === 'setting:') {
			return {
				version: 300,
				resendTokens: { 'example.test': 're_secret_1234567890' },
				secretKey: 'turnstile_secret_abcdef',
				emailPrefixFilter: '',
				autoRefresh: 2
			};
		}
		if (key === 'public_key:') {
			return 'tok-v1';
		}
		return null;
	});
	const kv = { get: kvGet };
	const env = { kv, domain: ['example.test'] };

	const s1 = await settingService.query({ env });
	s1.secretKey = 'mutated';
	s1.resendTokens['example.test'] = 'mutated';
	const s2 = await settingService.query({ env });
	expect(s2.secretKey).toBe('turnstile_secret_abcdef');
	expect(s2.resendTokens['example.test']).toBe('re_secret_1234567890');
	expect(kvGet).toHaveBeenCalledTimes(1);

	expect(await verifyCachedPublicToken(kv, 'tok-v1')).toBe(true);
	expect(await verifyCachedPublicToken(kv, 'tok-v1')).toBe(true);
	expect(await verifyCachedPublicToken(kv, 'wrong')).toBe(false);
	expect(kvGet).toHaveBeenCalledTimes(2);
	invalidatePublicKeyCache(kv);
	expect(await verifyCachedPublicToken(kv, 'tok-v1')).toBe(true);
	expect(kvGet).toHaveBeenCalledTimes(3);

	const notifySpy = vi.fn().mockResolvedValue();
	const wsEnv = { ws: { getByName: () => ({ notify: notifySpy }) }, ws_notify: false };
	notifyMailWs(wsEnv, null, { emailId: 1, accountId: 0, userId: 0 });
	expect(notifySpy).not.toHaveBeenCalled();

	// VPS 模式下未绑定 CF AI 时开启 aiCode 应静默返回空串，未传 JWT 时不打堆栈错误
	expect(await aiService.extractCode({ env: {} }, { subject: 'Code 123456', text: '123456' }, { aiCode: 0 })).toBe('');
	const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
	expect(await jwtUtils.verifyToken({ env: { jwt_secret: 'secret' } }, undefined)).toBeNull();
	expect(logSpy).not.toHaveBeenCalled();
});

it('decodes multi-byte UTF-8 chunks across HTTP stream boundaries without corruption', async () => {
	const rawBytes = new TextEncoder().encode(
		'From: noreply@tm.openai.com\r\nTo: box@example.test\r\nSubject: =?UTF-8?B?5L2g55qE5Li05pe2IENoYXRHUFQg55m75b2V5Luj56CB?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n你的验证码是 654321'
	);
	// 故意在中文 UTF-8 字节中间切块，验证流式 TextDecoder 不产生 U+FFFD 乱码
	const splitAt = rawBytes.length - 10;
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(rawBytes.slice(0, splitAt));
			controller.enqueue(rawBytes.slice(splitAt));
			controller.close();
		}
	});
	await receive({ raw: stream, from: 'noreply@tm.openai.com', to: 'box@example.test', setReject: vi.fn() }, ctx.env, {});
	const stored = await rows('SELECT text FROM email');
	expect(stored).toHaveLength(1);
	expect(stored[0].text).toContain('你的验证码是 654321');
	expect(stored[0].text).not.toContain('\uFFFD');
});
