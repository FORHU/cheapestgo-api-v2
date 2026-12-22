/**
 * `/admin` guards itself with a path-less `router.use(requireAuth, requireRole('admin'))`, which
 * matches every path beneath it — including the ones it does not define. Express answers that
 * refusal through the error handler rather than falling through to the next match, so anything
 * mounted on a deeper `/admin/*` path *after* `/admin` is unreachable for any role but `admin`.
 *
 * That cost the Support Desk its own role. `landingFor('support_agent')` sends an Agent to
 * `/admin/support`, and every request there answered 403 before `admin-support.route.ts` or the
 * service's ownership rules (ADR-0041, `canWriteIn`) were ever consulted. `/admin/golf` had
 * already been moved above `/admin` for exactly this reason; `/admin/support` had not.
 *
 * This drives the real mount order with each router answering with its own name, so putting
 * `/admin` back on top shows up as a 403 here rather than as a role nobody can use.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express, { type RequestHandler, type ErrorRequestHandler } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const { named, roleGate } = vi.hoisted(() => ({
    named: (name: string): RequestHandler => (_req, res) => { res.json({ handler: name }); },
    /** Stands in for `requireRole`: reads the role off a header and refuses via `next(err)`. */
    roleGate: (...allowed: string[]): RequestHandler => (req, _res, next) => {
        const role = req.header('x-role') ?? 'user';
        if (!allowed.includes(role)) return next(Object.assign(new Error('Forbidden'), { status: 403 }));
        next();
    },
}));

// Each real router is replaced by a one-route stand-in. The mount order under test is the real
// one, imported below; only what sits at the end of each mount is faked.
vi.mock('@/routes/admin.route', () => {
    const r = express.Router();
    r.use(roleGate('admin'));
    r.get('/stats', named('admin:stats'));
    return { default: r };
});
vi.mock('@/routes/admin-support.route', () => {
    const r = express.Router();
    r.use(roleGate('admin', 'support_agent'));
    r.get('/conversations', named('adminSupport:conversations'));
    r.get('/conversations/:id/bookings', named('adminSupport:linkedBookings'));
    return { default: r };
});
vi.mock('@/routes/admin-golf.route', () => {
    const r = express.Router();
    r.get('/courses', named('adminGolf:courses'));
    return { default: r };
});

// Admin-only in its own right (#118/#140), which is exactly why its mount still has to sit
// above `/admin`: were it below, `/admin`'s router would answer first and a request here would
// get that router's 404 for a path it does not define, never reaching this one at all.
vi.mock('@/routes/admin-audit.route', () => {
    const r = express.Router();
    r.use(roleGate('admin'));
    r.get('/', named('adminAudit:list'));
    return { default: r };
});

// The lounge log guards itself with `suppliers.view`, which more roles than `admin` hold.
vi.mock('@/routes/admin-lounges.route', () => {
    const r = express.Router();
    r.get('/log', named('adminLounges:log'));
    return { default: r };
});

// Two routers from one module (#105/#125): the admin half under `/admin/staff/invitations`,
// which is subject to the same ordering rule as everything else here, and the public half under
// `/auth/staff`, which is how an invited person accepts before they have an account at all.
vi.mock('@/routes/staff-invitations.route', () => {
    const admin = express.Router();
    admin.use(roleGate('admin'));
    admin.get('/', named('staffInvitations:list'));
    const pub = express.Router();
    pub.post('/accept', named('staffInvitations:accept'));
    return { staffInvitationsAdminRouter: admin, staffInvitationsPublicRouter: pub };
});

// Everything else this module mounts, stubbed so importing it does not pull in the world.
for (const m of [
    'auth.route', 'users.route', 'bookings.route', 'hotels.route', 'flights.route',
    'airports.route', 'destinations.route', 'exchange-rates.route', 'internal.route',
    'vouchers.route', 'golf.route', 'photos.route', 'chat.route', 'referrals.route', 'mobile.route',
    'weather.route', 'invoices.route', 'price-alerts.route', 'saved-trips.route',
    'support.route', 'autocomplete.route', 'google.route', 'email.route', 'cron.route',
    // Mounted path-less, so it is in this list for the usual reason and one extra: unstubbed
    // it opens a Redis client at import, which outlives the server this suite closes.
    'oauth.route',
    // Same reason: it reaches Redis and the mailer at import.
    'shopro.route',
]) {
    vi.doMock(`@/routes/${m}`, () => ({ default: express.Router() }));
}

let server: Server;
let base = '';

beforeAll(async () => {
    const { default: api } = await import('@/routes/index');
    const app = express();
    app.use('/api/v2', api);
    const onError: ErrorRequestHandler = (err, _q, res, _n) =>
        void res.status(err.status ?? 500).json({ error: err.message });
    app.use(onError);
    await new Promise<void>(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

async function call(path: string, role: string) {
    const res = await fetch(base + path, { headers: { 'x-role': role } });
    return { status: res.status, body: await res.json() as { handler?: string; error?: string } };
}

describe('/admin mount order', () => {
    it('lets a Support Agent reach the Support Desk', async () => {
        // The whole point of the role. A 403 here means `/admin` is shadowing it again.
        const res = await call('/admin/support/conversations', 'support_agent');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('adminSupport:conversations');
    });

    it('lets a Support Agent read the bookings linked to a conversation', async () => {
        // How an Agent answers "is my reservation confirmed?" without a bookings browser.
        const res = await call('/admin/support/conversations/abc/bookings', 'support_agent');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('adminSupport:linkedBookings');
    });

    it('still refuses a Support Agent the rest of the back office', async () => {
        const res = await call('/admin/stats', 'support_agent');
        expect(res.status).toBe(403);
        expect(res.body.handler).toBeUndefined();
    });

    it('refuses a customer the Support Desk', async () => {
        expect((await call('/admin/support/conversations', 'user')).status).toBe(403);
    });

    it('reaches the audit log, rather than /admin answering for a path it does not define', async () => {
        // The failure this catches is quiet: below `/admin`, this returns that router's 404 and
        // the audit viewer simply has no data, with nothing anywhere saying why.
        const res = await call('/admin/audit-logs', 'admin');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('adminAudit:list');
    });

    it('reaches staff invitations, rather than /admin answering for a path it does not define', async () => {
        const res = await call('/admin/staff/invitations', 'admin');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('staffInvitations:list');
    });

    it('reaches the lounge log, rather than /admin answering for a path it does not define', async () => {
        const res = await call('/admin/lounges/log', 'finance_manager');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('adminLounges:log');
    });

    it('keeps /admin/golf reachable, as its own mount already ensured', async () => {
        const res = await call('/admin/golf/courses', 'support_agent');
        expect(res.status).toBe(200);
        expect(res.body.handler).toBe('adminGolf:courses');
    });

    it('still serves an admin everything', async () => {
        expect((await call('/admin/stats', 'admin')).body.handler).toBe('admin:stats');
        expect((await call('/admin/support/conversations', 'admin')).body.handler)
            .toBe('adminSupport:conversations');
    });
});
