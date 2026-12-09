import { describe, it, expect, vi, beforeEach } from 'vitest';

const store = vi.hoisted(() => ({ get: vi.fn(), setex: vi.fn() }));
vi.mock('@/lib/redis', () => ({ redis: store }));

import { cacheGetJson, cacheSetJson, sha256 } from '@/lib/recommendations/cache';

beforeEach(() => vi.clearAllMocks());

describe('cacheGetJson', () => {
    it('reads a stored JSON value', async () => {
        store.get.mockResolvedValue('{"a":1}');
        expect(await cacheGetJson('k')).toEqual({ a: 1 });
    });

    it('reads a missing key as null', async () => {
        store.get.mockResolvedValue(null);
        expect(await cacheGetJson('k')).toBeNull();
    });

    it('reads a value that is not JSON as null', async () => {
        store.get.mockResolvedValue('{half');
        expect(await cacheGetJson('k')).toBeNull();
    });

    it('reads as null when Redis is down', async () => {
        store.get.mockRejectedValue(new Error('Connection is closed'));
        expect(await cacheGetJson('k')).toBeNull();
    });
});

describe('cacheSetJson', () => {
    it('writes JSON with a TTL', async () => {
        store.setex.mockResolvedValue('OK');
        await cacheSetJson('k', { a: 1 }, 60);
        expect(store.setex).toHaveBeenCalledWith('k', 60, '{"a":1}');
    });

    it('does not throw when Redis is down', async () => {
        store.setex.mockRejectedValue(new Error('Connection is closed'));
        await expect(cacheSetJson('k', 1, 60)).resolves.toBeUndefined();
    });
});

describe('sha256', () => {
    it('is the hex digest', () => {
        expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
});
