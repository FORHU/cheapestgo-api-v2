/**
 * The account holder deleting their own account: who may, what they must prove, and what the
 * endpoint ends. The data it removes and keeps is checked against PostgreSQL in
 * `accountDeletion.postgres.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const mocks = vi.hoisted(() => ({
    account: null as { role: string; password_hash: string | null } | null,
    deleted: [] as string[],
    revoked: [] as string[],
    closed:  [] as Array<string | undefined>,
    closedUsers: [] as string[],
    audit:   [] as string[],
}));

vi.mock('bcryptjs', () => ({ default: { compare: async (plain: string, hash: string) => hash === `hash:${plain}` } }));
vi.mock('@/config', () => ({ config: { NODE_ENV: 'test', JWT_SECRET: 'test-secret' } }));
vi.mock('@/middleware/rate-limit.middleware', () => ({
    authRateLimit: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@/middleware/auth.middleware', () => ({
    requireAuth: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
        req.user = { sub: req.headers['x-user'] ?? 'u1', email: 'a@example.test', role: 'user', sso: req.headers['x-sso'] };
        next();
    },
}));
vi.mock('@/repositories/users.repository', () => {
    const repo = {
        findForDeletion: async () => mocks.account,
        deleteAccountData: async (id: string) => { mocks.deleted.push(id); },
    };
    return { usersRepository: repo, UsersRepository: class {} };
});
vi.mock('@/lib/auth/sessionRevocation', () => ({ revokeSessions: async (id: string) => { mocks.revoked.push(id); } }));
vi.mock('@/lib/auth/oauthClients', () => ({ recordOAuthEvent: async (e: { event: string }) => { mocks.audit.push(e.event); } }));
vi.mock('@/services/shopro.service', () => ({
    closeSession: async (id: string | undefined) => { mocks.closed.push(id); },
    closeUserSessions: async (id: string) => { mocks.closedUsers.push(id); },
}));

import usersRouter from '@/routes/users.route';
import { errorMiddleware } from '@/middleware/error.middleware';

let server: Server;
let base = '';

beforeAll(async () => {
    const app = express();
    app.use(cookieParser());
    app.use(express.json());
    app.use('/users', usersRouter);
    app.use(errorMiddleware);
    await new Promise<void>(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
    mocks.account = { role: 'user', password_hash: 'hash:Password1' };
    for (const list of [mocks.deleted, mocks.revoked, mocks.closed, mocks.closedUsers, mocks.audit]) list.length = 0;
});

const remove = (body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/users/me`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
});
const code = async (res: Response) => ((await res.json()) as { error?: { code?: string }; code?: string });

describe('DELETE /users/me', () => {
    it('refuses without the confirmation, and deletes nothing', async () => {
        const res = await remove({ password: 'Password1' });
        expect(res.status).toBe(400);
        expect(JSON.stringify(await code(res))).toContain('CONFIRMATION_REQUIRED');
        expect(mocks.deleted).toEqual([]);
    });

    it('asks an account with a password for it, and refuses a wrong one', async () => {
        const missing = await remove({ confirm: true });
        expect(missing.status).toBe(400);
        expect(JSON.stringify(await code(missing))).toContain('PASSWORD_REQUIRED');

        const wrong = await remove({ confirm: true, password: 'nope' });
        expect(wrong.status).toBe(400);
        expect(JSON.stringify(await code(wrong))).toContain('INVALID_CREDENTIALS');
        expect(mocks.deleted).toEqual([]);
    });

    it('refuses a staff account', async () => {
        mocks.account = { role: 'admin', password_hash: 'hash:Password1' };
        const res = await remove({ confirm: true, password: 'Password1' });
        expect(res.status).toBe(403);
        expect(mocks.deleted).toEqual([]);
    });

    it('deletes, ends every session including SHOPRO\'s, clears the cookie and records it', async () => {
        const res = await remove({ confirm: true, password: 'Password1' }, { 'x-sso': 'sid-1' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, deleted: true });
        expect(mocks.deleted).toEqual(['u1']);
        expect(mocks.revoked).toEqual(['u1']);
        expect(mocks.closed).toEqual(['sid-1']);
        expect(mocks.closedUsers).toEqual(['u1']);
        expect(mocks.audit).toEqual(['account_deleted']);
        expect(res.headers.get('set-cookie')).toMatch(/access_token=;/);
    });

    it('needs only the confirmation for an account with no password (Google or SHOPRO)', async () => {
        mocks.account = { role: 'user', password_hash: null };
        const res = await remove({ confirm: true });
        expect(res.status).toBe(200);
        expect(mocks.deleted).toEqual(['u1']);
    });
});
