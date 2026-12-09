/**
 * Manual check of the Grokbot recommender. Needs the usual api-v2 .env (config validates on import).
 *
 * Usage: npm run recommendations-smoke
 *
 * 1. Prints the URL every partner catalogue entry builds for a sample Seoul trip. Needs no keys.
 *    Open each one: it must land on that partner's search for Seoul, those dates and two adults.
 *    ComfortPass must land on its site with the referral code kept. SKIP means the trip lacks what
 *    the entry needs, or a direct program's env var is unset. Open Traveloka's links in a normal
 *    browser: Traveloka shows automated ones a bot check. Its hotel link opens its hotel page
 *    unless TRAVELOKA_HOTEL_GEO_SEOUL is set.
 * 2. Prints a Traveloka hotel search for each city given a TRAVELOKA_HOTEL_GEO_* variable, for the
 *    sample's 4 nights. Open each: it must search hotels in that city on those dates, 4 nights,
 *    1 room, 2 adults. Showing 4 rooms means `spec` holds nights and rooms the other way round
 *    (partnerCatalogue.ts).
 * 3. With TRAVELOKA_INDONESIA_CAMREF set: prints Traveloka's Partnerize tracking links. Open one: it
 *    must land on the same page as its plain URL in step 1, and the click shows in Partnerize.
 * 4. Prints every deal set with a RECOMMENDATION_DEAL_* variable, with the link its card opens.
 *    Open each: it must land on the deal's page. A variable that did not parse is listed at the
 *    top, by config.ts, with what is wrong with it.
 * 5. With the three Travelpayouts values set (a real call): converts a link for each Travelpayouts
 *    program, Aviasales included, and prints OK or FAIL. FAIL means the account has not joined that
 *    program: leave it out of TRAVELPAYOUTS_PROGRAMS, and name every OK one.
 * 6. With at least one partner program or deal set: runs one full recommendation and prints the
 *    answer. With XAI_API_KEY and XAI_MODEL set it is a real xAI call (a fraction of a cent);
 *    without them, the fallback ranking.
 */
import 'dotenv/config';
import { config } from '@/config';
import { PARTNER_CATALOGUE } from '@/lib/recommendations/partnerCatalogue';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { dealLink } from '@/lib/recommendations/candidates/deals';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { travelpayoutsConfigured, travelpayoutsJoined } from '@/lib/recommendations/configured';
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

    console.log(`\n2) Traveloka hotel searches (TRAVELOKA_HOTEL_GEO_*) — each must show ${SAMPLE.trip.checkIn} to ${SAMPLE.trip.checkOut}: 4 nights, 1 room, 2 adults:`);
    const travelokaHotels = PARTNER_CATALOGUE.find(e => e.key === 'traveloka_hotels')!;
    if (config.TRAVELOKA_HOTEL_GEOS.size === 0) {
        console.log('   SKIP: no TRAVELOKA_HOTEL_GEO_ variable parsed (any that failed are listed at the top).');
    } else {
        for (const [place, geoId] of config.TRAVELOKA_HOTEL_GEOS) {
            // KUALA_LUMPUR → Kuala Lumpur, the name Traveloka's search box shows
            const city = place.toLowerCase().split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            console.log(`   ${place} (geo id ${geoId}): ${travelokaHotels.buildUrl({ ...SAMPLE.trip, destination: { city } })}`);
        }
    }

    console.log('\n3) Traveloka through Partnerize — each must land where its plain URL above does:');
    if (!config.TRAVELOKA_INDONESIA_CAMREF) {
        console.log('   SKIP: set TRAVELOKA_INDONESIA_CAMREF.');
    } else {
        for (const c of partnerCandidates(SAMPLE).filter(c => c.network === 'partnerize')) {
            if (c.target.type === 'external') console.log(`   ${c.brand} (${c.kind}): ${c.target.url}`);
        }
    }

    console.log("\n4) Deals (RECOMMENDATION_DEAL_*) — each link must land on the deal's page:");
    if (config.RECOMMENDATION_DEALS.length === 0) {
        console.log('   SKIP: no RECOMMENDATION_DEAL_ variable parsed (any that failed are listed at the top).');
    } else {
        const today = new Date().toISOString().slice(0, 10);
        for (const deal of config.RECOMMENDATION_DEALS) {
            const where = [...(deal.cities ?? []), ...(deal.countries ?? [])].join(', ') || 'any trip';
            const link = dealLink(deal, 'hotel_search');
            const shown = deal.ends && deal.ends < today ? `ENDED ${deal.ends}, not shown`
                : link ? link.url
                : 'SKIP: a Traveloka page needs TRAVELOKA_INDONESIA_CAMREF';
            console.log(`   ${deal.key} — ${deal.brand} (${deal.kind}; ${where}${deal.ends ? `; until ${deal.ends}` : ''}): ${shown}`);
        }
    }

    console.log('\n5) Travelpayouts conversion — has the account joined each program?');
    if (!travelpayoutsConfigured()) {
        console.log('   SKIP: set TRAVELPAYOUTS_API_TOKEN, TRAVELPAYOUTS_MARKER and TRAVELPAYOUTS_TRS.');
    } else {
        // Every program is tried, listed or not, so the output says what TRAVELPAYOUTS_PROGRAMS should name.
        const programs = [
            { brand: 'Aviasales', kind: 'flight fares', url: 'https://www.aviasales.com/' },
            ...entries.flatMap(({ entry, url }) => (entry.network === 'travelpayouts' && url ? [{ brand: entry.brand, kind: entry.kind, url }] : [])),
        ];
        const links = await toAffiliateLinks(programs.map(p => p.url), 'grok_smoke');
        for (const { brand, kind, url } of programs) {
            const offered = travelpayoutsJoined(brand) ? '' : ' (not in TRAVELPAYOUTS_PROGRAMS, so never offered)';
            console.log(`   ${links.has(url) ? 'OK  ' : 'FAIL'}  ${brand} (${kind})${offered}`);
        }
    }

    console.log('\n6) Full recommendation:');
    if (!recommenderEnabled()) {
        console.log('   SKIP: set at least one partner program (Travelpayouts, TRAVELOKA_INDONESIA_CAMREF or COMFORTPASS_REFERRAL_URL) or a RECOMMENDATION_DEAL_ variable.');
        return;
    }
    console.log(JSON.stringify(await recommend(SAMPLE), null, 2));
}

main()
    .catch(err => { console.error(err); process.exitCode = 1; })
    .finally(() => redis.disconnect());
