import { scheduledRequest } from '@/lib/monitoring/schedule';
import { evaluateAlerts } from '@/lib/monitoring/evaluate';
import { supplierFetch, supplierJson } from '@/lib/observability/suppliers';
/**
 * Cron endpoints — all require Bearer <CRON_SECRET> authorization.
 *
 * Designed to be called by GitHub Actions, AWS EventBridge, or any scheduler
 * that can pass the Authorization header.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { deliverDiscordActivity } from '@/lib/discordActivity';
import { getSqlAdmin } from '@/lib/sqlAdmin';
import { syncOtvPortfolio } from '@/lib/hotels/portfolio/portfolioSync';
import { backfillHotelContent, DEFAULT_BACKFILL_LIMIT } from '@/lib/hotels/portfolio/contentBackfill';
import { backfillPropertySnapshots, DEFAULT_SNAPSHOT_BACKFILL_LIMIT } from '@/lib/hotels/portfolio/snapshotBackfill';
import zlib from 'zlib';
import { config } from '@/config';
import { sendMail } from '@/lib/email/mailer';
import { SupportService } from '@/services/support.service';
import { prisma } from '@/lib/prisma';
import { stripe } from '@/lib/stripe';
import { getDuffelBalances, duffelHeaders } from '@/lib/flights/duffel';
import { searchFlights } from '@/lib/flights/search';
import { FlightOffer } from '@/types/flights';
import { tgxGraphQL, getTgxConfig, resolveTgxDestinationCode } from '@/lib/hotels/travelgatex';
import { adminSettingsService } from '@/services/adminSettings.service';
import { otvCodeToLabel } from '@/lib/hotels/amenityCodes';
import { RoomCatalogService } from '@/services/roomCatalog.service';
import { getDumpUrl, processDump } from '@/lib/hotels/etgDump';
import { findUnrecordedReservations, filterAlreadyNotified, UNRECORDED_NOTIFICATION_TITLE } from '@/lib/admin/reconciliation';
import { reconcilePlatformCost } from '@/lib/admin/platformCost';
import { HotelBookingLifecycleService } from '@/services/hotelBookingLifecycle.service';
import { FlightBookingLifecycleService } from '@/services/flightBookingLifecycle.service';
import { FlightsRepository } from '@/repositories/flights.repository';
import { createNotification } from '@/lib/admin/notify';
import { pollPendingTickets } from '@/services/flightTicketPoll';
import { makeStrictConverter } from '@/lib/payments/convertStrict';
import { ExchangeRatesService } from '@/services/exchange-rates.service';
import { fromStripeAmount } from '@/lib/pricing';

const router: Router = Router();

// ── Auth guard ────────────────────────────────────────────────────────────────

function requireCronSecret(req: Request, res: Response, next: NextFunction) {
    const cronSecret = config.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    scheduledRequest(req.headers['x-job-source']);
    next();
}

router.use(requireCronSecret);

router.post('/discord-deliveries', async (_req, res, next) => {
    try { res.json(await deliverDiscordActivity(getSqlAdmin())); }
    catch (error) { next(error); }
});

// ── Helpers ───────────────────────────────────────────────────────────────────


async function sendEmail(to: string, subject: string, html: string) {
    const sent = await sendMail({ from: 'CheapestGo <no-reply@mail.cheapestgo.com>', to, subject, html });
    return sent.ok ? { ok: true } : { ok: false, error: sent.error };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/cleanup-sessions
// Schedule: daily at 04:00 UTC  (0 4 * * *)
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v2/cron/resume-support-translations
// Schedule: every minute  (* * * * *)
//
// A translation is marked pending before the engine is called, so a deploy mid-call leaves a
// row nothing will settle — and a reply waiting on one is held back from the customer for good.
// Every minute because the cost of a run with nothing to do is one indexed query.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v2/cron/purge-support-attachments
// Schedule: daily at 04:00 UTC  (0 4 * * *)
//
// A passport page sent to settle one booking is not ours to keep indefinitely. The row stays —
// the transcript still says a file was sent, and that it has expired — and only the bytes go.
// ─────────────────────────────────────────────────────────────────────────────

router.get('/purge-support-attachments', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const removed = await new SupportService().purgeExpiredAttachments();
        if (removed > 0) console.log(`[cron/purge-support-attachments] removed ${removed}`);
        return res.json({ ok: true, removed });
    } catch (err) {
        next(err);
    }
});

router.get('/resume-support-translations', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const resumed = await new SupportService().resumeStalledTranslations();
        if (resumed > 0) console.log(`[cron/resume-support-translations] picked up ${resumed}`);
        return res.json({ ok: true, resumed });
    } catch (err) {
        next(err);
    }
});

router.get('/cleanup-sessions', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const [sessionsDeleted, tokensDeleted, staffSessionsDeleted] = await Promise.all([
            prisma.$executeRaw`DELETE FROM sessions WHERE expires_at < NOW()`,
            prisma.$executeRaw`DELETE FROM password_reset_tokens WHERE expires_at < NOW()`,
            prisma.$executeRaw`DELETE FROM staff_sessions WHERE expires_at < NOW()`,
        ]);
        console.log(`[cron/cleanup-sessions] Deleted ${sessionsDeleted} sessions, ${tokensDeleted} reset tokens`);
        return res.json({ ok: true, sessionsDeleted, tokensDeleted, staffSessionsDeleted });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/cache-cleanup
// Schedule: daily at 03:00 UTC  (0 3 * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/cache-cleanup', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const [cacheDeleted, reviewsDeleted] = await Promise.all([
            // Drain hotel_search_cache. Nothing writes it any more — searches are always
            // live — so this clears what is left over and then finds nothing. The table
            // itself goes at the next schema change.
            prisma.$executeRaw`DELETE FROM hotel_search_cache`,

            // Delete hotel review items not refreshed in the last 7 days
            prisma.$executeRaw`
                DELETE FROM hotel_review_items
                WHERE synced_at < NOW() - INTERVAL '7 days'
            `,
        ]);

        console.log(`[cron/cache-cleanup] Deleted ${cacheDeleted} cache rows, ${reviewsDeleted} stale review items`);
        return res.json({ ok: true, cacheDeleted, reviewsDeleted });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/duffel-balance-check
// Schedule: every 6 hours  (0 */6 * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/duffel-balance-check', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const ALERT_THRESHOLD = parseFloat(process.env.DUFFEL_BALANCE_ALERT_THRESHOLD ?? '500');

        if (!config.DUFFEL_ACCESS_TOKEN) {
            return res.status(500).json({ error: 'DUFFEL_ACCESS_TOKEN not configured' });
        }

        const balances = await getDuffelBalances(config.DUFFEL_ACCESS_TOKEN, true);
        const low = balances.filter(b => b.available < ALERT_THRESHOLD);

        if (low.length > 0) {
            const summary = low.map(b => `${b.currency} ${b.available.toFixed(2)}`).join(', ');
            await createNotification(
                'Duffel balance low',
                `Balance below $${ALERT_THRESHOLD} threshold: ${summary}. Top up to avoid flight booking failures.`
            );
            console.warn(`[cron/duffel-balance-check] LOW BALANCE ALERT: ${summary}`);
        } else {
            console.log('[cron/duffel-balance-check] All balances OK');
        }

        return res.json({ ok: true, balances, alertsFired: low.length, threshold: ALERT_THRESHOLD });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/check-price-alerts
// Schedule: daily at 08:00 UTC  (0 8 * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/check-price-alerts', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const alerts = await prisma.$queryRaw<any[]>`
            SELECT * FROM price_alerts
            WHERE is_active = true
            ORDER BY last_checked_at ASC NULLS FIRST
            LIMIT 100
        `;

        const results = { checked: 0, alerted: 0, errors: 0 };

        // Use a date ~30 days out as the generic search window
        const departureDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

        for (const alert of alerts) {
            try {
                const offers = await searchFlights({
                    origin:        alert.origin,
                    destination:   alert.destination,
                    departureDate,
                    adults:        Number(alert.adults ?? 1),
                    children:      0,
                    infants:       0,
                    cabinClass:    alert.cabin_class ?? 'economy',
                }).catch(() => []);

                // Always stamp last_checked_at
                await prisma.$executeRaw`
                    UPDATE price_alerts SET last_checked_at = NOW() WHERE id = ${alert.id}::uuid
                `;

                if (!offers.length) { results.checked++; continue; }

                const cheapest = offers.reduce(
                    (min: FlightOffer, o: FlightOffer) => o.price.total < min.price.total ? o : min,
                    offers[0]
                );
                const newPrice  = Number(cheapest.price.total ?? 0);
                const currency  = cheapest.price.currency ?? alert.currency ?? 'USD';
                if (!newPrice) { results.checked++; continue; }

                const oldPrice   = alert.current_price != null ? Number(alert.current_price) : null;
                const targetPrc  = alert.target_price  != null ? Number(alert.target_price)  : null;
                const priceDrop  = oldPrice !== null && newPrice < oldPrice;
                const hitTarget  = targetPrc !== null && newPrice <= targetPrc;

                await prisma.$executeRaw`
                    UPDATE price_alerts SET current_price = ${newPrice}, currency = ${currency} WHERE id = ${alert.id}::uuid
                `;

                if (priceDrop || hitTarget) {
                    const siteUrl   = config.SITE_URL ?? 'https://cheapestgo.com';
                    const searchUrl = `${siteUrl}/flights/search?origin=${alert.origin}&destination=${alert.destination}&departure=${departureDate}&adults=${alert.adults}&cabin=${alert.cabin_class}`;

                    const html = `
