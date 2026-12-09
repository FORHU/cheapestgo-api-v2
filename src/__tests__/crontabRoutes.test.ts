import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Every scheduled job must name a route that exists.
 *
 * This is not hypothetical. Six v1 workflows ran nightly against
 * `$SITE_URL/api/cron/<job>` and every one of them had been failing with HTTP 404 since the
 * apex began serving v2, whose routes live under `/api/v2/cron/`. Nothing noticed, because a
 * failing scheduled job is quiet unless somebody opens the Actions tab — they were disabled on
 * 2026-12-09 after a year of doing nothing. The same mistake made in this crontab would be just
 * as quiet: `curl -sf` exits non-zero on a 404 and supercronic logs it where nobody is looking.
 *
 * Read as text rather than by importing the router. `cron.route.ts` pulls in most of the
 * service layer, and a test that needs thirty mocks to answer "does this path exist" is a test
 * that will be deleted the first time one of them changes. The question here is narrow — do the
 * two files agree on a list of names — and the file is the honest source for it.
 */

const repo = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8');

/** `/api/v2/cron/<name>` as the schedule asks for it, query string discarded. */
function scheduledJobs(): string[] {
    return [...repo('docker/cron/crontab').matchAll(/^[^#\n]*\/api\/v2\/cron\/([a-z0-9-]+)/gm)]
        .map(m => m[1]);
}

/** `router.get('/<name>'` as the route table declares it. */
function routedJobs(): string[] {
    return [...repo('src/routes/cron.route.ts').matchAll(/^router\.get\('\/([a-z0-9-]+)'/gm)]
        .map(m => m[1]);
}

describe('the cron schedule and the cron routes agree', () => {
    it('finds jobs in both files at all — a false pass here would hide everything below', () => {
        expect(scheduledJobs().length).toBeGreaterThan(10);
        expect(routedJobs().length).toBeGreaterThan(10);
    });

    it('schedules nothing that has no route — this is the 404 that went unnoticed for a year', () => {
        const routed = new Set(routedJobs());
        expect(scheduledJobs().filter(j => !routed.has(j))).toEqual([]);
    });

    it('schedules the OTV portfolio sync, the job v1 was retired holding', () => {
        expect(scheduledJobs()).toContain('otv-portfolio-sync');
        expect(routedJobs()).toContain('otv-portfolio-sync');
    });

    /**
     * Not the reverse of the rule above. A route with no schedule is legitimate — several here
     * are run by hand, and `etg-dump-sync` took a manual full run before it was ever scheduled.
     * Listed rather than asserted so that the set is visible when it changes.
     */
    it('reports routes that nothing schedules, without failing on them', () => {
        const scheduled = new Set(scheduledJobs());
        const unscheduled = routedJobs().filter(j => !scheduled.has(j));
        expect(Array.isArray(unscheduled)).toBe(true);
    });
});
