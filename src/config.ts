import { z } from 'zod';
import { MOCK_SCENARIOS } from '@/lib/hotels/providers/mock/scenarios';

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
    CRON_SECRET: z.string().optional(),
    // Where the database alert evaluator sends firing and resolved notices. Alertmanager has the
    // same recipient hardcoded in monitoring/config/alertmanager.yml, where it is edited on the
    // host rather than deployed; keep the two in step by hand.
    OPS_ALERT_EMAIL: z.string().email().default('ops@forhu.ai'),
    FUNCTIONS_SECRET: z.string().optional(),
    ANTHROPIC_API_KEY: z.string().optional(),
    // Base URL of the forhu.ai chat service the AI chat (/api/v2/chat) calls.
    FORHU_CHAT_URL: z.string().url().default('https://chat-dev.forhu.ai'),
    CHAT_WONDER_API_URL: z.string().default('https://chat-dev.forhu.ai'),
    CHAT_WONDER_API_KEY: z.string().optional(),
    CHAT_WONDER_MODEL: z.string().default('gpt-4o-mini'),
    // Travelpayouts, for the "Recommended Referrals" flight offers (/api/v2/referrals/flights,
    // lib/referrals). With either unset, REFERRAL_PROVIDER=aviasales answers no offers.
    // TODO: the API token from Travelpayouts → Profile → API token. A credential: keep it a secret.
    TRAVELPAYOUTS_API_TOKEN: z.string().optional(),
    // TODO: the Partner ID (formerly "marker"), bottom-left of the Travelpayouts dashboard. Every
    // "Book on Aviasales" link carries it, which is how a booking is credited to CheapestGo.
    TRAVELPAYOUTS_MARKER: z.string().regex(/^\d+$/).optional(),
    // TODO: the project ID ("trs") the Links API files clicks under: Travelpayouts → Tools → Links,
    // or the `trs=` of any link it made. A "Book on Aviasales" click is counted on the dashboard only
    // through a link the Links API made (lib/referrals/links.ts); without this the click goes straight
    // to Aviasales with the marker, and the dashboard never sees it.
    TRAVELPAYOUTS_TRS: z.string().regex(/^\d+$/).optional(),
    // Where the referral flight offers come from: `aviasales`, or `mock` for local development
    // (lib/referrals/mock.ts; never calls Travelpayouts).
    REFERRAL_PROVIDER: z.enum(['aviasales', 'mock']).default('aviasales'),
    // How Aviasales is asked: `data`, its cached prices (Data API, open to every partner), or
    // `search`, its real-time Flight Search API, which needs Travelpayouts' separate approval and is
    // not built yet (lib/referrals/aviasales.ts).
    AVIASALES_MODE: z.enum(['data', 'search']).default('data'),
    // Where the "Airport lounges" under the flight results come from (/api/v2/referrals/lounges,
    // lib/lounges): `off`, none (the app then shows no section); `loungepair`, LoungePair's Airport
    // Discovery API (lib/lounges/loungepair.ts); or `mock`, made up (lib/lounges/mock.ts). `off`
    // rather than empty: an empty value is not one of the choices.
    LOUNGE_PROVIDER: z.enum(['off', 'loungepair', 'mock']).default('off'),
    // For LOUNGE_PROVIDER=loungepair, from loungepair.com → account menu → API Access. The secret is a
    // credential: servers only, never in app code. With either unset there are no lounges.
    LOUNGEPAIR_CLIENT_ID: z.string().optional(),
    LOUNGEPAIR_CLIENT_SECRET: z.string().optional(),
    // Deemples' golf courses, tee times and prices, shown beside our own and booked on deemples.com
    // (lib/golf/partner; app-v2 spec 2026-12-23-golf-deemples-partner): `off`, none; `deemples`, its
    // partner API (lib/golf/partner/deemples.ts); `mock`, made up (lib/golf/partner/mock.ts). On any
    // brand but CheapestGo it stays off (ADR-0007). Plain strings below, checked where they are used:
    // an empty line in .env must not stop the server.
    GOLF_PARTNER: z.enum(['off', 'deemples', 'mock']).default('off'),
    // The sandbox address from Deemples' email, or https://api.deemples.com once live keys arrive.
    DEEMPLES_API_URL: z.string().optional(),
    // The site "Book on Deemples" opens: the sandbox's copy of it now, https://deemples.com live.
    DEEMPLES_SITE_URL: z.string().optional(),
    // The origin Deemples registered for our keys, as a host name: v2.cheapestgo.com for the sandbox.
    DEEMPLES_ORIGIN: z.string().optional(),
    // Deemples' keys. The secret signs each call's token: servers only, never logged, never in app code.
    DEEMPLES_PUBLIC_KEY: z.string().optional(),
    DEEMPLES_SECRET_KEY: z.string().optional(),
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
    // How mail leaves (src/lib/email/mailer.ts). `smtp` is the Nodemailer transport below —
    // AWS SES in every deployed environment. `log` writes the email to the console instead of
    // sending it.
    //
    // **Set this explicitly on every environment.** Unset, booking mail defaults to `log` when
    // the hotel provider is the mock (send.ts) and to `smtp` everywhere else. That backstop is
    // not a decision: production ran on Resend for months because the old default was `resend`
    // and no container set the variable. The boot warning below is there to catch the repeat.
    EMAIL_TRANSPORT: z.enum(['smtp', 'log']).optional(),
    // The SMTP server, for EMAIL_TRANSPORT=smtp:
    // `email-smtp.<region>.amazonaws.com`, ap-southeast-1 for this estate. Without SMTP_HOST mail
    // is not configured, and booking mail is queued in email_logs for the retry job rather than
    // lost — there is no second provider to fall back to since #266.
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    // TLS from the first byte (port 465). Unset, it follows the port; on 587 the connection is
    // upgraded with STARTTLS, which Nodemailer insists on whenever the server offers it.
    SMTP_SECURE: z.enum(['true', 'false']).optional(),
    // SES **SMTP credentials**, which are not IAM access keys — the password is derived, and an
    // IAM secret pasted here fails with an unhelpful authentication error.
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    // The pool: connections held open, and how many messages per second it may send in all.
    // SES caps both, and the cap starts low — set the rate to the account's granted rate before
    // an admin blast finds it.
    SMTP_MAX_CONNECTIONS: z.coerce.number().int().positive().default(5),
    SMTP_RATE_PER_SECOND: z.coerce.number().int().positive().optional(),

    // ── OpenID Connect provider (partner sign-in) ────────────────────────────
    //
    // All optional: unset, the provider's routes answer 404 and nothing else changes. That is
    // what keeps it off in every environment that has no partner.
    //
    // OIDC_ISSUER must be the exact base a partner sees, because it is compared byte for byte
    // against the `iss` claim by their client library. Per brand: AirangGo's issuer is the
    // AirangGo host, so an AirangGo session is readable at the authorize endpoint it names.
    OIDC_ISSUER: z.string().url().optional(),
    // An RSA private key in PEM. Literal `\n` is accepted and unescaped, because that is the
    // only way a PEM survives the deploy workflow's single-line env file.
    OIDC_PRIVATE_KEY: z.string().optional(),
    // Optional: derived from the key itself when absent, which is safer than a value that can
    // drift out of step with the key it names.
    OIDC_KEY_ID: z.string().optional(),

    // ── SHOPRO sign-in (AirangGo only) ───────────────────────────────────────
    //
    // The other direction from the provider above: here SHOPRO's central sign-in is the
    // provider and AirangGo is the client (src/lib/auth/shopro.ts). All four must be set, and the
    // process must be serving AirangGo, or every /auth/shopro/* route answers 404 — so CheapestGo
    // gains nothing, whatever its environment holds.
    //
    // SHOPRO_ISSUER is compared byte for byte with the discovery document's `issuer` and every ID
    // token's `iss`. QA and production each have their own issuer, client and callback.
    SHOPRO_ISSUER: z.string().url().optional(),
    SHOPRO_CLIENT_ID: z.string().optional(),
    // Secret only, never a repository variable.
    SHOPRO_CLIENT_SECRET: z.string().optional(),
    // Exactly as registered with SHOPRO, trailing slash and all: it is sent to both the
    // authorize and token endpoints and SHOPRO refuses anything else.
    SHOPRO_REDIRECT_URI: z.string().url().optional(),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
    console.error('❌ Invalid environment variables:');
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
}

