/**
 * "Fake SHOPRO" — a stand-in for SHOPRO's central sign-in, for trying AirangGo's SHOPRO sign-in
 * locally before SHOPRO's QA realm is available to us.
 *
 * The other direction from `tools/fake-partner`, which is a fake SHOPRO *client* of our provider.
 * This one is a fake SHOPRO *provider*: the Keycloak realm SHOPRO's guide points AirangGo at,
 * reduced to what that guide uses.
 *
 *   - discovery and a published key set, under /realms/shopro
 *   - authorize with a sign-in and consent screen, remembering both in a cookie (repeat sign-in)
 *   - a token endpoint that checks the client secret, the exact callback and the PKCE verifier
 *   - refresh, with a switch to make SHOPRO refuse it (session ended centrally)
 *   - SHOPRO's own home page with the "go to AirangGo" button, which opens our start route
 *   - a button that sends a signed withdrawal event for the signed-in member
 *
 * No dependencies. Run beside api-v2 and app-v2:
 *
 *   node tools/fake-shopro/server.mjs
 *
 * It prints the four SHOPRO_* values to give api-v2. Environment: PORT (default 4600),
 * AIRANGGO_API (default http://localhost:4000/api/v2), REDIRECT_URI (default that API's callback).
 */

import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign as rawSign } from 'node:crypto';

const PORT          = Number(process.env.PORT ?? 4600);
const BASE          = `http://localhost:${PORT}`;
const ISSUER        = `${BASE}/realms/shopro`;
const AIRANGGO_API  = process.env.AIRANGGO_API ?? 'http://localhost:4000/api/v2';
const REDIRECT_URI  = process.env.REDIRECT_URI ?? `${AIRANGGO_API}/auth/shopro/callback`;
const CLIENT_ID     = 'airanggo-web';
const CLIENT_SECRET = 'fake-shopro-secret';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = randomBytes(6).toString('hex');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' };

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
function signJwt(claims, ttl = 300) {
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', typ: 'JWT', kid: KID });
    const body = b64({ iat: now, exp: now + ttl, ...claims });
    const sig = rawSign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
}

const codes = new Map();     // code -> { challenge, redirectUri, nonce, sub }
const refreshes = new Map(); // refresh token -> sub
let refuseRefresh = false;

