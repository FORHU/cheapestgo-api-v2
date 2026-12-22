import { getAirlineName } from '@/types/flights';

/**
 * Carriers the partner's fares name often and the shared table (`AIRLINES`, which Duffel's offers
 * fall back on) does not know: mostly Asia-Pacific low-cost and regional airlines. Duffel sends its
 * own names, so these are kept here rather than in the shared table the Duffel flow reads.
 */
const REFERRAL_AIRLINES: Record<string, string> = {
    // Greater China
    UO: 'HK Express', HB: 'Greater Bay Airlines', NX: 'Air Macau',
    MF: 'Xiamen Airlines', '3U': 'Sichuan Airlines', ZH: 'Shenzhen Airlines',
    FM: 'Shanghai Airlines', SC: 'Shandong Airlines', HO: 'Juneyao Air',
    '9C': 'Spring Airlines', GS: 'Tianjin Airlines', JD: 'Beijing Capital Airlines',
    '8L': 'Lucky Air', KN: 'China United Airlines', PN: 'West Air', GJ: 'Loong Air',
    IT: 'Tigerair Taiwan', JX: 'Starlux Airlines',
    // Japan and Korea
    GK: 'Jetstar Japan', IJ: 'Spring Japan', ZG: 'ZIPAIR', BC: 'Skymark Airlines',
    '7G': 'StarFlyer', YP: 'Air Premia',
    // Southeast Asia
    D7: 'AirAsia X', XJ: 'Thai AirAsia X', OD: 'Batik Air Malaysia', ID: 'Batik Air',
    JT: 'Lion Air', SL: 'Thai Lion Air', VZ: 'Thai Vietjet', DD: 'Nok Air',
    PG: 'Bangkok Airways', QH: 'Bamboo Airways', '3K': 'Jetstar Asia', BI: 'Royal Brunei Airlines',
};

/** The airline's name for a referral fare's card; its code when neither table knows it. */
export const referralAirlineName = (code: string): string => REFERRAL_AIRLINES[code] ?? getAirlineName(code);
