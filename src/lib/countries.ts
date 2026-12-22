/**
 * Country name → ISO 3166-1 alpha-2 code mapping.
 * Used to derive countryCode from LiteAPI's formattedAddress field,
 * which returns country names (e.g., "South Korea") instead of codes.
 */
export const COUNTRY_NAME_TO_CODE: Record<string, string> = {
    // Asia-Pacific
    'philippines': 'PH',
    'south korea': 'KR',
    'korea': 'KR',
    'japan': 'JP',
    'china': 'CN',
    'taiwan': 'TW',
    'hong kong': 'HK',
    'macau': 'MO',
    'thailand': 'TH',
    'vietnam': 'VN',
    'indonesia': 'ID',
    'malaysia': 'MY',
    'singapore': 'SG',
    'cambodia': 'KH',
    'myanmar': 'MM',
    'laos': 'LA',
    'brunei': 'BN',
    'india': 'IN',
    'sri lanka': 'LK',
    'nepal': 'NP',
    'bangladesh': 'BD',
    'pakistan': 'PK',
    'maldives': 'MV',
    'australia': 'AU',
    'new zealand': 'NZ',
    'fiji': 'FJ',

    // Middle East
    'united arab emirates': 'AE',
    'uae': 'AE',
    'saudi arabia': 'SA',
    'qatar': 'QA',
    'bahrain': 'BH',
    'oman': 'OM',
    'kuwait': 'KW',
    'jordan': 'JO',
    'israel': 'IL',
    'turkey': 'TR',
    'türkiye': 'TR',
    'lebanon': 'LB',
    'egypt': 'EG',

    // Europe
    'united kingdom': 'GB',
    'uk': 'GB',
    'england': 'GB',
    'scotland': 'GB',
    'wales': 'GB',
    'france': 'FR',
    'germany': 'DE',
    'italy': 'IT',
    'spain': 'ES',
    'portugal': 'PT',
    'netherlands': 'NL',
    'belgium': 'BE',
    'switzerland': 'CH',
    'austria': 'AT',
    'czech republic': 'CZ',
    'czechia': 'CZ',
    'poland': 'PL',
    'hungary': 'HU',
    'greece': 'GR',
    'croatia': 'HR',
    'sweden': 'SE',
    'norway': 'NO',
    'denmark': 'DK',
    'finland': 'FI',
    'ireland': 'IE',
    'iceland': 'IS',
    'romania': 'RO',
    'bulgaria': 'BG',
    'serbia': 'SR',
    'montenegro': 'ME',
    'slovenia': 'SI',
    'slovakia': 'SK',
    'luxembourg': 'LU',
    'malta': 'MT',
    'cyprus': 'CY',
    'estonia': 'EE',
    'latvia': 'LV',
    'lithuania': 'LT',
    'russia': 'RU',
    'ukraine': 'UA',
    'georgia': 'GE',

    // Americas
    'united states': 'US',
    'usa': 'US',
    'canada': 'CA',
    'mexico': 'MX',
    'brazil': 'BR',
    'argentina': 'AR',
    'chile': 'CL',
    'colombia': 'CO',
    'peru': 'PE',
    'costa rica': 'CR',
    'panama': 'PA',
    'cuba': 'CU',
    'dominican republic': 'DO',
    'jamaica': 'JM',
    'puerto rico': 'PR',
    'bahamas': 'BS',
    'trinidad and tobago': 'TT',
    'ecuador': 'EC',
    'uruguay': 'UY',
    'venezuela': 'VE',
    'bolivia': 'BO',
    'paraguay': 'PY',
    'guatemala': 'GT',
    'honduras': 'HN',
    'el salvador': 'SV',
    'nicaragua': 'NI',
    'belize': 'BZ',

    // Africa
    'south africa': 'ZA',
    'morocco': 'MA',
    'tunisia': 'TN',
    'kenya': 'KE',
    'tanzania': 'TZ',
    'nigeria': 'NG',
    'ghana': 'GH',
    'ethiopia': 'ET',
    'mozambique': 'MZ',
    'mauritius': 'MU',
    'seychelles': 'SC',
    'madagascar': 'MG',
    'senegal': 'SN',
    'rwanda': 'RW',
    'uganda': 'UG',
    'namibia': 'NA',
    'botswana': 'BW',
    'zimbabwe': 'ZW',
    'algeria': 'DZ',
};

