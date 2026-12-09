import { Router, type Request, type Response, type NextFunction } from 'express';
import { recommendationsRateLimit } from '@/middleware/rate-limit.middleware';
import { RecommendationsRequest } from '@/lib/recommendations/types';
import { recommend } from '@/services/recommendations.service';

/**
 * POST /api/v2/recommendations — Grokbot. A trip in, a few ranked picks out: CheapestGo's own
 * hotels and flights alongside affiliate partner offers. Spec:
 * cheapestgo-app-v2/docs/superpowers/specs/2026-12-04-grokbot-recommender-design.md
 *
 * Express 4 does not forward a rejected promise, so errors are passed to next() by hand: an
 * invalid body becomes the 422 from error.middleware, anything else a 500.
 */
const router: Router = Router();

router.post('/', recommendationsRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const body = RecommendationsRequest.parse(req.body);
        res.json(await recommend(body));
    } catch (err) {
        next(err);
    }
});

export default router;
