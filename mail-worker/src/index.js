import app from './hono/webs';
import { email } from './email/email';
import userService from './service/user-service';
import verifyRecordService from './service/verify-record-service';
import emailService from './service/email-service';
import r2Service from './service/r2-service';
import oauthService from './service/oauth-service';
import analysisService from './service/analysis-service';
import { handleWsUpgrade } from './websocket/connect';
import proxyService from './service/proxy-service';
import settingService from './service/setting-service';
export { MailHub } from './websocket/hub'; // Durable Object 必须从 Worker 入口导出

function timingSafeEqualStr(a, b) {
	const sa = String(a || '');
	const sb = String(b || '');
	if (!sa || !sb || sa.length !== sb.length) return false;
	let diff = 0;
	for (let i = 0; i < sa.length; i++) {
		diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
	}
	return diff === 0;
}

function safeDecodeHeader(val) {
	const raw = String(val || '').trim();
	if (!raw) return '';
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

async function runScheduled(c, env, ctx) {
	if (c.cron === '*/30 * * * *') {
		await analysisService.refreshEchartsCache({ env })
		return;
	}

	await verifyRecordService.clearRecord({ env })
	await userService.resetDaySendCount({ env })
	await emailService.completeReceiveAll({ env })
	await emailService.autoClean({ env })
	await analysisService.refreshEchartsCache({ env })
	await oauthService.clearNoBindOathUser({ env })
}

export default {
	 async fetch(req, env, ctx) {

		const url = new URL(req.url)

		// VPS 自托管可选内部入口（仅当 env.ingest_secret 配置时激活，CF 生产环境默认关闭）
		if (url.pathname.startsWith('/_internal/')) {
			if (url.pathname === '/_internal/health' && (req.method === 'GET' || req.method === 'HEAD')) {
				return new Response(req.method === 'HEAD' ? null : JSON.stringify({ ok: true, service: 'cloud-mail' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
				});
			}
			const configuredSecret = String(env?.ingest_secret || '').trim();
			if (!configuredSecret) {
				return new Response('Not Found', { status: 404 });
			}
			const providedSecret = req.headers.get('X-Ingest-Secret') || '';
			if (!timingSafeEqualStr(providedSecret, configuredSecret)) {
				return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
					status: 401,
					headers: { 'Content-Type': 'application/json; charset=utf-8' }
				});
			}
			if (url.pathname === '/_internal/email-ingest' && req.method === 'POST') {
				const mailFrom = safeDecodeHeader(req.headers.get('X-Mail-From'));
				const mailTo = safeDecodeHeader(req.headers.get('X-Mail-To'));
				if (!mailTo) {
					return new Response(JSON.stringify({ ok: false, error: 'Missing X-Mail-To' }), {
						status: 400,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				}
				let rejectReason = null;
				const rawStream = req.body || new ReadableStream({ start(controller) { controller.close(); } });
				const message = {
					from: mailFrom,
					to: mailTo,
					headers: req.headers,
					raw: rawStream,
					setReject(reason) {
						rejectReason = String(reason || 'Message rejected');
					},
					async forward() {}
				};
				try {
					await email(message, env, ctx);
				} catch (err) {
					return new Response(JSON.stringify({ ok: false, error: String(err?.message || 'Email ingest failed') }), {
						status: 500,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				}
				if (rejectReason !== null) {
					return new Response(JSON.stringify({ ok: false, rejected: rejectReason }), {
						status: 422,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				}
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'Content-Type': 'application/json; charset=utf-8' }
				});
			}
			if (url.pathname === '/_internal/cron' && req.method === 'POST') {
				try {
					await runScheduled({ cron: '0 * * * *' }, env, ctx);
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				} catch (err) {
					return new Response(JSON.stringify({ ok: false, error: String(err?.message || 'Cron failed') }), {
						status: 500,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				}
			}
			if (url.pathname === '/_internal/refresh-setting' && req.method === 'POST') {
				try {
					await settingService.refresh({ env });
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				} catch (err) {
					return new Response(JSON.stringify({ ok: false, error: String(err?.message || 'Refresh failed') }), {
						status: 500,
						headers: { 'Content-Type': 'application/json; charset=utf-8' }
					});
				}
			}
			return new Response('Not Found', { status: 404 });
		}

		// WebSocket：浏览器连 /realtime，转到 MailHub Durable Object
		if (url.pathname === '/realtime') {
			return handleWsUpgrade(req, env);
		}

		// 邮件图片代理：验证邮件正文包含目标 URL 后，由 Worker 代拉图片。
		if (url.pathname === '/proxy') {
			return proxyService.fetchImage({ env }, url.searchParams);
		}

		if (url.pathname.startsWith('/api/')) {
			url.pathname = url.pathname.replace('/api', '')
			req = new Request(url.toString(), req)
			return app.fetch(req, env, ctx);
		}

		if (url.pathname.startsWith('/oss/')) {
			const key = url.pathname.slice('/oss/'.length);
			const resp = await r2Service.toObjResp({ env }, key);
			return resp || new Response('Not Found', { status: 404 });
		}

		 if (['/static/','/attachments/'].some(p => url.pathname.startsWith(p))) {
			 const resp = await r2Service.toObjResp({ env }, url.pathname.substring(1));
			 return resp || new Response('Not Found', { status: 404 });
		 }

		return env.assets.fetch(req);
	},
	email: email,
	scheduled: runScheduled,
};
