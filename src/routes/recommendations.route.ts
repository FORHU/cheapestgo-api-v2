import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { recommendationsRateLimit } from '@/middleware/rate-limit.middleware';
import { AD_SIZES, BANNER_SLOTS } from '@/lib/recommendations/banners';
import { TRAVELOKA_MARKETS, marketValue } from '@/lib/recommendations/markets';
import { CompareRequest, FlightDealsQuery, RecommendationsRequest } from '@/lib/recommendations/types';
import { partnerBanner, recommend, sizedBanners } from '@/services/recommendations.service';
import { compareOffers } from '@/services/priceComparison.service';
import { flightDeals } from '@/services/flightDeals.service';

/**
 * /api/v2/recommendations — partner offers beside CheapestGo's own.
 *
 * Errors are passed to next() by hand, because Express 4 does not forward a rejected promise: an
 * invalid body or query becomes the 422 from error.middleware, anything else a 500.
 *
 * The visitor's country is Cloudflare's CF-IPCountry header, which picks their Traveloka campaign.
 * The browser calls this through Cloudflare, so the header is there in production; without it (a
 * local run, a server-side call) the visitor gets the global campaign.
 */
const router: Router = Router();

/**
 * POST /api/v2/recommendations — the "Picked for your trip" strip on the hotel and flight search
 * pages and the property page: a trip in, a few picks out, CheapestGo's own hotels and flights
 * alongside partner offers, in a fixed order (ranking.ts).
 */
router.post('/', recommendationsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = RecommendationsRequest.parse(req.body);
        res.json(await recommend(body, req.get('cf-ipcountry')));
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/v2/recommendations/compare — the price comparison on the hotel and flight search
 * pages: our cheapest offer and each partner fare, ranked by price, and the partners with no price as links.
 * Spec: cheapestgo-app-v2/docs/superpowers/specs/2026-12-10-price-comparison-design.md
 */
router.post('/compare', recommendationsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = CompareRequest.parse(req.body);
        res.json(await compareOffers(body, req.get('cf-ipcountry')));
    } catch (err) {
        next(err);
    }
});

const BannerQuery = z.object({ slot: z.enum(BANNER_SLOTS) });
const SizedBannerQuery = z.object({
    size:   z.enum(AD_SIZES),
    market: z.preprocess(marketValue, z.enum(TRAVELOKA_MARKETS)).optional(),
});

/**
 * GET /api/v2/recommendations/banner — Traveloka's banners, asked for two ways:
 *
 *   ?size=300x250[&market=KR]  every banner of exactly that IAB size in the visitor's campaign, or
 *                              in `market`'s campaign alone when the storefront names one, as
 *                              `{ banners, market }`. The app's ad slots ask this way.
 *   ?slot=landing              the one banner that page slot shows the visitor, as
 *                              `{ banner, market }`. Apps from before the ad slots ask this way.
 *
 * The visitor's country picks the campaign, so the answer is cached by the browser alone, five
 * minutes, never by a shared cache.
 */
router.get('/banner', async (req: Request, res: Response, next: NextFunction) => {
    try {
        let answer: unknown;
        if (req.query.size !== undefined) {
            const { size, market } = SizedBannerQuery.parse(req.query);
            answer = await sizedBanners(size, req.get('cf-ipcountry'), market);
        } else {
            const { slot } = BannerQuery.parse(req.query);
            answer = await partnerBanner(slot, req.get('cf-ipcountry'));
        }
        res.set('Cache-Control', 'private, max-age=300');
        res.json(answer);
    } catch (err) {
        next(err);
    }
});

/**
 * GET /api/v2/recommendations/flight-deals?currency=PHP&locale=en[&origin=MNL] — the airlines'
 * special offers from a city, for the landing page (flightDeals.service.ts). Without `origin` the
 * visitor's country picks the city, so the answer is cached by the browser alone. Rate-limited like
 * the other recommendation calls: each new city or currency asks Travelpayouts.
 */
router.get('/flight-deals', recommendationsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const query = FlightDealsQuery.parse(req.query);
        const answer = await flightDeals(query, req.get('cf-ipcountry'));
        res.set('Cache-Control', 'private, max-age=600');
        res.json(answer);
    } catch (err) {
        next(err);
    }
});

export default router;
