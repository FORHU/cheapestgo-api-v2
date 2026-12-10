/**
 * Manual check of the partner links behind the strip and the price comparison. Needs the usual
 * api-v2 .env (config validates on import).
 *
 * Usage: npm run recommendations-smoke [-- <country>]
 *
 * 1. Prints the URL every partner catalogue entry builds for a sample Seoul trip. Needs no keys.
 *    Open each one: it must land on that partner's search for Seoul, those dates and two adults.
 *    ComfortPass must land on its site with the referral code kept. SKIP means the trip lacks what
 *    the entry needs, or a direct program's env var is unset. Traveloka's links are printed once
 *    per campaign that has a camref, on that campaign's storefront: each must open the same page on
 *    that storefront. Open them in a normal browser: Traveloka shows automated ones a bot check.
 *    Its hotel link opens its hotel page unless TRAVELOKA_HOTEL_GEO_SEOUL is set.
 * 2. Prints a Traveloka hotel search for each city given a TRAVELOKA_HOTEL_GEO_* variable, for the
 *    sample's 4 nights, on the first campaign's storefront. Open each: it must search hotels in
 *    that city on those dates, 4 nights, 1 room, 2 adults. Showing 4 rooms means `spec` holds
 *    nights and rooms the other way round (partnerCatalogue.ts).
 * 3. For each Traveloka campaign with a camref: prints its Partnerize tracking links. Open one: it
 *    must land on the same page as its plain URL in step 1, and the click shows in that campaign
 *    in Partnerize.
 * 4. Prints every deal set with a RECOMMENDATION_DEAL_* variable, with the link its card opens for
 *    each Traveloka campaign's visitors. Open each: it must land on the deal's page. A Traveloka
 *    page on one country's storefront is offered only to that country's visitors. A variable that
 *    did not parse is listed at the top, by config.ts, with what is wrong with it.
 * 5. For each Traveloka campaign with a camref: which TRAVELOKA_BANNER_* banner each page slot
 *    shows its visitors. Open each click link: it must land on Traveloka, and the click shows in
 *    that campaign in Partnerize. A banner no visitor would see is listed with why.
 * 6. With the three Travelpayouts values set (a real call): converts a link for each Travelpayouts
 *    program, Aviasales included, and prints OK or FAIL. FAIL means the account has not joined that
 *    program: leave it out of TRAVELPAYOUTS_PROGRAMS, and name every OK one.
 * 7. With at least one partner program or deal set: runs the strip for the sample's hotel search,
 *    as a visitor from <country> if given (e.g. KR; none is a visitor with no country: the global
 *    campaign), and prints the answer: our cheapest stay first, then the cheapest fare, then one
 *    partner offer of each kind.
 * 8. The same, for the price comparison: the sample's hotel search and a MNL → SEL flight search,
 *    both answers printed. The flight one asks Aviasales for fares (a real call, with the
 *    Travelpayouts values set). Each answer's offers must be cheapest first, and its links one per
 *    brand.
 */
