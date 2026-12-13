import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type RequestHandler } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

/**
 * Where the link in a password-reset email points.
 *
 * It was a literal `https://cheapestgo.com` in production, which is v1. A reset asked for on
 * v2 therefore opened v1's reset page, whose back button and every other link stayed in v1.
 * The link has to return to the site that asked — and only ever to one of our own, since the
 * address it is built from arrives in a request header.
 */
vi.mock('@/services/auth.service', () => ({ AuthService: class {} }));
vi.mock('@/middleware/rate-limit.middleware', () => ({
    authRateLimit: ((_req, _res, next) => next()) as RequestHandler,
}));
vi.mock('@/lib/prisma', () => ({
    prisma: {
        users: { findUnique: vi.fn().mockResolvedValue({ id: 'user-1', email: 'billy@example.com' }) },
        password_reset_tokens: { upsert: vi.fn().mockResolvedValue({}) },
    },
}));
vi.mock('@/lib/redis', () => ({ redis: {} }));
vi.mock('@/config', () => ({
    config: {
        API_URL: 'https://v2.cheapestgo.com',
        // Production, where the literal used to apply.
        NODE_ENV: 'production',
        SITE_URL: 'https://v2.cheapestgo.com',
        JWT_SECRET: 'test-secret',
        EMAIL_TRANSPORT: 'smtp',
        SMTP_HOST: 'smtp.example.test',
        SMTP_PORT: 587,
        SMTP_MAX_CONNECTIONS: 5,
    },
}));

// Mail leaves over SMTP since #266. Nodemailer is mocked at the module, so the reset email is
// captured without a socket — and crucially without stubbing the global `fetch`, which this
// test's own HTTP requests to its express server need.
const smtp = vi.hoisted(() => ({ sendMail: vi.fn(), close: vi.fn(), createTransport: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: smtp.createTransport } }));

import authRouter from '@/routes/auth.route';
import { resetMailTransportForTests } from '@/lib/email/mailer';

let server: Server;
let baseUrl = '';
/** The HTML of each email handed to the transport. */
const sent: string[] = [];

beforeAll(async () => {
    process.env.OAUTH_RETURN_ORIGINS = 'https://staff.cheapestgo.com';
    smtp.sendMail.mockImplementation(async (message: { html: string }) => {
        sent.push(message.html);
        return { messageId: '<reset@example.test>', rejected: [] };
    });
    smtp.createTransport.mockReturnValue({ sendMail: smtp.sendMail, close: smtp.close });
    resetMailTransportForTests();

    const app = express();
    app.use(express.json());
    app.use('/auth', authRouter);
    await new Promise<void>((resolve) => {
        server = app.listen(0, resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
});

afterAll(async () => {
    delete process.env.OAUTH_RETURN_ORIGINS;
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => { sent.length = 0; });

const requestReset = async (origin?: string) => {
    // Plain global fetch: nothing stubs it any more, because the transport is mocked at
    // nodemailer rather than at the HTTP layer.
    const response = await fetch(`${baseUrl}/request-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify({ email: 'billy@example.com' }),
    });
    expect(response.status).toBe(200);
    return sent[0];
};

describe('the link in a password-reset email', () => {
    it('returns to v2 when the reset was asked for on v2, not to v1', async () => {
        const html = await requestReset('https://v2.cheapestgo.com');
        expect(html).toContain('href="https://v2.cheapestgo.com/auth/reset-password?token=');
        expect(html).not.toContain('https://cheapestgo.com');
    });

    it('returns to another of our own sites when that is where it was asked for', async () => {
        const html = await requestReset('https://staff.cheapestgo.com');
        expect(html).toContain('href="https://staff.cheapestgo.com/auth/reset-password?token=');
    });

    it('never names a site that is not ours, whatever the request claims', async () => {
        const html = await requestReset('https://evil.example');
        expect(html).toContain('href="https://v2.cheapestgo.com/auth/reset-password?token=');
        expect(html).not.toContain('evil.example');
    });

    it('falls back to the configured site when the request names none', async () => {
        const html = await requestReset();
        expect(html).toContain('href="https://v2.cheapestgo.com/auth/reset-password?token=');
    });
});
