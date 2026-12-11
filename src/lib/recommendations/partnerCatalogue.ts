import { config } from '@/config';
import { placeKey } from '@/lib/recommendations/hotelGeos';
import { klookCityId } from '@/lib/recommendations/klookCities';
import type { TravelokaCampaign } from '@/lib/recommendations/travelokaMarkets';
import type { Network, PickKind, Trip } from '@/lib/recommendations/types';

/**
 * The partner programs the strip and the price comparison link to.
 *
 * `network: 'travelpayouts'` — `buildUrl` returns the partner's plain URL and the service converts
 * it with the Links API. It only earns once the account has joined that program in the
 * Travelpayouts dashboard; until then the conversion is refused and the pick dropped.
 * `network: 'partnerize'` — `buildUrl` returns the partner's plain URL on the storefront of the
 * entry's `campaign`, and the candidate carries that campaign's Partnerize tracking link to it
 * (partnerize.ts), built with no API call. The entry is skipped while there is no campaign.
 * `network: 'direct'` — the program runs its own partnership; `buildUrl` returns a URL that already
 * carries the referral code, and the service sends it as is.
 *
 * `buildUrl` returns null when the trip lacks something the partner needs, or a direct program's
 * env var is unset. A partner pick's title is its brand; the UI writes the sentence around it, in
 * the viewer's language. Every URL here is checked by eye with `npm run recommendations-smoke`.
 */
type EntryBase = {
    key:   string;
    brand: string;
    kind:  PickKind;
};

/** What a request's links go out under: the visitor's Traveloka campaign (travelokaMarkets.ts). */
export interface LinkContext {
    traveloka: TravelokaCampaign | null;
}

export type PartnerEntry =
    | (EntryBase & { network: Exclude<Network, 'partnerize'>; buildUrl: (trip: Trip) => string | null })
    | (EntryBase & {
        network:  'partnerize';
        /** The campaign whose camref tracks the link and whose storefront it opens; null skips the entry. */
        campaign: (ctx: LinkContext) => Pick<TravelokaCampaign, 'site' | 'camref'> | null;
        buildUrl: (trip: Trip, site: string) => string | null;
    });

/**
 * Traveloka, on the storefront of the visitor's campaign (travelokaMarkets.ts): `site` is its root,
 * e.g. https://www.traveloka.com/en-my. Traveloka does not publish its URL parameters: these follow
 * the URLs its own site produces, and assume each storefront has the same paths. Not yet checked by
 * eye, because Traveloka shows automated browsers a bot check: open each link the smoke script
 * prints in a normal browser.
 */
const fromTravelokaCampaign = ({ traveloka }: LinkContext) => traveloka;
/** 2027-01-10 → 10-01-2027, the date order of Traveloka's URLs. */
const dayMonthYear = (day: string) => day.split('-').reverse().join('-');
/** 2027-01-10 → 1001, the date in Aviasales' search paths (the year is the next one with that day). */
const dayMonth = (day: string) => day.slice(8, 10) + day.slice(5, 7);
const countryName = (code: string) => new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
/** Nights from one YYYY-MM-DD day to another. */
const nightsBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
/** The destination's Traveloka geo id, by city name or else airport code (hotelGeos.ts). */
const travelokaGeoId = ({ city, iata }: Trip['destination']) =>
    config.TRAVELOKA_HOTEL_GEOS.get(placeKey(city)) ?? (iata ? config.TRAVELOKA_HOTEL_GEOS.get(iata) : undefined);

