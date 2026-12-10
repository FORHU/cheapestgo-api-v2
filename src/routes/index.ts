import { databaseReady } from '@/lib/observability/readiness';
import { startHealthRequest, finishHealthRequest } from '@/lib/observability/exporter';
import { Router } from 'express';
import authRoutes          from './auth.route';
import flightRoutes        from './flights.route';
import hotelRoutes         from './hotels.route';
import bookingRoutes       from './bookings.route';
import exchangeRatesRoutes from './exchange-rates.route';
import airportsRoutes      from './airports.route';
import usersRoutes         from './users.route';
import cronRoutes          from './cron.route';
import internalRoutes      from './internal.route';
import voucherRoutes       from './vouchers.route';
import adminRoutes         from './admin.route';
import photosRoutes        from './photos.route';
import chatRoutes          from './chat.route';
import recommendationsRoutes from './recommendations.route';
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
import adminAuditRoutes    from './admin-audit.route';
import { staffInvitationsAdminRouter, staffInvitationsPublicRouter } from './staff-invitations.route';

const router: Router = Router();

router.get('/health', (_req, res) => {
    const context = startHealthRequest();
    res.set('X-Request-ID', context.requestId);
    res.once('finish', () => finishHealthRequest(context));
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

router.get('/health/ready', async (_req, res) => {
    const ready = await databaseReady();
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' });
});

router.use('/auth',           authRoutes);
router.use('/auth/staff',     staffInvitationsPublicRouter);
router.use('/flights',        flightRoutes);
router.use('/hotels',         hotelRoutes);
router.use('/bookings',       bookingRoutes);
router.use('/exchange-rates', exchangeRatesRoutes);
router.use('/airports',       airportsRoutes);
router.use('/users',          usersRoutes);
router.use('/cron',           cronRoutes);
router.use('/internal',       internalRoutes);
router.use('/vouchers',       voucherRoutes);
router.use('/golf',           golfRoutes);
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
router.use('/admin/golf',              adminGolfRoutes);
router.use('/admin/support',           adminSupportRoutes);
router.use('/admin/audit-logs',        adminAuditRoutes);
router.use('/admin/staff/invitations', staffInvitationsAdminRouter);
router.use('/admin',                   adminRoutes);
router.use('/photos',         photosRoutes);
router.use('/chat',           chatRoutes);
router.use('/recommendations', recommendationsRoutes);
router.use('/mobile',         mobileRoutes);
router.use('/weather',        weatherRoutes);
router.use('/invoices',       invoicesRoutes);
router.use('/price-alerts',   priceAlertsRoutes);
router.use('/saved-trips',    savedTripsRoutes);
router.use('/support',        supportRoutes);
router.use('/autocomplete',   autocompleteRoutes);
router.use('/google',         googleRoutes);
router.use('/email',          emailRoutes);

// NOTE: /webhooks is mounted directly on the Express app (in app.ts) BEFORE
// the global JSON body parser, so it does NOT appear here.

export default router;
