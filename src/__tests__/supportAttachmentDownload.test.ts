import { beforeAll, beforeEach, afterAll, expect, it, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { get, type Server } from 'node:http';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import customer from '@/routes/support.route';
import desk from '@/routes/admin-support.route';
import { errorMiddleware } from '@/middleware/error.middleware';

const fileId = 'fb5f50be-a5f3-41b5-a9cd-cf914a980d83';
const file = { id: fileId, conversationId: 'chat', messageId: 'message', storageKey: 'support/private-key',
    contentType: 'image/png', fileName: '여행 (1).png', bytesDeleted: false };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
const tickets = new Map<string, string>();
const store = vi.fn(async (key: string, id: string, _ex: string, _ttl: number, _nx: string) => {
    tickets.set(key, id);
    return 'OK';
});
const getObject = vi.fn(async () => ({ body: Readable.from([png]), length: png.length }));
vi.mock('@/lib/support/attachmentStorage', () => ({ getObject: (...args: []) => getObject(...args) }));
vi.mock('@/config', () => ({ config: { JWT_SECRET: 'fixture-secret' } }));
vi.mock('@/lib/redis', () => ({ redis: {
    set: (...args: Parameters<typeof store>) => store(...args),
    get: async () => null,
    getdel: async (key: string) => {
        const id = tickets.get(key);
        tickets.delete(key);
        return id ?? null;
    },
} }));
vi.mock('@/lib/auth/staffSessions', () => ({ sessionIsActive: async () => true }));
vi.mock('@/lib/auth/currentRole', () => ({ currentRole: async (id: string) => id === 'agent' ? 'support_agent' : 'user' }));
vi.mock('@/repositories/support.repository', () => ({ SupportRepository: class {
    async findAttachment(id: string) { return id === fileId ? file : null; }
    async findById() { return { id: 'chat', user_id: 'owner' }; }
    async canAnswerSupport(id: string) { return id === 'agent'; }
} }));

let server: Server, origin: string;
const path = '/api/v2/support/attachments/' + fileId;
const token = (id: string) => jwt.sign({ sub: id, role: id === 'agent' ? 'support_agent' : 'user', sid: id === 'agent' ? 'test-staff-session' : undefined }, 'fixture-secret');
const cookie = (id: string) => ({ Cookie: 'access_token=' + token(id) });
beforeAll(async () => {
    const app = express().use(cookieParser()).use('/api/v2/support', customer).use('/api/v2/admin/support', desk).use(errorMiddleware);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
beforeEach(() => {
    file.bytesDeleted = false;
    file.contentType = 'image/png';
    getObject.mockClear();
    tickets.clear();
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

it('serves the image to its owner and support agent on the original URL', async () => {
    for (const [url, user] of [[path, 'owner'], [path.replace('/support', '/admin/support'), 'agent']]) {
        const res = await fetch(origin + url, { headers: cookie(user), redirect: 'error' });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/png');
        expect(res.headers.get('content-disposition')).toMatch(/^inline; filename\*=UTF-8''%/);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.has('location')).toBe(false);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    }
});

it('checks the session, conversation and retention before contacting storage', async () => {
    const signedOut = await fetch(origin + path);
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get('cache-control')).toBe('private, no-store');
    expect((await fetch(origin + path, { headers: cookie('other') })).status).toBe(404);
    file.bytesDeleted = true;
    expect((await fetch(origin + path, { headers: cookie('owner') })).status).toBe(410);
    expect(getObject).not.toHaveBeenCalled();
});

it('sends PDF files as private downloads', async () => {
    file.contentType = 'application/pdf';
    const pdf = Buffer.from('%PDF-1.7\nfixture');
    getObject.mockResolvedValueOnce({ body: Readable.from([pdf]), length: pdf.length });
    const res = await fetch(origin + path, { headers: cookie('owner') });
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(pdf);
});

// Installed Flutter clients read the Location header without following it, then launch the system browser.
function fromMobile(id: string) {
    return new Promise<{ status: number; location: string | undefined }>((resolve, reject) => {
        get(origin + path, { headers: { Authorization: 'Bearer ' + token(id), 'X-Requested-By': 'cheapestgo-client' } }, res => {
            res.resume();
            resolve({ status: res.statusCode!, location: res.headers.location });
        }).on('error', reject);
    });
}

it('hands the mobile browser a single-use local link scoped to the authorized file', async () => {
    expect((await fromMobile('other')).status).toBe(404);
    const { status, location } = await fromMobile('owner');
    expect(status).toBe(302);
    expect(location).toMatch(new RegExp('^' + path + '/open\\?ticket=[A-Za-z0-9_-]{43}$'));
    expect(store).toHaveBeenCalledWith(expect.any(String), 'owner', 'EX', 60, 'NX');
    expect(getObject).not.toHaveBeenCalled();
    const link = origin + location;
    expect((await fetch(link.replace(fileId, '00d19ebe-94a4-459d-a9ba-45085b1395f4'))).status).toBe(404);
    expect((await fetch(link, { method: 'HEAD' })).status).toBe(405);
    const reads = await Promise.all([fetch(link), fetch(link)]);
    expect(reads.map(r => r.status).sort()).toEqual([200, 404]);
    expect(Buffer.from(await reads.find(r => r.ok)!.arrayBuffer())).toEqual(png);
    expect(getObject).toHaveBeenCalledTimes(1);
});

it('rechecks retention when the mobile browser redeems the link', async () => {
    const { location } = await fromMobile('owner');
    file.bytesDeleted = true;
    expect((await fetch(origin + location)).status).toBe(410);
    expect(getObject).not.toHaveBeenCalled();
});