<!DOCTYPE html><html><body style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px;">
<h2 style="color:#2563eb;">✈️ Price Drop Alert!</h2>
<p>Good news! Flights from <strong>${alert.origin}</strong> to <strong>${alert.destination}</strong> are now cheaper.</p>
<table style="width:100%;border-collapse:collapse;margin:16px 0;">
  ${oldPrice ? `<tr><td style="padding:8px;border-bottom:1px solid #eee">Previous Price</td><td style="padding:8px;border-bottom:1px solid #eee">${currency} ${oldPrice.toFixed(2)}</td></tr>` : ''}
  <tr><td style="padding:8px;border-bottom:1px solid #eee;font-weight:bold;">New Price</td><td style="padding:8px;border-bottom:1px solid #eee;color:#16a34a;font-weight:bold;">${currency} ${newPrice.toFixed(2)}</td></tr>
  <tr><td style="padding:8px;">Cabin</td><td style="padding:8px;">${alert.cabin_class ?? 'Economy'}</td></tr>
</table>
<a href="${searchUrl}" style="display:inline-block;background:#2563eb;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">Book Now</a>
<p style="color:#888;font-size:12px;margin-top:24px;">You set this price alert on CheapestGo. <a href="${siteUrl}/price-alerts">Manage alerts</a></p>
</body></html>`.trim();

                    const emailRes = await sendEmail(
                        alert.email,
                        `Price Drop: ${alert.origin} → ${alert.destination} now ${currency} ${newPrice.toFixed(2)}`,
                        html
                    );
                    if (emailRes.ok) results.alerted++;
                    else console.error('[cron/check-price-alerts] Email failed:', emailRes.error);
                }

                results.checked++;
            } catch (err: any) {
                console.error(`[cron/check-price-alerts] Alert ${alert.id} error:`, err.message);
                results.errors++;
            }
        }

        return res.json({ ok: true, ...results });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/sync-flight-deals
// Schedule: every 6 hours  (0 */6 * * *)
// ─────────────────────────────────────────────────────────────────────────────

const POPULAR_ROUTES = [
    { origin: 'MNL', destination: 'SIN' },
    { origin: 'MNL', destination: 'HKG' },
    { origin: 'MNL', destination: 'NRT' },
    { origin: 'MNL', destination: 'KUL' },
    { origin: 'MNL', destination: 'BKK' },
    { origin: 'MNL', destination: 'DXB' },
    { origin: 'MNL', destination: 'ICN' },
    { origin: 'CEB', destination: 'SIN' },
    { origin: 'CEB', destination: 'HKG' },
    { origin: 'MNL', destination: 'SYD' },
    { origin: 'SIN', destination: 'NRT' },
    { origin: 'SIN', destination: 'LHR' },
] as const;

router.get('/sync-flight-deals', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        if (!config.DUFFEL_ACCESS_TOKEN) {
            return res.json({ ok: true, skipped: true, reason: 'DUFFEL_ACCESS_TOKEN not configured' });
        }

        const departureDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
        let synced = 0;
        const errors: string[] = [];

        for (const route of POPULAR_ROUTES) {
            try {
                const offers = await searchFlights({
                    origin:        route.origin,
                    destination:   route.destination,
                    departureDate,
                    adults:        1,
                    children:      0,
                    infants:       0,
                    cabinClass:    'economy',
                }).catch(() => []);

                if (!offers.length) continue;

                // Pick cheapest offer
                const cheapest = offers.reduce(
                    (min: FlightOffer, o: FlightOffer) => o.price.total < min.price.total ? o : min,
                    offers[0]
                );
                const price    = Number(cheapest.price.total ?? 0);
                const currency = cheapest.price.currency ?? 'USD';
                const airline  = cheapest.segments?.[0]?.airline?.name ?? null;
                const imageUrl = null; // populated separately if needed

                if (!price) continue;

                // Upsert by origin+destination (one deal per route)
                await prisma.$executeRaw`
                    INSERT INTO flight_deals (id, origin, destination, price, currency, airline, image_url, departure_date, updated_at)
                    VALUES (
                        gen_random_uuid(),
                        ${route.origin}, ${route.destination},
                        ${price}::numeric, ${currency}, ${airline}, ${imageUrl},
                        ${departureDate}::date,
                        NOW()
                    )
                    ON CONFLICT (origin, destination)
                    DO UPDATE SET
                        price        = EXCLUDED.price,
                        currency     = EXCLUDED.currency,
                        airline      = EXCLUDED.airline,
                        departure_date = EXCLUDED.departure_date,
                        updated_at   = NOW()
                `;
                synced++;
            } catch (err: any) {
                errors.push(`${route.origin}→${route.destination}: ${err.message}`);
            }
        }

        console.log(`[cron/sync-flight-deals] Synced ${synced} routes`);
        return res.json({ ok: true, synced, total: POPULAR_ROUTES.length, errors: errors.length ? errors : undefined });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/refresh-popular-flights
// Schedule: every 30 minutes  (*/30 * * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/refresh-popular-flights', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        if (!config.DUFFEL_ACCESS_TOKEN) {
            return res.json({ ok: true, skipped: true, reason: 'DUFFEL_ACCESS_TOKEN not configured' });
        }

        // Pre-warm cache for the next 3 departure dates (today +1, +2, +7)
        const offsets = [1, 2, 7];
        const ROUTES = POPULAR_ROUTES.slice(0, 6); // top 6 routes only
        let warmed = 0;
        const errors: string[] = [];

        for (const offset of offsets) {
            const departureDate = new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
            for (const route of ROUTES) {
                try {
                    await searchFlights({
                        origin:        route.origin,
                        destination:   route.destination,
                        departureDate,
                        adults:        1,
                        children:      0,
                        infants:       0,
                        cabinClass:    'economy',
                    }).catch(() => []);
                    warmed++;
                } catch (err: any) {
                    errors.push(`${route.origin}→${route.destination} +${offset}d: ${err.message}`);
                }
            }
        }

        console.log(`[cron/refresh-popular-flights] Warmed ${warmed} searches`);
        return res.json({ ok: true, warmed, errors: errors.length ? errors : undefined });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/cleanup-orphaned-duffel-orders
// Schedule: every 10 minutes  (*/10 * * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/cleanup-orphaned-duffel-orders', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        if (!config.DUFFEL_ACCESS_TOKEN) {
            return res.json({ ok: true, skipped: true, reason: 'DUFFEL_ACCESS_TOKEN not configured' });
        }

        const CUTOFF_MINUTES = 35;

        // Flight bookings that have a provider_order_id but are still in payment-pending states
        // and were created > 35 min ago (Stripe PI has likely expired) — never one the flight
        // booking lifecycle wrote, whose payment may be being kept for a person to settle.
        const candidates = await new FlightsRepository().findOrphanedOrderCandidates(
            new Date(Date.now() - CUTOFF_MINUTES * 60 * 1000),
        );

        if (!candidates.length) {
            return res.json({ ok: true, cancelled: 0, message: 'No orphaned orders found' });
        }

        let cancelled = 0;
        let skipped   = 0;
        const errs: string[] = [];
        const hdrs = duffelHeaders();

        for (const fb of candidates) {
            try {
                // Verify PI was not paid — if it succeeded, webhook will handle cleanup
                let piStatus = 'unknown';
                try {
                    const pi = await stripe.paymentIntents.retrieve(fb.payment_intent_id);
                    piStatus = pi.status;
                } catch { /* PI retrieval failure is non-fatal */ }

                if (piStatus === 'succeeded') { skipped++; continue; }

                // Two-step Duffel cancel: create quote → confirm
                const quoteRes = await supplierFetch('duffel', 'cancel', 'https://api.duffel.com/air/order_cancellations', {
                    method:  'POST',
                    headers: hdrs,
                    body:    JSON.stringify({ data: { order_id: fb.provider_order_id } }),
                    signal:  AbortSignal.timeout(8000),
                });

                if (!quoteRes.ok) {
                    const txt = await quoteRes.text().catch(() => '');
                    let parsed: any;
                    try { parsed = JSON.parse(txt); } catch { /* not json */ }
                    const code = parsed?.errors?.[0]?.code;
                    if (code === 'already_cancelled') {
                        await prisma.$executeRaw`
                            UPDATE flight_bookings SET status = 'expired' WHERE id = ${fb.id}::uuid
                        `;
                        skipped++;
                        console.log(`[cron/cleanup-orphaned] Order ${fb.provider_order_id} already cancelled — marked expired`);
                        continue;
                    }
                    throw new Error(`Duffel quote failed (${quoteRes.status}): ${txt.slice(0, 200)}`);
                }

                const quoteData = await supplierJson(quoteRes) as any;
                const cancellationId: string = quoteData?.data?.id;
                if (!cancellationId) throw new Error('No cancellationId in Duffel response');

                const confirmRes = await supplierFetch('duffel', 'cancel',
                    `https://api.duffel.com/air/order_cancellations/${cancellationId}/actions/confirm`,
                    { method: 'POST', headers: hdrs, signal: AbortSignal.timeout(8000) }
                );
                if (!confirmRes.ok) {
                    const txt = await confirmRes.text().catch(() => '');
                    throw new Error(`Duffel confirm failed (${confirmRes.status}): ${txt.slice(0, 200)}`);
                }

                await prisma.$executeRaw`
                    UPDATE flight_bookings SET status = 'expired' WHERE id = ${fb.id}::uuid
                `;
                cancelled++;
                console.log(`[cron/cleanup-orphaned] Cancelled order ${fb.provider_order_id} (fb ${fb.id})`);
            } catch (err: any) {
                errs.push(`fb ${fb.id}: ${err.message}`);
                console.error('[cron/cleanup-orphaned] Failed:', err.message);
            }
        }

        return res.json({ ok: true, cancelled, skipped, errors: errs.length ? errs : undefined });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/poll-pending-tickets
