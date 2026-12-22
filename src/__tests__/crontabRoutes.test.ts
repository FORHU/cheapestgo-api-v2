import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Every scheduled job must name a route that exists, and reach it with the verb it declares.
 *
 * This is not hypothetical. Six v1 workflows ran nightly against
 * `$SITE_URL/api/cron/<job>` and every one of them had been failing with HTTP 404 since the
 * apex began serving v2, whose routes live under `/api/v2/cron/`. Nothing noticed, because a
 * failing scheduled job is quiet unless somebody opens the Actions tab — they were disabled on
 * 2026-12-09 after a year of doing nothing. The same mistake made in this crontab would be just
 * as quiet: `curl -sf` exits non-zero on a 404 and supercronic logs it where nobody is looking.
 *
 * The verb is checked for the same reason. Express answers `GET` on a `post`-only path with a
 * 404, indistinguishable from a path that was never there — and two of these jobs are POSTs
 * (`auto-recover`, `retry-emails`), so the crontab cannot assume one verb throughout.
 *
 * Read as text rather than by importing the routers. `cron.route.ts` pulls in most of the
 * service layer, and a test that needs thirty mocks to answer "does this path exist" is a test
 * that will be deleted the first time one of them changes. The question here is narrow — do
 * these files agree on a list of verbs and names — and the files are the honest source for it.
 */

const repo = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8');

/** Both routers the schedule can reach. `internal` is mounted under `/api/v2` by routes/index. */
const ROUTE_FILES: Record<string, string> = {
    cron:     'src/routes/cron.route.ts',
    internal: 'src/routes/internal.route.ts',
};

