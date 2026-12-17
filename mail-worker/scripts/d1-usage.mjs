// Read account-wide free-tier counters without storing an analytics token in the Worker.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('wrangler/package.json')), 'bin', 'wrangler.js');
const watch = process.argv.includes('--watch');

function wrangler(...args) {
	return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
		cwd: root, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']
	}));
}

async function check() {
	const config = readFileSync(join(root, 'wrangler.toml'), 'utf8');
	const account = process.env.CLOUDFLARE_ACCOUNT_ID || config.match(/^\s*account_id\s*=\s*["']([\da-f]+)["']/mi)?.[1];
	if (!account) throw new Error('account');
	const { token } = wrangler('auth', 'token');
	if (!token) throw new Error('auth');
	const date = new Date().toISOString().slice(0, 10);
	const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
		method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
		headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			query: `query Usage($account: string!, $date: Date!) {
				viewer { accounts(filter: {accountTag: $account}) {
					d1AnalyticsAdaptiveGroups(limit: 1, filter: {date: $date}) { sum {rowsRead rowsWritten} }
				} }
			}`,
			variables: { account, date }
		})
	});
	if (!response.ok) throw new Error('http');
	const { data, errors } = await response.json();
	const groups = data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups;
	if (errors?.length || !Array.isArray(groups)) throw new Error('analytics');
	const { rowsRead, rowsWritten } = groups[0]?.sum ?? { rowsRead: 0, rowsWritten: 0 };
	if (![rowsRead, rowsWritten].every(Number.isFinite)) throw new Error('metrics');
	const read = rowsRead / 5000000;
	const write = rowsWritten / 100000;
	const peak = Math.max(read, write);
	const status = peak >= 1 ? '达到免费额度' : peak >= 0.9 ? '紧急' : peak >= 0.8 ? '预警' : '正常';
	const message = `[${new Date().toISOString()}] D1 账户用量（${status}） 读 ${rowsRead} (${(100 * read).toFixed(1)}%)  写 ${rowsWritten} (${(100 * write).toFixed(1)}%)`;
	if (peak >= 0.8) console.warn(message);
	else console.log(message);
	return peak >= 0.8 ? 1 : 0;
}

do {
	try {
		process.exitCode = await check();
	} catch {
		// Never log child-process output or request headers.
		console.error('无法查询 D1 用量，请检查 account_id、Wrangler 登录、账户分析读取权限和网络。');
		process.exitCode = 2;
	}
	if (watch) await sleep(300000);
} while (watch);
