import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '@/lib/prisma';
import admin from '@/routes/admin.route';
import { sessionTokens } from '@/lib/auth/staffSessions';
import { errorMiddleware } from '@/middleware/error.middleware';

vi.mock('@/lib/prisma', async () => {
    const { PrismaClient } = await import('@prisma/client');
    return { prisma: new PrismaClient({ datasourceUrl: process.env.STAFF_AUTH_TEST_DATABASE_URL }) };
});
vi.mock('@/lib/redis', () => ({ redis: { get: async () => null } }));

describe.skipIf(!process.env.STAFF_AUTH_TEST_DATABASE_URL)('management reports over HTTP and PostgreSQL', () => {
    const day = '2003-05-14';
    const at = new Date(`${day}T00:00:00Z`);
    const asOf = `${day}T01:00:00.000Z`;
    const id = randomUUID();
    const users: string[] = [];
    const conversations: string[] = [];
    let hotelId: string, userId: string, cookie: string, denied: string, origin: string, server: Server;
    type ReportGroup = {
        brand: string;
        product: string;
        supplier: string;
        currency: string;
        segment: string;
        value: string | null;
        base: string | null;
        count: number;
    };
    type ReportRow = { id: string; value: string | null };
    const groupKey = (g: ReportGroup) =>
        JSON.stringify({
            brand: g.brand,
            product: g.product,
            supplier: g.supplier,
            currency: g.currency,
            segment: g.segment,
        });
    function get(report: string, filters: Record<string, string> = {}, auth = cookie) {
        const url = new URL('/admin/reports', origin);
        url.search = new URLSearchParams({ report, from: day, to: day, asOf, ...filters }).toString();
        return fetch(url, { headers: { cookie: auth } });
    }
    async function body(report: string, filters?: Record<string, string>) {
        const res = await get(report, filters);
        expect(res.status).toBe(200);
        return res.json();
    }
    async function read(report: string, filters?: Record<string, string>) {
        return (await body(report, filters)) as { groups: ReportGroup[] };
    }
    async function details(report: string, filters: Record<string, string>) {
        return (await body(report, filters)) as { items: ReportRow[]; hasMore: boolean };
    }
    async function account(role: string) {
        const u = await prisma.users.create({ data: { role, email: `${randomUUID()}@example.test` } });
        users.push(u.id);
        const session = await prisma.staff_sessions.create({
            data: { user_id: u.id, expires_at: new Date(Date.now() + 600000) },
        });
        return `access_token=${sessionTokens(u, session.id).accessToken}`;
    }
    beforeAll(async () => {
        cookie = await account('admin');
        denied = await account('support_agent');
        userId = users[0];
        const hotel = await prisma.bookings.create({
            data: {
                booking_id: id,
                user_id: userId,
                provider: 'hotel supplier',
                source_brand: 'CheapestGo',
                total_price: 120,
                charged_price: 120,
                supplier_cost: 100,
                currency: 'USD',
                provider_metadata: { markupAmount: 18, supplierCurrency: 'USD', stripeFee: 3.60, stripeNet: 116.40, stripeFeeCurrency: 'USD' },
                created_at: at,
                status: 'confirmed',
                property_name: 'Test Hotel',
                room_name: 'Room',
                check_in: at,
                check_out: at,
                holder_email: 'private@example.test',
                holder_first_name: 'Private',
                holder_last_name: 'Customer',
            },
        });
        hotelId = hotel.id;
        await prisma.hotel_bookings.create({
            data: {
                booking_reference: id,
                user_id: userId,
                provider: 'hotel supplier',
                prebook_ref: id,
                currency: 'USD',
                amount_minor: 12000n,
                created_at: at,
            },
        });
        await prisma.booking_sessions.create({
            data: {
                provider: 'flight supplier',
                status: 'failed',
                expires_at: at,
                user_id: userId,
                created_at: at,
                seat_service_ids: [],
                bag_service_ids: [],
                duffel_pre_order_tickets: [],
            },
        });
        const flights = Array.from({ length: 27 }, (_, i) => ({
            provider: 'flight supplier',
            user_id: userId,
            pnr: `${id}-${i}`,
            total_price: 1000,
            currency: 'KRW',
            source_brand: 'GeomeeGo',
            supplier_currency: 'USD',
            supplier_cost: 12,
            status: 'ticketed',
            created_at: at,
        }));
        await prisma.flight_bookings.createMany({
            data: [
                ...flights,
                { ...flights[0], created_at: new Date('2003-05-15Z') },
                { ...flights[0], currency: 'USD', total_price: 39, pnr: `second-${id}` },
            ],
        });
        await prisma.staff_refunds.create({
            data: {
                id: randomUUID(),
                booking_id: hotel.id,
                booking_source: 'bookings',
                booking_reference: id,
                payment_intent_id: id,
                amount_minor: 1234n,
                currency: 'usd',
                requested_by: userId,
                status: 'complete',
                created_at: at,
                reason: 'Private reason',
                provider_ref: id,
            },
        });
        await prisma.refund_logs.createMany({
            data: [id, 'other'].map((external_ref) => ({
                external_ref,
                booking_id: id,
                user_id: userId,
                status: 'processed',
                refund_type: 'partial_refund',
                currency: 'USD',
                requested_amount: 10,
                approved_amount: 7,
                requested_at: at,
            })),
        });
        for (const reply of [12, 18, null]) {
            const chat = await prisma.support_conversations.create({
                data: { source_brand: 'AirangGo', created_at: at },
            });
            conversations.push(chat.id);
            const message = { conversation_id: chat.id, body: 'private message', created_at: at };
            await prisma.support_messages.createMany({
                data: [
                    { ...message, sender_type: 'guest', body: reply ? 'Can I get a refund for my payment?' : 'Hello' },
                    { ...message, sender_type: 'ai' },
                    ...(reply ? [{ ...message, sender_type: 'agent', created_at: new Date(+at + reply * 60000) }] : []),
                ],
            });
        }
        const event = { conversation_id: conversations[0], locale: 'en', created_at: at };
        await prisma.support_suggestion_events.createMany({
            data: [
                { ...event, article_id: 'changes', outcome: 'sent_anyway' },
                { ...event, article_id: 'changes', outcome: 'sent_anyway' },
                { ...event, article_id: 'confirmation', outcome: 'shown' },
                { ...event, article_id: 'confirmation', outcome: 'sent_anyway', created_at: new Date(+at + 7200000) },
            ],
        });
        const empty = await prisma.support_conversations.create({
            data: { source_brand: 'CheapestGo', created_at: new Date(+at - 86400000) },
        });
        conversations.push(empty.id);
        const app = express();
        app.use(cookieParser());
        app.use(express.json());
        app.use('/admin', admin);
        app.use(errorMiddleware);
        await new Promise<void>((done) => {
            server = app.listen(0, '127.0.0.1', done);
        });
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(async () => {
        if (server) await new Promise<void>((done) => server.close(() => done()));
        await prisma.support_suggestion_events.deleteMany({ where: { conversation_id: { in: conversations } } });
        await prisma.support_conversations.deleteMany({ where: { id: { in: conversations } } });
        if (userId) {
            await prisma.staff_refunds.deleteMany({ where: { requested_by: userId } });
            const where = { user_id: userId };
            await prisma.refund_logs.deleteMany({ where });
            await prisma.hotel_bookings.deleteMany({ where });
            await prisma.bookings.deleteMany({ where });
            await prisma.flight_bookings.deleteMany({ where });
            await prisma.booking_sessions.deleteMany({ where });
        }
        await prisma.users.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });
    it('limits pricing changes to admins, isolates brands and preserves recorded markup after a switch', async () => {
        const endpoint = origin + '/admin/settings/hotel-markup';
        function change(payload: unknown, token = cookie) {
            return fetch(endpoint, { method: 'PATCH', headers: { cookie: token, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        }
        expect((await change({ brand: 'AirangGo', enabled: false }, denied)).status).toBe(403);
        expect((await change({ brand: 'All', enabled: false })).status).toBe(422);
        expect((await change({ brand: 'AirangGo', enabled: 'false' })).status).toBe(422);
        expect((await change({ brand: 'CheapestGo', enabled: false })).status).toBe(200);
        try {
            const response = await fetch(endpoint, { headers: { cookie } });
            expect(await response.json()).toEqual({ settings: [
                { brand: 'CheapestGo', enabled: false }, { brand: 'AirangGo', enabled: true },
            ] });
            const report = await read('markup', { brand: 'CheapestGo' });
            const group = report.groups.find(g => g.segment === 'Markup charged')!;
            expect(group).toMatchObject({ product: 'Hotel', currency: 'USD', count: 1 });
            expect(Number(group.value)).toBe(18);
            expect(Number(group.base)).toBe(120);
            const records = await details('markup', { group: groupKey(group) });
            expect(records.items.map(r => Number(r.value))).toEqual([18]);
            expect((await read('markup', { brand: 'AirangGo' })).groups).toEqual([]);
            expect((await change({ brand: 'CheapestGo', enabled: true })).status).toBe(200);
        } finally {
            await prisma.hotel_markup_settings.deleteMany({ where: { brand: 'CheapestGo' } });
        }
    });
    it('distinguishes zero from missing markup and keeps charge currencies separate', async () => {
        const date = '2003-05-12';
        const created = new Date(date + 'T02:00:00Z');
        const room = {
            user_id: userId, provider: 'test', source_brand: 'AirangGo', total_price: 120,
            status: 'confirmed', property_name: 'Hotel', room_name: 'Room', created_at: created,
            check_in: at, check_out: at, holder_email: 'fixture@example.test', holder_first_name: 'Test', holder_last_name: 'Guest',
        };
        await prisma.bookings.createMany({ data: [
            { ...room, booking_id: randomUUID(), currency: 'USD', provider_metadata: { markupAmount: 0 } },
            { ...room, booking_id: randomUUID(), currency: 'USD', provider_metadata: {} },
            { ...room, booking_id: randomUUID(), currency: 'PHP', provider_metadata: { markupAmount: 10 } },
            { ...room, booking_id: randomUUID(), currency: 'PHP', provider_metadata: { markupAmount: 50 }, status: 'cancelled' },
        ] });
        const result = await body('markup', { from: date, to: date, charts: '1', brand: 'AirangGo' }) as {
            groups: ReportGroup[]; sales: {currency: string; periods: {amount: string | null}[]}[];
        };
        expect(result.groups.map(g => [g.segment, g.currency, g.value === null ? null : Number(g.value), g.count])).toEqual([
            ['Markup charged', 'PHP', 10, 1], ['Markup unavailable', 'USD', null, 1], ['No markup charged', 'USD', 0, 1],
        ]);
        expect(result.sales.map(s => [s.currency, s.periods[0].amount === null ? null : Number(s.periods[0].amount)]))
            .toEqual([['PHP', 10], ['USD', null]]);
    });
    it('serves the booking financial breakdown within the selected brand and report permissions', async () => {
        const url = origin + '/admin/bookings/bookings/' + hotelId + '/earnings';
        const res = await fetch(url + '?brand=CheapestGo', { headers: { cookie } });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ supplierCost: { amount: 100, currency: 'USD' }, markup: { amount: 18 },
            travelerPaid: { amount: 120 }, stripeFee: { amount: 3.6 }, stripeNet: { amount: 116.4 },
            income: { amount: 16.4, currency: 'USD' }, converted: false });
        expect((await fetch(url + '?brand=AirangGo', { headers: { cookie } })).status).toBe(404);
        expect((await fetch(url, { headers: { cookie: denied } })).status).toBe(403);
    });

    it('requires report permission, validates dates and rejects malformed drill-downs', async () => {
        expect((await get('revenue', {}, '')).status).toBe(401);
        expect((await get('support', { group: '{}' }, denied)).status).toBe(403);
        const cases: Record<string, string>[] = [
            { from: '2003-02-31' },
            { from: '2003-05-15' },
            { group: '[]' },
            { target: '-2' },
        ];
        for (const invalid of cases) {
            expect((await get('support', invalid)).status).toBe(422);
        }
    });
    it('reconciles revenue to distinct paginated records in one currency and brand', async () => {
        const { groups } = await read('revenue', { brand: 'AirangGo' });
        expect(groups).toHaveLength(2);
        const g = groups.find((row) => row.currency === 'KRW')!;
        expect(g).toMatchObject({ brand: 'AirangGo', product: 'Flight', count: 27 });
        expect(Number(g.value)).toBe(27000);
        const { sales } = (await body('revenue', { brand: 'AirangGo', charts: '1', from: '2003-05-13' })) as {
            sales: { currency: string; periods: { from: string; amount: string | null }[] }[];
        };
        expect(sales.map((s) => s.currency)).toEqual(groups.map((row) => row.currency).sort());
        const krw = sales.find((s) => s.currency === 'KRW')!;
        expect(krw.periods.map((p) => [p.from, Number(p.amount)])).toEqual([
            ['2003-05-13', 0],
            [day, 27000],
        ]);
        const filter = { group: groupKey(g), brand: 'AirangGo' };
        const first = await details('revenue', filter),
            next = await details('revenue', { ...filter, page: '2' });
        expect(first.hasMore).toBe(true);
        expect(next.hasMore).toBe(false);
        const rows = [...first.items, ...next.items];
        expect(new Set(rows.map((r) => r.id)).size).toBe(g.count);
        expect(rows.reduce((sum, r) => sum + Number(r.value), 0)).toBe(Number(g.value));
        expect((await details('revenue', { ...filter, brand: 'CheapestGo' })).items).toEqual([]);
    });
    it('counts an unmatched failed flight and counts a hotel sale with a lifecycle once', async () => {
        const { groups } = await read('suppliers');
        expect(groups).toContainEqual(
            expect.objectContaining({ product: 'Hotel', supplier: 'hotel supplier', count: 1 }),
        );
        expect(groups.filter((g: { product: string }) => g.product === 'Hotel')).toHaveLength(1);
        expect(groups).toContainEqual(
            expect.objectContaining({
                brand: 'Unattributed',
                supplier: 'flight supplier',
                segment: 'failed',
                count: 1,
            }),
        );
        expect((await read('bookings', { brand: 'CheapestGo' })).groups).toHaveLength(1);
    });
    it('uses stored commission and comparable supplier costs, and flags missing currency coverage', async () => {
        const { groups } = await read('commission', { brand: 'CheapestGo' });
        expect(groups.map((g) => [g.segment, Number(g.value)])).toEqual([
            ['Commission', 18],
            ['Gross margin', 20],
        ]);
        expect(Number(groups[1].base)).toBe(120);
        const air = await read('commission', { brand: 'AirangGo' });
        expect(air.groups).toContainEqual(
            expect.objectContaining({ currency: 'KRW', segment: 'Gross margin · unavailable', count: 27, value: null }),
        );
    });
    it('separates staff and policy outcomes and de-duplicates a shared Stripe refund', async () => {
        const { groups } = await read('refunds', { brand: 'CheapestGo' });
        expect(groups.map((g) => [g.segment, Number(g.value), g.count])).toEqual([
            ['Policy · processed', 7, 1],
            ['Staff · complete', 12.34, 1],
        ]);
    });
    it('uses the locked USD rate for a foreign sale and the minted brand for a golf service fee', async () => {
        const from = '2004-02-29';
        const when = new Date(from);
        const filter = { from, to: from, asOf: '2004-03-01T00:00:00.000Z', brand: 'AirangGo' };
        const course = await prisma.golf_courses.create({
            data: { name: 'Test Course', slug: id, country: 'KR', city: 'Seoul', holes: 18 },
        });
        try {
            const tee = await prisma.golf_tee_times.create({
                data: {
                    course_id: course.id,
                    starts_at: when,
                    spots: 4,
                    spots_left: 4,
                    price_per_player: 10000,
                    currency: 'KRW',
                },
            });
            const golf = await prisma.golf_bookings.create({
                data: {
                    reference: 'GG-ABC123',
                    course_id: course.id,
                    user_id: userId,
                    tee_time_id: tee.id,
                    players: 1,
                    lead_name: 'Fixture',
                    contact_email: 'golf@example.test',
                    course_currency: 'KRW',
                    price_per_player: 10000,
                    currency: 'KRW',
                    fx_rate: 1,
                    green_fee: 10000,
                    service_fee: 500,
                    total: 10500,
                    hold_expires_at: when,
                    free_cancel_until: when,
                    created_at: when,
                    status: 'confirmed',
                },
            });
            await prisma.staff_refunds.create({
                data: {
                    booking_source: 'golf_bookings',
                    booking_id: golf.id,
                    booking_reference: golf.reference,
                    requested_by: userId,
                    payment_intent_id: id,
                    currency: 'krw',
                    amount_minor: 500n,
                    reason: 'Fixture',
                    id: randomUUID(),
                    created_at: when,
                },
            });
            await prisma.flight_bookings.create({
                data: {
                    user_id: userId,
                    pnr: id,
                    provider: 'test',
                    status: 'booked',
                    total_price: 21000,
                    currency: 'KRW',
                    supplier_cost: 10,
                    supplier_currency: 'USD',
                    fx_rate: 0.0005,
                    source_brand: 'AirangGo',
                    created_at: when,
                },
            });
            const { groups } = await read('commission', filter);
            const fees = groups
                .filter((g) => g.segment === 'Commission')
                .map((g) => [g.product, g.currency, Number(g.value)]);
            expect(fees).toEqual([
                ['Flight', 'KRW', 1000],
                ['Golf', 'KRW', 500],
            ]);
            const refund = (await read('refunds', filter)).groups[0];
            expect([refund.brand, refund.currency, Number(refund.value)]).toEqual(['AirangGo', 'KRW', 500]);
        } finally {
            await prisma.golf_bookings.deleteMany({ where: { course_id: course.id } });
            await prisma.golf_courses.delete({ where: { id: course.id } });
        }
    });
    it('measures human replies from the customer message, including waiting and changed targets', async () => {
        const { groups } = await read('support', { target: '15' });
        expect(
            groups.map((g: { segment: string; value: string | null }) => [g.segment, g.value && Number(g.value)]),
        ).toEqual([
            ['Late reply', 18],
            ['Met target', 12],
            ['Overdue', null],
        ]);
        const both = await read('support', { target: '20' });
        const met = both.groups.find((g) => g.segment === 'Met target')!;
        expect([met.count, Number(met.value)]).toEqual([2, 15]);
        expect((await details('support', { target: '20', group: groupKey(met) })).items).toHaveLength(2);
        expect((await read('support')).groups.map((g: { segment: string }) => g.segment)).toEqual([
            'Answered',
            'Awaiting reply',
        ]);
    });
    it('counts customer chats once and groups issues using the selected brand, dates and cutoff', async () => {
        async function chart(filters: Record<string, string>) {
            return (await body('support', filters)) as {
                activity: {
                    topics: { key: string; count: number }[];
                    volume: { from: string; to: string; count: number }[];
                };
            };
        }
        const query = { charts: '1', from: '2003-05-13', to: '2003-05-17' };
        const { activity } = await chart(query);
        expect(activity.volume).toEqual([
            { from: '2003-05-13', to: '2003-05-13', count: 0 },
            { from: day, to: day, count: 3 },
        ]);
        expect(activity.topics).toHaveLength(4);
        for (const key of ['changes', 'refunds', 'payment', 'unclassified']) {
            expect(activity.topics).toContainEqual({ key, count: 1 });
        }
        const empty = await chart({ ...query, brand: 'CheapestGo' });
        expect(empty.activity.topics).toEqual([]);
        expect(empty.activity.volume.map((v: { count: number }) => v.count)).toEqual([0, 0]);
        const long = await chart({ ...query, from: '2000-01-01' });
        expect(long.activity.volume.length).toBeLessThanOrEqual(62);
        expect(long.activity.volume.at(-1)?.to).toBe(day);
        expect((await get('support', query, denied)).status).toBe(403);
    });
});
