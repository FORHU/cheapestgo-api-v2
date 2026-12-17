import { describe, it, expect } from 'vitest';
import winston from 'winston';
import { logger } from '@/lib/logger';

/**
 * An Error handed to the logger as metadata must survive being written as JSON.
 *
 * It did not. `logger.error('[unhandled]', { err })` in the error middleware wrote
 * `{"err":{},"level":"error","message":"[unhandled]"}` on production, because an Error's
 * `message`, `stack` and `name` are non-enumerable and `format.json()` only writes own
 * enumerable properties. `format.errors` does not help: it unpacks an Error given as the
 * entry itself, not one nested in a metadata field.
 *
 * Three cron jobs answered 500 for weeks behind that empty object, each logging a line
 * indistinguishable from the others. These tests are here so the line keeps saying what
 * failed.
 */

/**
 * Run one entry through the real logger's format chain, then through JSON.
 *
 * The JSON round-trip is the point, not a convenience. Reading `.message` straight off the
 * formatted entry passes even against the broken code, because an Error's `message` is a
 * real property — just a non-enumerable one. Only serialising reproduces what the console
 * transport writes on production, which is where the field vanished.
 */
function written(meta: Record<string, unknown>): Record<string, any> {
    const info = logger.format.transform({
        level: 'error', message: '[unhandled]', ...meta,
    } as winston.Logform.TransformableInfo);
    if (!info) throw new Error('the format chain dropped the entry');
    return JSON.parse(JSON.stringify(info));
}

describe('an Error logged as metadata', () => {
    it('keeps its message, name and stack', () => {
        const err = new Error('Duffel balance fetch failed: 404');
        const out = written({ err }).err;

        expect(out.message).toBe('Duffel balance fetch failed: 404');
        expect(out.name).toBe('Error');
        expect(String(out.stack)).toContain('Duffel balance fetch failed: 404');
    });

    it('survives JSON, which is the format production actually writes', () => {
        const err = new Error('ETG dump endpoint 403');
        const json = written({ err });

        // The regression itself: this used to be `{}`.
        expect(json.err).not.toEqual({});
        expect(json.err.message).toBe('ETG dump endpoint 403');
    });

    it('carries a code when the error has one, as database and supplier errors do', () => {
        const err = Object.assign(new Error('deadlock detected'), { code: '40P01' });
        expect(written({ err }).err.code).toBe('40P01');
    });

    it('records a cause rather than dropping it', () => {
        // Two-arg `Error(msg, { cause })` is ES2022; this tsconfig's lib predates it, so the
        // cause is attached the way the runtime would have set it.
        const err = Object.assign(new Error('wrapped'), { cause: new Error('underlying socket closed') });
        const out = written({ err }).err;
        expect(String(out.cause)).toContain('underlying socket closed');
    });

    it('expands every Error field, since some call sites pass more than one', () => {
        const out = written({ err: new Error('first'), previous: new Error('second') });
        expect(out.err.message).toBe('first');
        expect(out.previous.message).toBe('second');
    });

    it('leaves values that are not Errors exactly as they were', () => {
        const out = written({ err: 'already a string', attempt: 3, context: { route: '/x' } });
        expect(out.err).toBe('already a string');
        expect(out.attempt).toBe(3);
        expect(out.context).toEqual({ route: '/x' });
    });
});
