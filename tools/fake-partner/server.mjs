/**
 * "Fake Shopro" — a standalone partner site, for testing the OIDC provider end to end.
 *
 * ## Why this exists, and why it is not a route in app-v2
 *
 * A provider tested only with a client we wrote proves nothing: our own client would happily
 * work around our own bugs. This drives the flow the way Shopro's will — **a different origin,
 * a different port, its own cookie jar** — so the cross-origin redirect and the session-cookie
 * behaviour are genuinely exercised rather than assumed.
 *
 * That matters here specifically. The session cookie is `__Host-` prefixed and therefore
 * host-only, so whether a signed-in user is recognised at `/oauth/authorize` depends on which
 * host serves it. Running this on its own origin is what makes that visible.
 *
 * ## No dependencies
 *
 * Node 24 has `fetch`, `crypto.subtle` and an HTTP server, which is the whole protocol. The
 * conformance claim this backs is "a client that follows the RFCs works against us
 * unmodified" — so the flow here is written straight from RFC 7636 and the discovery
 * document, taking nothing from the server's own source. It reads the endpoints out of
 * `/.well-known/openid-configuration` and verifies the ID token against the published JWKS,
 * exactly as a library would.
 *
 *   node tools/fake-partner/server.mjs
 *
 * Environment: ISSUER, CLIENT_ID, CLIENT_SECRET, PORT (default 4500).
 */

import { createServer } from 'node:http';
import { randomBytes, createHash, createPublicKey, createVerify } from 'node:crypto';

const PORT          = Number(process.env.PORT ?? 4500);
const ISSUER        = process.env.ISSUER        ?? 'http://localhost:4000/api/v2';
const CLIENT_ID     = process.env.CLIENT_ID     ?? 'fake-partner';
const CLIENT_SECRET = process.env.CLIENT_SECRET ?? '';
const REDIRECT_URI  = `http://localhost:${PORT}/callback`;

/** In-flight logins, keyed by `state`. A real partner would use its own session store. */
const pending = new Map();

const b64url = buf => Buffer.from(buf).toString('base64url');

