import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import { URI, TOTP } from 'otpauth';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';

const mail = vi.hoisted(() => new Map<string, string>());
const audit = vi.hoisted(() => vi.fn());
const googleIdentity = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/googleIdToken', () => ({ verifyGoogleIdToken: googleIdentity }));
vi.mock('@/lib/admin/audit', () => ({ logAdminAction: audit }));
vi.mock('@/lib/email/mailer', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/email/mailer')>(),
    mailConfigured: () => true, mailTransport: () => 'smtp',
    sendMail: async (m: { to: string; html: string }) => { mail.set(m.to, m.html); return { ok: true }; },
}));
vi.mock('@/lib/redis', () => ({ redis: { get: async () => null, set: async () => 'OK' } }));
vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});
vi.mock('@/config', async importOriginal => {
    const { config } = await importOriginal<typeof import('@/config')>();
    return { config: { ...config, NODE_ENV: 'test', DATABASE_URL: process.env.STAFF_AUTH_TEST_DATABASE_URL,
        GOOGLE_CLIENT_ID: 'mock-client', GOOGLE_CLIENT_SECRET: 'mock-secret', STAFF_MFA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') } };
});

import { prisma } from '@/lib/prisma';
import { config } from '@/config';
import authRouter from '@/routes/auth.route';
import adminRouter from '@/routes/admin.route';
import monitoringRouter from '@/routes/admin-monitoring.route';
import supportRouter from '@/routes/admin-support.route';
import { errorMiddleware } from '@/middleware/error.middleware';
import { authenticate } from '@/middleware/auth.middleware';
import { openEventStream } from '@/lib/support/stream';

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('staff authentication against PostgreSQL', { timeout: 30_000 }, () => {
    let server: Server;
    let origin: string;
    const ids: string[] = [];
    const password = 'Good-staff-password1';
    beforeAll(async () => {
        const app = express();
        app.use(express.json(), cookieParser());
        app.use('/auth', authRouter);
        app.use('/admin/monitoring', monitoringRouter);
        app.use('/admin/support', supportRouter);
        app.use('/admin', adminRouter);
        app.get('/live', authenticate, (_req, res) => { void openEventStream(res, { conversationId: null }); });
        app.use(errorMiddleware);
        await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await prisma.users.deleteMany({ where: { id: { in: ids } } });
        await prisma.$disconnect();
    });

    async function account(role: 'admin' | 'support_agent' | 'support_manager' | 'monitoring_reader') {
        const user = await prisma.users.create({ data: { email: `${randomUUID()}@example.test`, role,
            password_hash: await bcrypt.hash(password, 4) } });
        ids.push(user.id);
        return user;
    }
    const request = (method: string, path: string, cookie = '', data?: unknown) => fetch(origin + path, {
        method, headers: { cookie, 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data),
    });
    const cookies = (r: Response) => r.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => !c.endsWith('=')).join('; ');
    const login = (email: string) => request('POST', '/auth/login', '', { email, password });
    const verify = (cookie: string, code: string) => request('POST', '/auth/mfa/verify', cookie, { code });

    async function enroll(email: string) {
        const first = await login(email);
        expect(first.status).toBe(202);
        expect(await first.json()).toEqual({ mfaRequired: true, step: 'enroll' });
        const challenge = cookies(first);
        expect(challenge).not.toMatch(/access_token|refresh_token/);
        expect((await request('GET', '/auth/me', challenge)).status).toBe(401);
        const code = mail.get(email)!.match(/<b>(\d{8})<\/b>/)![1];
        const pairing = await request('POST', '/auth/mfa/enroll', challenge, { code });
        expect(pairing.status).toBe(200);
        const { uri } = await pairing.json() as { uri: string };
        const totp = URI.parse(uri) as TOTP;
        const complete = await verify(challenge, totp.generate());
        expect(complete.status).toBe(200);
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'login', adminEmail: email }));
        return { cookie: cookies(complete), totp, challenge };
    }

    it('checks independently granted monitoring rights on the next request after revocation', async () => {
        const reader = await account('monitoring_reader');
        const { cookie } = await enroll(reader.email);
        const get = (path:string) => request('GET', '/admin/monitoring/'+path, cookie).then(r=>r.status);
        expect(await get('errors')).toBe(200);
        for (const path of ['incidents','rules']) expect(await get(path)).toBe(403);
        expect((await request('GET','/admin/users',cookie)).status).toBe(403);
        const permission = {role:'monitoring_reader', permission:'monitoring.diagnostics.view'};
        await prisma.role_permissions.deleteMany({where:permission});
        try {
            for (const path of ['errors','apis','logs','jobs','integrations','infrastructure','traces/'+'a'.repeat(32)]) expect(await get(path)).toBe(403);
            expect(await get('overview?range=all')).toBe(400);
        } finally { await prisma.role_permissions.create({data:permission}); }
    });

    it('enforces manager-only assignment and holder-only return across real staff sessions', async () => {
        const manager = await account('support_manager');
        const agent = await account('support_agent');
        const admin = await account('admin');
        const { cookie: managerCookie } = await enroll(manager.email);
        const { cookie: agentCookie } = await enroll(agent.email);
        const { cookie: adminCookie } = await enroll(admin.email);
        const chat = await prisma.support_conversations.create({ data: {} });
        const base = `/admin/support/conversations/${chat.id}`;
        const give = (cookie: string, toAdminId: string) => request('POST', `${base}/assign`, cookie, { toAdminId });
        try {
            const roster = await request('GET', '/admin/support/agents', managerCookie);
            expect(roster.status).toBe(200);
            const { data } = await roster.json() as { data: { agents: { id: string; name: string }[] } };
            expect(data.agents).toContainEqual(expect.objectContaining({ id: agent.id, name: agent.email }));
            expect(data.agents).not.toContainEqual(expect.objectContaining({ id: manager.id }));
            for (const cookie of [adminCookie, agentCookie]) {
                expect((await request('GET', '/admin/support/agents', cookie)).status).toBe(403);
                expect((await give(cookie, agent.id)).status).toBe(403);
            }
            expect((await give(managerCookie, manager.id)).status).toBe(400);
            const suspended = await account('support_agent');
            await prisma.users.update({ where: { id: suspended.id }, data: { banned_at: new Date() } });
            expect((await give(managerCookie, suspended.id)).status).toBe(400);
            expect((await give(managerCookie, agent.id)).status).toBe(200);
            const mine = await request('GET', '/admin/support/conversations?filter=mine', agentCookie);
            expect(await mine.json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({ id: chat.id, assignedAdminName: agent.email })]) });
            expect(await (await request('GET', base, adminCookie)).json()).toMatchObject({ data: { conversation: { assignedAdminName: agent.email } } });
            expect((await give(managerCookie, admin.id)).status).toBe(200);
            expect((await request('POST', `${base}/return`, agentCookie)).status).toBe(403);
            expect((await request('POST', `${base}/return`, adminCookie)).status).toBe(200);
            expect(await (await request('GET', base, agentCookie)).json()).toMatchObject({ data: { conversation: { assignedAdminId: null } } });
            expect((await request('POST', '/auth/logout', managerCookie)).status).toBe(200);
            expect((await request('GET', '/admin/support/agents', managerCookie)).status).toBe(401);
        } finally {
            await prisma.support_conversations.delete({ where: { id: chat.id } });
        }
    });

    it('enrolls an admin and agent and lets the admin list and end one live staff session', async () => {
        const admin = await account('admin');
        const agent = await account('support_agent');
        const manager = await enroll(admin.email);
        const first = await enroll(agent.email);
        expect((await verify(first.challenge, first.totp.generate())).status).toBe(401);
        const nextChallenge = cookies(await login(agent.email));
        const nextCode = first.totp.generate({ timestamp: Date.now() + 30_000 });
        const responses = await Promise.all([verify(nextChallenge, nextCode), verify(nextChallenge, nextCode)]);
        expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
        const second = cookies(responses.find(r => r.ok)!);
        const listPath = `/admin/staff/${agent.id}/sessions`;
        expect((await request('GET', listPath, first.cookie)).status).toBe(403);
        const list = await request('GET', listPath, manager.cookie);
        expect(list.status).toBe(200);
        const { sessions } = await list.json() as { sessions: { id: string }[] };
        expect(sessions).toHaveLength(2);
        const sid = (jwt.decode(first.cookie.match(/access_token=([^;]+)/)![1]) as jwt.JwtPayload).sid;
        expect((await request('DELETE', `/admin/staff/${admin.id}/sessions/${sid}`, manager.cookie)).status).toBe(404);
        const stream = await fetch(origin + '/live', { headers: { cookie: first.cookie }, signal: AbortSignal.timeout(10_000) });
        const reader = stream.body!.getReader();
        try {
            expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: open');
            expect((await request('DELETE', `${listPath}/${sid}`, manager.cookie)).status).toBe(204);
            expect((await reader.read()).done).toBe(true);
        } finally { await reader.cancel(); }
        expect((await request('GET', '/auth/me', first.cookie)).status).toBe(401);
        expect((await request('POST', '/auth/refresh', first.cookie)).status).toBe(401);
        expect((await request('GET', '/auth/me', second)).status).toBe(200);
        expect((await request('POST', '/auth/refresh', second)).status).toBe(200);
        await prisma.staff_sessions.updateMany({ where: { user_id: agent.id }, data: { expires_at: new Date(0) } });
        expect((await request('GET', '/auth/me', second)).status).toBe(401);
        expect((await request('POST', '/auth/refresh', second)).status).toBe(401);
    });

    it('challenges both Google sign-in paths before issuing staff cookies', async () => {
        const admin = await account('admin');
        googleIdentity.mockResolvedValue({ email: admin.email, givenName: null, familyName: null, picture: null });
        const native = await request('POST', '/auth/google/native', '', { idToken: 'verified-by-provider' });
        expect(native.status).toBe(202);
        expect(cookies(native)).toMatch(/^staff_mfa=/);

        const http = globalThis.fetch;
        vi.stubGlobal('fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
            if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'provider-token' });
            if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ email: admin.email, verified_email: true });
            return http(url, init);
        });
        try {
            const browser = await http(origin + '/auth/google/callback?code=accepted&state=match', {
                redirect: 'manual', headers: { cookie: 'oauth_state=match' },
            });
            expect(browser.status).toBe(302);
            expect(browser.headers.get('location')).toMatch(/\/login\?mfa=enroll$/);
            expect(cookies(browser)).toMatch(/^staff_mfa=/);
            expect(await prisma.staff_sessions.count({ where: { user_id: admin.id } })).toBe(0);
        } finally { vi.unstubAllGlobals(); }
    });

    it('refuses reused TOTP codes, expired challenges, and logged-out sessions', async () => {
        const agent = await account('support_agent');
        const first = await enroll(agent.email);
        const factor = await prisma.staff_mfa.findUniqueOrThrow({ where: { user_id: agent.id } });
        expect(factor.secret).not.toBe(first.totp.secret.base32);
        const challenge = cookies(await login(agent.email));
        const reused = first.totp.generate({ timestamp: Number(factor.last_step) * 30_000 });
        expect((await verify(challenge, reused)).status).toBe(401);
        await prisma.staff_mfa.update({ where: { user_id: agent.id }, data: { challenge_expires_at: new Date(0) } });
        expect((await verify(challenge, first.totp.generate({ timestamp: Date.now() + 30_000 }))).status).toBe(401);
        expect((await request('POST', '/auth/logout', first.cookie)).status).toBe(200);
        expect((await request('POST', '/auth/refresh', first.cookie)).status).toBe(401);
    });

    it('requires mailbox proof for pairing and records and throttles repeated failures', async () => {
        const agent = await account('support_agent');
        const challenge = cookies(await login(agent.email));
        const actual = mail.get(agent.email)!.match(/<b>(\d{8})<\/b>/)![1];
        const wrong = actual === '00000000' ? '00000001' : '00000000';
        for (let i = 0; i < 9; i++) {
            expect((await request('POST', '/auth/mfa/enroll', challenge, { code: wrong })).status).toBe(401);
        }
        expect((await login(agent.email)).status).toBe(429);
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ adminId: agent.id, reason: 'staff sign-in throttled' }));
        expect(await prisma.staff_sessions.count({ where: { user_id: agent.id } })).toBe(0);
    });

    it('records failed password attempts and throttles an account before it can start MFA', async () => {
        const admin = await account('admin');
        for (let i = 0; i < 10; i++) {
            const failure = await request('POST', '/auth/login', '', { email: admin.email, password: 'incorrect' });
            expect(failure.status).toBe(401);
        }
        expect((await login(admin.email)).status).toBe(429);
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'login_failed', adminId: admin.id, reason: 'wrong password' }));
        expect(mail.has(admin.email)).toBe(false);
    });

    it('atomically consumes reset links, invalidates active and pending sessions, and preserves the factor', async () => {
        const agent = await account('support_agent');
        const session = await enroll(agent.email);
        const pending = cookies(await login(agent.email));
        await request('POST', '/auth/request-reset', '', { email: agent.email });
        const token = mail.get(agent.email)!.match(/token=([^"]+)/)![1];
        const stored = await prisma.password_reset_tokens.findUniqueOrThrow({ where: { user_id: agent.id } });
        expect(stored.token).toBe('');
        expect(stored.token_hash).not.toBe(token);
        const reset = () => request('PUT', '/auth/reset-password', '', { token, password: 'Changed-password2' });
        expect((await Promise.all([reset(), reset()])).map(r => r.status).sort()).toEqual([200, 400]);
        expect((await request('GET', '/auth/me', session.cookie)).status).toBe(401);
        expect((await verify(pending, session.totp.generate())).status).toBe(401);
        const fresh = await request('POST', '/auth/login', '', { email: agent.email, password: 'Changed-password2' });
        expect(await fresh.json()).toEqual({ mfaRequired: true, step: 'verify' });
        const old = jwt.sign({ sub: agent.id, role: 'support_agent' }, config.JWT_SECRET);
        expect((await request('GET', '/auth/me', `access_token=${old}`)).status).toBe(401);
    });
});
