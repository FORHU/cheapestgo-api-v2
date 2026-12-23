/**
 * The two Alertmanager configs must agree about email (#214).
 *
 * `monitoring/discord.yml` mounts `alertmanager-discord.yml` over `alertmanager.yml` wholesale.
 * Alertmanager has no include mechanism, so the operations email half exists twice. The failure
 * that makes this worth a test is silent: change a recipient or a smarthost in one file, deploy
 * with Discord, and the alerts simply stop arriving with nothing to notice it.
 *
 * amtool validates the syntax in CI. This checks the thing amtool cannot: that the two files
 * still describe the same email path.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(process.cwd(), 'monitoring', 'config', f), 'utf8').replace(/\r\n/g, '\n');
const base = read('alertmanager.yml');
const discord = read('alertmanager-discord.yml');

/** A top-level block, by key, with its comments stripped so prose differences do not fail. */
function block(text: string, key: string): string {
    const start = text.indexOf(`\n${key}:`);
    if (start < 0) return '';
    const rest = text.slice(start + 1);
    const next = rest.search(/\n[a-z_]+:/);
    return (next < 0 ? rest : rest.slice(0, next))
        .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n').trimEnd();
}

describe('the operations email path', () => {
    it('exists in both configs', () => {
        for (const [name, text] of [['base', base], ['discord', discord]] as const) {
            expect(text, `${name}: no SMTP settings`).toMatch(/smtp_smarthost:/);
            expect(text, `${name}: no ops-email receiver`).toMatch(/name: ops-email\b/);
            expect(text, `${name}: no critical receiver`).toMatch(/name: ops-email-critical\b/);
        }
    });

    it('uses identical SMTP settings in both', () => {
        expect(block(discord, 'global')).toBe(block(base, 'global'));
    });

    it('uses identical receivers in both, so a recipient cannot drift', () => {
        // The Discord file has one extra receiver; everything else must match line for line.
        const strip = (t: string) => block(t, 'receivers')
            .replace(/\n {2}- name: discord[\s\S]*$/, '').trimEnd();
        expect(strip(discord)).toBe(strip(base));
    });

    it('inhibits the same noise in both', () => {
        expect(block(discord, 'inhibit_rules')).toBe(block(base, 'inhibit_rules'));
    });

    it('never puts a password in a config file', () => {
        for (const [name, text] of [['base', base], ['discord', discord]] as const) {
            expect(text, `${name}: inline smtp password`).not.toMatch(/smtp_auth_password:\s*\S/);
            expect(text, `${name}: password should come from a secret file`).toMatch(/smtp_auth_password_file:/);
        }
    });

    it('lets a Discord-matched alert continue to email', () => {
        // Without `continue: true` the Discord route swallows the alert and operations never
        // hears about the thing Discord was told about.
        const route = discord.slice(discord.indexOf('receiver: discord'));
        expect(route.slice(0, route.indexOf('- receiver: ops-email-critical'))).toMatch(/continue:\s*true/);
    });
});