// Schedule: every 5 minutes  (*/5 * * * *)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/poll-pending-tickets', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        if (!config.DUFFEL_ACCESS_TOKEN) {
            return res.json({ ok: true, skipped: true, reason: 'DUFFEL_ACCESS_TOKEN not configured' });
        }

        const { ticketed, unchanged, errors } = await pollPendingTickets();
        return res.json({ ok: true, ticketed, unchanged, errors: errors.length ? errors : undefined });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/etg-reviews-sync
// Schedule: nightly at 02:00 UTC  (0 2 * * *)
// ─────────────────────────────────────────────────────────────────────────────

function etgAuthHeader(): string {
    const keyId  = process.env.ETG_KEY_ID ?? '';
    const apiKey = process.env.ETG_API_KEY ?? '';
    return `Basic ${Buffer.from(`${keyId}:${apiKey}`).toString('base64')}`;
}

interface EtgReviewAggregate { hotel_id: string; rating: number; reviews_count: number; synced_at: string; }
interface EtgReviewItem {
    hotel_id: string; source_id: string; reviewer_name: string | null; review_date: string | null;
    score: number | null; pros: string | null; cons: string | null; traveler_type: string | null;
    language: string | null; headline: string | null; country: string | null; synced_at: string;
}

function extractIndividualReviews(hotelId: string, rawReviews: any[], now: string): EtgReviewItem[] {
    return rawReviews.map((r: any, idx: number) => {
        const sourceId = String(r.id || r.review_id || r.uid || `${hotelId}-${idx}`);
        const score = r.rating ?? r.score ?? r.grade ?? r.mark ?? null;
        return {
            hotel_id:      hotelId,
            source_id:     sourceId,
            reviewer_name: (r.author || r.author_name || r.reviewer || null)?.toString().slice(0, 200) ?? null,
            review_date:   (r.date || r.created_at || r.review_date || null)?.toString().slice(0, 50) ?? null,
            score:         score != null ? (parseFloat(score) || null) : null,
            pros:          (r.advantages || r.pros || r.positive || null)?.toString().slice(0, 2000) ?? null,
            cons:          (r.disadvantages || r.cons || r.negative || null)?.toString().slice(0, 2000) ?? null,
            traveler_type: (r.traveler_type || r.category || r.type || null)?.toString().slice(0, 100) ?? null,
            language:      (r.language || r.lang || null)?.toString().slice(0, 10) ?? null,
            headline:      (r.headline || r.title || null)?.toString().slice(0, 500) ?? null,
            country:       (r.country || r.user_country || null)?.toString().slice(0, 100) ?? null,
            synced_at:     now,
        };
    });
}

function normalizeEtgDump(data: any): { aggregates: EtgReviewAggregate[]; individuals: EtgReviewItem[] } {
    const now = new Date().toISOString();
    const aggregates: EtgReviewAggregate[] = [];
    const individuals: EtgReviewItem[] = [];

    const processItem = (item: any) => {
        const id = String(item.id || item.hid || item.hotel_id || '');
        if (!id) return;
        const rawReviews = Array.isArray(item.reviews) ? item.reviews : [];
        const rating = parseFloat(item.rating ?? item.stars ?? 0) || 0;
        const reviews_count = parseInt(item.reviews_count ?? item.total_reviews ?? rawReviews.length) || 0;
        aggregates.push({ hotel_id: id, rating, reviews_count, synced_at: now });
        if (rawReviews.length) individuals.push(...extractIndividualReviews(id, rawReviews, now));
    };

    if (Array.isArray(data)) { for (const item of data) processItem(item); }
    else if (data && typeof data === 'object') { for (const v of Object.values(data)) { if (v) processItem(v); } }

    return { aggregates, individuals };
}

async function fetchEtgReviewsDump(): Promise<{ aggregates: EtgReviewAggregate[]; individuals: EtgReviewItem[] }> {
    const auth = etgAuthHeader();
    const res = await supplierFetch('etg', 'lookup', 'https://api.worldota.net/api/b2b/v3/hotel/reviews/dump/', {
        method:  'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body:    JSON.stringify({ language: 'en' }),
    });
    if (!res.ok) throw new Error(`ETG reviews dump failed: ${res.status}`);
    const json = await supplierJson(res) as any;
    const dumpUrl = json?.data?.url || json?.url;

    if (dumpUrl) {
        const dlRes = await supplierFetch('etg', 'download', dumpUrl);
        if (!dlRes.ok) throw new Error(`ETG dump download failed: ${dlRes.status}`);
        let buf = Buffer.from(await dlRes.arrayBuffer());
        if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
        let parsed: any;
        try { parsed = JSON.parse(buf.toString('utf8')); }
        catch {
            parsed = buf.toString('utf8').split('\n').filter(Boolean).flatMap(l => {
                try { return [JSON.parse(l)]; } catch { return []; }
            });
        }
        return normalizeEtgDump(parsed);
    }

    const hotelList = json?.data?.hotels || (Array.isArray(json?.data) ? json.data : null) || json || [];
    return normalizeEtgDump(hotelList);
}

