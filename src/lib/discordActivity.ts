import type postgres from 'postgres';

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

function message(row: Delivery, role: string, staging: boolean) {
    const staff = staging ? 'https://admin-dev.cheapestgo.com' : 'https://staff.cheapestgo.com';
    const urgent = row.kind !== 'confirmed';
    const title = { chat: 'Customer waiting for a reply', confirmed: `${row.product} booking confirmed`,
        requested: 'Golf request awaiting approval', review: `${row.product} booking needs review` }[row.kind];
    const url = row.kind === 'chat' ? `${staff}/support?conversation=${row.record_id}` : `${staff}/bookings?q=${encodeURIComponent(row.reference)}`;
    return {
        content: urgent ? `<@&${role}>` : '', allowed_mentions: { parse: [], roles: urgent ? [role] : [] },
        embeds: [{ title: `${staging ? '[Staging] ' : ''}${title}`, description: `${row.reference}\n[${row.kind === 'chat' ? 'Open conversation' : 'Open booking'}](${url})`, timestamp: row.occurred_at.toISOString() }],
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

async function drain(sql: postgres.Sql, channel: Channel, url: string, role: string, staging: boolean, post: typeof fetch) {
    await sql`INSERT INTO discord_channels (channel) VALUES (${channel}) ON CONFLICT DO NOTHING`;
    let sent = 0;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
        const delivered = await sql.begin(async tx => {
            // A concurrent tick may work on the other channel. Only this consumer owns this channel's rate limit.
            const [lock] = await tx`SELECT channel FROM discord_channels WHERE channel = ${channel}
                AND available_at <= now() FOR NO KEY UPDATE SKIP LOCKED`;
            if (!lock) return false;
            const [row] = await tx<Delivery[]>`SELECT id, kind, product, reference, record_id, occurred_at, attempts FROM discord_deliveries
                WHERE channel = ${channel} AND delivered_at IS NULL AND available_at <= now() ORDER BY id LIMIT 1`;
            if (!row) return false;
            const delay = await send(url, message(row, role, staging), row.attempts, post);
            if (delay) {
                await tx`UPDATE discord_channels SET available_at = now() + ${delay} * interval '1 second' WHERE channel = ${channel}`;
                await tx`UPDATE discord_deliveries SET available_at = now() + ${delay} * interval '1 second', attempts = attempts + 1 WHERE id = ${row.id}`;
                return false;
            }
            await tx`UPDATE discord_deliveries SET delivered_at = now(), attempts = attempts + 1 WHERE id = ${row.id}`;
            return true;
        });
        if (!delivered) break;
        sent++;
    }
    return sent;
}

export async function deliverDiscordActivity(sql: postgres.Sql, env: NodeJS.ProcessEnv = process.env, post: typeof fetch = fetch) {
    const counts = { bookings: 0, chats: 0 };
    const brand = (env.BRAND_NAME ?? env.NEXT_PUBLIC_BRAND_NAME ?? 'CheapestGo').trim().toLowerCase();
    if (brand !== 'cheapestgo' || !['staging', 'production'].includes(env.DEPLOY_ENV ?? '')) return counts;
    const role = env.DISCORD_ON_CALL_ROLE_ID ?? '';
    const enabled = routes.filter(channel => env[`DISCORD_${channel.toUpperCase()}_WEBHOOK_URL`]);
    if (!enabled.length) return counts;
    if (!/^\d{17,20}$/.test(role)) throw new Error('Configure DISCORD_ON_CALL_ROLE_ID');
    await Promise.all(enabled.map(async channel => {
        const url = env[`DISCORD_${channel.toUpperCase()}_WEBHOOK_URL`]!;
        if (!/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) throw new Error(`Invalid Discord webhook for ${channel}`);
        counts[channel] = await drain(sql, channel, url, role, env.DEPLOY_ENV === 'staging', post);
    }));
    await sql`DELETE FROM discord_deliveries WHERE delivered_at < now() - interval '30 days'`;
    return counts;
}
