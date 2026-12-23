import KvConst from '../const/kv-const';

const PUBLIC_KEY_CACHE_TTL_MS = 60_000;
const PUBLIC_KEY_MISS_RECHECK_MS = 5_000;
const publicKeyCache = new WeakMap(); // kv -> { value, fetchedAt, expiresAt }

export function invalidatePublicKeyCache(kv) {
	if (kv) {
		publicKeyCache.delete(kv);
	}
}

export async function getCachedPublicToken(kv, forceRefresh = false) {
	if (!kv) {
		return { value: null, fromCache: false, fetchedAt: 0 };
	}
	const now = Date.now();
	const cached = publicKeyCache.get(kv);
	if (!forceRefresh && cached && cached.expiresAt > now) {
		return { value: cached.value, fromCache: true, fetchedAt: cached.fetchedAt };
	}
	const value = await kv.get(KvConst.PUBLIC_KEY);
	publicKeyCache.set(kv, {
		value,
		fetchedAt: now,
		expiresAt: now + PUBLIC_KEY_CACHE_TTL_MS
	});
	return { value, fromCache: false, fetchedAt: now };
}

export async function verifyCachedPublicToken(kv, providedToken) {
	if (!providedToken) {
		return false;
	}
	let tokenRes = await getCachedPublicToken(kv, false);
	if (
		providedToken !== tokenRes.value &&
		tokenRes.fromCache &&
		Date.now() - tokenRes.fetchedAt >= PUBLIC_KEY_MISS_RECHECK_MS
	) {
		tokenRes = await getCachedPublicToken(kv, true);
	}
	return Boolean(tokenRes.value && providedToken === tokenRes.value);
}