async function discover() {
    const res = await fetch(`${ISSUER}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`Discovery failed: ${res.status}. Is OIDC_PRIVATE_KEY set on the API?`);
    return res.json();
}

/**
 * Verify an ID token against the published JWKS, by hand.
 *
 * The signature check is the entire point of RS256 — without it a partner is trusting a
 * string. Doing it from the JWKS, rather than from anything the server told us out of band,
 * is what proves a third party can.
 */
async function verifyIdToken(idToken, jwksUri) {
    const [headerB64, payloadB64, signatureB64] = idToken.split('.');
    const header  = JSON.parse(Buffer.from(headerB64,  'base64url'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url'));

    if (header.alg !== 'RS256') throw new Error(`Unexpected alg: ${header.alg}`);

    const { keys } = await (await fetch(jwksUri)).json();
    const jwk = keys.find(k => k.kid === header.kid) ?? keys[0];
    if (!jwk) throw new Error('No key in the JWKS');

    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const ok  = createVerify('RSA-SHA256')
        .update(`${headerB64}.${payloadB64}`)
        .verify(key, Buffer.from(signatureB64, 'base64url'));

    if (!ok)                        throw new Error('Signature did not verify against the JWKS');
    if (payload.iss !== ISSUER)     throw new Error(`Wrong issuer: ${payload.iss}`);
    if (payload.aud !== CLIENT_ID)  throw new Error(`Wrong audience: ${payload.aud}`);
    if (payload.exp * 1000 < Date.now()) throw new Error('Token has expired');

    return { payload, verified: true, kid: header.kid };
}

const page = body => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Fake Shopro</title>
<style>
  body{font:16px/1.6 system-ui,sans-serif;max-width:46rem;margin:4rem auto;padding:0 1.5rem;background:#0b0d12;color:#e6e9ef}
  h1{font-size:1.4rem;letter-spacing:-.01em} a.btn{display:inline-block;background:#3b82f6;color:#fff;padding:.7rem 1.2rem;border-radius:.5rem;text-decoration:none;font-weight:600}
  pre{background:#151925;padding:1rem;border-radius:.5rem;overflow:auto;font-size:13px;border:1px solid #232838}
  .ok{color:#4ade80;font-weight:600} .bad{color:#f87171;font-weight:600}
  table{border-collapse:collapse;width:100%} td{padding:.35rem .6rem;border-bottom:1px solid #232838;vertical-align:top}
  td:first-child{color:#8b93a7;white-space:nowrap;width:11rem}
</style></head><body>${body}</body></html>`;

const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const send = (status, html) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(page(html)); };

    try {
        if (url.pathname === '/') {
            return send(200, `
                <h1>Fake Shopro</h1>
                <p>Stands in for <code>shopro.co.kr</code> while the real integration is built.
                   This is a different origin from the API on purpose.</p>
                <p><a class="btn" href="/login">Continue with AirangGo</a></p>
                <table>
                  <tr><td>Issuer</td><td><code>${ISSUER}</code></td></tr>
                  <tr><td>client_id</td><td><code>${CLIENT_ID}</code></td></tr>
                  <tr><td>redirect_uri</td><td><code>${REDIRECT_URI}</code></td></tr>
                </table>`);
        }

        if (url.pathname === '/login') {
            const meta = await discover();

            // RFC 7636: a fresh verifier per attempt, and only its hash leaves this process.
            const verifier  = b64url(randomBytes(32));
            const challenge = b64url(createHash('sha256').update(verifier, 'ascii').digest());
            const state     = b64url(randomBytes(16));
            const nonce     = b64url(randomBytes(16));

            pending.set(state, { verifier, nonce, meta });

            const authorize = new URL(meta.authorization_endpoint);
            authorize.searchParams.set('response_type', 'code');
            authorize.searchParams.set('client_id',     CLIENT_ID);
            authorize.searchParams.set('redirect_uri',  REDIRECT_URI);
            authorize.searchParams.set('scope',         'openid email profile');
            authorize.searchParams.set('state',         state);
            authorize.searchParams.set('nonce',         nonce);
            authorize.searchParams.set('code_challenge', challenge);
            authorize.searchParams.set('code_challenge_method', 'S256');

            res.writeHead(302, { location: authorize.toString() });
            return res.end();
        }

        if (url.pathname === '/callback') {
            const error = url.searchParams.get('error');
            if (error) {
                return send(400, `<h1 class="bad">Refused</h1><pre>${error}\n${url.searchParams.get('error_description') ?? ''}</pre><p><a href="/">Start again</a></p>`);
            }

            const state = url.searchParams.get('state');
            const entry = pending.get(state);
            // An unknown state is a response to a request this process never made — CSRF, or
            // a stale tab. Either way there is no verifier for it.
            if (!entry) return send(400, '<h1 class="bad">Unknown state</h1><p>No login is in flight for this response.</p>');
            pending.delete(state);

            const { verifier, nonce, meta } = entry;

            const tokenRes = await fetch(meta.token_endpoint, {
                method:  'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body:    new URLSearchParams({
                    grant_type:    'authorization_code',
                    code:          url.searchParams.get('code') ?? '',
                    redirect_uri:  REDIRECT_URI,
                    client_id:     CLIENT_ID,
                    client_secret: CLIENT_SECRET,
                    code_verifier: verifier,
                }),
            });

            const tokens = await tokenRes.json();
            if (!tokenRes.ok) {
                return send(400, `<h1 class="bad">Token exchange failed</h1><pre>${JSON.stringify(tokens, null, 2)}</pre>`);
            }

            const { payload, verified, kid } = await verifyIdToken(tokens.id_token, meta.jwks_uri);
            if (payload.nonce !== nonce) throw new Error('nonce did not match the one sent');

            const userinfo = await (await fetch(meta.userinfo_endpoint, {
                headers: { authorization: `Bearer ${tokens.access_token}` },
            })).json();

            return send(200, `
                <h1 class="ok">Signed in</h1>
                <table>
                  <tr><td>Signature</td><td class="ok">verified against JWKS (kid ${kid})</td></tr>
                  <tr><td>nonce</td><td class="ok">matched</td></tr>
                  <tr><td>sub</td><td><code>${payload.sub}</code></td></tr>
                  <tr><td>email</td><td><code>${payload.email ?? '—'}</code></td></tr>
                  <tr><td>email_verified</td><td><code>${payload.email_verified ?? '—'}</code></td></tr>
                  <tr><td>name</td><td><code>${payload.name ?? '—'}</code></td></tr>
                  <tr><td>scope</td><td><code>${tokens.scope}</code></td></tr>
                </table>
                <h2>userinfo</h2><pre>${JSON.stringify(userinfo, null, 2)}</pre>
                <h2>id_token claims</h2><pre>${JSON.stringify(payload, null, 2)}</pre>
                <p><a href="/">Again</a> — the consent screen should not reappear.</p>`);
        }

        send(404, '<h1>Not found</h1>');
    } catch (err) {
        send(500, `<h1 class="bad">Failed</h1><pre>${err.stack ?? err.message}</pre>`);
    }
});

server.listen(PORT, () => {
    console.log(`Fake Shopro on http://localhost:${PORT}`);
    console.log(`  issuer:       ${ISSUER}`);
    console.log(`  client_id:    ${CLIENT_ID}`);
    console.log(`  redirect_uri: ${REDIRECT_URI}`);
    if (!CLIENT_SECRET) console.log('\n  CLIENT_SECRET is empty — the token exchange will fail until it is set.');
});
