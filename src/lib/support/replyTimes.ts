import { prisma } from '@/lib/prisma';

const samples = new Map<string, { minutes: number | null; until: number }>();

export async function typicalReplyMinutes(brand: string) {
    const cached = samples.get(brand);
    if (cached && cached.until > Date.now()) return cached.minutes;
    const [result] = await prisma.$queryRaw<{ minutes: number | null }[]>`
        WITH recent AS (SELECT id FROM support_conversations WHERE source_brand=${brand}
            AND created_at > now()-interval '30 days' ORDER BY created_at DESC LIMIT 500),
        waits AS (SELECT EXTRACT(epoch FROM (agent.at-guest.at))/60 AS minutes FROM recent c
            CROSS JOIN LATERAL (SELECT min(created_at) AS at FROM support_messages WHERE conversation_id=c.id
                AND sender_type IN ('guest','customer')) guest
            CROSS JOIN LATERAL (SELECT min(created_at) AS at FROM support_messages WHERE conversation_id=c.id
                AND sender_type='agent' AND created_at>=guest.at) agent WHERE guest.at IS NOT NULL)
        SELECT CASE WHEN count(minutes)>=20 AND count(minutes)>=count(*)*0.8 THEN
            greatest(1,ceil(percentile_cont(0.8) WITHIN GROUP (ORDER BY minutes)))::int END AS minutes FROM waits`;
    const minutes = result?.minutes ?? null;
    samples.set(brand, { minutes, until: Date.now()+15*60_000 });
    return minutes;
}
