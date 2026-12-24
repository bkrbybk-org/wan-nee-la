/**
 * The two Cloudflare API calls the Shield scripts share: one authenticated
 * request, and finding the zone a hostname lives in. shield:upload writes with
 * them; shield:check only reads.
 */

const API = 'https://api.cloudflare.com/client/v4';

/** One API call. Throws with Cloudflare's own error codes when it refuses. */
export async function cfApi(token, path, init = {}) {
	// The request carries our token, so it may only go where this file says:
	// resolved first, since `..` in a path would otherwise climb out of the API.
	const url = new URL(API + path);
	if (!url.href.startsWith(`${API}/`)) throw new Error(`not a Cloudflare API path: ${path}`);
	const res = await fetch(url, { // NOSONAR: held to the API just above, ids checked in zoneId
		...init,
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
	});
	const body = await res.json().catch(() => ({}));
	if (!res.ok || body.success === false) {
		const why = (body.errors ?? []).map((e) => `${e.code} ${e.message}`).join('; ') || `HTTP ${res.status}`;
		throw new Error(`${init.method ?? 'GET'} ${path} failed: ${why}`);
	}
	return body.result;
}

/** A zone id goes into a URL path, so it is held to the shape one has, wherever it came from. */
function zoneId(id) {
	if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('that is not a zone id: 32 hex characters, from the zone\'s Overview page.');
	return id;
}

/** The zone whose name is the longest suffix of the hostname — api.x.example.com lives in example.com. */
export async function findZoneId(token, host, given) {
	if (given) return zoneId(given);
	const parts = host.split('.');
	for (let i = 0; i < parts.length - 1; i++) {
		const candidate = parts.slice(i).join('.');
		const zones = await cfApi(token, `/zones?name=${encodeURIComponent(candidate)}`);
		if (zones.length > 0) return zoneId(zones[0].id);
	}
	throw new Error(`no zone found for ${host}. Pass --zone <id>.`);
}
