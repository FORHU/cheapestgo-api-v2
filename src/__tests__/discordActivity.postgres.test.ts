import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deliverDiscordActivity, listenForDiscordChats } from '@/lib/discordActivity';

const db = process.env.STAFF_AUTH_TEST_DATABASE_URL;
const env = { DEPLOY_ENV: 'staging', BRAND_NAME: 'CheapestGo', DISCORD_ON_CALL_ROLE_ID: '123456789012345678',
    DISCORD_BOOKINGS_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/booking_test', DISCORD_CHATS_WEBHOOK_URL: 'https://discord.com/api/webhooks/2/chat_test' };
const air = { ...env, DEPLOY_ENV: 'production', BRAND_NAME: 'AirangGo',
    DISCORD_BOOKINGS_WEBHOOK_URL: 'https://discord.com/api/webhooks/3/air_bookings' };

describe.skipIf(!db)('Discord activity on PostgreSQL', () => {
    const schema = 'discord_test_' + randomUUID().replace(/-/g, '');
    let dbAdmin: postgres.Sql, sql: postgres.Sql;
    const migration = readFileSync('db/migrations/20261211000001_discord_deliveries.sql', 'utf8').split('-- migrate:down');
    const messageBrandMigration = readFileSync('db/migrations/20261211000002_support_message_brand.sql', 'utf8').split('-- migrate:down');
    const wakeMigration = readFileSync('db/migrations/20261215000003_discord_chat_wakeup.sql', 'utf8').split('-- migrate:down');
    const booking = randomUUID(), chat = randomUUID(), other = randomUUID();
    const post = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    beforeAll(async () => {
        dbAdmin = postgres(db!, { max: 1 });
        await dbAdmin.unsafe(`CREATE SCHEMA ${schema}`);
        sql = postgres(db!, { connection: { search_path: schema }, onnotice: () => {} });
        await sql.unsafe(`CREATE TABLE booking_sessions(id uuid PRIMARY KEY, booking_reference text, lifecycle_status text, status text, capture_method text, payment_intent_id text);
            CREATE TABLE hotel_bookings(id uuid PRIMARY KEY, booking_reference text, status text, payment_intent_id text);
            CREATE TABLE bookings(id uuid PRIMARY KEY, booking_id text, booking_reference text, status text, source_brand text, payment_intent_id text);
            CREATE TABLE flight_bookings(id uuid PRIMARY KEY, session_id uuid, booking_reference text, status text, source_brand text);
            CREATE TABLE golf_bookings(id uuid PRIMARY KEY, reference text, status text);
            CREATE TABLE support_conversations(id uuid PRIMARY KEY, reference text, source_brand text);
            CREATE TABLE support_messages(id uuid DEFAULT gen_random_uuid(), conversation_id uuid REFERENCES support_conversations, sender_type text, body text);`);
        await sql.unsafe(migration[0]);
        await sql.unsafe(messageBrandMigration[0]);
        await sql.unsafe(wakeMigration[0]);
    });
    afterAll(async () => {
        if (sql) {
            try {
                await sql.unsafe(wakeMigration[1]);
                await sql.unsafe(messageBrandMigration[1]);
                await sql.unsafe(migration[1]);
            } finally {
                await sql.end();
            }
        }
        if (dbAdmin) { await dbAdmin.unsafe(`DROP SCHEMA ${schema} CASCADE`); await dbAdmin.end(); }
    });
    it('delivers committed transitions once and isolates tenants, channels and customer turns', async () => {
        await sql`INSERT INTO golf_bookings VALUES (gen_random_uuid(), 'CG-000000', 'confirmed','CheapestGo')`;
        await deliverDiscordActivity(sql, { ...env, BRAND_NAME: 'Unknown' }, post);
        expect(await sql`SELECT channel FROM discord_channels`).toHaveLength(0);
        await deliverDiscordActivity(sql, env, post);
        await sql`INSERT INTO golf_bookings VALUES (gen_random_uuid(), 'GG-000000', 'confirmed','AirangGo')`;
        await deliverDiscordActivity(sql, air, post);
        await sql`INSERT INTO support_conversations (id, reference, source_brand) VALUES (${chat},'CS-000001','CheapestGo'),(${other},'CS-000002','AirangGo')`;
        const say = (id: string, who: string) => sql`INSERT INTO support_messages(conversation_id,sender_type,body) VALUES (${id},${who},'private@example.test @everyone')`;
        await Promise.all([say(chat, 'guest'), say(chat, 'guest'), say(other, 'guest')]);
        await say(chat, 'ai'); await say(chat, 'guest'); await say(chat, 'agent'); await say(chat, 'guest');
        await sql`INSERT INTO booking_sessions (id, lifecycle_status, source_brand) VALUES (${booking}, 'NEEDS_REVIEW', 'CheapestGo')`;
        await sql`UPDATE booking_sessions SET lifecycle_status = 'NEEDS_REVIEW' WHERE id = ${booking}`;
        await sql`UPDATE booking_sessions SET lifecycle_status = 'CONFIRMED' WHERE id = ${booking}`;
        await sql`INSERT INTO flight_bookings VALUES(gen_random_uuid(),${booking},NULL,'ticketed','CheapestGo')`;
        await sql`INSERT INTO hotel_bookings VALUES(gen_random_uuid(),'CG-000001','CONFIRMED','pi_private','CheapestGo')`;
        await sql`INSERT INTO bookings VALUES(gen_random_uuid(),'CG-000001',NULL,'confirmed','CheapestGo','pi_private')`;
        await sql`INSERT INTO golf_bookings VALUES(gen_random_uuid(),'CG-000002','requested','CheapestGo'),(gen_random_uuid(),'CG-000003','confirmed','AirangGo')`;
        await sql`UPDATE golf_bookings SET status='confirmed' WHERE reference='CG-000002'`;
        await sql`INSERT INTO hotel_bookings VALUES(gen_random_uuid(),'GG-000001','CONFIRMED','pi_private','GeomeeGo')`;
        await sql`INSERT INTO golf_bookings VALUES(gen_random_uuid(),'GG-000002','requested',NULL),
            (gen_random_uuid(),'GG-000003','confirmed','CheapestGo'),(gen_random_uuid(),'GG-000004','confirmed','unknown')`;
        await sql`INSERT INTO booking_sessions (id,booking_reference,lifecycle_status,source_brand) VALUES(gen_random_uuid(),'GG-000005','NEEDS_REVIEW','AirangGo')`;
        await expect(sql.begin(async tx => { await tx`INSERT INTO golf_bookings VALUES(gen_random_uuid(),'CG-000004','confirmed','CheapestGo')`; throw Error('rollback'); })).rejects.toThrow('rollback');
        await Promise.all([deliverDiscordActivity(sql,env,post),deliverDiscordActivity(sql,env,post)]);
        const payloads = post.mock.calls.map(([url, opts]) => ({ url: String(url), body: JSON.parse(String(opts?.body)) }));
        expect(payloads.filter(m => m.url.includes('chat_test'))).toHaveLength(2);
        expect(payloads.filter(m => m.url.includes('booking_test'))).toHaveLength(5);
        expect(payloads.filter(m => m.body.allowed_mentions.roles.length)).toHaveLength(4);
        expect(payloads.every(m => !m.body.allowed_mentions.parse.length)).toBe(true);
        expect(JSON.stringify(payloads)).toContain(`/support?conversation=${chat}`);
        expect(JSON.stringify(payloads)).toContain('/bookings?q=CG-000001');
        expect(JSON.stringify(payloads)).not.toMatch(/pi_private|private@example|@everyone|CG-00000[034]/);
        expect(payloads.every(m => m.body.embeds[0].title.includes('[Staging] [CheapestGo Global]'))).toBe(true);
        post.mockClear();
        await deliverDiscordActivity(sql,{ ...air, BRAND_NAME: 'GeomeeGo' },post);
        const airPosts = post.mock.calls.map(([url, opts]) => ({ url, body: JSON.parse(String(opts?.body)) }));
        expect(airPosts.filter(m => String(m.url).includes('/air_bookings'))).toHaveLength(3);
        expect(airPosts.filter(m => String(m.url) === env.DISCORD_CHATS_WEBHOOK_URL + '?wait=true')).toHaveLength(1);
        expect(airPosts.every(m => m.body.embeds[0].title.startsWith('[AirangGo KR]'))).toBe(true);
        expect(airPosts.filter(m => m.body.content === `<@&${air.DISCORD_ON_CALL_ROLE_ID}>`)).toHaveLength(3);
        expect(JSON.stringify(airPosts)).toContain(`https://staff.cheapestgo.com/support?conversation=${other}`);
        expect(JSON.stringify(airPosts)).toContain('/bookings?q=GG-000001');
        expect(JSON.stringify(airPosts)).not.toMatch(/CG-|GG-00000[034]|pi_private|private@example|@everyone/);
    });
    it('holds a throttled channel across ticks and retries after the deadline', async () => {
        await deliverDiscordActivity(sql, env, post);
        await sql`INSERT INTO golf_bookings VALUES(gen_random_uuid(),'CG-000005','confirmed','CheapestGo')`;
        post.mockClear().mockResolvedValueOnce(new Response('{"retry_after":65}', {status:429}));
        expect((await deliverDiscordActivity(sql,env,post)).bookings).toBe(0);
        await deliverDiscordActivity(sql,env,post);
        expect(post).toHaveBeenCalledTimes(1);
        await sql`INSERT INTO golf_bookings VALUES(gen_random_uuid(),'GG-000006','confirmed','AirangGo')`;
        expect((await deliverDiscordActivity(sql,air,post)).bookings).toBe(1);
        expect((await deliverDiscordActivity(sql,env,post)).bookings).toBe(0);
        await sql`UPDATE discord_destinations SET available_at=now()`;
        await sql`UPDATE discord_deliveries SET available_at=now() WHERE delivered_at IS NULL`;
        expect((await deliverDiscordActivity(sql,env,post)).bookings).toBe(1);
    });
    it('respects the shared support webhook retry deadline across both brands', async () => {
        for (const id of [other,chat]) {
            await sql`INSERT INTO support_messages(conversation_id,sender_type) VALUES (${id},'agent'), (${id},'guest')`;
        }
        post.mockClear().mockResolvedValueOnce(new Response('{"retry_after":45}', { status: 429 }));
        expect((await deliverDiscordActivity(sql,env,post)).chats).toBe(0);
        expect((await deliverDiscordActivity(sql,air,post)).chats).toBe(0);
        expect(post).toHaveBeenCalledTimes(1);
        await sql`UPDATE discord_destinations SET available_at=now()`;
        await sql`UPDATE discord_deliveries SET available_at=now() WHERE delivered_at IS NULL`;
        expect((await deliverDiscordActivity(sql,air,post)).chats).toBe(1);
        expect((await deliverDiscordActivity(sql,env,post)).chats).toBe(1);
    });

    it('wakes AirangGo chat delivery on commit instead of waiting for the cron tick', async () => {
        const id = randomUUID();
        const reference = 'CS-000010';
        await deliverDiscordActivity(sql, air, post);
        await sql`INSERT INTO support_conversations(id, reference, source_brand) VALUES (${id},${reference},'CheapestGo')`;
        post.mockClear();
        const subscription = await listenForDiscordChats(sql, air, post);
        if (!subscription) throw new Error('Expected an AirangGo chat listener');
        try {
            const say = (tx: postgres.TransactionSql, who: string) => tx`
                INSERT INTO support_messages(conversation_id,sender_type,source_brand)
                VALUES (${id},${who},'AirangGo')`;
            await expect(sql.begin(async tx => { await say(tx, 'guest'); throw new Error('rollback'); })).rejects.toThrow('rollback');
            await sql.begin(async tx => {
                await say(tx, 'guest'); await say(tx, 'guest');
                expect(post).not.toHaveBeenCalled();
            });
            await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1), { timeout: 2500 });
            await sql.begin(async tx => { await say(tx, 'agent'); await say(tx, 'guest'); });
            await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2), { timeout: 2500 });
            expect((await deliverDiscordActivity(sql, air, post)).chats).toBe(0);
            expect(post).toHaveBeenCalledTimes(2);
            for (const [, opts] of post.mock.calls) {
                expect(JSON.parse(String(opts?.body)).embeds[0].title).toContain('[AirangGo KR]');
            }
        } finally { await subscription.unlisten(); }
    });

    it('catches up at startup and sends after another brand releases the shared webhook', async () => {
        // Both brands already have waiting customers when the workers come online.
        await Promise.all([deliverDiscordActivity(sql, env, post), deliverDiscordActivity(sql, air, post)]);
        for (const [ref, brand] of [['CS-000011', 'CheapestGo'], ['CS-000012', 'AirangGo']]) {
            const id = randomUUID();
            await sql`INSERT INTO support_conversations(id, reference, source_brand) VALUES (${id}, ${ref}, ${brand})`;
            await sql`INSERT INTO support_messages(conversation_id, sender_type) VALUES (${id}, 'guest')`;
        }
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        const sharedPost = vi.fn<typeof fetch>().mockImplementation(async () => {
            await hold;
            return new Response(null, { status: 204 });
        });
        const globalListener = await listenForDiscordChats(sql, env, sharedPost);
        let airListener;
        try {
            await vi.waitFor(() => expect(sharedPost).toHaveBeenCalledTimes(1));
            airListener = await listenForDiscordChats(sql, air, sharedPost);
            await vi.waitFor(async () => {
                const [waiter] = await sql`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    AND query LIKE 'SELECT webhook_id FROM discord_destinations%') AS waiting`;
                expect(waiter.waiting).toBe(true);
            }, { timeout: 2500 });
            release();
            await vi.waitFor(() => expect(sharedPost).toHaveBeenCalledTimes(2), { timeout: 2500 });
            expect((await deliverDiscordActivity(sql, air, sharedPost)).chats).toBe(0);
            expect(sharedPost.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)).embeds[0].title))
                .toEqual(['[Staging] [CheapestGo Global] Customer waiting for a reply', '[AirangGo KR] Customer waiting for a reply']);
        } finally {
            release();
            await globalListener?.unlisten();
            await airListener?.unlisten();
        }
    });

    it('labels each guest turn with the sending storefront while keeping the shared chat reference', async () => {
        const id = randomUUID();
        const global = { ...env, DEPLOY_ENV: 'production' };
        await deliverDiscordActivity(sql, global, post);
        await deliverDiscordActivity(sql, air, post);
        await sql`INSERT INTO support_conversations (id, reference, source_brand) VALUES (${id},'CS-000009','AirangGo')`;
        post.mockClear();
        await sql`INSERT INTO support_messages(conversation_id,sender_type,source_brand) VALUES
            (${id},'guest','CheapestGo'), (${id},'guest','CheapestGo')`;
        expect((await deliverDiscordActivity(sql, air, post)).chats).toBe(0);
        expect((await deliverDiscordActivity(sql, global, post)).chats).toBe(1);
        await sql`INSERT INTO support_messages(conversation_id,sender_type,source_brand) VALUES
            (${id},'agent',NULL), (${id},'guest','AirangGo')`;
        expect((await deliverDiscordActivity(sql, global, post)).chats).toBe(0);
        expect((await deliverDiscordActivity(sql, air, post)).chats).toBe(1);
        const alerts = post.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)).embeds[0]);
        expect(alerts.map(a => a.title)).toEqual(['[CheapestGo Global] Customer waiting for a reply', '[AirangGo KR] Customer waiting for a reply']);
        for (const alert of alerts) {
            expect(alert.description).toContain('CS-000009');
            expect(alert.description).toContain(`/support?conversation=${id}`);
        }
    });
});
