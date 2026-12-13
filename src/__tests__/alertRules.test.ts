/**
 * The alert rules, checked for the mistakes that make an alert silently never arrive (#214).
 *
 * Expression syntax is promtool's job and runs in CI against the real Prometheus image — a
 * hand-rolled check could not evaluate PromQL and pretending otherwise would be worse than
 * nothing. What is checked here is the human error promtool does *not* catch: a rule added
 * without the labels the routing reads, which Prometheus loads happily and then delivers
 * nowhere.
 *
 * Thresholds are deliberately not asserted. They live in the file so they can be changed on
 * the host and reloaded without a deploy (#214); a test pinning them would make that a lie.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(process.cwd(), 'monitoring', 'rules');
const files = readdirSync(DIR).filter((f) => f.endsWith('.yml'));

/** Each `- alert:` block, as its own run of lines. Enough for presence checks, not for PromQL. */
function alertsIn(file: string): Array<{ name: string; body: string }> {
    const text = readFileSync(join(DIR, file), 'utf8');
    const blocks = text.split(/^\s*-\s+alert:\s*/m).slice(1);
    return blocks.map((b) => ({ name: b.split('\n')[0].trim(), body: b }));
}

const all = files.flatMap((f) => alertsIn(f).map((a) => ({ file: f, ...a })));

describe('the alert rules', () => {
    it('finds rules to check', () => {
        expect(files.length).toBeGreaterThan(0);
        expect(all.length).toBeGreaterThan(0);
    });

    it('gives every alert an expression', () => {
        for (const a of all) expect(a.body, `${a.file}: ${a.name} has no expr`).toMatch(/\bexpr:/);
    });

    it('makes every alert wait, so a single bad scrape is not a page', () => {
        for (const a of all) expect(a.body, `${a.file}: ${a.name} has no "for"`).toMatch(/\bfor:\s*\d+[smh]/);
    });

    it('labels every alert with the severity the routing reads', () => {
        // alertmanager.yml routes on severity. Without it an alert matches the catch-all at
        // best, and at worst is raised and delivered to nobody.
        for (const a of all) expect(a.body, `${a.file}: ${a.name} has no severity`).toMatch(/severity:\s*(critical|warning)\b/);
    });

    it('labels every alert with the service the incident recorder files on', () => {
        for (const a of all) expect(a.body, `${a.file}: ${a.name} has no service label`).toMatch(/service:\s*[a-z]+/);
    });

    it('gives every alert a summary a woken person can act on', () => {
        for (const a of all) expect(a.body, `${a.file}: ${a.name} has no summary`).toMatch(/summary:\s*\S/);
    });

    it('only references metrics something actually exports', () => {
        // The failure this catches: inventing or renaming a metric. An expression against a
        // series nobody writes evaluates to nothing for ever and fires nothing, silently.
        const exported = readFileSync(join(process.cwd(), 'src/lib/observability/exporter.ts'), 'utf8');
        const known = new Set([...exported.matchAll(/cheapestgo_[a-z_]+/g)].map((m) => m[0]));
        // Host, container and database series come from the observer, not the API exporter.
        for (const extra of ['cheapestgo_host_cpu_seconds_total', 'cheapestgo_host_memory_bytes',
            'cheapestgo_host_disk_bytes', 'cheapestgo_host_network_bytes_total', 'cheapestgo_database_available',
            'cheapestgo_database_connections', 'cheapestgo_container_cpu_percent',
            'cheapestgo_container_memory_percent', 'cheapestgo_container_running']) known.add(extra);

        for (const a of all) {
            for (const metric of new Set([...a.body.matchAll(/cheapestgo_[a-z_]+/g)].map((m) => m[0]))) {
                // Prometheus appends `_total` to an OTel monotonic sum; compare without it.
                const ok = known.has(metric) || known.has(metric.replace(/_total$/, ''));
                expect(ok, `${a.file}: ${a.name} uses unknown metric ${metric}`).toBe(true);
            }
        }
    });
});
