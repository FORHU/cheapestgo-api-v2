import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { BANNER_SLOTS } from '@/lib/recommendations/banners';
import { partnerBanner } from '@/services/recommendations.service';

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

const BannerQuery = z.object({ slot: z.enum(BANNER_SLOTS) });

/**
 * GET /api/v2/recommendations/banner?slot=landing — the Traveloka banner that page slot shows this
 * visitor, or `banner: null`. Their country picks the campaign. The answer differs by country, so
 * it is cached by the browser alone, never by a shared cache.
 */
router.get('/banner', (req: Request, res: Response, next: NextFunction) => {
    try {
        const { slot } = BannerQuery.parse(req.query);
        res.set('Cache-Control', 'private, max-age=300');
        res.json(partnerBanner(slot, req.get('cf-ipcountry')));
    } catch (err) {
        next(err);
    }
});

export default router;
