/**
 * SHOPRO sign-in for AirangGo: the routes SHOPRO's integration guide asks the client to have.
 *
 *   GET  /auth/shopro/start       SHOPRO's Travel button opens this. Sends the browser to SHOPRO.
 *                                 `?returnTo=/path` is where AirangGo opens afterwards.
 *                                 `?connect=1` from account settings: attach SHOPRO to the account
 *                                 signed in to (see shopro.service, "Who the person is").
 *   GET  /auth/shopro/callback    SHOPRO sends the browser back here. The registered callback.
 *   POST /auth/shopro/withdrawal  SHOPRO's signed "this person has left SHOPRO" event.
 *
 * Every route answers 404 unless this process serves AirangGo and SHOPRO is configured
 * (`shoproEnabled`). CheapestGo never has them.
 *
 * Errors on the browser legs end at `/login?error=shopro_<category>&ref=<trace>`, the trace id
 * also being in the `oauth_events` row, so a customer reading out the ref finds the record.
 */

import { isEmailVerified } from '@/services/emailConfirmation.service';
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { randomBytes } from 'crypto';
import { config } from '@/config';
import { optionalAuth } from '@/middleware/auth.middleware';
import { BASE_COOKIE_OPTIONS, SESSION_COOKIE, SESSION_MAX_AGE_MS } from '@/lib/auth/cookie';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { challengeFor } from '@/lib/auth/pkce';
import { seal, unseal } from '@/lib/auth/sealed';
import { recordOAuthEvent } from '@/lib/auth/oauthClients';
import { originOfRequest, resolveReturnOrigin, safeReturnPath } from '@/lib/auth/returnOrigin';
import {
    authorizeUrl, exchangeCode, shoproEnabled, shoproSettings, verifyIdToken, verifySignedEvent,
    ShoproError,
} from '@/lib/auth/shopro';
import { completeCallback, handleWithdrawal, traceId, ShoproAccountError } from '@/services/shopro.service';

const router: Router = Router();

const SECURE = config.NODE_ENV === 'production';
/** State, nonce and PKCE verifier for one sign-in, sealed, bound to this browser. */
export const FLOW_COOKIE    = SECURE ? '__Host-shopro_flow' : 'shopro_flow';
const FLOW_TTL_MS = 10 * 60 * 1000;
const SEAL_FLOW = 'shopro-flow';

// `lax`: the browser arrives at the callback on a top-level navigation from SHOPRO's domain, and
// a strict cookie is not sent on that hop. The same reasoning, and the same choice, as Google's.
const LAX = { ...BASE_COOKIE_OPTIONS, sameSite: 'lax' as const };

interface FlowCookie {
    state:      string;
    nonce:      string;
    verifier:   string;
    origin:     string;
    returnPath: string;
    /** Set when the person started from "Connect SHOPRO": the account to attach SHOPRO to. */
    linkTo?:    string;
    exp:        number;
}

router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!shoproEnabled()) return res.status(404).json({ error: 'not_found' });
    next();
});

const random = (bytes: number) => randomBytes(bytes).toString('base64url');

/** Where a failed sign-in ends: the sign-in page, or account settings for "Connect SHOPRO". */
function loginError(res: Response, origin: string, error: string, trace?: string, page = '/login') {
    const url = new URL(page, origin);
    url.searchParams.set('error', error);
    if (trace) url.searchParams.set('ref', trace);
    return res.redirect(url.toString());
}

function setSession(res: Response, user: { id: string; email: string; role: string }, sso: string, cookie: typeof LAX) {
    const { accessToken } = sessionTokens(user, undefined, { sso });
    res.clearCookie('refresh_token', cookie);
    res.cookie(SESSION_COOKIE, accessToken, { ...cookie, maxAge: SESSION_MAX_AGE_MS });
}

// ── Start ────────────────────────────────────────────────────────────────────