router.get('/etg-reviews-sync', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const ETG_KEY_ID  = process.env.ETG_KEY_ID;
        const ETG_API_KEY = process.env.ETG_API_KEY;
        if (!ETG_KEY_ID || !ETG_API_KEY) {
            return res.status(500).json({ error: 'ETG_KEY_ID / ETG_API_KEY not set' });
        }

        const { aggregates, individuals } = await fetchEtgReviewsDump();
        console.log(`[cron/etg-reviews-sync] Parsed ${aggregates.length} hotels, ${individuals.length} reviews`);

        if (!aggregates.length) return res.json({ ok: true, synced: 0, message: 'Empty dump' });

        // Scope to hotels we have in hotel_content to avoid unbounded growth
        const allIds = aggregates.map(r => r.hotel_id);

        // Build a temporary VALUES list to check known IDs — use raw query for large lists
        const knownRows = await prisma.$queryRaw<{ hotel_id: string }[]>`
            SELECT hotel_id FROM hotel_content WHERE hotel_id = ANY(${allIds}::text[])
        `.catch(() => [] as { hotel_id: string }[]);

        const knownIds = new Set(knownRows.map(r => r.hotel_id));
        const useAll   = knownIds.size === 0; // fresh install: upsert everything

        const toUpsertAgg = useAll ? aggregates : aggregates.filter(r => knownIds.has(r.hotel_id));
        const toUpsertInd = useAll ? individuals : individuals.filter(r => knownIds.has(r.hotel_id));

        console.log(`[cron/etg-reviews-sync] Upserting ${toUpsertAgg.length} aggregates, ${toUpsertInd.length} items`);

        const CHUNK = 500;
        let syncedAgg = 0;
        let syncedInd = 0;

        for (let i = 0; i < toUpsertAgg.length; i += CHUNK) {
            const chunk = toUpsertAgg.slice(i, i + CHUNK);
            try {
                await prisma.hotel_reviews.createMany({
                    data:           chunk as any[],
                    skipDuplicates: false,
                }).catch(async () => {
                    // Fallback: individual upserts
                    for (const row of chunk) {
                        await prisma.hotel_reviews.upsert({
                            where:  { hotel_id: row.hotel_id },
                            create: row as any,
                            update: { rating: (row as any).rating, reviews_count: row.reviews_count, synced_at: new Date(row.synced_at) } as any,
                        }).catch(() => {});
                    }
                });
                syncedAgg += chunk.length;
            } catch { /* chunk error is non-fatal */ }
        }

        for (let i = 0; i < toUpsertInd.length; i += CHUNK) {
            const chunk = toUpsertInd.slice(i, i + CHUNK);
            try {
                await prisma.$executeRaw`
                    INSERT INTO hotel_review_items
                        (hotel_id, source_id, reviewer_name, review_date, score, pros, cons, traveler_type, language, headline, country, synced_at)
                    SELECT * FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb)
                        AS x(hotel_id text, source_id text, reviewer_name text, review_date text, score numeric,
                              pros text, cons text, traveler_type text, language text, headline text, country text, synced_at timestamptz)
                    ON CONFLICT (hotel_id, source_id) DO UPDATE
                        SET reviewer_name = EXCLUDED.reviewer_name,
                            review_date   = EXCLUDED.review_date,
                            score         = EXCLUDED.score,
                            pros          = EXCLUDED.pros,
                            cons          = EXCLUDED.cons,
                            synced_at     = EXCLUDED.synced_at
                `;
                syncedInd += chunk.length;
            } catch { /* chunk error is non-fatal */ }
        }

        return res.json({ ok: true, aggregates: syncedAgg, individual_reviews: syncedInd, total_hotels: aggregates.length });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/otv-credit-check
// Schedule: every 4 hours  (0 */4 * * *)
// DB-only — no TGX API call.
// ─────────────────────────────────────────────────────────────────────────────

router.get('/otv-credit-check', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        // RateHawk denominates the credit line in PHP — 600,000 PHP as of 2026-09 — while
        // `supplier_cost` is stored in whatever TGX returns, which TGX_TARGET_CURRENCY pins
        // to USD. The two are not comparable as written, and were compared anyway: a
        // 600,000 PHP line read as $600,000, roughly sixty times the real ceiling, so the
        // utilisation alert could never fire. That alert is the only warning before OTV
        // starts silently auto-cancelling refundable bookings at their free-cancellation
        // deadline.
        const CREDIT_LIMIT_NATIVE   = parseFloat(process.env.OTV_CREDIT_LIMIT ?? '0');
        const CREDIT_LIMIT_CURRENCY = (process.env.OTV_CREDIT_LIMIT_CURRENCY ?? 'PHP').toUpperCase();
        const SUPPLIER_COST_CURRENCY = (process.env.TGX_TARGET_CURRENCY ?? 'USD').toUpperCase();
        const UTILIZATION_ALERT_PCT = parseFloat(process.env.OTV_CREDIT_UTILIZATION_ALERT_PCT ?? '0.8');
        const DEADLINE_WINDOW_HOURS = parseInt(process.env.OTV_DEADLINE_ALERT_HOURS ?? '48', 10);
        const results: Record<string, any> = {};

        // Refused rather than guessed: a credit check that silently compares the wrong units
        // is worse than one that does not run, because it reports reassurance.
        let creditLimit = 0;
        let limitError: string | null = null;
        if (CREDIT_LIMIT_NATIVE > 0) {
            try {
                const convert = makeStrictConverter(await new ExchangeRatesService().getLiveRates());
                creditLimit = convert(CREDIT_LIMIT_NATIVE, CREDIT_LIMIT_CURRENCY, SUPPLIER_COST_CURRENCY);
            } catch (e: any) {
                limitError = `cannot convert ${CREDIT_LIMIT_NATIVE} ${CREDIT_LIMIT_CURRENCY} to ${SUPPLIER_COST_CURRENCY}: ${e?.message}`;
                console.error('[cron/otv-credit-check]', limitError);
            }
        }

        // 1. Credit utilisation. Summed over `supplier_cost` — what OTV is owed — not
        //    `total_price`, which is what the guest paid us, markup and all, in the guest's
        //    own currency. Summing that mixed several currencies into one number and then
        //    compared it against a limit in a third.
        if (creditLimit > 0) {
            const creditRows = await prisma.$queryRaw<{ total: string | null; booking_count: number }[]>`
                SELECT SUM(COALESCE(supplier_cost, 0))::text AS total, COUNT(*)::int AS booking_count
                FROM bookings
                WHERE provider = 'travelgatex'
                  AND status IN ('confirmed', 'pending')
                  AND check_out > NOW()
            `;
            const outstanding  = Number(creditRows[0]?.total ?? 0);
            const bookingCount = Number(creditRows[0]?.booking_count ?? 0);
            const utilization  = outstanding / creditLimit;

            // Currencies are named in the output on purpose. The previous version printed two
            // bare numbers in different units, which read as a healthy utilisation and is why
            // the mismatch went unnoticed.
            results.credit = {
                outstanding:    `${outstanding.toFixed(2)} ${SUPPLIER_COST_CURRENCY}`,
                limit:          `${creditLimit.toFixed(2)} ${SUPPLIER_COST_CURRENCY} (${CREDIT_LIMIT_NATIVE} ${CREDIT_LIMIT_CURRENCY})`,
                utilizationPct: (utilization * 100).toFixed(1) + '%',
                bookingCount,
            };
            console.log('[cron/otv-credit-check] Credit utilization:', results.credit);

            // A zero is not reassurance. The sum reads `bookings` — the sale ledger — and a
            // hotel booking only lands there if a sale row was written to join to. On
            // production every `hotel_bookings` row currently has none (15 of 15 on
            // 2026-12-10), so "0 outstanding" is indistinguishable from a ledger that was
            // never populated. The one state this job must never report is a confident 0%.
            if (bookingCount === 0) {
                results.credit.unverified = 'nothing to sum: no confirmed or pending travelgatex '
                    + 'rows in `bookings`, which reads the same whether nothing is outstanding or '
                    + 'the sale ledger is not being written';
                await createNotification(
                    'OTV credit utilisation could not be verified',
                    'The credit check found no confirmed or pending travelgatex bookings to sum, so '
                    + 'utilisation reads 0%. That is only correct if nothing is outstanding — it is '
                    + 'identical to `bookings` never receiving sale rows for hotel bookings. Check '
                    + '`hotel_bookings` before treating 0% as healthy.',
                );
            }

            if (utilization >= UTILIZATION_ALERT_PCT) {
                await createNotification(
                    'OTV credit limit warning',
                    `Outstanding OTV credit: ${outstanding.toFixed(2)} ${SUPPLIER_COST_CURRENCY} of a `
                    + `${CREDIT_LIMIT_NATIVE} ${CREDIT_LIMIT_CURRENCY} limit (${creditLimit.toFixed(2)} ${SUPPLIER_COST_CURRENCY}) — `
                    + `${results.credit.utilizationPct} used. New non-refundable bookings may be rejected by RateHawk, `
                    + 'and refundable ones can be auto-cancelled at their free-cancellation deadline.',
                );
            }
        } else if (limitError) {
            // Loud, not silent. A skipped credit check looks identical to a healthy one in
            // the job's output unless it says so.
            results.credit = { skipped: true, reason: limitError };
            await createNotification(
                'OTV credit check could not run',
                `The credit limit could not be converted for comparison — ${limitError}. `
                + 'Utilisation is unknown until this is fixed.',
            );
        } else {
            // Loud for the same reason as the branch above, which this one never got. v1 set
            // `OTV_CREDIT_LIMIT`; no v2 production container does, so from the cutover until
            // 2026-12-10 the check skipped every night and said so only in a field nobody
            // reads. An absent warning is worse than a failing one.
            results.credit = { skipped: true, reason: 'OTV_CREDIT_LIMIT not set' };
            await createNotification(
                'OTV credit check is not configured',
                'OTV_CREDIT_LIMIT is not set, so credit utilisation is not being checked at all. '
                + 'This check is the only warning before OTV starts auto-cancelling refundable '
                + 'bookings at their free-cancellation deadline.',
            );
        }

        // 2. Refundable deadline monitor — find confirmed TGX bookings with check_in soon
        const windowEnd = new Date(Date.now() + DEADLINE_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
        const upcomingDeadlines = await prisma.$queryRaw<any[]>`
            SELECT booking_id, property_name, check_in, check_out, total_price
            FROM bookings
            WHERE provider = 'travelgatex'
              AND status = 'confirmed'
              AND check_in >= NOW()
              AND check_in <= ${windowEnd}::timestamptz
            ORDER BY check_in ASC
            LIMIT 20
        `;

        results.upcomingCheckIns = upcomingDeadlines.length;
        if (upcomingDeadlines.length > 0) {
            const list = upcomingDeadlines
                .map((r: any) => `${r.property_name} (check-in ${r.check_in})`)
                .join('\n');
            await createNotification(
                `${upcomingDeadlines.length} TGX booking(s) checking in within ${DEADLINE_WINDOW_HOURS}h`,
                `Upcoming check-ins:\n${list}`
            );
        }

        return res.json({ ok: true, checkedAt: new Date().toISOString(), ...results });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/sync-hotel-deals
// Schedule: daily at 05:00 UTC  (0 5 * * *)
// ─────────────────────────────────────────────────────────────────────────────
// Hotel deals come from TGX searches — kept as a stub until TGX sync is live.

router.get('/sync-hotel-deals', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        console.log('[cron/sync-hotel-deals] Not yet implemented — hotel deals are populated via etg-reviews-sync');
        return res.json({ ok: true, message: 'Hotel deals sync deferred to TGX batch flow' });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/sync-dest-cache
// Schedule: weekly  (0 1 * * 0)
// Bulk-fetches the full TGX destination list and populates tgx_destination_cache
// so city-name → dest-code resolution never hits TGX at search time.
// ─────────────────────────────────────────────────────────────────────────────

const DESTINATIONS_QUERY = `
query TgxListDestinations($criteria: HotelXDestinationListInput!, $token: String) {
  hotelX {
    destinations(criteria: $criteria, token: $token) {
      token
      edges { node { destinationData { code type texts { text language } } } }
    }
  }
}`;

router.get('/sync-dest-cache', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const cfg = getTgxConfig();
        const t0  = Date.now();

        // city_key (lowercase english name) → destination_code
        // CITY beats ZONE when both share the same name; first-seen wins on ties.
        const destMap = new Map<string, string>();
        let token: string | null = null;
        let page = 0;
        const MAX_PAGES = 100;

        do {
            page++;
            let result: any;
            try {
                result = await tgxGraphQL(
                    DESTINATIONS_QUERY,
                    { criteria: { access: cfg.accessCode }, ...(token ? { token } : {}) },
                );
            } catch (e: any) {
                console.warn(`[sync-dest-cache] Page ${page} failed: ${e.message?.slice(0, 200)}`);
                break;
            }

            const conn = result?.data?.hotelX?.destinations;
            if (!conn) {
                console.warn('[sync-dest-cache] Unexpected TGX response:', JSON.stringify(result?.errors ?? result).slice(0, 300));
                break;
            }

            const edges: any[] = conn.edges ?? [];
            token = conn.token ?? null;

            for (const edge of edges) {
                const dest = edge?.node?.destinationData;
                if (!dest?.code) continue;
                const englishText = (dest.texts ?? []).find((t: any) => t.language === 'en')?.text;
                if (!englishText) continue;
                const key      = englishText.toLowerCase().trim();
                const existing = destMap.get(key);
                // CITY over ZONE; first-seen wins on same type
                if (!existing || (dest.type === 'CITY')) {
                    destMap.set(key, dest.code as string);
                }
            }

            console.log(`[sync-dest-cache] Page ${page}: ${edges.length} edges, map=${destMap.size}${token ? '' : ' (last)'}`);
        } while (token && page < MAX_PAGES);

        if (destMap.size === 0) {
            return res.status(502).json({ ok: false, error: 'No destinations returned from TGX — check access code' });
        }

        // Batch upsert in chunks of 500 using raw SQL for performance
        const entries = [...destMap.entries()];
        let upserted  = 0;
        const BATCH   = 500;

        for (let i = 0; i < entries.length; i += BATCH) {
            const chunk = entries.slice(i, i + BATCH);
            try {
                // Build a VALUES list and upsert in one statement
                await prisma.$executeRaw`
                    INSERT INTO tgx_destination_cache (city_key, destination_code)
                    SELECT v.city_key, v.destination_code
                    FROM jsonb_to_recordset(${JSON.stringify(
                        chunk.map(([city_key, destination_code]) => ({ city_key, destination_code }))
                    )}::jsonb) AS v(city_key text, destination_code text)
                    ON CONFLICT (city_key) DO UPDATE
                        SET destination_code = EXCLUDED.destination_code
                    WHERE tgx_destination_cache.destination_code != 'NONE'
                `;
                upserted += chunk.length;
            } catch (e: any) {
                console.warn(`[sync-dest-cache] Batch ${i} failed: ${e.message?.slice(0, 200)}`);
            }
        }

        const elapsed = Date.now() - t0;
        console.log(`[sync-dest-cache] Done: ${upserted}/${destMap.size} upserted in ${elapsed}ms`);
        return res.json({ ok: true, pages: page, totalMapped: destMap.size, upserted, elapsedMs: elapsed });
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/fill-dest-cache
// Schedule: daily at 08:00 UTC. Was every two hours "until the gap is closed"; it closed —
// the first run after the NOT EXISTS fix queued 2 cities against a cache of 458,275.
// Fills missing entries: cities in hotel_content with no dest code yet,
// resolved one-by-one via TGX destinationSearcher.
// Query params: limit (default 100, max 500), min_hotels (default 5)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/fill-dest-cache', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const limit     = Math.min(parseInt((req.query.limit      as string) ?? '100', 10), 500);
        const minHotels = parseInt((req.query.min_hotels as string) ?? '5', 10);
        const t0        = Date.now();

        // Cities in hotel_content with enough hotels but no dest code, ordered by hotel count.
        //
        // NOT EXISTS, deliberately. This used a `NOT IN` subquery over `tgx_destination_cache`,
        // and that is what made this job run for two days on 2026-12-08 before it was cancelled
        // by hand. PostgreSQL never rewrites a `NOT IN` subquery as an
        // anti-join; it hashes the subquery result when that fits work_mem and otherwise falls
        // back to a Materialize node rescanned once per outer row. The cache passed 458k rows, the
        // hash stopped fitting, and the plan quietly became ~267k x 458k comparisons — EXPLAIN put
        // it at a cost of 4.9 billion. NOT EXISTS is a real anti-join node, so the planner can
        // hash or merge it and spill to disk instead of degrading to a nested loop.
        //
        // Identical in meaning here because `city_key` is the primary key and so never NULL — the
        // three-valued logic that makes the two forms differ cannot arise.
        //
        // Neither the lower(city) index nor the statement_timeout fixed this. The index is what
        // the scan below uses; the timeout only shortened the failure from two days to thirty
        // minutes. The query still never returned, so no destination was ever resolved.
        const rows = await prisma.$queryRaw<{ city: string; cnt: bigint }[]>`
            SELECT lower(hc.city) AS city, count(*) AS cnt
            FROM hotel_content hc
            WHERE hc.city IS NOT NULL
              AND hc.city != ''
              AND NOT EXISTS (
                  SELECT 1 FROM tgx_destination_cache c WHERE c.city_key = lower(hc.city)
              )
            GROUP BY lower(hc.city)
            HAVING count(*) >= ${minHotels}
            ORDER BY count(*) DESC
            LIMIT ${limit}
        `;

        if (!rows.length) {
            return res.json({ ok: true, processed: 0, resolved: 0, message: 'No uncached cities — all caught up.' });
        }

        console.log(`[fill-dest-cache] Processing ${rows.length} cities (min_hotels=${minHotels}) in background`);

        // Respond immediately; resolution runs in background (each city can take up to 30s)
        res.json({ ok: true, message: `Fill started for ${rows.length} cities`, queued: rows.length });

        let resolved = 0;
        let failed   = 0;

        for (const row of rows) {
            const cityName = row.city;
            try {
                const code = await Promise.race([
                    resolveTgxDestinationCode(cityName, prisma),
                    new Promise<undefined>(r => setTimeout(() => r(undefined), 30_000)),
                ]);

                if (code) {
                    resolved++;
                    console.log(`[fill-dest-cache] ✓ ${cityName} → ${code}`);
                } else {
                    failed++;
                    console.log(`[fill-dest-cache] ✗ ${cityName} — no code, marking NONE`);
                    // Insert NONE sentinel so this city is skipped on future runs
                    await prisma.$executeRaw`
                        INSERT INTO tgx_destination_cache (city_key, destination_code)
                        VALUES (${cityName}, 'NONE')
                        ON CONFLICT (city_key) DO NOTHING
                    `;
                }
            } catch (e: any) {
                failed++;
                console.warn(`[fill-dest-cache] ✗ ${cityName} error: ${e.message?.slice(0, 80)}`);
            }
            await new Promise(r => setTimeout(r, 1_000));
        }

        const elapsed = Date.now() - t0;
        console.log(`[fill-dest-cache] Done: ${resolved} resolved, ${failed} unresolvable in ${elapsed}ms`);
    } catch (err) {
        next(err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/refresh-hotel-content
// Schedule: daily at 02:00 UTC  (0 2 * * *)
// Downloads hotel static content from TGX Hotels Query for the top searched
// cities and upserts into hotel_content. Never overwrites richer existing data.
// Query params: limit (default 30, max 100)
// ─────────────────────────────────────────────────────────────────────────────

const HOTEL_CONTENT_QUERY = `
query TgxHotelContent($criteria: HotelXHotelListInput!, $token: String) {
  hotelX {
    hotels(criteria: $criteria, token: $token) {
      token
      edges {
        node {
          hotelData {
            code hotelName categoryCode chainCode
            descriptions { type texts { language text } }
            medias { url type order }
            location { coordinates { latitude longitude } address city country zipCode }
            contact { email telephone fax web }
            allAmenities { edges { node { amenityData { amenityCode type } } } }
            checkIn  { schedule { startTime endTime } instructions { language text } }
            checkOut { schedule { startTime endTime } instructions { language text } }
            giataData { id }
          }
        }
      }
    }
  }
}`;

function _extractDescription(descriptions: any[]): { description: string | null; importantInfo: string | null } {
    if (!descriptions?.length) return { description: null, importantInfo: null };
    let description: string | null = null;
    const extra: string[] = [];
    for (const d of descriptions) {
        const en   = (d.texts ?? []).find((t: any) => t.language?.toLowerCase().startsWith('en'));
        const text = en?.text ?? d.texts?.[0]?.text ?? null;
        if (!text) continue;
        if (d.type === 'GENERAL' && !description) description = text;
        else if (text) extra.push(text);
    }
    if (!description && extra.length) description = extra.shift() ?? null;
    return { description, importantInfo: extra.length ? extra.join('\n\n') : null };
}

function _extractImages(medias: any[]): string[] {
    return (medias ?? [])
        .sort((a: any, b: any) => (a.order ?? 99) - (b.order ?? 99))
        .filter((m: any) => m.url)
        .map((m: any) => m.url as string)
        .slice(0, 10);
}

function _extractAmenities(allAmenities: any): string[] {
    return (allAmenities?.edges ?? [])
        .map((e: any) => otvCodeToLabel(e?.node?.amenityData?.amenityCode ?? ''))
        .filter(Boolean);
}

function _extractCheckTime(info: any, useStart = true): string | null {
    if (!info) return null;
    const fromSchedule = useStart ? info.schedule?.startTime : (info.schedule?.endTime ?? info.schedule?.startTime);
    if (fromSchedule) return fromSchedule;
    const instructions: any[] = info.instructions ?? [];
    const en = instructions.find((t: any) => t.language?.toLowerCase().startsWith('en'));
    return en?.text ?? instructions[0]?.text ?? null;
}

async function _fetchAndUpsertCityContent(
    cfg: ReturnType<typeof getTgxConfig>,
    cityKey: string,
    destCode: string | null,
    countryCode: string,
): Promise<number> {
    const PAGE_SIZE = 500;
    let token: string | null = null;
    let totalSaved = 0;
    let page = 0;
    const MAX_PAGES = 4;

    do {
        const criteria: Record<string, unknown> = { access: cfg.accessCode, maxSize: PAGE_SIZE };
        if (destCode)   criteria.destinationCodes = [destCode];
        else if (countryCode) criteria.countries  = [countryCode.toUpperCase()];

        let result: any;
        try {
            result = await tgxGraphQL(HOTEL_CONTENT_QUERY, { criteria, ...(token ? { token } : {}) });
        } catch (e: any) {
            console.warn(`[refresh-hotel-content] TGX query failed for "${cityKey}": ${e.message}`);
            break;
        }

        const hotelList = result?.data?.hotelX?.hotels ?? {};
        const edges: any[] = hotelList.edges ?? [];
        token = hotelList.token ?? null;
        page++;

        for (const edge of edges) {
            const hd = edge?.node?.hotelData;
            if (!hd?.code) continue;

            const lat    = Number(hd.location?.coordinates?.latitude  ?? 0);
            const lng    = Number(hd.location?.coordinates?.longitude ?? 0);
            const images = _extractImages(hd.medias ?? []);
            const { description, importantInfo } = _extractDescription(hd.descriptions ?? []);
            const starRating  = Number((hd.categoryCode ?? '').replace(/[^0-9]/g, '') || 0);
            const amenities   = _extractAmenities(hd.allAmenities);
            const checkInTime  = _extractCheckTime(hd.checkIn,  true);
            const checkOutTime = _extractCheckTime(hd.checkOut, false);
            const rawCountry   = hd.location?.country;
            const country      = typeof rawCountry === 'string' ? rawCountry : (rawCountry?.code ?? countryCode ?? null);
            const contact      = hd.contact && (hd.contact.email || hd.contact.telephone || hd.contact.fax || hd.contact.web)
                ? { email: hd.contact.email, phone: hd.contact.telephone, fax: hd.contact.fax, web: hd.contact.web }
                : null;

            try {
                await prisma.$executeRaw`
                    INSERT INTO hotel_content
                        (hotel_id, name, images, lat, lng, address, city, country,
                         description, star_rating, amenities,
                         check_in_time, check_out_time, important_information,
                         contact_info, chain_code, giata_id,
                         content_source, fetched_at)
                    VALUES (
                        ${hd.code},
                        ${hd.hotelName ?? null},
                        ${images}::text[],
                        ${lat}::float8, ${lng}::float8,
                        ${hd.location?.address ?? null},
                        ${hd.location?.city ?? null},
                        ${country},
                        ${description},
                        ${starRating}::int,
                        ${JSON.stringify(amenities)}::jsonb,
                        ${checkInTime},
                        ${checkOutTime},
                        ${importantInfo},
                        ${contact ? JSON.stringify(contact) : null}::jsonb,
                        ${hd.chainCode ?? null},
                        ${hd.giataData?.id ?? null},
                        'tgx',
                        now()
                    )
                    ON CONFLICT (hotel_id) DO UPDATE SET
                        name        = CASE WHEN hotel_content.name IS NULL OR hotel_content.name = hotel_content.hotel_id
                                     THEN COALESCE(EXCLUDED.name, hotel_content.name) ELSE hotel_content.name END,
                        images      = CASE WHEN array_length(hotel_content.images, 1) > 0
                                     THEN hotel_content.images ELSE EXCLUDED.images END,
                        lat         = CASE WHEN EXCLUDED.lat != 0 THEN EXCLUDED.lat ELSE hotel_content.lat END,
                        lng         = CASE WHEN EXCLUDED.lng != 0 THEN EXCLUDED.lng ELSE hotel_content.lng END,
                        address     = COALESCE(hotel_content.address,     EXCLUDED.address),
                        city        = COALESCE(hotel_content.city,        EXCLUDED.city),
                        country     = COALESCE(hotel_content.country,     EXCLUDED.country),
                        description = COALESCE(hotel_content.description, EXCLUDED.description),
                        star_rating = CASE WHEN hotel_content.star_rating IS NOT NULL AND hotel_content.star_rating != 0
                                     THEN hotel_content.star_rating ELSE EXCLUDED.star_rating END,
                        amenities   = CASE WHEN hotel_content.amenities IS NOT NULL
                                          AND jsonb_typeof(hotel_content.amenities) = 'array'
                                          AND jsonb_array_length(hotel_content.amenities) > 0
                                     THEN hotel_content.amenities ELSE EXCLUDED.amenities END,
                        check_in_time         = COALESCE(hotel_content.check_in_time,         EXCLUDED.check_in_time),
                        check_out_time        = COALESCE(hotel_content.check_out_time,        EXCLUDED.check_out_time),
                        important_information = COALESCE(hotel_content.important_information, EXCLUDED.important_information),
                        contact_info          = COALESCE(hotel_content.contact_info,          EXCLUDED.contact_info),
                        chain_code            = COALESCE(hotel_content.chain_code,            EXCLUDED.chain_code),
                        giata_id              = COALESCE(hotel_content.giata_id,              EXCLUDED.giata_id),
                        content_source        = COALESCE(hotel_content.content_source, 'tgx'),
                        fetched_at            = now()
                `;
                totalSaved++;
            } catch { /* skip individual hotel failures */ }
        }

        console.log(`[refresh-hotel-content] "${cityKey}" page ${page}: ${edges.length} hotels (more=${!!token})`);
    } while (token && page < MAX_PAGES);

    return totalSaved;
}

router.get('/refresh-hotel-content', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const limit = Math.min(parseInt((req.query.limit as string) ?? '30', 10), 100);
        const cfg   = getTgxConfig();
        const t0    = Date.now();

        const cities = await prisma.hotel_search_stats.findMany({
            orderBy: { search_count: 'desc' },
            take:    limit,
            select:  { city_key: true, country_code: true },
        });

        if (!cities.length) {
            console.log('[refresh-hotel-content] No cities in hotel_search_stats — skipping');
            return res.json({ ok: true, message: 'No cities to refresh', updated: 0 });
        }

        const cityKeys  = cities.map(r => r.city_key);
        const destRows  = await prisma.tgx_destination_cache.findMany({
            where:  { city_key: { in: cityKeys } },
            select: { city_key: true, destination_code: true },
        });
        const destCodeMap = new Map(destRows.map(r => [r.city_key, r.destination_code]));

        // Respond immediately — each city can take minutes
        res.json({ ok: true, message: `Hotel content refresh started (limit=${limit})`, cities: cities.length });

        let totalUpdated = 0;
        for (const { city_key, country_code } of cities) {
            const destCode = destCodeMap.get(city_key) ?? null;
            if (destCode === 'NONE') continue;
            console.log(`[refresh-hotel-content] Seeding "${city_key}" destCode=${destCode ?? 'none'}`);
            try {
                const saved = await _fetchAndUpsertCityContent(cfg, city_key, destCode, country_code);
                totalUpdated += saved;
            } catch (e: any) {
                console.warn(`[refresh-hotel-content] Failed for "${city_key}": ${e.message}`);
            }
            await new Promise(r => setTimeout(r, 300));
        }

        const elapsed = Date.now() - t0;
        console.log(`[refresh-hotel-content] Done: ${totalUpdated} hotels across ${cities.length} cities in ${elapsed}ms`);
    } catch (err) {
        next(err);
    }
});

// ── Geocode hotels via Nominatim (OSM) ───────────────────────────────────────
// GET /cron/geocode-hotels?batch=100&offset=0
// Finds hotels with lat=0 & lng=0, geocodes each address via Nominatim (1 req/s),
// and writes the precise coordinates back to hotel_content.
router.get('/geocode-hotels', async (req: Request, res: Response, next: NextFunction) => {
    const batch  = Math.min(parseInt(String(req.query.batch  ?? 100), 10), 500);
    const offset = parseInt(String(req.query.offset ?? 0),   10);

    try {
        const hotels = await prisma.hotel_content.findMany({
            where:   { address: { not: null }, osm_geocoded_at: null },
            select:  { hotel_id: true, name: true, address: true, city: true, country: true },
            take:    batch,
            skip:    offset,
            orderBy: { hotel_id: 'asc' },
        });

        if (!hotels.length) {
            return res.json({ updated: 0, remaining: 0, message: 'Nothing to geocode' });
        }

        let updated = 0;
        let failed  = 0;

        for (const hotel of hotels) {
            const query = [hotel.address, hotel.city, hotel.country].filter(Boolean).join(', ');
            try {
                const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=1`;
                const nominatimRes = await fetch(url, {
                    headers: { 'User-Agent': 'CheapestGo/1.0 (support@cheapestgo.com)' },
                    signal: AbortSignal.timeout(8000),
                });
                const data = await nominatimRes.json() as { lat: string; lon: string }[];
                if (data.length && data[0].lat && data[0].lon) {
                    await prisma.hotel_content.update({
                        where: { hotel_id: hotel.hotel_id },
                        data:  { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon), osm_geocoded_at: new Date() },
                    });
                    updated++;
                } else {
                    await prisma.hotel_content.update({
                        where: { hotel_id: hotel.hotel_id },
                        data:  { osm_geocoded_at: new Date() },
                    });
                    failed++;
                }
            } catch {
                // network error — don't mark as done, will retry next run
                failed++;
            }
            // Nominatim policy: max 1 request per second
            await new Promise(r => setTimeout(r, 1100));
        }

        const remaining = await prisma.hotel_content.count({ where: { address: { not: null }, osm_geocoded_at: null } });

        return res.json({ updated, failed, remaining, processed: hotels.length });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/v2/cron/seed-room-groups?batch=150&force=true
 *
 * Fills in room-level photos and amenities from ETG ahead of anyone searching (C6, ported from
 * v1). Without it the first customer to open a property pays for the supplier call, and a
 * hotel nobody has opened yet shows rooms with no pictures.
 *
 * Never-seeded hotels come first, then the stalest, so a run cut short by its batch spends its
 * calls where they are worth most.
 */
router.get('/seed-room-groups', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const batch = Number.parseInt(String(req.query.batch ?? '150'), 10) || 150;
        const force = String(req.query.force ?? '') === 'true';
        const result = await new RoomCatalogService().seedRoomGroupsBatch({ batch, force });
        res.json({ ok: true, ...result });
    } catch (err) { next(err); }
});

/**
 * GET /api/v2/cron/etg-dump-sync?type=incremental&force=true&dry_run=true
 *
 * The catalog's static content — rooms, photos, description, amenities, policies — from ETG's
 * bulk dump (C6, ported from v1). `incremental` for the nightly run, `full` for a rebuild.
 *
 * Long-running by nature: the dump is hundreds of megabytes and the response is the summary of
 * a pass over all of it.
 */
router.get('/etg-dump-sync', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const type   = String(req.query.type ?? '') === 'incremental' ? 'incremental' : 'full';
        const force  = String(req.query.force ?? '') === 'true';
        const dryRun = String(req.query.dry_run ?? '') === 'true';

        console.log(`[etg-dump] start ${type} (force=${force} dry_run=${dryRun})`);
        const stats = await processDump(await getDumpUrl(type), { force, dryRun });
        console.log('[etg-dump] done', stats);

        res.json({ ok: true, type, force, dry_run: dryRun, ...stats });
    } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/hotel-reconciliation
// Schedule: hourly  (0 * * * *)
// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v2/cron/otv-portfolio-sync
// Schedule: nightly
// Query: ?dry_run=true  ?skip_backfill=true  ?max_pages=N  ?limit=N|all
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Two of these must never overlap.
 *
 * The sync stages the codes it has seen in a table it truncates on entry, so a second run
 * starting mid-flight would empty the first run's evidence — and the first would then conclude
 * that everything it had already passed is missing from the portfolio and delist it.
 *
 * The number is carried over from v1 unchanged, and must stay that way while both generations
 * can still reach this database: the lock only works if every runner asks for the same key.
 * An arbitrary constant, chosen once and never derived — `hashtext` would be shorter but its
 * value is not contractual across major versions, and a lock key that quietly changes under a
 * database upgrade is a lock that stops locking.
 */
const OTV_SYNC_LOCK_KEY = 4820_1114;

function portfolioLimit(raw: unknown): number {
    if (raw === 'all') return Infinity;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_BACKFILL_LIMIT;
}

/**
 * Keeps `hotel_content` in line with what OTV will actually sell, and gives newly listed hotels
 * their photographs. Ported from v1 (#123): it was the only job left in the v1 schedule with no
 * counterpart here, and v1 cannot be retired while it is the only thing running it.
 *
 * It belongs in the sidecar rather than a workflow calling the public URL: Cloudflare cuts an
 * origin response off at about 100 seconds and this runs for an hour or more. The sidecar
 * reaches this process over the Docker network, so nothing in between can time it out.
 */
router.get('/otv-portfolio-sync', async (req: Request, res: Response, next: NextFunction) => {
    const dryRun       = String(req.query.dry_run ?? '')       === 'true';
    const skipBackfill = String(req.query.skip_backfill ?? '') === 'true';
    const maxPagesRaw  = Number(req.query.max_pages);
    const maxPages     = Number.isFinite(maxPagesRaw) && maxPagesRaw > 0 ? maxPagesRaw : undefined;
    const limit        = portfolioLimit(req.query.limit);
    // A probe knob, not a tuning dial: `PAGE_SIZE` is the scheduled value and this exists so a
    // larger page can be measured against the live portfolio without a deploy per attempt.
    const pageSizeRaw  = Number(req.query.page_size);
    const pageSize     = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? pageSizeRaw : undefined;

    // Said before anything can go wrong, so that "the job did not run" and "the job was never
    // asked" are distinguishable in the log.
    console.log(`[otv-sync] asked (dry_run=${dryRun} skip_backfill=${skipBackfill} limit=${limit})`);

    // One connection for the whole run, holding the lock and doing the work — an advisory lock
    // belongs to its connection, so the two cannot be separated.
    let held: Awaited<ReturnType<ReturnType<typeof getSqlAdmin>['reserve']>> | null = null;
    let locked = false;

    try {
        held = await getSqlAdmin().reserve();

        const [{ got }] = await held<{ got: boolean }[]>`
            SELECT pg_try_advisory_lock(${OTV_SYNC_LOCK_KEY}) AS got
        `;
        if (!got) {
            console.warn('[otv-sync] another run holds the lock — standing down');
            return res.status(409).json({ error: 'A portfolio sync is already running', running: true });
        }
        locked = true;

        const portfolio = await syncOtvPortfolio(held, { dryRun, maxPages, pageSize });

        // Only after a clean sync. A sync that stopped early already refuses to delist anything,
        // and there is no sense buying photographs on the strength of a run that did not finish.
        if (!portfolio.complete) {
            return res.status(500).json({ ok: false, portfolio, backfill: null });
        }

        const backfill = dryRun || skipBackfill
            ? null
            : await backfillHotelContent(held, { limit });

        return res.json({ ok: true, portfolio, backfill });
    } catch (err) {
        return next(err);
    } finally {
        // Releasing the connection would drop the lock with it, but only once this process lets
        // go of it. Unlocking first keeps a crashed run from leaving a lock behind for as long
        // as the pool holds the connection open.
        if (held) {
            if (locked) {
                await held`SELECT pg_advisory_unlock(${OTV_SYNC_LOCK_KEY})`.catch(() => {});
            }
            held.release();
        }
    }
});

// ─────────────────────────────────────────────────────────────────────────────

/** How far back a run looks. A charge older than this is a support matter, not an alert. */
const RECONCILIATION_WINDOW_DAYS = 30;

/**
 * Hotel, flight and golf charges that succeeded in Stripe with no booking row behind them — **Unrecorded
 * Reservations** — raised as one notification per reference, ever.
 *
 * It deliberately repairs nothing. A reconciler that writes based on payment evidence
 * eventually acts on a stale read, and the action at the end of that path is a refund;
 * ADR-0023 already settled that refusing is the safe direction. Repair is an admin action.
 */
router.get('/hotel-reconciliation', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const result = await findUnrecordedReservations(RECONCILIATION_WINDOW_DAYS);

        // A refusal is not a failure to report quietly — it means the job cannot tell whether
        // anything is wrong, which is worse than finding nothing.
        if (!result.ok) {
            console.error('[hotel-reconciliation] REFUSED:', result.refusedReason);
            return res.status(409).json({ success: false, refused: result.refusedReason });
        }

        const fresh = await filterAlreadyNotified(result.unrecorded);

        for (const item of fresh) {
            // fromStripeAmount, not `/ 100` — a KRW charge has no subunit, and an
            // unrecorded-charge alert that understates the money by 100× reads as noise.
            const amount = fromStripeAmount(item.amount, item.currency)
                .toLocaleString('en-US', { maximumFractionDigits: 2 });
            const where = item.product === 'flight'
                ? `Check Duffel${item.lookup.bookingSessionId ? ` (checkout session ${item.lookup.bookingSessionId})` : ''} before acting.`
                : item.product === 'golf'
                    ? `Check golf booking ${item.lookup.golfBookingId ?? '(no id on the charge)'} before acting.`
                    : 'Check the supplier dashboard, then rebuild it from Admin → Reconciliation.';
            await createNotification(
                UNRECORDED_NOTIFICATION_TITLE,
                `[${item.product}] ${item.bookingReference} — ${item.currency.toUpperCase()} ${amount} charged ${item.created.slice(0, 10)} `
                + `to ${item.holderEmail ?? 'unknown'} (${item.brand ?? 'brand unknown'}) has no booking row. `
                + `PaymentIntent: ${item.paymentIntentId}. ${item.refunded ? 'Charge was refunded. ' : ''}`
                + `The customer may be holding a reservation the platform cannot see. ${where}`,
            );
            console.warn(`[hotel-reconciliation] unrecorded ${item.product}: ${item.bookingReference} (${item.paymentIntentId})`);
        }
        for (const w of result.warnings) console.error('[hotel-reconciliation] NOT CHECKED —', w);

        res.json({
            success:       true,
            windowDays:    result.windowDays,
            scanned:       result.scanned,
            unrecorded:    result.unrecorded.length,
            newlyNotified: fresh.length,
            references:    result.unrecorded.map((u) => u.bookingReference),
            warnings:      result.warnings,
        });
    } catch (err) { next(err); }
});

// -----------------------------------------------------------------------------
// GET /api/v2/cron/hotel-booking-sweep
// Schedule: every 10 minutes  (*/10 * * * *)
//
// Releases payments nobody finished, and says out loud about bookings stuck with the
// supplier. It never books and never calls a supplier: an authorisation that was held and
// then abandoned is voided, and an attempt the supplier was asked about is only ever
// *reported* — that one has a reservation behind it that a person has to look at
// (ADR-0026). No search runs here, which TravelgateX forbids from a schedule.
// -----------------------------------------------------------------------------

const SWEEP_ATTENTION_TITLE = 'Hotel booking needs review';
/** Kept apart from the attention title so the dedup lookups cannot collide. */
const SWEEP_ANOMALY_TITLE = 'Hotel sweep could not settle a booking';

/**
 * GET /api/v2/cron/property-snapshot-backfill
 *
 * Gives bookings taken before snapshots existed the property record they should have had
 * (ADR-0007). Scoped to bookings rather than the catalogue: 1.27M hotels exist and only the
 * ones someone is sleeping in need a phone number on a voucher. Adds only — a booking that
 * already has a snapshot keeps the one the guest was shown.
 */
router.get('/property-snapshot-backfill', async (req: Request, res: Response, next: NextFunction) => {
    try {
        const asked = Number(req.query.limit);
        const report = await backfillPropertySnapshots(
            Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_SNAPSHOT_BACKFILL_LIMIT,
        );

        // A booking with no hotel code to ask about will never resolve itself, so it is said
        // out loud once rather than counted silently on every run.
        if (report.unknown.length) {
            console.warn(`[property-snapshot-backfill] no hotel code for: ${report.unknown.join(', ')}`);
        }
        res.json({ success: true, ...report, captured: report.captured.length, references: report.captured });
    } catch (err) { next(err); }
});

router.get('/hotel-booking-sweep', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const report = await new HotelBookingLifecycleService().sweep();

        // One notification per reference, ever: the job runs every ten minutes and a stuck
        // booking stays stuck until somebody acts, so repeating it would only train people
        // to ignore it.
        let announced = 0;
        for (const item of report.attention) {
            const seen = await prisma.notifications.findFirst({
                where:  { title: SWEEP_ATTENTION_TITLE, description: { contains: item.reference } },
                select: { id: true },
            }).catch(() => null);
            if (seen) continue;

            await createNotification(
                SWEEP_ATTENTION_TITLE,
                `${item.reference} has been ${item.status} for ${item.ageMinutes} minutes`
                + `${item.failureCode ? ` (${item.failureCode})` : ''}. The supplier may hold a reservation `
                + "the platform has not confirmed, and the guest's payment is being kept. Check the supplier "
                + 'dashboard before releasing or capturing anything.',
            );
            announced++;
        }

        // Anomalies went to a console line and nowhere else, and the crontab sends this
        // response to /dev/null - so 'payment was captured but the supplier was never asked'
        // reached no one. Announced on the same terms as attention: once per reference, ever,
        // because the job runs every ten minutes and a stuck booking stays stuck.
        let flagged = 0;
        for (const a of report.anomalies) {
            console.warn(`[hotel-booking-sweep] ${a.reference}: ${a.reason}`);

            const seen = await prisma.notifications.findFirst({
                where:  { title: SWEEP_ANOMALY_TITLE, description: { contains: a.reference } },
                select: { id: true },
            }).catch(() => null);
            if (seen) continue;

            await createNotification(
                SWEEP_ANOMALY_TITLE,
                `${a.reference}: ${a.reason}. The sweep could not settle this one on its own, so the `
                + 'money and the supplier may disagree. Check Stripe and the supplier dashboard before '
                + 'releasing or capturing anything.',
                'alert',
            );
            flagged++;
        }

        res.json({
            success:   true,
            scanned:   report.scanned,
            expired:   report.expired.length,
            anomalies: report.anomalies,
            attention: report.attention.length,
            announced,
            flagged,
        });
    } catch (err) { next(err); }
});

// -----------------------------------------------------------------------------
// GET /api/v2/cron/flight-booking-sweep
// Schedule: every 10 minutes  (*/10 * * * *)
//
// The flight half of the sweep above. Releases card holds nobody finished, and says out loud
// about attempts stuck with the airline. It never orders and never calls Duffel: a hold the
// airline was never asked about is voided, and an attempt it was asked about is only ever
// *reported* — Duffel may have issued a ticket a person has to find before anything is
// released or captured.
// -----------------------------------------------------------------------------

const FLIGHT_SWEEP_ATTENTION_TITLE = 'Flight booking needs review';

router.get('/flight-booking-sweep', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const report = await new FlightBookingLifecycleService().sweep();

        // One notification per attempt, ever, as for hotels.
        let announced = 0;
        for (const item of report.attention) {
            const seen = await prisma.notifications.findFirst({
                where:  { title: FLIGHT_SWEEP_ATTENTION_TITLE, description: { contains: item.sessionId } },
                select: { id: true },
            }).catch(() => null);
            if (seen) continue;

            await createNotification(
                FLIGHT_SWEEP_ATTENTION_TITLE,
                `Booking session ${item.sessionId} has been ${item.status} for ${item.ageMinutes} minutes`
                + `${item.failureCode ? ` (${item.failureCode})` : ''}. `
                + (item.supplierOrderId
                    ? `Duffel holds order ${item.supplierOrderId}. `
                    : 'Duffel may hold an order the platform has not confirmed. ')
                + "The traveller's card is being held. Check the Duffel dashboard and the attempt's "
                + 'flight_booking_events before releasing or capturing anything.',
            );
            announced++;
        }

        for (const a of report.anomalies) {
            console.warn(`[flight-booking-sweep] ${a.sessionId}: ${a.reason}`);
        }

        res.json({
            success:   true,
            scanned:   report.scanned,
            expired:   report.expired.length,
            anomalies: report.anomalies,
            attention: report.attention.length,
            announced,
        });
    } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/cron/platform-cost-reconciliation
// Schedule: monthly on the 4th  (0 6 4 * *)
// ─────────────────────────────────────────────────────────────────────────────

/** Half a point of drift in the Stripe rate is worth a decision; less is noise. */
const STRIPE_RATE_DRIFT_TOLERANCE = 0.005;

/**
 * Monthly check that the markup actually covered Platform Cost.
 *
 * Runs after Duffel invoices (issued by the 3rd), so the number it reports can be checked
 * against the real bill rather than standing alone. It notifies only when something needs a
 * decision — an under-recovering month, or a Stripe rate that has drifted from what
 * pricing.ts charges against — because a job that reports every month is a job nobody reads.
 */
router.get('/platform-cost-reconciliation', async (req: Request, res: Response, next: NextFunction) => {
    try {
        // `month=YYYY-MM` re-runs a past period; the default is last month, since Duffel bills
        // in arrears and the current month is always partial.
        const month  = typeof req.query.month === 'string' ? req.query.month : undefined;
        const result = await reconcilePlatformCost(month);

        console.log(
            `[platform-cost] ${result.month}: orders=${result.orders} cancelled=${result.cancelled} `
            + `c=${result.cancellationRate === null ? 'n/a' : (result.cancellationRate * 100).toFixed(1) + '%'} `
            + `markup=${result.markupRetainedUsd} stripe=${result.stripeFeeRecordedUsd} (est ${result.stripeFeeEstimatedUsd}) `
            + `duffel≈${result.duffelExpectedUsd} net=${result.netUsd}`,
        );
        for (const c of result.caveats) console.log(`[platform-cost] caveat: ${c}`);

        // Under-recovery is the condition the whole pricing model exists to avoid, so it is
        // worth waking someone for. A month with no orders is not under-recovery.
        if (result.orders > 0 && result.netUsd < 0) {
            await createNotification(
                'Platform Cost not recovered',
                `${result.month}: markup retained ${result.markupRetainedUsd} against `
                + `${result.stripeFeeRecordedUsd || result.stripeFeeEstimatedUsd} Stripe and `
                + `~${result.duffelExpectedUsd} Duffel — short by ${Math.abs(result.netUsd).toFixed(2)}. `
                + `${result.orders} order(s), ${result.cancelled} cancelled. `
                + 'Check against the Duffel invoice before retuning rates.',
            );
        }

        // A drifted Stripe rate is the failure that hid the original problem: the model charges
        // against a number that stopped being true and nothing says so.
        if (
            result.stripeRateObserved !== null
            && Math.abs(result.stripeRateObserved - result.stripeRateConfigured) > STRIPE_RATE_DRIFT_TOLERANCE
        ) {
            await createNotification(
                'Stripe rate has drifted from STRIPE_RATE',
                `${result.month}: charges settled at ${(result.stripeRateObserved * 100).toFixed(2)}% `
                + `while pricing.ts assumes ${(result.stripeRateConfigured * 100).toFixed(2)}%. `
                + 'Every markup figure is derived from the configured rate, so this understates cost on every booking.',
            );
        }

        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

/**
 * Is the hotel supplier still selling?
 *
 * The probe itself lives in `adminSettingsService`, because the admin screen's "Check now"
 * button needs the same check behind session auth rather than the cron secret.
 *
 * Distinct from `/admin/tgx-health`, which pings TGX with `{ __typename }`: that answers
 * "is the gateway reachable", which stayed green throughout the 2026-10-26 outage while
 * every hotel search returned nothing.
 */
router.get('/supplier-health', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        res.json(await adminSettingsService.runSupplierHealthCheck());
    } catch (err) { next(err); }
});

/**
 * Golf tee times, topped up to the end of each course's booking window (daily). Generation also runs
 * when a schedule is added or a course's window changes; this is what moves the window forward a day
 * at a time. Existing tee times are never touched, so running it twice is harmless.
 */
router.get('/golf-generate-tee-times', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const { GolfTeeTimesService } = await import('@/services/golfTeeTimes.service');
        res.json({ success: true, created: await new GolfTeeTimesService().generate() });
    } catch (err) { next(err); }
});

/**
 * Golf bookings nobody finished (every 5 minutes): holds whose 15 minutes ran out and requests the team
 * did not answer in time. Their cards are released, never charged, and their spots go back on sale.
 * Moves only bookings already past their deadline, so running it by hand is harmless.
 */
router.get('/golf-booking-sweep', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const { GolfBookingsService } = await import('@/services/golfBookings.service');
        res.json({ success: true, ...(await new GolfBookingsService().sweep()) });
    } catch (err) { next(err); }
});

/**
 * Alert thresholds, evaluated against Postgres (every 5 minutes).
 *
 * Prometheus would do this, and the rules for it are written — but the stack is not deployed and
 * the metrics it would read are only emitted when TELEMETRY_ENDPOINT is set, which in production
 * it is not. These checks read the booking tables instead, which the money paths write whatever
 * monitoring is running. See src/lib/monitoring/evaluate.ts for what it does not cover.
 *
 * Safe to run by hand: it writes incidents and emails transitions, and emails nothing when the
 * condition it found was already firing.
 */
router.get('/evaluate-alerts', async (_req: Request, res: Response, next: NextFunction) => {
    try {
        const result = await evaluateAlerts();
        if (result.firing.length || result.errored.length) {
            console.warn('[cron/evaluate-alerts]', JSON.stringify(result));
        }
        res.json({ success: true, ...result });
    } catch (err) { next(err); }
});

export default router;
