import { z } from 'zod';
import { MOCK_SCENARIOS } from '@/lib/hotels/providers/mock/scenarios';
import { parseDeals } from '@/lib/recommendations/deals';
import { parseBanners } from '@/lib/recommendations/banners';
import { parseHotelGeos } from '@/lib/recommendations/hotelGeos';

/** A Partnerize campaign's camref, the `camref:` part of its tracking link. Empty counts as unset. */
const camref = z.string().trim().regex(/^[A-Za-z0-9]*$/, 'expected the camref only, e.g. 1100lAbc').optional();

const schema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().default(4000),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    // Comma-separated allowlist. Parsed into an array because `cors` treats a
    // string as one exact origin and echoes it back verbatim — a comma-joined
    // string produces an Access-Control-Allow-Origin no browser will accept.
    CORS_ORIGIN: z.string()
        .default('http://localhost:3000')
        .transform(v => v.split(',').map(s => s.trim()).filter(Boolean)),
    JWT_SECRET: z.string().min(1),
    JWT_EXPIRES_IN: z.string().default('1d'),
    JWT_REFRESH_SECRET: z.string().min(1),
    JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
    STAFF_MFA_ENCRYPTION_KEY: z.string().optional(),
    COOKIE_SECRET: z.string().min(1),
    STRIPE_SECRET_KEY: z.string().min(1),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    DUFFEL_ACCESS_TOKEN: z.string().optional(),
    MYSTIFLY_USERNAME: z.string().optional(),
    MYSTIFLY_PASSWORD: z.string().optional(),
    MYSTIFLY_ACCOUNT_NUMBER: z.string().optional(),
    TRAVELGATEX_API_KEY: z.string().optional(),
    TRAVELGATEX_CODE: z.string().optional(),
    ONDA_SECRET_KEY: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),
    CRON_SECRET: z.string().optional(),
    FUNCTIONS_SECRET: z.string().optional(),
    ANTHROPIC_API_KEY: z.string().optional(),
    // Base URL of the forhu.ai chat service the AI chat (/api/v2/chat) calls.
    FORHU_CHAT_URL: z.string().url().default('https://chat-dev.forhu.ai'),
    CHAT_WONDER_API_URL: z.string().default('https://chat-dev.forhu.ai'),
    CHAT_WONDER_API_KEY: z.string().optional(),
    CHAT_WONDER_MODEL: z.string().default('gpt-4o-mini'),
    // Partner offers for the price comparison (/api/v2/recommendations/compare). It is on once at
    // least one partner program below is set or one RECOMMENDATION_DEAL_* variable parses (read
    // below the schema: their names vary); with none, it answers empty lists.
    TRAVELPAYOUTS_API_TOKEN: z.string().optional(),
    // Partner ID (formerly "marker"), bottom-left of the Travelpayouts dashboard.
    TRAVELPAYOUTS_MARKER: z.string().regex(/^\d+$/).optional(),
    // Project id the Links API files conversions under.
    TRAVELPAYOUTS_TRS: z.string().regex(/^\d+$/).optional(),
    // The Travelpayouts programs the account has joined, named as its dashboard lists them and
    // comma-separated: "Aviasales, Trip.com". Only these are offered (lib/recommendations/configured.ts).
    // Unset or empty: every program is tried, and a link one refuses costs its pick.
    TRAVELPAYOUTS_PROGRAMS: z.string().optional(),
    // ComfortPass runs its own partner program (it is not on Travelpayouts). This is the referral
    // link it issues; the ComfortPass catalogue entry is skipped while it is unset.
    COMFORTPASS_REFERRAL_URL: z.string().url().optional(),
    // Traveloka's Partnerize campaigns (Partnerize → Tracking, the `camref:` part of each tracking
    // link). A country's campaign serves visitors in that country, on its storefront; the global
    // one, everyone else, on the international site (travelokaMarkets.ts). Unset: that country's
    // visitors get the global campaign, and with no global camref, no Traveloka links.
    TRAVELOKA_CAMREF: camref,
    TRAVELOKA_INDONESIA_CAMREF: camref,
    TRAVELOKA_MALAYSIA_CAMREF: camref,
    TRAVELOKA_KOREA_CAMREF: camref,
    TRAVELOKA_AUSTRALIA_CAMREF: camref,
    // Partnerize's API, which lists every banner on the campaigns above
    // (lib/recommendations/partnerizeBanners.ts). Partnerize → Account settings: the application
    // key, the user API key (both credentials) and the publisher id. With any unset, banners come
    // only from TRAVELOKA_BANNER_* variables.
    PARTNERIZE_APPLICATION_KEY: z.string().trim().optional(),
    PARTNERIZE_USER_API_KEY: z.string().trim().optional(),
    PARTNERIZE_PUBLISHER_ID: z.string().trim().regex(/^[A-Za-z0-9]*$/, 'expected the publisher id only, e.g. 1100l123456').optional(),
    // Partnerize creatives never to show, by creative id, comma-separated: one in the wrong
    // language for its storefront (AirangGo shows the Korean campaign's alone, and only Korean
    // creatives), or one the partner asked us to take down. The smoke script lists the ids.
    PARTNERIZE_SKIP_CREATIVES: z.string().optional().transform(v =>
        (v ?? '').split(',').map(s => s.trim()).filter(Boolean)),
    GOOGLE_PLACES_API_KEY: z.string().optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    // The OAuth client IDs a *native* sign-in may present, comma-separated.
    //
    // Google issues a separate client per platform, and the `aud` on an ID token is whichever
    // one the app asked with — never `GOOGLE_CLIENT_ID`, which is the web client the browser
    // redirect flow uses. Without this list the server would have to accept any audience,
    // which is the whole attack: an ID token minted for somebody else's app is still a
    // perfectly valid Google token.
    GOOGLE_NATIVE_CLIENT_IDS: z.string().optional(),
    SITE_URL: z.string().default('http://localhost:3000'),
    API_URL: z.string().default('http://localhost:4000'),
    DUFFEL_WEBHOOK_SECRET: z.string().optional(),
    MAPBOX_TOKEN: z.string().optional(),

    // Which hotel supplier this process talks to. `mock` never calls a supplier, and is refused
    // in production unless ALLOW_MOCK_HOTEL_PROVIDER=true. The mirror also holds: `travelgatex`
    // is refused outside production unless ALLOW_LIVE_HOTEL_PROVIDER=true.
    HOTEL_PROVIDER: z.enum(['travelgatex', 'mock']).default('travelgatex'),
    ALLOW_MOCK_HOTEL_PROVIDER: z.string().optional(),
    ALLOW_LIVE_HOTEL_PROVIDER: z.string().optional(),
    MOCK_HOTEL_SCENARIO: z.enum(MOCK_SCENARIOS).optional(),
    MOCK_HOTEL_CURRENCY: z.string().length(3).optional(),
    // How mail leaves (src/lib/email/mailer.ts). `smtp` is the Nodemailer transport below,
    // `resend` the Resend HTTP API it is replacing — kept until production has run on SMTP, so
    // a bad rollout is undone by flipping this back. `log` writes the email to the console
    // instead of sending it. Unset, booking mail defaults to `log` when the hotel provider is the
    // mock (send.ts), and everything else to `resend`.
    EMAIL_TRANSPORT: z.enum(['smtp', 'resend', 'log']).optional(),
    // The SMTP server, for EMAIL_TRANSPORT=smtp. Without SMTP_HOST mail is not configured, and
    // booking mail is queued in email_logs for the retry job rather than lost.
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    // TLS from the first byte (port 465). Unset, it follows the port; on 587 the connection is
    // upgraded with STARTTLS, which Nodemailer insists on whenever the server offers it.
    SMTP_SECURE: z.enum(['true', 'false']).optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    // The pool: connections held open, and how many messages per second it may send in all.
    // Providers cap both — set the rate to the provider's limit before an admin blast finds it.
    SMTP_MAX_CONNECTIONS: z.coerce.number().int().positive().default(5),
    SMTP_RATE_PER_SECOND: z.coerce.number().int().positive().optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
    console.error('❌ Invalid environment variables:');
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
}

