#!/usr/bin/env node
// Unit tests for src/auth/access.ts: the development bypass, which must never
// work for a visitor from outside, and the Access token check, against tokens
// signed here with real RSA keys. Only the fetch of Access's public keys is
// stood in for. Every refused token is a good one with one thing wrong, so what
// refuses it is the check being tested and not some other.
// Run: npm run test:auth
import { authenticate, isLoopback, isOwnOrigin } from '../src/auth/access.ts';

let failures = 0;
const check = (name, cond, detail) => {
	console.log(`${cond ? 'PASS' : 'FAIL'}: ${name}${cond ? '' : ` -> ${detail}`}`);
	if (!cond) failures++;
};
const eq = (name, got, want) => check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

for (const ip of ['::1', '127.0.0.1', '127.1.2.3', '::ffff:127.0.0.1']) eq(`loopback: ${ip}`, isLoopback(ip), true);
for (const ip of ['', '203.0.113.7', '10.0.0.1', '2001:db8::1', '127.0.0.1.example', '::ffff:10.0.0.1']) eq(`not loopback: ${ip || '(none)'}`, isLoopback(ip), false);

const bypass = { DEV_AUTH_BYPASS: '1', DEV_EMAIL: 'dev@example.com', ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' };
// `wrangler dev` rewrites the URL to the configured route, so the hostname
// says nothing; the visitor's address does.
const req = (ip) => new Request('http://leave.example.com/', { headers: ip ? { 'CF-Connecting-IP': ip } : {} });
const local = await authenticate(req('::1'), bypass);
eq('bypass: signs in a caller on this machine', local.ok && local.identity.email, 'dev@example.com');
const remote = await authenticate(req('203.0.113.7'), bypass);
eq('bypass: refused for a visitor from outside', remote.ok, false);
check('bypass: and says why', !remote.ok && /not from this machine/.test(remote.reason), JSON.stringify(remote));
eq('bypass: refused with no address at all', (await authenticate(req(''), bypass)).ok, false);
const off = await authenticate(req('::1'), { ...bypass, DEV_AUTH_BYPASS: '0' });
check('without the bypass, no token is no session', !off.ok, JSON.stringify(off));

// --- Access tokens -----------------------------------------------------------
const TEAM = 'team.cloudflareaccess.com';
const AUD = 'app-aud-tag';
const env = { DEV_AUTH_BYPASS: '0', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, SERVICE_TOKENS: ' Rota-Bot , other-bot' };

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const newKey = () => crypto.subtle.generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']);
const [key, stranger, rotated] = await Promise.all([newKey(), newKey(), newKey()]);
const jwk = async (pair, kid) => ({ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid });

// Access's key endpoint. `published` is what it serves; `fetched` what was asked for.
let published = [{ kid: 'broken', kty: 'RSA' }, { kty: 'RSA' }, await jwk(key, 'k1')];
let endpointStatus = 200;
const fetched = [];
globalThis.fetch = async (url) => {
	fetched.push(String(url));
	return Response.json({ keys: published }, { status: endpointStatus });
};

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const claims = (over) => ({ email: 'Ploy@Example.com', aud: [AUD], iss: `https://${TEAM}`, exp: now() + 300, ...over });
async function token({ payload = {}, header = {}, signer = key } = {}) {
	const signed = `${b64({ alg: 'RS256', kid: 'k1', ...header })}.${b64(claims(payload))}`;
	const sig = await crypto.subtle.sign(RSA.name, signer.privateKey, Buffer.from(signed));
	return `${signed}.${Buffer.from(sig).toString('base64url')}`;
}
const present = (headers, over) => authenticate(new Request('https://leave.example.com/', { headers }), { ...env, ...over });
const signIn = (jwt, over) => present({ 'Cf-Access-Jwt-Assertion': jwt }, over);

const good = await token();
const ok = await signIn(good);
eq('token: a good one signs its owner in, email lowercased', ok.ok && ok.identity.email, 'ploy@example.com');
eq('token: keys come from the team domain', fetched[0], `https://${TEAM}/cdn-cgi/access/certs`);
await signIn(good);
eq('token: and are kept, not fetched per request', fetched.length, 1);
const viaCookie = await present({ Cookie: `theme=dark; CF_Authorization=${good}; x=1` });
eq('token: the cookie works too', viaCookie.ok && viaCookie.identity.email, 'ploy@example.com');
eq('token: a cookie whose name only ends the same does not', (await present({ Cookie: `NOT_CF_Authorization=${good}` })).ok, false);
eq('token: aud may be a plain string', (await signIn(await token({ payload: { aud: AUD } }))).ok, true);
eq('token: nbf within a minute of clock drift is fine', (await signIn(await token({ payload: { nbf: now() + 30 } }))).ok, true);

const [goodHeader, goodPayload, goodSig] = good.split('.');
const FAILED = 'Access token failed verification.';
const refused = {
	'expired': await token({ payload: { exp: now() - 1 } }),
	'no expiry': await token({ payload: { exp: undefined } }),
	'an expiry that is not a number': await token({ payload: { exp: '9999999999' } }),
	'not valid yet': await token({ payload: { nbf: now() + 300 } }),
	'for another application': await token({ payload: { aud: ['someone-else'] } }),
	'for no application': await token({ payload: { aud: undefined } }),
	'an aud that only contains ours': await token({ payload: { aud: `${AUD}-2` } }),
	'from another team': await token({ payload: { iss: 'https://evil.cloudflareaccess.com' } }),
	'signed by a stranger under our key id': await token({ signer: stranger }),
	'a payload changed after signing': `${goodHeader}.${b64(claims({ email: 'admin@example.com' }))}.${goodSig}`,
	'no signature': `${goodHeader}.${goodPayload}.`,
	'a signature that is not base64': `${goodHeader}.${goodPayload}.***`,
	'alg none': `${b64({ alg: 'none', kid: 'k1' })}.${goodPayload}.`,
	'another alg, though properly signed': await token({ header: { alg: 'HS256' } }),
	'no key id': await token({ header: { kid: undefined } }),
	'a key id nobody published': await token({ header: { kid: 'k9' } }),
	'a published key that cannot be read': await token({ header: { kid: 'broken' } }),
	'two parts': `${goodHeader}.${goodPayload}`,
	'a payload that is not JSON': `${goodHeader}.${b64('not json')}.${goodSig}`,
	'not a token': 'hello',
};
for (const [name, jwt] of Object.entries(refused)) {
	const res = await signIn(jwt);
	check(`token refused: ${name}`, !res.ok && res.reason === FAILED, JSON.stringify(res));
}

for (const missing of ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD']) {
	const res = await signIn(good, { [missing]: '' });
	check(`token refused: ${missing} unset, however good the token`, !res.ok && /not configured/.test(res.reason), JSON.stringify(res));
}

// Service tokens: valid, but a machine and not a person.
const machine = (over) => token({ payload: { email: undefined, common_name: 'rota-bot', ...over } });
const bot = await signIn(await machine());
eq('service token: a listed one is let in under its name', bot.ok && bot.identity.service, 'rota-bot');
check('service token: and never as a person', bot.ok && !('email' in bot.identity), JSON.stringify(bot));
const unlisted = await signIn(await machine({ common_name: 'rota' }));
check('service token: one not listed is refused, by name', !unlisted.ok && /"rota" is not in SERVICE_TOKENS/.test(unlisted.reason), JSON.stringify(unlisted));
eq('service token: an empty list admits none', (await signIn(await machine(), { SERVICE_TOKENS: '' })).ok, false);
eq('service token: a missing list admits none', (await signIn(await machine(), { SERVICE_TOKENS: undefined })).ok, false);
const nameless = await signIn(await machine({ common_name: '' }), { SERVICE_TOKENS: ',' });
check('service token: an empty name is refused', !nameless.ok && /not a person/.test(nameless.reason), JSON.stringify(nameless));
const nobody = await signIn(await machine({ common_name: undefined }));
check('token refused: names neither a person nor a machine', !nobody.ok && /no email address/.test(nobody.reason), JSON.stringify(nobody));

// Key rotation. A new key id is fetched at once; a withdrawn key stops working
// when the cached set turns an hour old.
const afterRotation = await token({ header: { kid: 'k2' }, signer: rotated });
published = [await jwk(rotated, 'k2')];
endpointStatus = 500;
eq('rotation: refused while the key endpoint is failing', (await signIn(afterRotation)).ok, false);
eq('rotation: which does not lose the keys already held', (await signIn(good)).ok, true);
endpointStatus = 200;
published = [await jwk(key, 'k1')];
await signIn(afterRotation); // refreshes the cached set, k1 only
published = [await jwk(rotated, 'k2')];
const realNow = Date.now;
const hourOn = realNow() + 61 * 60 * 1000;
const longLived = await token({ payload: { exp: Math.floor(hourOn / 1000) + 300 } });
eq('rotation: a withdrawn key still works from the cache', (await signIn(longLived)).ok, true);
Date.now = () => hourOn;
eq('rotation: and not once the cache is an hour old', (await signIn(longLived)).ok, false);
Date.now = realNow;
eq('rotation: the new key is picked up', (await signIn(afterRotation)).ok, true);

// --- the cross-origin guard -----------------------------------------------------
const SITE = 'leave.example.com';
const VISITOR = '203.0.113.7';
for (const [name, origin, ip, want] of [
	['our own page', `https://${SITE}`, VISITOR, true],
	['our own name over http', `http://${SITE}`, VISITOR, false], // NOSONAR: the address that must be refused
	['our own name over http, caller unknown', `http://${SITE}`, '', false], // NOSONAR
	['wrangler dev, on this machine', `http://${SITE}`, '127.0.0.1', true], // NOSONAR
	['another site', 'https://evil.example', VISITOR, false],
	['another site, on this machine', 'http://evil.example', '127.0.0.1', false], // NOSONAR
	['a name that starts like ours', `https://${SITE}.evil.example`, VISITOR, false],
	['another port', `https://${SITE}:8443`, VISITOR, false],
	['a scheme that is not the web', `ftp://${SITE}`, '127.0.0.1', false],
	['an opaque origin', 'null', VISITOR, false],
]) eq(`origin: ${name} is ${want ? 'accepted' : 'refused'}`, isOwnOrigin(origin, SITE, ip), want);

console.log(failures === 0 ? '\nAll auth tests passed.' : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