router.get('/start', optionalAuth, async (req: Request, res: Response) => {
    const origin = resolveReturnOrigin(originOfRequest(req.headers));
    // "Connect SHOPRO" is pressed on our own site, so the session cookie arrives here even though
    // it is strict; the account it names is the one SHOPRO will be attached to.
    const connect = req.query.connect === '1';
    if (connect && !req.user) return loginError(res, origin, 'shopro_connect_signed_out');
    // Connecting lets SHOPRO open this account from then on, so only an account whose address
    // has been proved may be connected: an unconfirmed one may have been made by somebody who
    // typed another person's address (emailConfirmation.service).
    if (connect && !await isEmailVerified(req.user!.sub)) {
        return loginError(res, origin, 'shopro_unconfirmed', undefined, '/account');
    }
    try {
        const flow: FlowCookie = {
            state:      random(24),
            nonce:      random(24),
            verifier:   random(48), // 64 characters: inside RFC 7636's 43–128
            origin,
            returnPath: safeReturnPath(typeof req.query.returnTo === 'string' ? req.query.returnTo : null),
            ...(connect ? { linkTo: req.user!.sub } : {}),
            exp:        Date.now() + FLOW_TTL_MS,
        };

        const target = await authorizeUrl({
            state:         flow.state,
            nonce:         flow.nonce,
            codeChallenge: challengeFor(flow.verifier),
        });

        res.cookie(FLOW_COOKIE, seal(SEAL_FLOW, flow), { ...LAX, maxAge: FLOW_TTL_MS });
        return res.redirect(target);
    } catch (err) {
        const trace = traceId();
        const category = err instanceof ShoproError ? err.category : 'unavailable';
        await recordOAuthEvent({ event: 'shopro_refuse', ip: req.ip, detail: { step: 'start', category, trace, message: (err as Error).message } });
        return loginError(res, origin, `shopro_${category}`, trace);
    }
});

// ── Callback ─────────────────────────────────────────────────────────────────

/** SHOPRO's `error` values that mean the person, not the system, said no. */
const PERSON_DECLINED = new Set(['access_denied', 'consent_required', 'login_required', 'interaction_required']);

router.get('/callback', async (req: Request, res: Response) => {
    const flow = unseal<FlowCookie>(SEAL_FLOW, req.cookies?.[FLOW_COOKIE]);
    // Single use, whatever happens next.
    res.clearCookie(FLOW_COOKIE, LAX);

    const origin = flow?.origin ?? resolveReturnOrigin(originOfRequest(req.headers));
    const trace = traceId();
    const refuse = async (category: string, detail: Record<string, unknown> = {}) => {
        await recordOAuthEvent({ event: 'shopro_refuse', ip: req.ip, detail: { step: 'callback', category, trace, ...detail } });
        return loginError(res, origin, `shopro_${category}`, trace, flow?.linkTo ? '/account' : '/login');
    };

    const { code, state, error, iss } = req.query as Record<string, string | undefined>;

    // State first: until it matches, nothing in this request is known to answer a sign-in this
    // browser started — not even an error.
    if (!flow || flow.exp < Date.now() || typeof state !== 'string' || state !== flow.state) {
        return refuse('state', { had_cookie: Boolean(flow) });
    }
    // RFC 9207: when the provider names itself in the response, it must be the provider we asked.
    if (iss !== undefined && iss !== shoproSettings()!.issuer) {
        return refuse('config', { reason: 'issuer_mismatch' });
    }
    if (error) {
        return refuse(PERSON_DECLINED.has(error) ? 'denied' : 'config', { error });
    }
    if (typeof code !== 'string' || !code) return refuse('state', { reason: 'no_code' });

    try {
        const tokens = await exchangeCode(code, flow.verifier);
        const identity = await verifyIdToken(tokens.id_token, flow.nonce);

        const done = await completeCallback(identity, tokens, { linkTo: flow.linkTo });
        if (done.created) {
            await recordOAuthEvent({ event: 'shopro_linked', userId: done.user.id, ip: req.ip, detail: { issuer: identity.issuer, created_user: true } });
        }
        if (flow.linkTo) {
            await recordOAuthEvent({ event: 'shopro_linked', userId: done.user.id, ip: req.ip, detail: { issuer: identity.issuer, created_user: false, merged: done.merged } });
            const back = new URL(`${origin}${flow.returnPath || '/account'}`);
            back.searchParams.set('shopro', done.merged ? 'merged' : 'connected');
            return res.redirect(back.toString());
        }
        await recordOAuthEvent({ event: 'shopro_sign_in', userId: done.user.id, ip: req.ip, detail: { issuer: identity.issuer, created_user: done.created } });
        setSession(res, done.user, done.sso!, LAX);
        return res.redirect(`${origin}${flow.returnPath}`);
    } catch (err) {
        if (err instanceof ShoproAccountError) {
            const category = err.code === 'account_banned' ? 'banned'
                : err.code === 'staff_account' ? 'staff'
                : err.code === 'linked_elsewhere' || err.code === 'already_linked' ? err.code
                : 'failed';
            return refuse(category, { reason: err.code });
        }
        if (err instanceof ShoproError) return refuse(err.category, { message: err.message, ...err.detail });
        return refuse('failed', { message: (err as Error).message });
    }
});

