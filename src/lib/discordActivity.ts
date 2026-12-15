import type postgres from 'postgres';
import { canonicalBrandName } from './brand';

const routes = ['bookings', 'chats'] as const;
type Channel = typeof routes[number];
interface Delivery {
    id: string;
    kind: 'chat' | 'requested' | 'review' | 'confirmed';
    product: string;
    reference: string;
    record_id: string;
    occurred_at: Date;
    attempts: number;
}

type Brand = 'cheapestgo' | 'airanggo';
const brandLabels: Record<Brand, string> = { cheapestgo: 'CheapestGo Global', airanggo: 'AirangGo KR' };

function message(row: Delivery, brand: Brand, role: string, staging: boolean) {
    const staff = staging ? 'https://admin-dev.cheapestgo.com' : 'https://staff.cheapestgo.com';
    const urgent = row.kind !== 'confirmed';
    const title = { chat: 'Customer waiting for a reply', confirmed: `${row.product} booking confirmed`,
        requested: 'Golf request awaiting approval', review: `${row.product} booking needs review` }[row.kind];
    const url = row.kind === 'chat' ? `${staff}/support?conversation=${row.record_id}` : `${staff}/bookings?q=${encodeURIComponent(row.reference)}`;
    return {
        content: urgent ? `<@&${role}>` : '', allowed_mentions: { parse: [], roles: urgent ? [role] : [] },
        embeds: [{ title: `${staging ? '[Staging] ' : ''}[${brandLabels[brand]}] ${title}`, description: `${row.reference}\n[${row.kind === 'chat' ? 'Open conversation' : 'Open booking'}](${url})`, timestamp: row.occurred_at.toISOString() }],
    };
}

async function send(url: string, body: ReturnType<typeof message>, attempts: number, post: typeof fetch) {
    let status = 0;
    const backoff = Math.min(3600, 15 * 2 ** Math.min(attempts, 8));
    try {
        const response = await post(url + '?wait=true', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        status = response.status;
        if (response.ok) return 0;
        if (status === 429) {
            const info = await response.json().catch(() => ({})) as { retry_after?: number };
            const seconds = Number(info.retry_after ?? response.headers.get('retry-after'));
            return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : backoff;
        }
    } catch { /* Network failures may include the webhook URL. Only log the status below. */ }
    console.warn('[discord] delivery deferred', { status });
    return status >= 400 && status < 500 ? 3600 : backoff;
}

function activityBrand(env: NodeJS.ProcessEnv): Brand | undefined {
    const brand = canonicalBrandName(env.BRAND_NAME ?? env.NEXT_PUBLIC_BRAND_NAME).toLowerCase();
    if ((brand === 'cheapestgo' || brand === 'airanggo') && ['staging', 'production'].includes(env.DEPLOY_ENV ?? '')) return brand;
}

interface DiscordTarget {
    url: string;
    role: string;
    staging: boolean;
}

function discordTarget(env: NodeJS.ProcessEnv, channel: Channel): DiscordTarget | undefined {
    const url = env[`DISCORD_${channel.toUpperCase()}_WEBHOOK_URL`];
    if (!url) return;
    const role = env.DISCORD_ON_CALL_ROLE_ID ?? '';
    if (!/^\d{17,20}$/.test(role)) throw new Error('Configure DISCORD_ON_CALL_ROLE_ID');
    if (!/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) throw new Error(`Invalid Discord webhook for ${channel}`);
    return { url, role, staging: env.DEPLOY_ENV === 'staging' };
}

async function register(sql: postgres.Sql, brand: Brand, channel: Channel, url: string) {
    const webhookId = new URL(url).pathname.split('/')[3];
    await sql`INSERT INTO discord_channels (brand, channel) VALUES (${brand}, ${channel}) ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO discord_destinations (webhook_id) VALUES (${webhookId}) ON CONFLICT DO NOTHING`;
    return webhookId;
}

async function drain(sql: postgres.Sql, brand: Brand, channel: Channel, target: DiscordTarget, webhookId: string, post: typeof fetch) {
    let sent = 0;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
        const delivered = await sql.begin(async tx => {
            // Both brands' support workers share a Discord webhook and its rate limit.
            const [lock] = await tx`SELECT webhook_id FROM discord_destinations WHERE webhook_id = ${webhookId}
                AND available_at <= now()
                AND EXISTS (SELECT 1 FROM discord_deliveries WHERE brand = ${brand} AND channel = ${channel}
                    AND delivered_at IS NULL AND available_at <= now())
                FOR UPDATE`;
            if (!lock) return false;
            const [row] = await tx<Delivery[]>`SELECT id, kind, product, reference, record_id, occurred_at, attempts FROM discord_deliveries
                WHERE brand = ${brand} AND channel = ${channel} AND delivered_at IS NULL AND available_at <= now()
                ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
            if (!row) return false;
            const delay = await send(target.url, message(row, brand, target.role, target.staging), row.attempts, post);
            if (delay) {
                await tx`UPDATE discord_destinations SET available_at = clock_timestamp() + ${delay} * interval '1 second' WHERE webhook_id = ${webhookId}`;
                await tx`UPDATE discord_deliveries SET available_at = clock_timestamp() + ${delay} * interval '1 second', attempts = attempts + 1 WHERE id = ${row.id}`;
                return false;
            }
            await tx`UPDATE discord_deliveries SET delivered_at = clock_timestamp(), attempts = attempts + 1 WHERE id = ${row.id}`;
            return true;
        });
        if (!delivered) break;
        sent++;
    }
    return sent;
}

export async function listenForDiscordChats(sql: postgres.Sql, env: NodeJS.ProcessEnv = process.env, post: typeof fetch = fetch) {
    const brand = activityBrand(env);
    if (!brand) return;
    const target = discordTarget(env, 'chats');
    if (!target) return;
    const webhookId = await register(sql, brand, 'chats', target.url);
    let running = false;
    let pending = false;
    const wake = async () => {
        pending = true;
        if (running) return;
        running = true;
        try {
            while (pending) {
                pending = false;
                await drain(sql, brand, 'chats', target, webhookId, post);
            }
        } catch {
            console.warn('[discord] chat dispatch deferred to scheduler');
        } finally {
            running = false;
        }
    };
    // Also drain after LISTEN is established or reconnected, covering commits during the gap.
    return sql.listen('discord_chat_' + brand, wake, wake);
}

export async function deliverDiscordActivity(sql: postgres.Sql, env: NodeJS.ProcessEnv = process.env, post: typeof fetch = fetch) {
    const counts = { bookings: 0, chats: 0 };
    const brand = activityBrand(env);
    if (!brand || !routes.some(channel => env[`DISCORD_${channel.toUpperCase()}_WEBHOOK_URL`])) return counts;
    await Promise.all(routes.map(async channel => {
        const target = discordTarget(env, channel);
        if (!target) return;
        const webhookId = await register(sql, brand, channel, target.url);
        counts[channel] = await drain(sql, brand, channel, target, webhookId, post);
    }));
    await sql`DELETE FROM discord_deliveries WHERE brand = ${brand} AND delivered_at < now() - interval '30 days'`;
    return counts;
}