if (
    parsed.data.NODE_ENV === 'production'
    && parsed.data.HOTEL_PROVIDER === 'mock'
    && parsed.data.ALLOW_MOCK_HOTEL_PROVIDER !== 'true'
) {
    console.error('❌ HOTEL_PROVIDER=mock is refused in production: it would charge real cards for reservations that do not exist.');
    console.error('   Set ALLOW_MOCK_HOTEL_PROVIDER=true to override.');
    process.exit(1);
}

/**
 * The mirror of the rule above, and the more expensive one to get wrong.
 *
 * TravelgateX has no sandbox and this codebase has no dry-run, so the supplier is live wherever
 * its credentials are. Stripe is not: a developer runs test keys, and a test card authorises and
 * captures exactly as a real one does. Nothing in the booking path can tell the two apart — so on
 * 2026-11-03 a laptop with `sk_test` and live TravelgateX keys booked a real room in Kyoto, and
 * the only record of it was in that laptop's own database. The payment guards all held; they
 * guard money, and the thing at risk was a hotel reservation.
 *
 * Checked here rather than at book time because a process that cannot reach the supplier cannot
 * book by any route — a stray script, a replayed webhook, a confirm replayed by hand.
 *
 * Scope is the developer's machine, which is where it happened. It is deliberately NOT a general
 * environment check: the deploy workflow writes `NODE_ENV=production` into the dev container too
 * (deploy-dev.yml), so that variable cannot tell the dev host from production.
 *
 * **The dev host is therefore not covered by this guard at all.** An earlier version of this
 * comment claimed it was — that the workflow never publishes `TRAVELGATEX_*` there. It does, and
 * says so under a comment of its own, because hotel search has to work for that environment to be
 * worth looking at. So the dev host runs the live supplier with this check passing cleanly. What
 * stops it booking is one of the two levers ADR-0002 names, set on the `staging` GitHub
 * environment: `HOTEL_PROVIDER=mock`, or `HOTEL_BOOKING_ENABLED=false` at the `provider.book`
 * call site. Anyone reading this to decide whether dev is safe must go and check which is set.
 *
 * `test` is exempt: vitest sets it, the suite stubs the provider, and a CI box has no
 * credentials for the refusal to protect.
 */
