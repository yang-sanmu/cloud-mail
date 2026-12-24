/**
 * 极简零 D1/KV/DO 消耗的 Cloudflare Email Relay Worker。
 *
 * 将 Cloudflare Email Routing 收到的原始邮件流转发至自托管 VPS 上的 Cloud Mail
 * (`POST /_internal/email-ingest`)，仅消耗 1 次 Worker 请求/封信：
 * - HTTP 200 -> 投递成功（含静默丢弃的 OpenAI 噪声）
 * - HTTP 422 -> VPS 主动拒收（黑名单/关闭收信），透传 message.setReject
 * - 网络错误 / 5xx -> 在总预算内按 [1s, 2.5s] 退避最多尝试 3 次（可无缝扛过 VPS 服务重启）；
 *   仍失败则抛错，让发件方 SMTP 自动重投，确保不丢码
 */

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_TOTAL_BUDGET_MS = 25_000;
const RETRY_DELAYS_MS = [1000, 2500];

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readRawBytes(rawStream) {
	if (!rawStream) return new Uint8Array(0);
	const buf = await new Response(rawStream).arrayBuffer();
	return new Uint8Array(buf);
}

async function postIngest(fetchImpl, { ingestUrl, secret, from, to, rawBytes, timeoutMs }) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetchImpl(ingestUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/octet-stream',
				'X-Ingest-Secret': secret,
				'X-Mail-From': encodeURIComponent(String(from || '')),
				'X-Mail-To': encodeURIComponent(String(to || ''))
			},
			body: rawBytes,
			signal: controller.signal
		});
	} finally {
		clearTimeout(timer);
	}
}

export function createRelayHandler({ fetchImpl = fetch, sleepImpl = sleep, nowImpl = () => Date.now() } = {}) {
	return {
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
				return new Response(
					request.method === 'HEAD' ? null : JSON.stringify({ ok: true, service: 'cloud-mail-vps-relay' }),
					{
						status: 200,
						headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
					}
				);
			}
			return new Response('Not Found', { status: 404 });
		},

		async email(message, env) {
			const ingestUrl = String(env?.VPS_INGEST_URL || '').trim();
			const secret = String(env?.INGEST_SECRET || '').trim();
			if (!ingestUrl || !secret) {
				throw new Error('VPS_INGEST_URL or INGEST_SECRET is not configured');
			}

			const perAttemptTimeoutMs = Math.max(
				4000,
				Math.min(25000, Number(env?.INGEST_TIMEOUT_MS || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS)
			);
			const totalBudgetMs = Math.max(
				perAttemptTimeoutMs,
				Math.min(28000, Number(env?.INGEST_TOTAL_BUDGET_MS || DEFAULT_TOTAL_BUDGET_MS) || DEFAULT_TOTAL_BUDGET_MS)
			);
			const deadline = nowImpl() + totalBudgetMs;
			const rawBytes = await readRawBytes(message.raw);
			const maxAttempts = RETRY_DELAYS_MS.length + 1;

			let lastErr = null;
			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				const remainingMs = deadline - nowImpl();
				if (attempt > 1 && remainingMs < 2000) {
					break;
				}
				const timeoutMs = Math.max(2000, Math.min(perAttemptTimeoutMs, remainingMs));
				try {
					const resp = await postIngest(fetchImpl, {
						ingestUrl,
						secret,
						from: message.from,
						to: message.to,
						rawBytes,
						timeoutMs
					});

					if (resp.ok) {
						return;
					}

					if (resp.status === 422) {
						let reason = 'Message rejected';
						try {
							const data = await resp.json();
							if (data?.rejected) reason = String(data.rejected);
						} catch {
							// ignore non-JSON body
						}
						message.setReject(reason);
						return;
					}

					// 400/401/403/404 属于配置或鉴权错误，直接抛错触发告警与 SMTP 软重试，不盲目重发
					if (resp.status >= 400 && resp.status < 500) {
						throw new Error(`VPS ingest rejected with HTTP ${resp.status}`);
					}

					lastErr = new Error(`VPS ingest transient HTTP ${resp.status}`);
				} catch (err) {
					if (err?.message?.startsWith('VPS ingest rejected with HTTP 4')) {
						throw err;
					}
					lastErr = err;
				}

				if (attempt < maxAttempts) {
					const delay = RETRY_DELAYS_MS[attempt - 1];
					if (deadline - nowImpl() <= delay + 2000) {
						break;
					}
					await sleepImpl(delay);
				}
			}

			throw lastErr || new Error('VPS ingest failed after retry');
		}
	};
}

export default createRelayHandler();