import 'dotenv/config';
import { config } from '@/config';
import { PARTNER_CATALOGUE } from '@/lib/recommendations/partnerCatalogue';
import { partnerCandidates } from '@/lib/recommendations/candidates/partners';
import { dealLink } from '@/lib/recommendations/candidates/deals';
import { toAffiliateLinks } from '@/lib/recommendations/affiliate';
import { travelpayoutsConfigured, travelpayoutsJoined } from '@/lib/recommendations/configured';
import { travelokaCampaign, type TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';
import { BANNER_SLOTS, bannerFor } from '@/lib/recommendations/banners';
import { CompareRequest, RecommendationsRequest } from '@/lib/recommendations/types';
import { recommend, recommenderEnabled } from '@/services/recommendations.service';
import { compareOffers } from '@/services/priceComparison.service';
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

/** Each Traveloka campaign with a camref, once: ZZ is a country no campaign covers, so the global one. */
const CAMPAIGNS: TravelokaCampaign[] = [...new Map(
    ['ID', 'MY', 'KR', 'AU', 'ZZ'].flatMap(country => {
        const campaign = travelokaCampaign(country);
        return campaign ? [[campaign.market, campaign] as const] : [];
    }),
).values()];

async function main() {
    console.log('1) Partner links for a sample Seoul trip — open each and check where it lands:');
    const entries = PARTNER_CATALOGUE.map(entry => ({ entry, url: entry.network === 'partnerize' ? null : entry.buildUrl(SAMPLE.trip) }));
    for (const { entry, url } of entries) {
        if (entry.network !== 'partnerize') {
            console.log(`   ${entry.brand} (${entry.kind}, ${entry.network}): ${url ?? 'SKIP'}`);
            continue;
        }
        if (CAMPAIGNS.length === 0) console.log(`   ${entry.brand} (${entry.kind}): SKIP, no TRAVELOKA_*CAMREF set`);
        for (const campaign of CAMPAIGNS) {
            console.log(`   ${entry.brand} (${entry.kind}, ${campaign.market} storefront): ${entry.buildUrl(SAMPLE.trip, campaign.site) ?? 'SKIP'}`);
        }
    }

    console.log(`\n2) Traveloka hotel searches (TRAVELOKA_HOTEL_GEO_*) — each must show ${SAMPLE.trip.checkIn} to ${SAMPLE.trip.checkOut}: 4 nights, 1 room, 2 adults:`);
    const travelokaHotels = PARTNER_CATALOGUE.find(e => e.key === 'traveloka_hotels');
    if (travelokaHotels?.network !== 'partnerize') throw new Error('traveloka_hotels is not a Partnerize entry');
    const firstSite = CAMPAIGNS[0]?.site;
    if (config.TRAVELOKA_HOTEL_GEOS.size === 0) {
        console.log('   SKIP: no TRAVELOKA_HOTEL_GEO_ variable parsed (any that failed are listed at the top).');
    } else if (!firstSite) {
        console.log('   SKIP: no TRAVELOKA_*CAMREF set.');
    } else {
        for (const [place, geoId] of config.TRAVELOKA_HOTEL_GEOS) {
            // KUALA_LUMPUR → Kuala Lumpur, the name Traveloka's search box shows
            const city = place.toLowerCase().split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            console.log(`   ${place} (geo id ${geoId}): ${travelokaHotels.buildUrl({ ...SAMPLE.trip, destination: { city } }, firstSite)}`);
        }
    }

    console.log('\n3) Traveloka through Partnerize — each must land where its plain URL above does:');
    if (CAMPAIGNS.length === 0) console.log('   SKIP: set TRAVELOKA_CAMREF or a TRAVELOKA_<COUNTRY>_CAMREF.');
    for (const campaign of CAMPAIGNS) {
        console.log(`   ${campaign.market} campaign:`);
        for (const c of partnerCandidates(SAMPLE, { traveloka: campaign }).filter(c => c.network === 'partnerize')) {
            if (c.target.type === 'external') console.log(`     ${c.brand} (${c.kind}): ${c.target.url}`);
        }
    }

    console.log("\n4) Deals (RECOMMENDATION_DEAL_*) — each link must land on the deal's page:");
    if (config.RECOMMENDATION_DEALS.length === 0) {
        console.log('   SKIP: no RECOMMENDATION_DEAL_ variable parsed (any that failed are listed at the top).');
    } else {
        const today = new Date().toISOString().slice(0, 10);
        for (const deal of config.RECOMMENDATION_DEALS) {
            const where = [...(deal.cities ?? []), ...(deal.countries ?? [])].join(', ') || 'any trip';
            console.log(`   ${deal.key} — ${deal.brand} (${deal.kind}; ${where}${deal.ends ? `; until ${deal.ends}` : ''}):`);
            if (deal.ends && deal.ends < today) {
                console.log(`     ENDED ${deal.ends}, not shown`);
                continue;
            }
            // A link used as issued is the same for every visitor; a Traveloka page depends on the campaign.
            for (const campaign of CAMPAIGNS.length > 0 ? CAMPAIGNS : [null]) {
                const link = dealLink(deal, 'hotel_search', campaign);
                const who = campaign ? `${campaign.market} visitors` : 'every visitor';
                const shown = link ? link.url
                    : campaign ? 'not offered: the page is on another storefront'
                    : 'SKIP: a Traveloka page needs a TRAVELOKA_*CAMREF';
                console.log(`     ${who}: ${shown}`);
                if (link?.network === 'direct') break;
            }
        }
    }

    console.log('\n5) Traveloka banners — what each page slot shows each campaign\'s visitors:');
    if (config.TRAVELOKA_BANNERS.length === 0) {
        console.log('   SKIP: no TRAVELOKA_BANNER_* variable set.');
    } else if (CAMPAIGNS.length === 0) {
        console.log('   SKIP: a banner needs its campaign\'s TRAVELOKA_*CAMREF.');
    } else {
        for (const campaign of CAMPAIGNS) {
            for (const slot of BANNER_SLOTS) {
                const banner = bannerFor(slot, campaign, config.TRAVELOKA_BANNERS);
                const shown = banner ? `${banner.image.alt} (${banner.image.width}×${banner.image.height}) → ${banner.href}` : 'none';
                console.log(`   ${campaign.market} visitors, ${slot}: ${shown}`);
            }
        }
        for (const banner of config.TRAVELOKA_BANNERS) {
            const campaign = CAMPAIGNS.find(c => c.market === banner.market);
            if (!campaign) console.log(`   NOT SHOWN: ${banner.key}, as no ${banner.market} camref is set`);
            else if (!bannerFor(banner.slots[0], campaign, [banner])) {
                console.log(`   NOT SHOWN: ${banner.key}, as its link names another campaign's camref`);
            }
        }
    }

    console.log('\n6) Travelpayouts conversion — has the account joined each program?');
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

    console.log('\n7) Picked for your trip:');
    if (!recommenderEnabled()) {
        console.log('   SKIP (7 and 8): set at least one partner program (Travelpayouts, a TRAVELOKA_*CAMREF or COMFORTPASS_REFERRAL_URL) or a RECOMMENDATION_DEAL_ variable.');
        return;
    }
    const country = process.argv[2];
    console.log(`   as a visitor from ${country ?? 'nowhere known'}:`);
    console.log(JSON.stringify(await recommend(SAMPLE, country), null, 2));

    console.log('\n8) Price comparison:');
    const flightSearch = CompareRequest.parse({
        surface: 'flight_search',
        trip: SAMPLE.trip,
        ownResults: { flights: [
            { offerId: 'sample-f1', carrier: 'Sample Air', total: 520, stops: 0, durationMinutes: 250, departAt: `${SAMPLE.trip.departDate}T08:00:00` },
        ] },
    });
    for (const request of [CompareRequest.parse(SAMPLE), flightSearch]) {
        console.log(`   ${request.surface}, as a visitor from ${country ?? 'nowhere known'}:`);
        console.log(JSON.stringify(await compareOffers(request, country), null, 2));
    }
}

main()
    .catch(err => { console.error(err); process.exitCode = 1; })
    .finally(() => redis.disconnect());
