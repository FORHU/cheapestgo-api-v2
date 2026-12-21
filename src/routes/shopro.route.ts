/**
 * SHOPRO sign-in for AirangGo: the routes SHOPRO's integration guide asks the client to have.
 *
 *   GET  /auth/shopro/start       SHOPRO's button opens this. Sends the browser to SHOPRO.
 *   GET  /auth/shopro/callback    SHOPRO sends the browser back here. The registered callback.
 *   GET  /auth/shopro/pending     For the first-visit page: is a sign-in waiting?
 *   POST /auth/shopro/email       First visit: send a code to the address given.
 *   POST /auth/shopro/verify      First visit: check the code, link or make the account.
 *   POST /auth/shopro/link        First visit: attach SHOPRO to the account just signed in to.
 *   POST /auth/shopro/withdrawal  SHOPRO's signed "this person has left SHOPRO" event.
 *
 * Every route answers 404 unless this process serves AirangGo and SHOPRO is configured
 * (`shoproEnabled`). CheapestGo never has them.
 *
 * Errors on the browser legs end at `/login?error=shopro_<category>&ref=<trace>`, the trace id
 * also being in the `oauth_events` row, so a customer reading out the ref finds the record.
 */

import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { randomBytes } from 'crypto';
import { config } from '@/config';
import { authRateLimit } from '@/middleware/rate-limit.middleware';
import { authenticate } from '@/middleware/auth.middleware';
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
import {
    completeCallback, startEmail, verifyEmail, linkSignedIn, pendingSummary, handleWithdrawal,
    traceId, ShoproAccountError, PENDING_TTL_SECONDS, type FinishedSignIn,
} from '@/services/shopro.service';

const router: Router = Router();

const SECURE = config.NODE_ENV === 'production';
/** State, nonce and PKCE verifier for one sign-in, sealed, bound to this browser. */
export const FLOW_COOKIE    = SECURE ? '__Host-shopro_flow' : 'shopro_flow';
/** The first-visit choice waiting for this browser. */
export const PENDING_COOKIE = SECURE ? '__Host-shopro_pending' : 'shopro_pending';
const FLOW_TTL_MS = 10 * 60 * 1000;
const SEAL_FLOW = 'shopro-flow';
const SEAL_PENDING = 'shopro-pending-cookie';

// `lax`: the browser arrives at the callback on a top-level navigation from SHOPRO's domain, and
// a strict cookie is not sent on that hop. The same reasoning, and the same choice, as Google's.
const LAX = { ...BASE_COOKIE_OPTIONS, sameSite: 'lax' as const };
const STRICT = { ...BASE_COOKIE_OPTIONS, sameSite: 'strict' as const };

interface FlowCookie {
    state:      string;
    nonce:      string;
    verifier:   string;
    origin:     string;
    returnPath: string;
    exp:        number;
}

router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!shoproEnabled()) return res.status(404).json({ error: 'not_found' });
    next();
});

const random = (bytes: number) => randomBytes(bytes).toString('base64url');

function loginError(res: Response, origin: string, error: string, trace?: string) {
    const url = new URL('/login', origin);
    url.searchParams.set('error', error);
    if (trace) url.searchParams.set('ref', trace);
    return res.redirect(url.toString());
}

function setSession(res: Response, user: { id: string; email: string; role: string }, sso: string, cookie: typeof LAX | typeof STRICT) {
    const { accessToken } = sessionTokens(user, undefined, { sso });
    res.clearCookie('refresh_token', cookie);
    res.cookie(SESSION_COOKIE, accessToken, { ...cookie, maxAge: SESSION_MAX_AGE_MS });
}

// ── Start ────────────────────────────────────────────────────────────────────