export const PARTNER_CATALOGUE: PartnerEntry[] = [
    // Hotels and flights first, Traveloka's ahead of the Travelpayouts ones: a Partnerize link is
    // final when built, while Travelpayouts refuses to convert a link until the account has joined
    // that program, and the service then drops the pick with nothing in its place. The strip's
    // ranker keeps the first offer of each kind; the comparison shows its links in
    // BRAND_ORDER (compare.ts), not this order.
    {
        // Traveloka's hotel search names the place by its own numeric geo id, not by a city name,
        // so it opens prefilled only for a city given one (TRAVELOKA_HOTEL_GEO_<CITY>, hotelGeos.ts).
        // Elsewhere, and for a stay without dates, the link opens Traveloka's hotel page. `spec` is
        // check-in.check-out.nights.rooms.HOTEL_GEO.<geo id>.<place>.adults, the place encoded and
        // without dots, which separate the fields. Children are left out: the links this follows had
        // none, so where they go is unknown.
        key: 'traveloka_hotels',
        brand: 'Traveloka',
        kind: 'hotel',
        network: 'partnerize',
        campaign: fromTravelokaCampaign,
        buildUrl: (trip, site) => {
            const geoId = travelokaGeoId(trip.destination);
            if (!geoId || !trip.checkIn || !trip.checkOut) return `${site}/hotel`;
            const spec = [
                dayMonthYear(trip.checkIn), dayMonthYear(trip.checkOut), nightsBetween(trip.checkIn, trip.checkOut), 1,
                'HOTEL_GEO', geoId, encodeURIComponent(trip.destination.city.replace(/\./g, '')), trip.adults,
            ].join('.');
            return `${site}/hotel/search?spec=${spec}`;
        },
    },
    {
        // Unpriced, like Trip.com flights. `ap` is origin.destination, `dt` the departure and return
        // dates (NA one way), `ps` adults.children.infants. A trip without a flight (no route or no
        // departure day, as on a hotel's page) gets Traveloka's flight page.
        key: 'traveloka_flights',
        brand: 'Traveloka',
        kind: 'flight',
        network: 'partnerize',
        campaign: fromTravelokaCampaign,
        buildUrl: (trip, site) => {
            const from = trip.origin?.iata;
            const to = trip.destination.iata;
            if (!from || !to || !trip.departDate) return `${site}/flight`;
            const url = new URL(`${site}/flight/fullsearch`);
            url.searchParams.set('ap', `${from}.${to}`);
            url.searchParams.set('dt', `${dayMonthYear(trip.departDate)}.${trip.returnDate ? dayMonthYear(trip.returnDate) : 'NA'}`);
            url.searchParams.set('ps', `${trip.adults}.${trip.children ?? 0}.0`);
            url.searchParams.set('sc', 'ECONOMY');
            return url.toString();
        },
    },
    {
        // Klook's hotel search names the city by Klook's own id (klookCities.ts). A city without
        // one, and a stay without dates, opens Klook's hotel page instead. No language in the path:
        // Klook sends each visitor to their own country's site. Children are left out, as Klook
        // asks for their ages, which a trip does not carry. Ahead of Booking.com, which waits for
        // 5,000 monthly users: Klook's links convert already (2026-12-11).
        key: 'klook_hotels',
        brand: 'Klook',
        kind: 'hotel',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const cityId = klookCityId(trip.destination);
            if (!cityId || !trip.checkIn || !trip.checkOut) return 'https://www.klook.com/hotels/';
            const url = new URL('https://www.klook.com/hotels/searchresult/');
            url.searchParams.set('city_id', String(cityId));
            url.searchParams.set('stype', 'city');
            url.searchParams.set('svalue', String(cityId));
            url.searchParams.set('check_in', trip.checkIn);
            url.searchParams.set('check_out', trip.checkOut);
            url.searchParams.set('room_num', '1');
            url.searchParams.set('adult_num', String(trip.adults));
            url.searchParams.set('child_num', '0');
            return url.toString();
        },
    },
    {
        key: 'booking',
        brand: 'Booking.com',
        kind: 'hotel',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const url = new URL('https://www.booking.com/searchresults.html');
            url.searchParams.set('ss', trip.destination.city);
            if (trip.checkIn && trip.checkOut) {
                url.searchParams.set('checkin', trip.checkIn);
                url.searchParams.set('checkout', trip.checkOut);
            }
            url.searchParams.set('group_adults', String(trip.adults));
            url.searchParams.set('group_children', String(trip.children ?? 0));
            url.searchParams.set('no_rooms', '1');
            url.searchParams.set('selected_currency', trip.currency);
            return url.toString();
        },
    },
    {
        // Aviasales' search for the trip itself, unpriced: for a round trip or a route with no fare
        // cached (aviasales.ts finds the priced ones), so every flight search can still compare on
        // Aviasales. A brand with a priced row is not offered again as a link (compare.ts), and the
        // strip keeps one partner flight. The path is Aviasales' own: origin, DDMM out, destination,
        // DDMM back, then adults and children as digits (/search/MNL1001SEL170121 is two adults and
        // a child, back on 17 January). Its offer links (flightDeals.ts) follow it; the children
        // digit is not yet checked by eye. Ahead of Trip.com: Aviasales is the program joined.
        key: 'aviasales_search',
        brand: 'Aviasales',
        kind: 'flight',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const from = trip.origin?.iata;
            const to = trip.destination.iata;
            if (!from || !to || !trip.departDate) return null;
            const back = trip.returnDate ? dayMonth(trip.returnDate) : '';
            const party = `${trip.adults}${trip.children ? trip.children : ''}`;
            return `https://www.aviasales.com/search/${from}${dayMonth(trip.departDate)}${to}${back}${party}`;
        },
    },
    // No Trip.com hotel entry: its hotel list does not resolve a city *name* without Trip.com's
    // numeric city id. Checked by eye on 2026-12-07: /hotels/list?searchWord=Seoul shows
    // "0 properties found". A city-id lookup is out of scope (spec).
    {
        // Trip.com does not publish its URL parameters; these follow the URLs its own search
        // produces. Unpriced: Travelpayouts has no Trip.com price API. Priced fares come from
        // aviasales.ts.
        key: 'trip_com_flights',
        brand: 'Trip.com',
        kind: 'flight',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const from = trip.origin?.iata;
            const to = trip.destination.iata;
            if (!from || !to || !trip.departDate) return null;
            const url = new URL('https://www.trip.com/flights/showfarefirst');
            url.searchParams.set('dcity', from.toLowerCase());
            url.searchParams.set('acity', to.toLowerCase());
            url.searchParams.set('ddate', trip.departDate);
            if (trip.returnDate) url.searchParams.set('rdate', trip.returnDate);
            url.searchParams.set('triptype', trip.returnDate ? 'rt' : 'ow');
            url.searchParams.set('class', 'y');
            url.searchParams.set('quantity', String(trip.adults + (trip.children ?? 0)));
            url.searchParams.set('curr', trip.currency);
            return url.toString();
        },
    },
    {
        // Klook's search across tours, attraction tickets and transport, for the city by name. Its
        // site produces this URL; the bare /search/ redirects here. Checked by eye on 2026-12-11:
        // ?query=Cebu shows "Results for "Cebu"". Ahead of GetYourGuide, which waits for 5,000
        // monthly users, and of Traveloka's activities: Klook is strong in Asia and pays 5% on them.
        key: 'klook_activities',
        brand: 'Klook',
        kind: 'activity',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const url = new URL('https://www.klook.com/search/result/');
            url.searchParams.set('query', trip.destination.city);
            return url.toString();
        },
    },
    {
        key: 'getyourguide',
        brand: 'GetYourGuide',
        kind: 'activity',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const url = new URL('https://www.getyourguide.com/s/');
            url.searchParams.set('q', trip.destination.city);
            return url.toString();
        },
    },
    {
        // Not on Travelpayouts: ComfortPass (comfortpass.travel) runs its own partner program. The
        // link is the referral URL it issues, used as given (its landing page). Fast track and
        // lounges are at the departure airport, so it is only offered for trips with a flight.
        key: 'comfortpass',
        brand: 'ComfortPass',
        kind: 'airport_service',
        network: 'direct',
        buildUrl: (trip) => (config.COMFORTPASS_REFERRAL_URL && trip.departDate ? config.COMFORTPASS_REFERRAL_URL : null),
    },
    {
        key: 'traveloka_activities',
        brand: 'Traveloka',
        kind: 'activity',
        network: 'partnerize',
        campaign: fromTravelokaCampaign,
        buildUrl: (trip, site) => {
            const url = new URL(`${site}/activities/search`);
            url.searchParams.set('q', trip.destination.city);
            return url.toString();
        },
    },
    {
        // Traveloka sells eSIMs as activities (the campaign's 20% rate covers the GoHub and Billion
        // Connect ones), so this is an activities search for the destination country.
        key: 'traveloka_esim',
        brand: 'Traveloka',
        kind: 'esim',
        network: 'partnerize',
        campaign: fromTravelokaCampaign,
        buildUrl: (trip, site) => {
            const { city, countryCode } = trip.destination;
            const url = new URL(`${site}/activities/search`);
            url.searchParams.set('q', `eSIM ${(countryCode && countryName(countryCode)) || city}`);
            return url.toString();
        },
    },
    {
        // The product page: Traveloka's per-city pages (/airport-transfer/to/bali) use its own slugs
        // (Turkey is `turki`), which a city name cannot be turned into.
        key: 'traveloka_transfer',
        brand: 'Traveloka',
        kind: 'transfer',
        network: 'partnerize',
        campaign: fromTravelokaCampaign,
        buildUrl: (_trip, site) => `${site}/airport-transfer`,
    },
];