/**
 * Country ISO code → most popular tourist city for hotel searches.
 * Used as a fallback when a user searches by country rather than city.
 */
export const COUNTRY_DEFAULT_CITY: Record<string, string> = {
    'PH': 'Manila',
    'KR': 'Seoul',
    'JP': 'Tokyo',
    'CN': 'Beijing',
    'TW': 'Taipei',
    'HK': 'Hong Kong',
    'MO': 'Macau',
    'TH': 'Bangkok',
    'VN': 'Hanoi',
    'ID': 'Bali',
    'MY': 'Kuala Lumpur',
    'SG': 'Singapore',
    'KH': 'Phnom Penh',
    'MM': 'Yangon',
    'LA': 'Luang Prabang',
    'BN': 'Bandar Seri Begawan',
    'IN': 'New Delhi',
    'LK': 'Colombo',
    'NP': 'Kathmandu',
    'BD': 'Dhaka',
    'PK': 'Islamabad',
    'MV': 'Male',
    'AU': 'Sydney',
    'NZ': 'Auckland',
    'FJ': 'Suva',
    'AE': 'Dubai',
    'SA': 'Riyadh',
    'QA': 'Doha',
    'BH': 'Manama',
    'OM': 'Muscat',
    'KW': 'Kuwait City',
    'JO': 'Amman',
    'IL': 'Tel Aviv',
    'TR': 'Istanbul',
    'LB': 'Beirut',
    'EG': 'Cairo',
    'GB': 'London',
    'FR': 'Paris',
    'DE': 'Berlin',
    'IT': 'Rome',
    'ES': 'Madrid',
    'PT': 'Lisbon',
    'NL': 'Amsterdam',
    'BE': 'Brussels',
    'CH': 'Zurich',
    'AT': 'Vienna',
    'CZ': 'Prague',
    'PL': 'Warsaw',
    'HU': 'Budapest',
    'GR': 'Athens',
    'HR': 'Dubrovnik',
    'SE': 'Stockholm',
    'NO': 'Oslo',
    'DK': 'Copenhagen',
    'FI': 'Helsinki',
    'IE': 'Dublin',
    'IS': 'Reykjavik',
    'RO': 'Bucharest',
    'BG': 'Sofia',
    'SR': 'Belgrade',
    'ME': 'Kotor',
    'SI': 'Ljubljana',
    'SK': 'Bratislava',
    'LU': 'Luxembourg City',
    'MT': 'Valletta',
    'CY': 'Nicosia',
    'EE': 'Tallinn',
    'LV': 'Riga',
    'LT': 'Vilnius',
    'RU': 'Moscow',
    'UA': 'Kyiv',
    'GE': 'Tbilisi',
    'US': 'New York',
    'CA': 'Toronto',
    'MX': 'Cancun',
    'BR': 'Rio de Janeiro',
    'AR': 'Buenos Aires',
    'CL': 'Santiago',
    'CO': 'Cartagena',
    'PE': 'Lima',
    'CR': 'San Jose',
    'PA': 'Panama City',
    'CU': 'Havana',
    'DO': 'Punta Cana',
    'JM': 'Kingston',
    'BS': 'Nassau',
    'EC': 'Quito',
    'UY': 'Montevideo',
    'BO': 'La Paz',
    'GT': 'Antigua',
    'HN': 'Tegucigalpa',
    'BZ': 'Belize City',
    'ZA': 'Cape Town',
    'MA': 'Marrakech',
    'TN': 'Tunis',
    'KE': 'Nairobi',
    'TZ': 'Zanzibar',
    'NG': 'Lagos',
    'GH': 'Accra',
    'ET': 'Addis Ababa',
    'MU': 'Port Louis',
    'SC': 'Victoria',
    'RW': 'Kigali',
    'NA': 'Windhoek',
};

/**
 * Canonical country list for autocomplete search.
 * Each entry has a display name and ISO 3166-1 alpha-2 code.
 */
