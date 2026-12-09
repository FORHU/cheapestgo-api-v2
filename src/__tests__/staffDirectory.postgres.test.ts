import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { PrismaClient, type Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import router from '@/routes/admin.route';
import { errorMiddleware } from '@/middleware/error.middleware';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { AuthRepository } from '@/repositories/auth.repository';

const state = vi.hoisted(() => ({ tx: null as Prisma.TransactionClient | null }));
vi.mock('@/lib/prisma', () => ({ get prisma() { return state.tx; } }));
vi.mock('@/lib/redis', () => ({ redis: { get: vi.fn(async () => null) } }));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('staff directory email lookup in PostgreSQL', () => {
    const db = new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL });
    let server: Server;
    let url: string;
    beforeAll(async () => {
        const app = express();
        app.use('/admin', router);
        app.use(errorMiddleware);
        await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/users`;
    });
    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await db.$disconnect();
    });

    it('finds the literal address beyond the 500 newest accounts and enforces users.view', async () => {
        const rollback = new Error('discard directory fixtures');
        try {
            await db.$transaction(async tx => {
                state.tx = tx;
                const domain = `${randomUUID()}.test`;
                const email = `billy@${domain}`;
                const longer = `busilan${email}`;
                const admin = await tx.users.create({ data: { email: `admin@${domain}`, role: 'admin' } });
                const session = await tx.staff_sessions.create({ data: { user_id: admin.id, expires_at: new Date(Date.now() + 60_000) } });
                const token = sessionTokens(admin, session.id).accessToken;
                const get = (query = '', bearer = token) => fetch(url + query, { headers: { Authorization: `Bearer ${bearer}` } });
                const lookup = (address: string) => get(`?${new URLSearchParams({ email: address })}`);
                const recent = await tx.users.create({ data: { email: longer } });
                const accounts = new AuthRepository();
                const missing = await lookup(email);
                expect(missing.status).toBe(200);
                expect(await missing.json()).toEqual({ users: [], total: 0 });
                expect(await accounts.findByEmail(email)).toBeNull();
                expect(await (await lookup(longer)).json()).toMatchObject({ users: [{ id: recent.id }], total: 1 });

                const older = await tx.users.create({ data: { email: email.toUpperCase(), created_at: new Date('2000-01-01') } });
                await tx.users.createMany({ data: Array.from({ length: 500 }, (_, i) => ({ email: `member${i}@${domain}` })) });
                const list = await (await get()).json() as { total: number; users: { id: string }[] };
                expect(list.total).toBe(500);
                expect(list.users).not.toContainEqual(expect.objectContaining({ id: older.id }));
                expect(await (await lookup(` ${email} `)).json()).toMatchObject({ users: [{ id: older.id, email: older.email }], total: 1 });
                for (const literal of [`bill_@${domain}`, `bill%@${domain}`, `billy+work@${domain}`]) {
                    expect(await (await lookup(literal)).json()).toEqual({ users: [], total: 0 });
                    expect(await accounts.findByEmail(literal)).toBeNull();
                }
                const tagged = await tx.users.create({ data: { email: `BILL_Y+1%2@${domain}` } });
                expect(await (await lookup(tagged.email)).json()).toMatchObject({ users: [{ id: tagged.id }], total: 1 });
                expect(await accounts.findByEmail(tagged.email)).toMatchObject({ id: tagged.id });
                const canonical = await tx.users.create({ data: { email } });
                expect(await (await lookup(email)).json()).toMatchObject({ users: [{ id: canonical.id }], total: 1 });
                expect((await get('?email=')).status).toBe(422);
                expect((await get(`?email=${email}`, sessionTokens(recent).accessToken)).status).toBe(403);
                throw rollback;
            }, { timeout: 15_000 });
        } catch (err) {
            if (err !== rollback) throw err;
        }
    });
});