/** `POST /internal/auto-recover`, as the schedule asks for it; query string discarded. */
function scheduled(crontab = repo('docker/cron/crontab') + '\n' + repo('docker/cron/discord.crontab')): string[] {
    const line = /^[^#\n]*?-X\s+(GET|POST)\b[^\n]*?\/api\/v2\/(cron|internal)\/([a-z0-9-]+)/gm;
    return [...crontab.matchAll(line)]
        .map(([, method, group, name]) => `${method} /${group}/${name}`);
}

/** Just the cron route names, which are the ones that are supposed to be jobs. */
function cronRoutes(): string[] {
    return [...repo(ROUTE_FILES.cron).matchAll(/^\s*router\.(?:get|post)\('\/([a-z0-9-]+)'/gm)].map(([, name]) => name);
}

/** The cron job names the schedule actually reaches. */
function scheduledCronNames(): Set<string> {
    return new Set(scheduled().filter((j) => j.startsWith('GET /cron/') || j.startsWith('POST /cron/'))
        .map((j) => j.slice(j.lastIndexOf('/') + 1)));
}

/**
 * Cron routes that deliberately have no schedule, each with the reason it is run by hand.
 *
 * Everything else in `cron.route.ts` must be scheduled. A job with a route and no schedule is
 * one that exists only in the reader's head, and it fails in the quietest way there is: nothing
 * runs, nothing errors, and the route's own comment goes on describing a cadence that is not
 * real. `hotel-booking-sweep` — the only job that looks for a supplier reservation we have not
 * been paid for — was in that state from the cutover until 2026-12-10, while the golf and flight
 * sweeps written beside it ran every five and ten minutes. It cost six days of silence on a
 * confirmed booking whose authorisation was hours from expiring.
 *
 * Scoped to `/cron` on purpose. `internal` is a request surface the schedule happens to use, so
 * most of its routes are not jobs at all and requiring them here would mean listing the API.
 */
// `geocode-hotels` was here until 2026-12-18, excused as "expensive and batched: run against a
// chosen slice after new content lands". Nobody ran it. The box's own `ec2-user` crontab had been
// calling it on v1's port, and stopped working at the cutover; the backlog reached 1.24M hotels
// before anyone looked. An exception here is a claim that a person runs the job, and that claim
// needs to be true -- otherwise it is the same silence this file exists to catch, with a comment
// on top of it. It is scheduled now.
const RUN_BY_HAND = new Set<string>([]);

/** `POST /internal/auto-recover`, as the route tables declare it. */
function routed(): string[] {
    const decl = /^\s*(?:router|internalRouter)\.(get|post)\('\/([a-z0-9-]+)'/gm;
    return Object.entries(ROUTE_FILES).flatMap(([group, file]) =>
        [...repo(file).matchAll(decl)]
            .map(([, method, name]) => `${method.toUpperCase()} /${group}/${name}`));
}

describe('the cron schedule and the cron routes agree', () => {
    it('finds jobs in both places at all — a false pass here would hide everything below', () => {
        expect(scheduled().length).toBeGreaterThan(10);
        expect(routed().length).toBeGreaterThan(10);
    });

    it('schedules nothing that has no route — this is the 404 that went unnoticed for a year', () => {
        const have = new Set(routed());
        expect(scheduled().filter(j => !have.has(j))).toEqual([]);
    });

    it('runs only Discord delivery on the brand-specific worker and schedules it once on the full worker', () => {
        const delivery = 'POST /cron/discord-deliveries';
        expect(scheduled(repo('docker/cron/discord.crontab'))).toEqual([delivery]);
        expect(scheduled().filter(job => job === delivery)).toEqual([delivery]);
    });

    it('covers both routers, so neither can drift unwatched', () => {
        const groups = new Set(scheduled().map(j => j.split('/')[1]));
        expect([...groups].sort()).toEqual(['cron', 'internal']);
    });

    it('schedules the OTV portfolio sync, the job v1 was retired holding', () => {
        expect(scheduled()).toContain('GET /cron/otv-portfolio-sync');
        expect(routed()).toContain('GET /cron/otv-portfolio-sync');
    });

    it('reaches the two POST-only internal jobs as POSTs', () => {
        const have = new Set(routed());
        for (const job of ['POST /internal/auto-recover', 'POST /internal/retry-emails']) {
            expect(scheduled()).toContain(job);
            expect(have).toContain(job);
        }
        // The failure this guards: the same names reached with the wrong verb are a silent 404.
        expect(have.has('GET /internal/auto-recover')).toBe(false);
        expect(have.has('GET /internal/retry-emails')).toBe(false);
    });

    /**
     * The reverse of the rule above, which this file used to decline to check. It is a real
     * rule — it just needs the exceptions named rather than assumed, which `RUN_BY_HAND` does.
     *
     * What stood here before was `expect(Array.isArray(...)).toBe(true)`: it could not fail, and
     * it printed nothing, so the set it claimed to report was never visible to anybody. An
     * unscheduled `hotel-booking-sweep` passed it every run for the life of the file.
     */
    it('schedules every cron route that is not explicitly run by hand', () => {
        const have = scheduledCronNames();
        expect(cronRoutes().filter((n) => !have.has(n) && !RUN_BY_HAND.has(n))).toEqual([]);
    });

    it('keeps RUN_BY_HAND honest, so a job cannot be excused and scheduled at once', () => {
        const have = scheduledCronNames();
        expect([...RUN_BY_HAND].filter((n) => have.has(n))).toEqual([]);
        // An entry for a route that no longer exists excuses nothing and hides the next one.
        const routes = new Set(cronRoutes());
        expect([...RUN_BY_HAND].filter((n) => !routes.has(n))).toEqual([]);
    });

    /**
     * Pinned by name as well as by the rule above. This is the job whose absence cost CG-EK8YNF
     * six days: it is the only one that reports a NEEDS_REVIEW booking, where the supplier holds
     * a room and the guest's authorisation is still uncaptured.
     */
    it('schedules the hotel booking sweep, beside the flight and golf sweeps', () => {
        const have = scheduledCronNames();
        for (const job of ['hotel-booking-sweep', 'flight-booking-sweep', 'golf-booking-sweep']) {
            expect(have, `${job} is not scheduled`).toContain(job);
        }
    });
});

/**
 * A separate concern from the schedule, in this file because it is the same kind of defect: a
 * scheduled job that fails where nobody is watching.
 *
 * `fill-dest-cache` ran for two days on 2026-12-08 and resolved nothing. The cause was
 * `NOT IN (SELECT ...)`, which PostgreSQL will not rewrite as an anti-join — it hashes the
 * subquery while that fits work_mem and otherwise rescans a Materialize node once per outer
 * row. The cache grew past 458k rows, the hash stopped fitting, and the plan silently became
 * quadratic. Nothing about the SQL looks wrong, which is exactly why it needs a guard: the
 * obvious "simplification" back to `NOT IN` reads as tidier and costs two days.
 *
 * Asserted as text because the query is raw SQL in a route handler and the behaviour under test
 * is the planner's, which no amount of mocking reproduces. See
 * docs/runbooks/hotel-content-city-index.md.
 */
describe('fill-dest-cache keeps the anti-join the planner can optimise', () => {
    const route = () => repo('src/routes/cron.route.ts');

    it('excludes cached cities with NOT EXISTS', () => {
        expect(route()).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM tgx_destination_cache/);
    });

    it('has no NOT IN subquery anywhere in the cron routes', () => {
        expect(route()).not.toMatch(/NOT IN\s*\(\s*SELECT/i);
    });
});