/**
 * Mail transport, warned about rather than refused (#266).
 *
 * A warning and not `process.exit(1)`: unconfigured mail does not lose anything. `send.ts`
 * queues booking mail in `email_logs` for the retry job, so the customer's confirmation is owed
 * and still arrives once the setting is fixed. Taking the API down over it would turn a mail
 * outage into a booking outage.
 *
 * It is here at all because the failure it catches is silent. Until #266 the default transport
 * was `resend`, `EMAIL_TRANSPORT` was unset on every production container, and nobody had
 * decided any of it — mail simply left through whichever provider the fallback named. Alert mail
 * from the database evaluator is the case with no safety net: it is sent directly through
 * `sendMail`, so an unconfigured transport means the incident is recorded and nobody is told.
 */
if (parsed.data.NODE_ENV === 'production' && !parsed.data.EMAIL_TRANSPORT) {
    console.warn('⚠️  EMAIL_TRANSPORT is not set in production — defaulting to smtp. Set it explicitly.');
}
if (
    parsed.data.NODE_ENV === 'production'
    && (parsed.data.EMAIL_TRANSPORT ?? 'smtp') === 'smtp'
    && !parsed.data.SMTP_HOST
) {
    console.warn('⚠️  EMAIL_TRANSPORT=smtp with no SMTP_HOST: booking mail will queue in email_logs,');
    console.warn('    and alert mail will not be sent at all. Expected during the SES cutover (#266).');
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

export const config = {
    ...parsed.data,
};