if (
    parsed.data.NODE_ENV === 'development'
    && parsed.data.HOTEL_PROVIDER === 'travelgatex'
    && parsed.data.ALLOW_LIVE_HOTEL_PROVIDER !== 'true'
) {
    console.error(`❌ HOTEL_PROVIDER=travelgatex is refused outside production (NODE_ENV=${parsed.data.NODE_ENV}).`);
    console.error('   TravelgateX has no sandbox: a booking made here is a real reservation at a real hotel,');
    console.error('   billed to the agency, and OTV have asked us not to make test bookings.');
    console.error('   Use HOTEL_PROVIDER=mock, or set ALLOW_LIVE_HOTEL_PROVIDER=true if you truly mean it.');
    process.exit(1);
}

// Deals and other tracking links: one RECOMMENDATION_DEAL_<NAME> variable each
// (lib/recommendations/deals.ts). One that does not parse is left out with a warning, and the API
// still starts: the price comparison is optional, bookings are not.
const deals = parseDeals(process.env);
for (const problem of deals.problems) console.warn(`⚠️  ${problem}`);

// Traveloka's hotel search geo ids: one TRAVELOKA_HOTEL_GEO_<CITY> variable each
// (lib/recommendations/hotelGeos.ts). Left out with a warning when a value holds no id, like deals.
const hotelGeos = parseHotelGeos(process.env);
for (const problem of hotelGeos.problems) console.warn(`⚠️  ${problem}`);

// Traveloka's banners: one TRAVELOKA_BANNER_<NAME> variable each (lib/recommendations/banners.ts),
// written and read like deals.
const banners = parseBanners(process.env);
for (const problem of banners.problems) console.warn(`⚠️  ${problem}`);

export const config = {
    ...parsed.data,
    RECOMMENDATION_DEALS: deals.deals,
    TRAVELOKA_HOTEL_GEOS: hotelGeos.geos as ReadonlyMap<string, string>,
    TRAVELOKA_BANNERS: banners.banners,
};