export const COUNTRY_SEARCH_LIST: { name: string; code: string }[] = [
    { name: 'Philippines', code: 'PH' },
    { name: 'South Korea', code: 'KR' },
    { name: 'Japan', code: 'JP' },
    { name: 'China', code: 'CN' },
    { name: 'Taiwan', code: 'TW' },
    { name: 'Hong Kong', code: 'HK' },
    { name: 'Macau', code: 'MO' },
    { name: 'Thailand', code: 'TH' },
    { name: 'Vietnam', code: 'VN' },
    { name: 'Indonesia', code: 'ID' },
    { name: 'Malaysia', code: 'MY' },
    { name: 'Singapore', code: 'SG' },
    { name: 'Cambodia', code: 'KH' },
    { name: 'Myanmar', code: 'MM' },
    { name: 'Laos', code: 'LA' },
    { name: 'Brunei', code: 'BN' },
    { name: 'India', code: 'IN' },
    { name: 'Sri Lanka', code: 'LK' },
    { name: 'Nepal', code: 'NP' },
    { name: 'Bangladesh', code: 'BD' },
    { name: 'Pakistan', code: 'PK' },
    { name: 'Maldives', code: 'MV' },
    { name: 'Australia', code: 'AU' },
    { name: 'New Zealand', code: 'NZ' },
    { name: 'Fiji', code: 'FJ' },
    { name: 'United Arab Emirates', code: 'AE' },
    { name: 'Saudi Arabia', code: 'SA' },
    { name: 'Qatar', code: 'QA' },
    { name: 'Bahrain', code: 'BH' },
    { name: 'Oman', code: 'OM' },
    { name: 'Kuwait', code: 'KW' },
    { name: 'Jordan', code: 'JO' },
    { name: 'Israel', code: 'IL' },
    { name: 'Turkey', code: 'TR' },
    { name: 'Lebanon', code: 'LB' },
    { name: 'Egypt', code: 'EG' },
    { name: 'United Kingdom', code: 'GB' },
    { name: 'France', code: 'FR' },
    { name: 'Germany', code: 'DE' },
    { name: 'Italy', code: 'IT' },
    { name: 'Spain', code: 'ES' },
    { name: 'Portugal', code: 'PT' },
    { name: 'Netherlands', code: 'NL' },
    { name: 'Belgium', code: 'BE' },
    { name: 'Switzerland', code: 'CH' },
    { name: 'Austria', code: 'AT' },
    { name: 'Czech Republic', code: 'CZ' },
    { name: 'Poland', code: 'PL' },
    { name: 'Hungary', code: 'HU' },
    { name: 'Greece', code: 'GR' },
    { name: 'Croatia', code: 'HR' },
    { name: 'Sweden', code: 'SE' },
    { name: 'Norway', code: 'NO' },
    { name: 'Denmark', code: 'DK' },
    { name: 'Finland', code: 'FI' },
    { name: 'Ireland', code: 'IE' },
    { name: 'Iceland', code: 'IS' },
    { name: 'Romania', code: 'RO' },
    { name: 'Bulgaria', code: 'BG' },
    { name: 'Serbia', code: 'SR' },
    { name: 'Montenegro', code: 'ME' },
    { name: 'Slovenia', code: 'SI' },
    { name: 'Slovakia', code: 'SK' },
    { name: 'Luxembourg', code: 'LU' },
    { name: 'Malta', code: 'MT' },
    { name: 'Cyprus', code: 'CY' },
    { name: 'Estonia', code: 'EE' },
    { name: 'Latvia', code: 'LV' },
    { name: 'Lithuania', code: 'LT' },
    { name: 'Russia', code: 'RU' },
    { name: 'Ukraine', code: 'UA' },
    { name: 'Georgia', code: 'GE' },
    { name: 'United States', code: 'US' },
    { name: 'Canada', code: 'CA' },
    { name: 'Mexico', code: 'MX' },
    { name: 'Brazil', code: 'BR' },
    { name: 'Argentina', code: 'AR' },
    { name: 'Chile', code: 'CL' },
    { name: 'Colombia', code: 'CO' },
    { name: 'Peru', code: 'PE' },
    { name: 'Costa Rica', code: 'CR' },
    { name: 'Panama', code: 'PA' },
    { name: 'Cuba', code: 'CU' },
    { name: 'Dominican Republic', code: 'DO' },
    { name: 'Jamaica', code: 'JM' },
    { name: 'Bahamas', code: 'BS' },
    { name: 'Ecuador', code: 'EC' },
    { name: 'Uruguay', code: 'UY' },
    { name: 'Bolivia', code: 'BO' },
    { name: 'Guatemala', code: 'GT' },
    { name: 'Honduras', code: 'HN' },
    { name: 'Belize', code: 'BZ' },
    { name: 'South Africa', code: 'ZA' },
    { name: 'Morocco', code: 'MA' },
    { name: 'Tunisia', code: 'TN' },
    { name: 'Kenya', code: 'KE' },
    { name: 'Tanzania', code: 'TZ' },
    { name: 'Nigeria', code: 'NG' },
    { name: 'Ghana', code: 'GH' },
    { name: 'Ethiopia', code: 'ET' },
    { name: 'Mauritius', code: 'MU' },
    { name: 'Seychelles', code: 'SC' },
    { name: 'Rwanda', code: 'RW' },
    { name: 'Namibia', code: 'NA' },
];

