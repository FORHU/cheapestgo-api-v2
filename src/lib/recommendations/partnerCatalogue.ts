import { config } from '@/config';
import type { Network, PickKind, Trip } from '@/lib/recommendations/types';

/**
 * The partner programs Grokbot may link to.
 *
 * `network: 'travelpayouts'` — `buildUrl` returns the partner's plain URL and the service converts
 * it with the Links API. It only earns once the account has joined that program in the
 * Travelpayouts dashboard; until then the conversion is refused and the pick dropped.
 * `network: 'direct'` — the program runs its own partnership; `buildUrl` returns a URL that already
 * carries the referral code, and the service sends it as is.
 *
 * `buildUrl` returns null when the trip lacks something the partner needs, or a direct program's
 * env var is unset. A partner pick's title is its brand; the UI writes the sentence around it, in
 * the viewer's language. Every URL here is checked by eye with `npm run recommendations-smoke`.
 */
export type PartnerEntry = {
    key:      string;
    brand:    string;
    kind:     PickKind;
    network:  Network;
    buildUrl: (trip: Trip) => string | null;
};

export const PARTNER_CATALOGUE: PartnerEntry[] = [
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
        // Trip.com does not publish its URL parameters; these follow the URLs its own search
        // produces. Its hotel list may not resolve a city *name* without Trip.com's numeric city
        // id: if the by-eye check shows no hotels, this entry is removed (spec, out of scope).
        key: 'trip_com_hotels',
        brand: 'Trip.com',
        kind: 'hotel',
        network: 'travelpayouts',
        buildUrl: (trip) => {
            const url = new URL('https://www.trip.com/hotels/list');
            url.searchParams.set('searchWord', trip.destination.city);
            if (trip.checkIn && trip.checkOut) {
                url.searchParams.set('checkIn', trip.checkIn);
                url.searchParams.set('checkOut', trip.checkOut);
            }
            url.searchParams.set('adult', String(trip.adults));
            url.searchParams.set('children', String(trip.children ?? 0));
            url.searchParams.set('crn', '1');
            url.searchParams.set('curr', trip.currency);
            return url.toString();
        },
    },
    {
        // Unpriced: Travelpayouts has no Trip.com price API. Priced fares come from aviasales.ts.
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
];
