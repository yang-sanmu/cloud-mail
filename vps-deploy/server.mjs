/**
 * Cloud Mail VPS 持久化启动器（基于 Cloudflare 官方开源 workerd / Miniflare）。
 *
 * 特点：
 * - 运行原版编译后的 mail-worker + mail-vue 静态资源（Vue 后台、搜索、定期清理、WebSocket 全部原样保留）
 * - D1 / KV / Durable Objects 全部持久化到 VPS 本地 SQLite，0 Cloudflare D1/KV/DO 额度消耗
 * - 启动时自动初始化数据库、垫高 email_id 起点（无缝衔接老 CF 水位线）、并按小时触发 autoClean
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require('miniflare');

const __dirname = dirname(fileURLToPath(import.meta.url));
const configPath = process.env.CLOUDMAIL_VPS_CONFIG || '/etc/cloud-mail/config.json';

function loadConfig(path) {
	if (!existsSync(path)) {
		throw new Error(`Missing config file: ${path}`);
	}
	const raw = JSON.parse(readFileSync(path, 'utf8'));
	if (!raw.ingest_secret || String(raw.ingest_secret).length < 16) {
		throw new Error('config.ingest_secret must be at least 16 characters');
	}
	if (!Array.isArray(raw.domain) || raw.domain.length === 0) {
		throw new Error('config.domain must be a non-empty array');
	}
	if (!raw.admin || !raw.password || !raw.jwt_secret) {
		throw new Error('config.admin, config.password, and config.jwt_secret are required');
	}
	return raw;
}

async function bootstrapDatabase(mf, cfg, baseUrl) {
	// 1. 触发一次 websiteConfig 自动完成 dbInit.init + 管理员初始化 + setting KV 缓存
	const initResp = await fetch(`${baseUrl}/api/setting/websiteConfig`);
	if (!initResp.ok) {
		throw new Error(`Bootstrap websiteConfig failed: HTTP ${initResp.status}`);
	}

	const db = await mf.getD1Database('db');
	const kv = await mf.getKVNamespace('kv');

	// 2. 垫高 email_id 自增起点，避免迁移后 email_id 小于旧 CF D1 水位导致 /view 或 ban_monitor 漏判
	const minEmailId = Number(cfg.min_email_id || 0);
	if (Number.isSafeInteger(minEmailId) && minEmailId > 0) {
		const maxRow = await db.prepare('SELECT COALESCE(MAX(email_id), 0) AS m FROM email').first();
		const seqRow = await db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM sqlite_sequence WHERE name = 'email'").first();
		const currentHigh = Math.max(Number(maxRow?.m || 0), Number(seqRow?.s || 0));
		if (currentHigh < minEmailId) {
			await db.prepare("DELETE FROM sqlite_sequence WHERE name = 'email'").run();
			await db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('email', ?)").bind(minEmailId).run();
			console.log(`[bootstrap] Advanced email sqlite_sequence from ${currentHigh} to ${minEmailId}`);
		}
	}

	// 3. 首次初始化默认开启无人收件（no_recipient=0）与定期清理天数（如 7 天）
	const settingRow = await db.prepare('SELECT no_recipient, auto_clean_days FROM setting LIMIT 1').first();
	const desiredCleanDays = Number(cfg.auto_clean_days ?? 7);
	const desiredNoRecipient = cfg.no_recipient !== undefined ? Number(cfg.no_recipient) : 0; // 0 = OPEN
	let settingChanged = false;
	if (settingRow) {
		if (desiredCleanDays > 0 && Number(settingRow.auto_clean_days) === 0) {
			await db.prepare('UPDATE setting SET auto_clean_days = ?').bind(desiredCleanDays).run();
			settingChanged = true;
			console.log(`[bootstrap] Enabled auto_clean_days = ${desiredCleanDays}`);
		}
		if (cfg.force_no_recipient_open !== false && Number(settingRow.no_recipient) !== desiredNoRecipient) {
			await db.prepare('UPDATE setting SET no_recipient = ?').bind(desiredNoRecipient).run();
			settingChanged = true;
			console.log(`[bootstrap] Set no_recipient = ${desiredNoRecipient}`);
		}
	}
	if (settingChanged) {
		await kv.delete('setting:');
		const refreshResp = await fetch(`${baseUrl}/_internal/refresh-setting`, {
			method: 'POST',
			headers: { 'X-Ingest-Secret': cfg.ingest_secret }
		});
		if (!refreshResp.ok) {
			throw new Error(`Bootstrap refresh-setting failed: HTTP ${refreshResp.status}`);
		}
	}

	// 4. 可选：首次启动时写入预置 PUBLIC_KEY（已存在则不覆盖）
	if (cfg.initial_public_token) {
		const existingToken = await kv.get('public_key:');
		if (!existingToken) {
			await kv.put('public_key:', String(cfg.initial_public_token));
			console.log('[bootstrap] Seeded initial public API token in KV');
		}
	}
}

async function main() {
	const cfg = loadConfig(configPath);
	const host = String(cfg.host || '127.0.0.1');
	const port = Number(cfg.port || 8787);
	const persistDir = resolve(cfg.persist_dir || '/var/lib/cloud-mail');
	const bundlePath = resolve(cfg.bundle_path || join(__dirname, 'bundle', 'index.js'));
	const assetsDir = resolve(cfg.assets_dir || join(__dirname, 'dist'));

	if (!existsSync(bundlePath)) {
		throw new Error(`Worker bundle not found: ${bundlePath}`);
	}
	if (!existsSync(assetsDir)) {
		throw new Error(`Assets directory not found: ${assetsDir}`);
	}

	mkdirSync(join(persistDir, 'd1'), { recursive: true });
	mkdirSync(join(persistDir, 'kv'), { recursive: true });
	mkdirSync(join(persistDir, 'do'), { recursive: true });

	const rawOpts = {
		name: 'cloud-mail',
		host,
		port,
		cf: false,
		modules: true,
		modulesRoot: dirname(bundlePath),
		scriptPath: bundlePath,
		compatibilityDate: '2025-06-04',
		log: new Log(LogLevel.WARN),
		d1Databases: { db: 'mail' },
		d1Persist: join(persistDir, 'd1'),
		kvNamespaces: { kv: 'kv' },
		kvPersist: join(persistDir, 'kv'),
		durableObjects: {
			ws: { className: 'MailHub', useSQLite: true }
		},
		durableObjectsPersist: join(persistDir, 'do'),
		assets: {
			directory: assetsDir,
			binding: 'assets',
			run_worker_first: [
				'/api/*',
				'/oss/*',
				'/static/*',
				'/attachments/*',
				'/proxy',
				'/realtime',
				'/_internal/*'
			],
			routerConfig: {
				has_user_worker: true
			},
			assetConfig: {
				not_found_handling: 'single-page-application'
			}
		},
		bindings: {
			domain: cfg.domain,
			admin: cfg.admin,
			password: cfg.password,
			jwt_secret: cfg.jwt_secret,
			ingest_secret: cfg.ingest_secret,
			...(cfg.ws_notify !== undefined ? { ws_notify: cfg.ws_notify } : {}),
			...(cfg.silent_drop_openai_noise !== undefined
				? { silent_drop_openai_noise: cfg.silent_drop_openai_noise }
				: {})
		}
	};

	const mfOpts = typeof convertV4MiniflareOptions === 'function'
		? convertV4MiniflareOptions(rawOpts)
		: rawOpts;

	// Miniflare v5 使用顶层 resourcePersistencePath 落盘 D1 / KV / DO；同时关闭高频请求日志并保留 CF-Connecting-IP
	if (typeof convertV4MiniflareOptions === 'function') {
		mfOpts.resourcePersistencePath = persistDir;
		mfOpts.logRequests = false;
		if (Array.isArray(mfOpts.workers)) {
			for (const w of mfOpts.workers) {
				if (w?.dev) {
					w.dev.stripCfConnectingIp = false;
				}
			}
		}
	}

	const mf = new Miniflare(mfOpts);
	const readyUrl = await mf.ready;
	const baseUrl = readyUrl.toString().replace(/\/+$/, '');
	console.log(`[cloud-mail-vps] Miniflare listening on ${baseUrl} (persist=${persistDir})`);

	await bootstrapDatabase(mf, cfg, baseUrl);
	console.log('[cloud-mail-vps] Ready to serve requests and ingest emails.');

	// 每小时触发一次 scheduled 任务（autoClean / completeReceiveAll / resetDaySendCount）
	const cronIntervalMs = Math.max(60_000, Number(cfg.cron_interval_ms || 3600_000));
	let cronRunning = false;
	const cronTimer = setInterval(async () => {
		if (cronRunning || shuttingDown) return;
		cronRunning = true;
		const startedAt = Date.now();
		try {
			const resp = await fetch(`${baseUrl}/_internal/cron`, {
				method: 'POST',
				headers: { 'X-Ingest-Secret': cfg.ingest_secret },
				signal: AbortSignal.timeout(60_000)
			});
			if (!resp.ok) {
				console.error(`[cron] HTTP ${resp.status}: ${await resp.text()}`);
			} else {
				console.log(`[cron] completed in ${Date.now() - startedAt}ms`);
			}
		} catch (err) {
			console.error('[cron] failed:', err?.message || err);
		} finally {
			cronRunning = false;
		}
	}, cronIntervalMs);
	if (typeof cronTimer.unref === 'function') {
		cronTimer.unref();
	}

	let shuttingDown = false;
	const shutdown = async (signal) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[cloud-mail-vps] Received ${signal}, shutting down cleanly...`);
		clearInterval(cronTimer);
		const forceExit = setTimeout(() => {
			console.error('[cloud-mail-vps] Graceful shutdown timed out, forcing exit');
			process.exit(1);
		}, 10_000);
		if (typeof forceExit.unref === 'function') {
			forceExit.unref();
		}
		try {
			await mf.dispose();
		} catch (err) {
			console.error('[cloud-mail-vps] dispose error:', err);
		}
		clearTimeout(forceExit);
		process.exit(0);
	};

	// 接管 Miniflare 内置 exit-hook 的立即 process.exit(143)，确保先刷盘关闭 workerd/SQLite 再返回 0
	process.removeAllListeners('SIGTERM');
	process.removeAllListeners('SIGINT');
	process.on('SIGTERM', () => void shutdown('SIGTERM'));
	process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
	console.error('[cloud-mail-vps] Fatal startup error:', err);
	process.exit(1);
});
