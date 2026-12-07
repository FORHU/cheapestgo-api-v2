/**
 * Manual check of the Grokbot recommender. Needs the usual api-v2 .env (config validates on import).
 *
 * Usage: npm run recommendations-smoke
 *
 * 1. Prints the URL every partner catalogue entry builds for a sample Seoul trip. Needs no keys.
 *    Open each one: it must land on that partner's search for Seoul, those dates and two adults.
 *    ComfortPass must land on its site with the referral code kept. SKIP means the trip lacks what
 *    the entry needs, or a direct program's env var is unset.
 * 2. With the five recommender env vars set (real Travelpayouts and xAI calls, a fraction of a
 *    cent): converts the Travelpayouts URLs and prints OK or FAIL for each. FAIL means the account
 *    has not joined that program.
 * 3. Runs one full recommendation and prints the answer.
 */
import 'dotenv/config';
import { PARTNER_CATALOGUE } from '@/lib/recommendations/partnerCatalogue';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { RecommendationsRequest } from '@/lib/recommendations/types';
import { recommend, recommenderEnabled } from '@/services/recommendations.service';
import { redis } from '@/lib/redis';

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const SAMPLE = RecommendationsRequest.parse({
    surface: 'hotel_search',
    trip: {
        destination: { city: 'Seoul', countryCode: 'KR', iata: 'SEL' },
        origin: { city: 'Manila', iata: 'MNL' },
        checkIn: inDays(30), checkOut: inDays(34), departDate: inDays(30), returnDate: inDays(34),
        adults: 2, currency: 'USD', locale: 'en',
    },
    ownResults: { hotels: [
        { id: 'sample-1', name: 'Sample Hotel Myeongdong', nightlyRate: 85, stars: 3, refundable: true },
        { id: 'sample-2', name: 'Sample Hotel Gangnam', nightlyRate: 140, stars: 4, refundable: false },
    ] },
});

async function main() {
    console.log('1) Partner links for a sample Seoul trip — open each and check where it lands:');
    const entries = PARTNER_CATALOGUE.map(entry => ({ entry, url: entry.buildUrl(SAMPLE.trip) }));
    for (const { entry, url } of entries) {
        console.log(`   ${entry.brand} (${entry.kind}, ${entry.network}): ${url ?? 'SKIP'}`);
    }

    if (!recommenderEnabled()) {
        console.log('\nStopping after step 1: set XAI_API_KEY, XAI_MODEL, TRAVELPAYOUTS_API_TOKEN, TRAVELPAYOUTS_MARKER and TRAVELPAYOUTS_TRS for steps 2 and 3.');
        return;
    }

    console.log('\n2) Travelpayouts conversion — has the account joined each program?');
    const travelpayoutsUrls = entries.flatMap(({ entry, url }) => (entry.network === 'travelpayouts' && url ? [url] : []));
    const links = await toAffiliateLinks(travelpayoutsUrls, 'grok_smoke');
    for (const { entry, url } of entries) {
        if (entry.network !== 'travelpayouts' || !url) continue;
        console.log(`   ${links.has(url) ? 'OK  ' : 'FAIL'}  ${entry.brand} (${entry.kind})`);
    }

    console.log('\n3) Full recommendation:');
    console.log(JSON.stringify(await recommend(SAMPLE), null, 2));
}

main()
    .catch(err => { console.error(err); process.exitCode = 1; })
    .finally(() => redis.disconnect());