// ISO 3166-1 alpha-2. Keep the storefront's established labels and ordering, then fill
// the remaining destinations using the English region names shipped with Node's ICU.
const regions = new Intl.DisplayNames(['en'], { type: 'region' });
const listed = new Set(COUNTRY_SEARCH_LIST.map(c => c.code));
for (const code of 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ')) {
    if (!listed.has(code)) COUNTRY_SEARCH_LIST.push({ code, name: regions.of(code) || code });
}


/**
 * Extract country code from a LiteAPI formattedAddress string.
 * The country is usually the last part after the last comma.
 * e.g., "Benguet, Philippines" → "PH", "South Korea" → "KR"
 *
 * If formattedAddress is empty (e.g., city-states like Singapore),
 * falls back to checking if displayName itself is a country name.
 */
/**
 * Normalise a country value to an ISO-3166 alpha-2 code.
 *
 * Country arrives as a code from Mapbox but as a name from other paths — stored
 * search keys carry values like "FRANCE" — and code that compares the two forms
 * directly treats "paris|FRANCE" and "paris|FR" as different places.
 * Returns null when the value names no country we know.
 */
export function resolveIsoCode(raw?: string | null): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
    return COUNTRY_NAME_TO_CODE[trimmed.toLowerCase()] ?? null;
}

export function extractCountryCode(formattedAddress: string, displayName?: string): string {
    if (formattedAddress) {
        // Get the last part (country name) after the last comma
        const parts = formattedAddress.split(',').map(s => s.trim());
        const countryName = parts[parts.length - 1].toLowerCase();
        const code = COUNTRY_NAME_TO_CODE[countryName];
        if (code) return code;
    }

    // Fallback: the displayName itself might be a country name
    // (e.g., "Singapore" has empty formattedAddress)
    if (displayName) {
        const code = COUNTRY_NAME_TO_CODE[displayName.toLowerCase()];
        if (code) return code;
    }

    return '';
}

/**
 * ISO country code → currency code mapping.
 * Maps the USER's country to their local currency for display.
 */
export const COUNTRY_TO_CURRENCY: Record<string, string> = {
    'PH': 'PHP',
    'KR': 'KRW',
    'JP': 'JPY',
    'US': 'USD',
    'GB': 'GBP',
    'AU': 'AUD',
    'CA': 'CAD',
    'SG': 'SGD',
    'MY': 'MYR',
    'TH': 'THB',
    'VN': 'VND',
    'ID': 'IDR',
    'IN': 'INR',
    'CN': 'CNY',
    'TW': 'TWD',
    'HK': 'HKD',
    'AE': 'AED',
    'SA': 'SAR',
    'QA': 'QAR',
    'EU': 'EUR', // Eurozone placeholder
    // Eurozone countries
    'FR': 'EUR',
    'DE': 'EUR',
    'IT': 'EUR',
    'ES': 'EUR',
    'PT': 'EUR',
    'NL': 'EUR',
    'BE': 'EUR',
    'AT': 'EUR',
    'IE': 'EUR',
    'FI': 'EUR',
    'GR': 'EUR',
    'SK': 'EUR',
    'SI': 'EUR',
    'LU': 'EUR',
    'MT': 'EUR',
    'CY': 'EUR',
    'EE': 'EUR',
    'LV': 'EUR',
    'LT': 'EUR',
    'HR': 'EUR',
    // Non-Euro Europe
    'CH': 'CHF',
    'SE': 'SEK',
    'NO': 'NOK',
    'DK': 'DKK',
    'CZ': 'CZK',
    'PL': 'PLN',
    'HU': 'HUF',
    'RO': 'RON',
    'BG': 'BGN',
    'IS': 'ISK',
    // Americas
    'MX': 'MXN',
    'BR': 'BRL',
    'AR': 'ARS',
    'CL': 'CLP',
    'CO': 'COP',
    'PE': 'PEN',
    // Africa
    'ZA': 'ZAR',
    'EG': 'EGP',
    'MA': 'MAD',
    'KE': 'KES',
    'NG': 'NGN',
    // Others
    'NZ': 'NZD',
    'TR': 'TRY',
    'RU': 'RUB',
    'IL': 'ILS',
};

