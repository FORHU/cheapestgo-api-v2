import { Router, type Request, type Response, type NextFunction } from 'express';
import { referralsRateLimit } from '@/middleware/rate-limit.middleware';
import { ReferralFlightSearch } from '@/lib/referrals/types';
import { ReferralLinkRequest, referralLink } from '@/lib/referrals/links';
import { referralFlights } from '@/services/referralFlights.service';
import { LoungeSearch } from '@/lib/lounges/types';
import { airportLounges } from '@/services/lounges.service';

/**
 * /api/v2/referrals — partner fares CheapestGo does not sell, each with a referral link.
 *
 * The partner is called from here only, so its token never reaches a browser. Errors are passed to
 * next() by hand, because Express 4 does not forward a rejected promise: an invalid body becomes the
 * 422 from error.middleware.
 */
const router: Router = Router();

/**
 * POST /api/v2/referrals/flights — the "Recommended Referrals" section of the flight search page.
 * The body is the page's own flight search (as POST /flights/search takes it) and the currency its
 * cards print in; the answer is `{ offers, partner, mode }`, offers cheapest first. A partner that
 * fails or is not configured answers 200 with no offers: the page hides the section.
 */
router.post('/flights', referralsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const search = ReferralFlightSearch.parse(req.body);
        res.set('Cache-Control', 'no-store');
        res.json(await referralFlights(search));
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/v2/referrals/link — the link a referral click goes to, asked by the "Taking you to
 * {partner}…" page as it opens. The body is `{ partner, url, placement? }`: the partner
 * (`aviasales`, the default, or `klook`), a link to one of its own pages (anything else is a 422),
 * and where on our pages it was clicked (`map_menu` or `list_section`). The answer is
 * `{ url, tracked }`: Travelpayouts' own link, which counts the click on its dashboard, or the
 * partner's link when that cannot be had.
 */
router.post('/link', referralsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { partner, url, placement } = ReferralLinkRequest.parse(req.body);
        res.set('Cache-Control', 'no-store');
        res.json(await referralLink(url, { partner, placement }));
    } catch (err) {
        next(err);
    }
});

/**
 * POST /api/v2/referrals/lounges — the "Airport lounges" section under the flight search results,
 * and the pages that show lounges for a booked trip. The body is `{ airports, arrivals?, route? }`:
 * the IATA codes the trip leaves from (1 to 4), those it lands at (0 to 4, the flight search page
 * only), and its two ends, `{ origin, destination }`, which leave out what the other kind of flight,
 * domestic or international, is for. The answer is `{ airports, arrivals, partner, mode }`, one entry
 * per airport in the order asked, each with its offers cheapest first: what serves departures in
 * `airports`, what serves arrivals in `arrivals`. Links carry no tag: the app adds its brand's as the
 * visitor leaves. A provider that fails or is not configured answers 200 with nothing: the page
 * hides the section.
 */
router.post('/lounges', referralsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const search = LoungeSearch.parse(req.body);
        res.set('Cache-Control', 'no-store');
        res.json(await airportLounges(search));
    } catch (err) {
        next(err);
    }
});

export default router;
