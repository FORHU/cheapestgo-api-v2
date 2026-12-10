import { z } from 'zod';
import { PICK_KINDS } from '@/lib/recommendations/types';

/**
 * Deals, and any other tracking link, added through the environment: one variable per link, named
 * RECOMMENDATION_DEAL_<NAME>, its value one line of JSON:
 *
 *   RECOMMENDATION_DEAL_BALI_TOUR='{"brand":"Traveloka","kind":"activity","title":"Nusa Penida day trip","url":"https://www.traveloka.com/en-id/activities/...","cities":["Bali","DPS"],"ends":"2026-12-31"}'
 *
 * `<NAME>` is yours. It names the deal in warnings, and it orders the deals, numbers by value
 * (`_2` before `_10`). The value is one line because the deployed container reads its env with
 * `docker run --env-file`, which has no multi-line values and keeps quotes as typed, so a value
 * wrapped in quotes is unwrapped here. Single quotes suit both that and dotenv, which cuts an
 * unquoted value at a `#`. One snag: dotenv cannot read a single-quoted value holding both an
 * apostrophe and a `#`, so a deal with both types the apostrophe as ’.
 *
 * A www.traveloka.com page is wrapped in the Traveloka camref's tracking link; any other https link
 * is taken to be a tracking link already, and used as issued (candidates/deals.ts).
 *
 * Read once, at boot (config.ts). A deal that does not parse is left out with a warning rather
 * than stopping the boot: the recommender is optional, and bookings are not.
 */
export const DEAL_ENV_PREFIX = 'RECOMMENDATION_DEAL_';

/** YYYY-MM-DD and a day the calendar has: 2026-02-30 is refused, not rolled into March. */
function isCalendarDay(s: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const t = Date.parse(`${s}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

const DealSchema = z.object({
    brand:     z.string().trim().min(1).max(40),
    kind:      z.enum(PICK_KINDS),
    title:     z.string().trim().min(1).max(80),
    url:       z.string().trim().url().refine(u => new URL(u).protocol === 'https:', 'must be an https link'),
    // Where the deal applies: city names or airport codes, and two-letter country codes. With
    // neither, it applies to every trip.
    cities:    z.array(z.string().trim().min(1).max(60)).min(1).optional(),
    countries: z.array(
        z.string().trim().regex(/^[A-Za-z]{2}$/, 'expected two-letter country codes').transform(s => s.toUpperCase()),
    ).min(1).optional(),
    // The deal's last day (UTC); left off for a link that does not expire.
    ends:      z.string().refine(isCalendarDay, 'expected a date as YYYY-MM-DD').optional(),
    code:      z.string().trim().min(1).max(40).optional(),
    terms:     z.string().trim().min(1).max(140).optional(),
}).strict();   // a misspelt field is an error, not a field quietly ignored

export type Deal = z.infer<typeof DealSchema> & { key: string };

/** `'…'` or `"…"` → `…`. */
export function unquote(value: string): string {
    const first = value[0];
    return (first === "'" || first === '"') && value.length >= 2 && value.endsWith(first)
        ? value.slice(1, -1)
        : value;
}

const describeIssue = (issue: z.ZodIssue) =>
    (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message);

/**
 * Every `<prefix><NAME>` variable in `env`, its value one line of JSON checked against `schema`,
 * ordered by name (numbers by value); what could not be read, as one line each. Deals use it, and
 * so do Traveloka's banners (banners.ts), which are written the same way.
 */
export function readJsonVariables<S extends z.ZodTypeAny>(
    env: Record<string, string | undefined>, prefix: string, schema: S,
): { values: Array<z.output<S> & { key: string }>; problems: string[] } {
    const values: Array<z.output<S> & { key: string }> = [];
    const problems: string[] = [];
    const keys = Object.keys(env)
        .filter(key => key.startsWith(prefix) && key.length > prefix.length)
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

    for (const key of keys) {
        const value = unquote((env[key] ?? '').trim()).trim();
        if (!value) continue;   // an empty value counts as unset

        let input: unknown;
        try {
            input = JSON.parse(value);
        } catch {
            problems.push(`${key} left out: its value is not valid JSON. Put it on one line in single quotes; if it has a #, type any apostrophe as ’`);
            continue;
        }
        const parsed = schema.safeParse(input);
        if (!parsed.success) {
            problems.push(`${key} left out: ${parsed.error.issues.map(describeIssue).join('; ')}`);
            continue;
        }
        values.push({ ...parsed.data, key });
    }
    return { values, problems };
}

/** Every RECOMMENDATION_DEAL_* variable in `env`, parsed; what could not be, as one line each. */
export function parseDeals(env: Record<string, string | undefined>): { deals: Deal[]; problems: string[] } {
    const { values, problems } = readJsonVariables(env, DEAL_ENV_PREFIX, DealSchema);
    return { deals: values, problems };
}
