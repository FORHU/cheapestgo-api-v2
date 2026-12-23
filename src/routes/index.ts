import { canonicalBrandName } from '@/lib/brand';
import { databaseReady } from '@/lib/observability/readiness';
import { mount } from '@/lib/observability/request';
import { Router } from 'express';
import authRoutes          from './auth.route';
import oauthRoutes         from './oauth.route';
import shoproRoutes        from './shopro.route';
import flightRoutes        from './flights.route';
import hotelRoutes         from './hotels.route';
import bookingRoutes       from './bookings.route';
import exchangeRatesRoutes from './exchange-rates.route';
import airportsRoutes      from './airports.route';
import usersRoutes         from './users.route';
import cronRoutes          from './cron.route';
import internalRoutes      from './internal.route';
import { adminAi, internalAi } from './ai-workspace.route';
import voucherRoutes       from './vouchers.route';
import adminRoutes         from './admin.route';
import photosRoutes        from './photos.route';
import chatRoutes          from './chat.route';
import referralsRoutes     from './referrals.route';
import mobileRoutes        from './mobile.route';
import weatherRoutes       from './weather.route';
import invoicesRoutes      from './invoices.route';
import priceAlertsRoutes   from './price-alerts.route';
import savedTripsRoutes    from './saved-trips.route';
import supportRoutes       from './support.route';
import adminSupportRoutes  from './admin-support.route';
import autocompleteRoutes  from './autocomplete.route';
import googleRoutes        from './google.route';
import emailRoutes         from './email.route';
import golfRoutes          from './golf.route';
import adminGolfRoutes     from './admin-golf.route';
import monitoringRoutes from './admin-monitoring.route';
import adminOperationsRoutes from './admin-operations.route';
import adminAuditRoutes    from './admin-audit.route';
import adminLoungesRoutes  from './admin-lounges.route';
import { staffInvitationsAdminRouter, staffInvitationsPublicRouter } from './staff-invitations.route';

const router: Router = Router();

router.get('/health', (_req, res) => {
    const brand = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
    res.set('Cache-Control', 'no-store').json({ status: 'ok', brand, timestamp: new Date().toISOString() });
});

router.get('/health/ready', async (_req, res) => {
    const ready = await databaseReady();
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' });
});

// SHOPRO sign-in (AirangGo only; every route 404s elsewhere). Before `/auth` so its paths are its own.
mount(router, '/auth/shopro',    shoproRoutes);
mount(router, '/auth',           authRoutes);
mount(router, '/auth/staff',     staffInvitationsPublicRouter);
mount(router, '/flights',        flightRoutes);
mount(router, '/hotels',         hotelRoutes);
mount(router, '/bookings',       bookingRoutes);
mount(router, '/exchange-rates', exchangeRatesRoutes);
mount(router, '/airports',       airportsRoutes);
mount(router, '/users',          usersRoutes);
mount(router, '/cron',           cronRoutes);
mount(router, '/internal',       internalAi);
mount(router, '/internal',       internalRoutes);
mount(router, '/vouchers',       voucherRoutes);
mount(router, '/golf',           golfRoutes);
// Before '/admin', so that router's guard and routes never get the first look at these.
//
// `/admin` carries `requireRole('admin')` as a path-less `router.use`, so it matches every path
// beneath it — including ones it does not define. Express then answers the 403 through the error
// handler rather than falling through, so anything mounted on a deeper `/admin/*` path after it
// is unreachable for any role but `admin`.
//
// `/admin/support` was mounted after, which denied the Support Desk to the one role it exists
// for: every request there answered 403, and the service's own ownership rules (ADR-0041,
// `canWriteIn`) were never consulted because nothing reached them. Each router below guards
// itself — see admin-support.route.ts and admin-audit.route.ts.
//
// Anything added here goes ABOVE `/admin`, and `admin.mount.order.test.ts` is what says so.
mount(router, '/admin/monitoring', monitoringRoutes);
mount(router, '/admin/operations', adminOperationsRoutes);
mount(router, '/admin/golf',              adminGolfRoutes);
mount(router, '/admin/support',           adminSupportRoutes);
mount(router, '/admin/audit-logs',        adminAuditRoutes);
mount(router, '/admin/lounges',           adminLoungesRoutes);
mount(router, '/admin/staff/invitations', staffInvitationsAdminRouter);
mount(router, '/admin',                   adminAi);
mount(router, '/admin',                   adminRoutes);
mount(router, '/photos',         photosRoutes);
mount(router, '/chat',           chatRoutes);
mount(router, '/referrals',      referralsRoutes);
mount(router, '/mobile',         mobileRoutes);
mount(router, '/weather',        weatherRoutes);
mount(router, '/invoices',       invoicesRoutes);
mount(router, '/price-alerts',   priceAlertsRoutes);
mount(router, '/saved-trips',    savedTripsRoutes);
mount(router, '/support',        supportRoutes);
mount(router, '/autocomplete',   autocompleteRoutes);
mount(router, '/google',         googleRoutes);
// The OIDC provider. Mounted path-less because it owns two '/.well-known/*' paths as well as
// '/oauth/*', and those must sit directly under the API prefix where discovery says they are.
// Every route inside answers 404 while OIDC_PRIVATE_KEY is unset.
mount(router, '/',               oauthRoutes);
mount(router, '/email',          emailRoutes);

// NOTE: /webhooks is mounted directly on the Express app (in app.ts) BEFORE
// the global JSON body parser, so it does NOT appear here.

export default router;