router.get('/start', async (req: Request, res: Response) => {
    const origin = resolveReturnOrigin(originOfRequest(req.headers));
    try {
        const flow: FlowCookie = {
            state:      random(24),
            nonce:      random(24),
            verifier:   random(48), // 64 characters: inside RFC 7636's 43–128
            origin,
            returnPath: safeReturnPath(typeof req.query.returnTo === 'string' ? req.query.returnTo : null),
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
        return loginError(res, origin, `shopro_${category}`, trace);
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

        const outcome = await completeCallback(identity, tokens, flow.returnPath);
        if (outcome.kind === 'signed_in') {
            await recordOAuthEvent({ event: 'shopro_sign_in', userId: outcome.userId, ip: req.ip, detail: { issuer: identity.issuer } });
            setSession(res, outcome.user, outcome.sso, LAX);
            return res.redirect(`${origin}${flow.returnPath}`);
        }

        // First visit: hold the sign-in, and let the person say which account is theirs.
        res.cookie(PENDING_COOKIE, seal(SEAL_PENDING, outcome.pendingId), { ...LAX, maxAge: PENDING_TTL_SECONDS * 1000 });
        return res.redirect(`${origin}/auth/shopro`);
    } catch (err) {
        if (err instanceof ShoproAccountError) {
            return refuse(err.code === 'account_banned' ? 'banned' : err.code === 'staff_account' ? 'staff' : 'failed', { reason: err.code });
        }
        if (err instanceof ShoproError) return refuse(err.category, { message: err.message, ...err.detail });
        return refuse('failed', { message: (err as Error).message });
    }
});

// ── First visit ──────────────────────────────────────────────────────────────

const pendingId = (req: Request) => unseal<string>(SEAL_PENDING, req.cookies?.[PENDING_COOKIE]) ?? undefined;

function accountError(res: Response, err: unknown, next: NextFunction) {
    if (err instanceof ShoproAccountError) {
        const status = err.code === 'pending_missing' ? 410
            : err.code === 'mail_failed' ? 503
            : err.code === 'too_many_attempts' || err.code === 'too_many_codes' ? 429
            : err.code === 'linked_elsewhere' || err.code === 'already_linked' ? 409
            : err.code === 'staff_account' || err.code === 'account_banned' ? 403
            : 400;
        return res.status(status).json({ error: err.code.toUpperCase(), message: err.message });
    }
    return next(err);
}

function signedIn(res: Response, done: FinishedSignIn) {
    res.clearCookie(PENDING_COOKIE, LAX);
    setSession(res, done.user, done.sso, STRICT);
    return res.json({ success: true, returnTo: done.returnPath || '/', linkedExisting: done.linkedExisting });
}

router.get('/pending', async (req: Request, res: Response) => {
    const summary = await pendingSummary(pendingId(req));
    res.set('Cache-Control', 'no-store');
    return res.json(summary ? { pending: true, codeSentTo: summary.email } : { pending: false });
});

router.post('/email', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { email } = await startEmail(pendingId(req), req.body?.email);
        return res.json({ success: true, codeSentTo: email });
    } catch (err) { return accountError(res, err, next); }
});

router.post('/verify', authRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const done = await verifyEmail(pendingId(req), req.body?.code);
        await recordOAuthEvent({ event: 'shopro_sign_in', userId: done.user.id, ip: req.ip, detail: { via: 'email' } });
        return signedIn(res, done);
    } catch (err) { return accountError(res, err, next); }
});

router.post('/link', authRateLimit, authenticate, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const done = await linkSignedIn(pendingId(req), req.user!.sub);
        await recordOAuthEvent({ event: 'shopro_sign_in', userId: done.user.id, ip: req.ip, detail: { via: 'existing_account' } });
        return signedIn(res, done);
    } catch (err) { return accountError(res, err, next); }
});

// ── Withdrawal ───────────────────────────────────────────────────────────────

/**
 * SHOPRO's signed account-withdrawal event.
 *
 * Answered as RFC 8935 push delivery: 202 once the event is handled — including a resend of one
 * already handled — and 400 with `err` when it is refused. A failure on our side is a 500, so
 * SHOPRO retries rather than counting it delivered.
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
            const outcome = await handleWithdrawal(event);
            return res.status(202).json({ outcome });
        } catch (err) {
            await recordOAuthEvent({ event: 'shopro_refuse', ip: req.ip, detail: { step: 'withdrawal', category: 'failed', message: (err as Error).message } });
            return res.status(500).json({ err: 'internal_error', description: 'The event was not handled; send it again.' });
        }
    },
);

export default router;
