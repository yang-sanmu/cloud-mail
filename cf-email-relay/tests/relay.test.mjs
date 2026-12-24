import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayHandler } from '../src/index.js';

const BASE_ENV = {
	VPS_INGEST_URL: 'https://vps-mail.example.test/_internal/email-ingest',
	INGEST_SECRET: 'super-secret-ingest-key-0123456789'
};

function makeMessage(rawText, { from = 'noreply@tm.openai.com', to = 'user@zhiaojiyun.com' } = {}) {
	const rejected = [];
	return {
		from,
		to,
		raw: new Response(rawText).body,
		setReject(reason) {
			rejected.push(reason);
		},
		rejected
	};
}

test('streams raw MIME email with secret and envelope headers to VPS ingest', async () => {
	let seenUrl = '';
	let seenHeaders = null;
	let seenBody = '';
	const relay = createRelayHandler({
		fetchImpl: async (url, init) => {
			seenUrl = url;
			seenHeaders = init.headers;
			seenBody = new TextDecoder().decode(init.body);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		},
		sleepImpl: async () => {}
	});

	const raw = 'From: OpenAI <noreply@tm.openai.com>\r\nTo: a+1@zhiaojiyun.com\r\nSubject: Code 123456\r\n\r\n123456';
	const msg = makeMessage(raw, { to: 'a+1@zhiaojiyun.com' });
	await relay.email(msg, BASE_ENV);

	assert.equal(seenUrl, BASE_ENV.VPS_INGEST_URL);
	assert.equal(seenHeaders['X-Ingest-Secret'], BASE_ENV.INGEST_SECRET);
	assert.equal(decodeURIComponent(seenHeaders['X-Mail-To']), 'a+1@zhiaojiyun.com');
	assert.equal(seenBody, raw);
	assert.deepEqual(msg.rejected, []);
});

test('retries up to 3 attempts across transient 502/503 (survives VPS restart)', async () => {
	let attempts = 0;
	const delays = [];
	const relay = createRelayHandler({
		fetchImpl: async () => {
			attempts += 1;
			if (attempts <= 2) return new Response('Bad Gateway', { status: 502 });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		},
		sleepImpl: async (ms) => {
			delays.push(ms);
		}
	});

	const msg = makeMessage('Subject: OTP\r\n\r\n654321');
	await relay.email(msg, BASE_ENV);
	assert.equal(attempts, 3);
	assert.deepEqual(delays, [1000, 2500]);
	assert.deepEqual(msg.rejected, []);
});

test('forwards explicit 422 rejection to message.setReject without retrying', async () => {
	let attempts = 0;
	const relay = createRelayHandler({
		fetchImpl: async () => {
			attempts += 1;
			return new Response(JSON.stringify({ ok: false, rejected: 'Message rejected' }), { status: 422 });
		},
		sleepImpl: async () => {}
	});

	const msg = makeMessage('Subject: Spam\r\n\r\nspam');
	await relay.email(msg, BASE_ENV);
	assert.equal(attempts, 1);
	assert.deepEqual(msg.rejected, ['Message rejected']);
});

test('does not retry auth 401 and throws on persistent 500 so upstream SMTP queues retry', async () => {
	let authAttempts = 0;
	const authRelay = createRelayHandler({
		fetchImpl: async () => {
			authAttempts += 1;
			return new Response('Unauthorized', { status: 401 });
		},
		sleepImpl: async () => {}
	});
	await assert.rejects(() => authRelay.email(makeMessage('Subject: OTP\r\n\r\n111222'), BASE_ENV), /HTTP 401/);
	assert.equal(authAttempts, 1);

	let attempts = 0;
	const relay = createRelayHandler({
		fetchImpl: async () => {
			attempts += 1;
			return new Response('DB Error', { status: 500 });
		},
		sleepImpl: async () => {}
	});

	const msg = makeMessage('Subject: OTP\r\n\r\n999888');
	await assert.rejects(() => relay.email(msg, BASE_ENV), /HTTP 500/);
	assert.equal(attempts, 3);
});
