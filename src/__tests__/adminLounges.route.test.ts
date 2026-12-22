import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

/** The back office's lounge log: staff who may see suppliers read it; nobody else does. */

vi.mock('@/config', () => ({
    config: {
        JWT_SECRET: 'test-secret', JWT_EXPIRES_IN: '1d',
        JWT_REFRESH_SECRET: 'test-refresh', JWT_REFRESH_EXPIRES_IN: '7d',
    },
}));
vi.mock('@/lib/redis', () => ({ redis: { get: vi.fn(async () => null) } }));

const role = vi.hoisted(() => vi.fn());
const grants = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({
    prisma: {
        staff_sessions: { findFirst: async () => ({ id: 'session' }) },
        users: { findUnique: role },
        role_permissions: { findMany: grants },
        admin_audit_log: { create: vi.fn(async () => ({})) },
    },
}));
const log = vi.hoisted(() => ({ recent: vi.fn() }));
vi.mock('@/lib/lounges/fetchLog', () => ({ KEEP_MS: 15 * 60_000, recentFetches: log.recent }));
const state = vi.hoisted(() => vi.fn());
vi.mock('@/lib/lounges/provider', () => ({ loungeProviderState: state }));

import router from '@/routes/admin-lounges.route';
import { errorMiddleware } from '@/middleware/error.middleware';

const FETCH = {
    id: 'f1', at: '2026-12-22T06:00:00.000Z', airport: 'MNL', city: 'Manila', partner: 'loungepair', mode: 'live',
    outcome: 'answered', ms: 180, error: null, lounges: [], dropped: [],
};

let server: Server;
let url = '';

beforeAll(async () => {
    const app = express();
    app.use('/admin/lounges', router);
    app.use(errorMiddleware);
    await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
    role.mockReset().mockResolvedValue({ role: 'finance_manager' });
    grants.mockReset().mockResolvedValue([{ permission: 'suppliers.view' }]);
    log.recent.mockReset().mockResolvedValue([FETCH]);
    state.mockReset().mockReturnValue({ setting: 'loungepair', configured: true, pausedUntil: null });
});

const TOKEN = jwt.sign({ sub: 'staff-1', email: 'staff@x.com', role: 'finance_manager', sid: 'session' }, 'test-secret');
const get = (headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) => fetch(`${url}/admin/lounges/log`, { headers });

describe('GET /admin/lounges/log', () => {
    it('answers the provider, whether the log could be read, how long it keeps, and the fetches, never cached', async () => {
        const res = await get();
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(await res.json()).toEqual({
            provider: { setting: 'loungepair', configured: true, pausedUntil: null },
            available: true,
            keptMinutes: 15,
            fetches: [FETCH],
        });
    });

    it('says the log is not available when Redis cannot be read', async () => {
        log.recent.mockResolvedValue(null);
        expect(await (await get()).json()).toMatchObject({ available: false, fetches: [] });
    });

    it('refuses anyone not signed in', async () => {
        expect((await get({})).status).toBe(401);
        expect(log.recent).not.toHaveBeenCalled();
    });

    it('refuses staff without suppliers.view', async () => {
        grants.mockResolvedValue([{ permission: 'bookings.view' }]);
        expect((await get()).status).toBe(403);
        expect(log.recent).not.toHaveBeenCalled();
    });
});