const cookies = (req) => Object.fromEntries((req.headers.cookie ?? '').split(';').map(c => c.trim().split('=')).filter(([k]) => k));
const html = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>SHOPRO (fake)</title>
<style>body{font-family:system-ui;max-width:420px;margin:48px auto;padding:0 16px}button,a.btn{display:block;width:100%;padding:12px;margin:8px 0;border-radius:8px;border:1px solid #ccc;background:#111;color:#fff;font-size:16px;text-align:center;text-decoration:none}input{width:100%;padding:10px;font-size:16px;box-sizing:border-box}.muted{color:#666;font-size:13px}</style>
<h1>SHOPRO <small class="muted">(fake, local)</small></h1>${body}`);
};
const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readForm = async (req) => { let raw = ''; for await (const c of req) raw += c; return new URLSearchParams(raw); };

createServer(async (req, res) => {
    const url = new URL(req.url, BASE);
    const member = cookies(req).shopro_member;

    if (url.pathname === '/') {
        return html(res, member
            ? `<p>Signed in to SHOPRO as <b>${member}</b>.</p>
               <a class="btn" id="go-airanggo" href="${AIRANGGO_API}/auth/shopro/start">AirangGo로 이동 / Go to AirangGo</a>
               <form method="post" action="/withdraw"><button id="withdraw">SHOPRO 탈퇴 (send withdrawal event)</button></form>
               <form method="post" action="/toggle-refresh"><button>${refuseRefresh ? 'Allow' : 'Refuse'} session refresh</button></form>
               <form method="post" action="/logout"><button>Sign out of SHOPRO</button></form>`
            : `<p>Not signed in.</p><a class="btn" href="/login?next=/">Sign in to SHOPRO</a>
               <a class="btn" id="go-airanggo" href="${AIRANGGO_API}/auth/shopro/start">AirangGo로 이동 / Go to AirangGo</a>`);
    }

    if (url.pathname === '/realms/shopro/.well-known/openid-configuration') {
        return json(res, 200, {
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
            token_endpoint:         `${ISSUER}/protocol/openid-connect/token`,
            jwks_uri:               `${ISSUER}/protocol/openid-connect/certs`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        });
    }
    if (url.pathname === '/realms/shopro/protocol/openid-connect/certs') return json(res, 200, { keys: [jwk] });

    if (url.pathname === '/login' && req.method === 'GET') {
        return html(res, `<form method="post" action="/login"><input type="hidden" name="next" value="${url.searchParams.get('next') ?? '/'}">
            <label>SHOPRO member id<input name="member" id="member" value="member-${randomBytes(3).toString('hex')}"></label>
            <button id="shopro-sign-in">Sign in</button></form>`);
    }
    if (url.pathname === '/login' && req.method === 'POST') {
        const form = await readForm(req);
        res.writeHead(302, { 'Set-Cookie': `shopro_member=${encodeURIComponent(form.get('member'))}; Path=/; HttpOnly`, Location: form.get('next') || '/' });
        return res.end();
    }
    if (url.pathname === '/logout') {
        res.writeHead(302, { 'Set-Cookie': 'shopro_member=; Path=/; Max-Age=0', Location: '/' });
        return res.end();
    }
    if (url.pathname === '/toggle-refresh') { refuseRefresh = !refuseRefresh; res.writeHead(302, { Location: '/' }); return res.end(); }

    if (url.pathname === '/realms/shopro/protocol/openid-connect/auth') {
        const p = url.searchParams;
        if (p.get('client_id') !== CLIENT_ID || p.get('redirect_uri') !== REDIRECT_URI) {
            return html(res, `<p>Invalid client or redirect_uri (no redirect, as Keycloak does).</p>`, 400);
        }
        if (!member) return html(res, `<p>AirangGo wants you to sign in with SHOPRO.</p><a class="btn" href="/login?next=${encodeURIComponent(url.pathname + url.search)}">Sign in to SHOPRO</a>`);
        const consented = cookies(req)[`consent_${CLIENT_ID}`] === '1';
        if (!consented && p.get('consent') !== 'yes' && p.get('consent') !== 'no') {
            const yes = new URL(url); yes.searchParams.set('consent', 'yes');
            const no = new URL(url); no.searchParams.set('consent', 'no');
            return html(res, `<p><b>AirangGo</b> would like to use your SHOPRO account to sign you in.</p>
                <p class="muted">Consent text v1 (placeholder for the copy AirangGo provides).</p>
                <a class="btn" id="consent-yes" href="${yes.pathname + yes.search}">동의 / Agree</a>
                <a class="btn" id="consent-no" style="background:#fff;color:#111" href="${no.pathname + no.search}">거부 / Decline</a>`);
        }
        const back = new URL(REDIRECT_URI);
        back.searchParams.set('state', p.get('state'));
        back.searchParams.set('iss', ISSUER);
        const headers = { Location: '' };
        if (p.get('consent') === 'no') {
            back.searchParams.set('error', 'access_denied');
        } else {
            const code = randomBytes(16).toString('hex');
            codes.set(code, { challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri'), nonce: p.get('nonce'), sub: `sub-${member}` });
            back.searchParams.set('code', code);
            headers['Set-Cookie'] = `consent_${CLIENT_ID}=1; Path=/; HttpOnly`;
        }
        headers.Location = back.toString();
        res.writeHead(302, headers);
        return res.end();
    }

    if (url.pathname === '/realms/shopro/protocol/openid-connect/token' && req.method === 'POST') {
        const form = await readForm(req);
        const basic = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString().split(':').map(decodeURIComponent);
        const [id, secret] = basic[0] ? basic : [form.get('client_id'), form.get('client_secret')];
        if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return json(res, 401, { error: 'invalid_client' });

        const issue = (sub, nonce) => {
            const refresh = randomBytes(16).toString('hex');
            refreshes.set(refresh, sub);
            return json(res, 200, {
                access_token: signJwt({ iss: ISSUER, sub, aud: 'account', azp: CLIENT_ID }),
                id_token: signJwt({ iss: ISSUER, sub, aud: CLIENT_ID, azp: CLIENT_ID, ...(nonce ? { nonce } : {}) }),
                refresh_token: refresh, token_type: 'Bearer', expires_in: 300,
            });
        };
        if (form.get('grant_type') === 'authorization_code') {
            const grant = codes.get(form.get('code'));
            codes.delete(form.get('code'));
            const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
            if (!grant || grant.redirectUri !== form.get('redirect_uri') || grant.challenge !== challenge) {
                return json(res, 400, { error: 'invalid_grant' });
            }
            return issue(grant.sub, grant.nonce);
        }
        if (form.get('grant_type') === 'refresh_token') {
            const sub = refreshes.get(form.get('refresh_token'));
            refreshes.delete(form.get('refresh_token'));
            if (!sub || refuseRefresh) return json(res, 400, { error: 'invalid_grant', error_description: 'Session not active' });
            return issue(sub, null);
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (url.pathname === '/withdraw' && req.method === 'POST' && member) {
        const event = signJwt({
            iss: ISSUER, aud: CLIENT_ID, jti: randomBytes(8).toString('hex'),
            events: { 'https://shopro.co.kr/events/account-withdrawn': { subject: { sub: `sub-${member}` } } },
        });
        const answer = await fetch(`${AIRANGGO_API}/auth/shopro/withdrawal`, {
            method: 'POST', headers: { 'Content-Type': 'application/secevent+jwt' }, body: event,
        }).then(async r => `${r.status} ${await r.text()}`).catch(e => `failed: ${e}`);
        return html(res, `<p>Withdrawal event sent for <b>${member}</b>.</p><p id="withdraw-answer">AirangGo answered: <code>${answer}</code></p><a class="btn" href="/">Back</a>`);
    }

    json(res, 404, { error: 'not_found' });
}).listen(PORT, () => {
    console.log(`Fake SHOPRO on ${BASE}. Give api-v2:`);
    console.log(`  SHOPRO_ISSUER=${ISSUER}`);
    console.log(`  SHOPRO_CLIENT_ID=${CLIENT_ID}`);
    console.log(`  SHOPRO_CLIENT_SECRET=${CLIENT_SECRET}`);
    console.log(`  SHOPRO_REDIRECT_URI=${REDIRECT_URI}`);
    console.log('  BRAND_NAME=AirangGo');
});