/**
 * Popular tourist cities per country, used by the CountryCityPicker banner.
 * First entry is always the default city (matches COUNTRY_DEFAULT_CITY).
 * Max 6 cities per country — keeps the pill row from overflowing.
 */
export const COUNTRY_POPULAR_CITIES: Record<string, string[]> = {
    'PH': ['Manila', 'Cebu', 'Boracay', 'Palawan', 'Davao', 'Baguio'],
    'KR': ['Seoul', 'Busan', 'Jeju', 'Incheon', 'Gyeongju', 'Jeonju'],
    'JP': ['Tokyo', 'Osaka', 'Kyoto', 'Sapporo', 'Fukuoka', 'Hiroshima'],
    'CN': ['Beijing', 'Shanghai', 'Guangzhou', 'Shenzhen', 'Chengdu', 'Xi\'an'],
    'TW': ['Taipei', 'Taichung', 'Tainan', 'Kaohsiung', 'Hualien'],
    'TH': ['Bangkok', 'Phuket', 'Chiang Mai', 'Pattaya', 'Koh Samui', 'Krabi'],
    'VN': ['Hanoi', 'Ho Chi Minh City', 'Da Nang', 'Hoi An', 'Nha Trang', 'Phu Quoc'],
    'ID': ['Bali', 'Jakarta', 'Yogyakarta', 'Lombok', 'Surabaya', 'Bandung'],
    'MY': ['Kuala Lumpur', 'Penang', 'Langkawi', 'Kota Kinabalu', 'Johor Bahru'],
    'SG': ['Singapore'],
    'IN': ['New Delhi', 'Mumbai', 'Goa', 'Jaipur', 'Agra', 'Bengaluru'],
    'AU': ['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Gold Coast', 'Cairns'],
    'AE': ['Dubai', 'Abu Dhabi', 'Sharjah'],
    'TR': ['Istanbul', 'Antalya', 'Ankara', 'Cappadocia', 'Bodrum'],
    'GB': ['London', 'Edinburgh', 'Manchester', 'Liverpool', 'Oxford'],
    'FR': ['Paris', 'Nice', 'Lyon', 'Marseille', 'Bordeaux'],
    'IT': ['Rome', 'Milan', 'Florence', 'Venice', 'Naples', 'Amalfi'],
    'ES': ['Madrid', 'Barcelona', 'Seville', 'Valencia', 'Granada', 'Malaga'],
    'DE': ['Berlin', 'Munich', 'Hamburg', 'Frankfurt', 'Cologne'],
    'GR': ['Athens', 'Santorini', 'Mykonos', 'Crete', 'Rhodes'],
    'PT': ['Lisbon', 'Porto', 'Algarve', 'Madeira'],
    'US': ['New York', 'Los Angeles', 'Miami', 'Las Vegas', 'San Francisco', 'Chicago'],
    'MX': ['Mexico City', 'Cancun', 'Playa del Carmen', 'Tulum', 'Guadalajara'],
    'EG': ['Cairo', 'Luxor', 'Hurghada', 'Sharm El Sheikh', 'Aswan'],
    'NP': ['Kathmandu', 'Pokhara'],
    'LK': ['Colombo', 'Kandy', 'Sigiriya', 'Galle'],
    'QA': ['Doha'],
    'SA': ['Riyadh', 'Jeddah', 'Mecca', 'Medina'],
    'NZ': ['Auckland', 'Queenstown', 'Wellington', 'Christchurch'],
    'HR': ['Dubrovnik', 'Split', 'Zagreb', 'Hvar'],
    'HU': ['Budapest'],
    'CZ': ['Prague', 'Brno'],
    'AT': ['Vienna', 'Salzburg', 'Innsbruck'],
    'CH': ['Zurich', 'Geneva', 'Interlaken', 'Lucerne'],
};

/**
 * Get currency code for a given user country code.
 * Defaults to USD if the country is unknown.
 */
export function getCurrencyForCountry(countryCode: string): string {
    return COUNTRY_TO_CURRENCY[countryCode] || 'USD';
}