// ── Withdrawal ───────────────────────────────────────────────────────────────

/**
 * SHOPRO's signed account-withdrawal event.
 *
 * SHOPRO marks a deletion request completed only on HTTP 200 with
 * `{ "eventId": "<the token's jti>", "status": "completed" }` (SHOPRO, 2026-12-31). That is sent
 * once the deletion has really finished, and again for a resend of an event already finished, so
 * a retry of a request SHOPRO still shows as pending completes it. A member with no account here
 * has nothing to delete, so that is complete too.
 *
 * Anything else means "not done": 400 with `err` when the event cannot be verified (signature,
 * issuer, audience, shape), 503 when SHOPRO's keys could not be fetched, and 500 when handling
 * failed part way, so SHOPRO sends it again.
 *
 * The event may arrive as the bare signed token (`application/secevent+jwt`) or wrapped in JSON
 * or a form under one of the names partners commonly use.
 */
router.post(
    '/withdrawal',
    express.text({ type: ['application/secevent+jwt', 'application/jwt', 'text/plain'], limit: '64kb' }),
    async (req: Request, res: Response) => {
        const body = req.body as unknown;
        const token = typeof body === 'string'
            ? body.trim()
            : body && typeof body === 'object'
                ? ['set', 'token', 'event', 'logout_token', 'jwt']
                    .map(k => (body as Record<string, unknown>)[k])
                    .find((v): v is string => typeof v === 'string')
                : undefined;

        let event;
        try {
            event = await verifySignedEvent(token);
        } catch (err) {
            const category = err instanceof ShoproError ? err.category : 'invalid';
            await recordOAuthEvent({ event: 'shopro_refuse', ip: req.ip, detail: { step: 'withdrawal', category, message: (err as Error).message } });
            if (category === 'unavailable') {
                return res.status(503).json({ err: 'temporarily_unavailable', description: 'Could not fetch SHOPRO keys.' });
            }
            return res.status(400).json({
                err: category === 'config' ? 'invalid_audience' : 'invalid_request',
                description: 'The event could not be verified.',
            });
        }

        try {
            await handleWithdrawal(event);
            return res.status(200).json({ eventId: event.id, status: 'completed' });
        } catch (err) {
            await recordOAuthEvent({ event: 'shopro_refuse', ip: req.ip, detail: { step: 'withdrawal', category: 'failed', message: (err as Error).message } });
            return res.status(500).json({ err: 'internal_error', description: 'The event was not handled; send it again.' });
        }
    },
);

export default router;
