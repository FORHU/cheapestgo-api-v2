import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { ZERO_DECIMAL_CURRENCIES } from '@/lib/pricing';
import { recordBrand, type StaffBrand } from '@/lib/admin/staffBrand';

const brands = ['CheapestGo', 'AirangGo', 'Unattributed'] as const;
const group = z.object({
    brand: z.enum(brands),
    product: z.string(),
    supplier: z.string(),
    segment: z.string(),
    currency: z.string(),
});
const isoDay = z.string().date();
export const reportQuery = z
    .object({
        report: z.enum(['revenue', 'markup', 'bookings', 'suppliers', 'commission', 'refunds', 'support']),
        from: isoDay,
        to: isoDay,
        brand: z.enum(['All', ...brands]).default('All'),
        target: z.coerce.number().int().min(1).max(2147483647).optional(),
        charts: z.literal('1').optional(),
        asOf: z.string().datetime().optional(),
        group: z
            .string()
            .max(2000)
            .transform((input, ctx) => {
                try {
                    return group.parse(JSON.parse(input));
                } catch {
                    ctx.addIssue({ code: 'custom', message: 'Invalid report group' });
                    return z.NEVER;
                }
            })
            .optional(),
        page: z.coerce.number().int().min(1).max(10000000).default(1),
    })
    .refine((q) => q.from <= q.to, 'The end date must be on or after the start date');
type Query = z.infer<typeof reportQuery>;
type Group = z.infer<typeof group>;
type Summary = Group & { count: number; value: string | null; base: string | null };
interface Evidence {
    id: string;
    source: string;
    reference: string;
    at: Date;
    status: string;
    value: string | null;
    base: string | null;
}

// No implicit home brand for old records. Only the platform's own minted references encode one.
const canonicalBrand = recordBrand(Prisma.sql`raw_brand`, Prisma.sql`brand_ref`);

// fx_rate is locked USD per unit of the charge currency. Other currency pairs
// have no recorded conversion here and cannot contribute a margin.
function grossMargin(
    gross: Prisma.Sql,
    cost: Prisma.Sql,
    costUnit: Prisma.Sql,
    chargeUnit: Prisma.Sql,
    fx: Prisma.Sql,
) {
    return Prisma.sql`CASE WHEN ${cost}>0 THEN ${gross} - CASE
        WHEN upper(${costUnit})=upper(${chargeUnit}) THEN ${cost}
        WHEN upper(${costUnit})='USD' AND ${fx}>0 THEN round(${cost}/${fx},4) END END`;
}

// Sales and their source identities are shared by financial, operational and refund reports.
// A session's original flight price is in the session currency. A hotel supplier price can
// be in a different currency from the card charge even when both amounts are on one row.
const sales = Prisma.sql`
    SELECT b.id, 'bookings' AS source, b.booking_id AS reference, b.created_at AS at,
        b.source_brand AS raw_brand, coalesce(b.booking_reference,b.booking_id) AS brand_ref,
        'Hotel' AS product, b.provider AS vendor, lower(b.status) AS status,
        upper(b.currency) AS unit, coalesce(b.charged_price,b.total_price) AS gross,
        ${grossMargin(
            Prisma.sql`coalesce(b.charged_price,b.total_price)`,
            Prisma.sql`b.supplier_cost`,
            Prisma.sql`b.provider_metadata->>'supplierCurrency'`,
            Prisma.sql`b.currency`,
            Prisma.sql`b.fx_rate`,
        )} AS spread,
        CASE WHEN jsonb_typeof(b.provider_metadata->'markupAmount')='number'
            THEN (b.provider_metadata->>'markupAmount')::numeric END AS recorded_fee
    FROM bookings b
    UNION ALL SELECT f.id,'flight_bookings',coalesce(nullif(f.booking_reference,''),f.pnr),f.created_at,
        f.source_brand,f.booking_reference,'Flight',f.provider,lower(f.status),upper(f.currency),
        coalesce(f.charged_price,f.total_price),
        ${grossMargin(
            Prisma.sql`coalesce(f.charged_price,f.total_price)`,
            Prisma.sql`f.supplier_cost`,
            Prisma.sql`coalesce(s.currency,f.supplier_currency)`,
            Prisma.sql`f.currency`,
            Prisma.sql`f.fx_rate`,
        )},
        NULL::numeric
    FROM flight_bookings f LEFT JOIN booking_sessions s ON s.id=f.session_id
    UNION ALL SELECT g.id,'golf_bookings',g.reference,g.created_at,g.source_brand,g.reference,'Golf',c.name,lower(g.status),
        upper(g.currency),g.total,g.total-g.green_fee-g.extras_total,g.service_fee
    FROM golf_bookings g JOIN golf_courses c ON c.id=g.course_id
    UNION ALL SELECT u.id,'unified_bookings',coalesce(u.booking_reference,u.external_id,u.id::text),u.created_at,
        u.source_brand,u.booking_reference,initcap(u.type::text),u.provider,lower(u.status),upper(u.currency),
        u.total_price,CASE WHEN u.supplier_cost>0 THEN u.total_price-u.supplier_cost END,u.markup_amount
    FROM unified_bookings u WHERE
        NOT EXISTS (SELECT 1 FROM bookings b WHERE u.type='hotel' AND
            (b.id=u.id OR b.booking_id IN (u.booking_reference,u.external_id) OR b.booking_reference=u.booking_reference))
        AND NOT EXISTS (SELECT 1 FROM flight_bookings f WHERE u.type='flight' AND
            (f.id=u.id OR f.booking_reference=u.booking_reference OR f.provider_order_id=u.external_id OR f.duffel_order_id=u.external_id))`;

const attempts = Prisma.sql`
    SELECT h.id,'hotel_bookings' AS source,h.booking_reference AS reference,h.created_at AS at,h.source_brand AS raw_brand,
        h.booking_reference AS brand_ref,'Hotel' AS product,h.provider AS vendor,lower(h.status) AS status
    FROM hotel_bookings h WHERE NOT EXISTS (SELECT 1 FROM bookings b WHERE b.booking_id=h.booking_reference
        OR b.booking_reference=h.booking_reference OR b.payment_intent_id=h.payment_intent_id)
        AND NOT EXISTS (SELECT 1 FROM unified_bookings u WHERE u.type='hotel'
            AND h.booking_reference IN (u.booking_reference,u.external_id))
    UNION ALL SELECT s.id,'booking_sessions',coalesce(s.booking_reference,s.id::text),s.created_at,s.source_brand,
        s.booking_reference,'Flight',s.provider,lower(CASE WHEN s.status='failed' THEN 'failed' ELSE s.lifecycle_status END)
    FROM booking_sessions s WHERE (s.lifecycle_status IN ('FAILED','NEEDS_REVIEW') OR s.status='failed')
        AND NOT EXISTS (SELECT 1 FROM flight_bookings f WHERE f.session_id=s.id OR f.payment_intent_id=s.payment_intent_id)
        AND NOT EXISTS (SELECT 1 FROM unified_bookings u WHERE u.type='flight' AND u.booking_reference=s.booking_reference)`;

/** Dashboard totals use the same deduplicated sales and charge currencies as Revenue. */
export async function brandSalesTotals(brand: StaffBrand) {
    const [totals] = await prisma.$queryRaw<{ count: number; amounts: { currency: string; amount: string }[] }[]>`
        WITH selected AS (SELECT * FROM (${sales}) s
            WHERE ${brand === 'All' ? Prisma.sql`true` : Prisma.sql`${canonicalBrand}=${brand}`})
        SELECT (SELECT count(*)::int FROM selected) AS count, coalesce((SELECT jsonb_agg(t ORDER BY t.currency)
            FROM (SELECT unit AS currency, sum(gross)::text AS amount FROM selected
                WHERE status IN ('confirmed','ticketed','booked','awaiting_ticket') AND unit<>'' AND gross IS NOT NULL
                GROUP BY unit) t),'[]'::jsonb) AS amounts`;
    return { totalBookings: totals.count, salesByCurrency: totals.amounts };
}

const refunds = Prisma.sql`
    SELECT r.id,'staff_refunds' AS source,r.booking_reference AS reference,r.created_at AS at,
        coalesce(b.source_brand,f.source_brand,nullif(owned.brand,'Unattributed')) AS raw_brand,r.booking_reference AS brand_ref,
        CASE r.booking_source WHEN 'bookings' THEN 'Hotel' WHEN 'hotel_bookings' THEN 'Hotel'
            WHEN 'flight_bookings' THEN 'Flight' WHEN 'booking_sessions' THEN 'Flight'
            WHEN 'golf_bookings' THEN 'Golf' ELSE 'Unknown' END AS product,
        '' AS supplier, r.status, 'Staff · '||r.status AS segment,upper(r.currency) AS currency,
        r.amount_minor / CASE WHEN lower(r.currency) IN (${Prisma.join([...ZERO_DECIMAL_CURRENCIES])})
            THEN 1.0 ELSE 100.0 END AS value, NULL::numeric AS base
    FROM staff_refunds r LEFT JOIN staff_booking_brands owned ON owned.source=r.booking_source AND owned.id=r.booking_id
        LEFT JOIN LATERAL (SELECT source_brand FROM bookings b
        WHERE (r.booking_source='bookings' AND r.booking_id=b.id)
            OR (r.booking_source='hotel_bookings' AND b.payment_intent_id=r.payment_intent_id)
        ORDER BY b.created_at,b.id LIMIT 1) b ON true
        LEFT JOIN LATERAL (SELECT source_brand FROM flight_bookings f
        WHERE (r.booking_source='flight_bookings' AND r.booking_id=f.id)
            OR (r.booking_source='booking_sessions' AND f.payment_intent_id=r.payment_intent_id)
        ORDER BY f.created_at,f.id LIMIT 1) f ON true
    UNION ALL SELECT r.id,'refund_logs',r.booking_id,r.requested_at,coalesce(b.source_brand,f.source_brand,g.source_brand),
        coalesce(b.booking_reference,f.booking_reference,g.reference,r.booking_id),
        CASE WHEN b.id IS NOT NULL THEN 'Hotel' WHEN f.id IS NOT NULL THEN 'Flight' WHEN g.id IS NOT NULL THEN 'Golf'
            ELSE coalesce(initcap(substring(r.status_reason from '^\\[(hotel|flight|golf)\\]')),'Unknown') END,
        '',r.status::text,'Policy · '||r.status::text,upper(r.currency),
        CASE WHEN r.status IN ('approved','processed') THEN r.approved_amount ELSE r.requested_amount END,NULL
    FROM refund_logs r LEFT JOIN bookings b ON b.booking_id=r.booking_id
        LEFT JOIN flight_bookings f ON f.id::text=r.booking_id
        LEFT JOIN golf_bookings g ON g.reference=r.booking_id OR g.id::text=r.booking_id
    WHERE NOT EXISTS (SELECT 1 FROM staff_refunds s WHERE s.provider_ref=r.external_ref)`;

function facts(q: Query, cutoff: Date) {
    if (q.report === 'refunds')
        return Prisma.sql`
        SELECT id,source,reference,at,raw_brand,brand_ref,product,supplier,status,currency,base,
            CASE WHEN nullif(currency,'') IS NOT NULL THEN value END AS value,
            segment || CASE WHEN nullif(currency,'') IS NULL OR value IS NULL
                THEN ' · amount unavailable' ELSE '' END AS segment FROM (${refunds}) r`;
    if (q.report === 'support')
        return Prisma.sql`
        SELECT c.id,'support_conversations' AS source,c.reference,c.created_at AS at,c.source_brand AS raw_brand,
            NULL::text AS brand_ref,'Support' AS product,'' AS supplier,c.status,
            CASE WHEN first_guest.at IS NULL THEN 'No customer message'
                WHEN first_reply.at IS NULL AND c.status='resolved' THEN 'Closed without human reply'
                WHEN ${q.target ?? null}::int IS NULL THEN CASE WHEN first_reply.at IS NULL THEN 'Awaiting reply' ELSE 'Answered' END
                WHEN first_reply.at IS NULL THEN CASE WHEN ${cutoff} - first_guest.at > make_interval(mins=>${q.target ?? 0}::int)
                    THEN 'Overdue' ELSE 'Within target · waiting' END
                WHEN first_reply.at-first_guest.at <= make_interval(mins=>${q.target ?? 0}::int)
                    THEN 'Met target' ELSE 'Late reply' END AS segment,
            '' AS currency, extract(epoch FROM (first_reply.at-first_guest.at))/60 AS value,NULL::numeric AS base
        FROM support_conversations c
        LEFT JOIN LATERAL (SELECT min(created_at) AS at FROM support_messages WHERE conversation_id=c.id
            AND sender_type='guest' AND created_at<=${cutoff}) first_guest ON true
        LEFT JOIN LATERAL (SELECT min(created_at) AS at FROM support_messages WHERE conversation_id=c.id
            AND sender_type='agent' AND created_at>=first_guest.at AND created_at<=${cutoff}) first_reply ON true`;
    if (q.report === 'bookings' || q.report === 'suppliers')
        return Prisma.sql`
        SELECT id,source,reference,at,raw_brand,brand_ref,product,
            ${q.report === 'suppliers' ? Prisma.sql`coalesce(nullif(vendor,''),'Unknown')` : Prisma.sql`''`} AS supplier,
            status,coalesce(status,'Unknown') AS segment,'' AS currency,NULL::numeric AS value,NULL::numeric AS base
        FROM (SELECT id,source,reference,at,raw_brand,brand_ref,product,vendor,status FROM (${sales}) s
            UNION ALL ${attempts}) records`;
    const recognized = Prisma.sql`status IN ('confirmed','ticketed','booked','awaiting_ticket')`;
    if (q.report === 'markup') {
        const unavailable = Prisma.sql`nullif(unit,'') IS NULL OR recorded_fee IS NULL
            OR (source='unified_bookings' AND recorded_fee=0)`;
        return Prisma.sql`SELECT id,source,reference,at,raw_brand,brand_ref,product,'' AS supplier,status,
            CASE WHEN ${unavailable} THEN 'Markup unavailable'
                 WHEN recorded_fee=0 THEN 'No markup charged' ELSE 'Markup charged' END AS segment,
            unit AS currency,CASE WHEN NOT (${unavailable}) THEN recorded_fee END AS value,gross AS base
            FROM (${sales}) s WHERE product='Hotel' AND ${recognized}`;
    }
    if (q.report === 'revenue')
        return Prisma.sql`
        SELECT id,source,reference,at,raw_brand,brand_ref,product,'' AS supplier,status,
            CASE WHEN nullif(unit,'') IS NULL THEN 'Booked sales · currency unavailable' ELSE 'Booked sales' END AS segment,
            unit AS currency,CASE WHEN nullif(unit,'') IS NOT NULL THEN gross END AS value,NULL::numeric AS base
        FROM (${sales}) s WHERE ${recognized}`;
    return Prisma.sql`SELECT id,source,reference,at,raw_brand,brand_ref,product,'' AS supplier,status,
        metric || CASE WHEN amount IS NULL OR nullif(unit,'') IS NULL THEN ' · unavailable' ELSE '' END AS segment,unit AS currency,
        CASE WHEN nullif(unit,'') IS NOT NULL THEN amount END AS value,
        CASE WHEN metric='Gross margin' AND amount IS NOT NULL AND nullif(unit,'') IS NOT NULL THEN gross END AS base
        FROM (${sales}) s CROSS JOIN LATERAL (VALUES
            ('Commission',coalesce(recorded_fee,spread)),('Gross margin',spread)) m(metric,amount)
        WHERE ${recognized}`;
}

// Use the opening day for the same cohort as the reply report. An empty chat window
// becomes a customer chat only when there is a guest message by the report cutoff.
function supportActivityQuery(q: Query, from: Date, through: Date, asOf: Date, daysPerPoint: number) {
    return prisma.$queryRaw<{ kind: 'volume' | 'topic'; key: string; count: number }[]>`
        WITH chats AS (
            SELECT c.id, (c.created_at AT TIME ZONE 'UTC')::date AS day, first_guest.body
            FROM (SELECT id, created_at, source_brand AS raw_brand, NULL::text AS brand_ref
                  FROM support_conversations WHERE created_at >= ${from}
                  AND created_at < ${through} AND created_at <= ${asOf}) c
            JOIN LATERAL (SELECT body FROM support_messages WHERE conversation_id=c.id
                          AND sender_type='guest' AND created_at<=${asOf}
                          ORDER BY created_at,id LIMIT 1) first_guest ON true
            WHERE ${q.brand === 'All' ? Prisma.sql`true` : Prisma.sql`${canonicalBrand}=${q.brand}`}
        ), topics(key, pattern) AS (VALUES
            ('confirmation','confirmation|booking reference|확인서|예약 번호|予約番号|確認メール|确认邮件|预订编号'),
            ('refunds','refund|reimbursement|환불|返金|払い戻し|退款'),
            ('changes','cancel|reschedul|change (my |the )?(booking|date|flight)|예약 변경|취소|予約変更|キャンセル|取消|改期|更改预订'),
            ('priceGap','price (changed|difference|went up)|different price|가격 차이|가격이 달라|価格差|料金が違|价格变了|价格不一样'),
            ('payment','payment|charged twice|double charge|card declined|결제|청구|支払い|二重請求|決済|支付|扣款|付款')
        ), chosen AS (
            SELECT DISTINCT c.id, t.key FROM chats c JOIN support_suggestion_events e ON e.conversation_id=c.id
            JOIN topics t ON t.key=e.article_id WHERE e.outcome='sent_anyway' AND e.created_at<=${asOf}
        ), classified AS (
            SELECT id,key FROM chosen UNION ALL
            SELECT c.id,t.key FROM chats c LEFT JOIN topics t ON c.body ~* t.pattern
            WHERE NOT EXISTS (SELECT 1 FROM chosen WHERE chosen.id=c.id)
        )
        SELECT 'volume' AS kind, ((day - ${q.from}::date) / ${daysPerPoint}::int)::text AS key, count(*)::int AS count
        FROM chats GROUP BY 2
        UNION ALL SELECT 'topic', coalesce(key,'unclassified'), count(*)::int FROM classified GROUP BY 2`;
}

export async function readReport(q: Query) {
    const from = new Date(q.from);
    const through = new Date(Date.parse(q.to) + 86400000);
    const asOf = new Date(Math.min(Date.now(), q.asOf ? Date.parse(q.asOf) : Infinity));
    const records = Prisma.sql`WITH records AS (SELECT id,source,reference,at,${canonicalBrand} AS brand,
        product,supplier,status,segment,coalesce(nullif(currency,''),'') AS currency,value,base FROM (${facts(q, asOf)}) f
        WHERE at>=${from} AND at<${through} AND at<=${asOf})
        SELECT * FROM records WHERE ${q.brand === 'All' ? Prisma.sql`true` : Prisma.sql`brand=${q.brand}`}`;
    if (q.group) {
        const g = q.group;
        const rows = await prisma.$queryRaw<Evidence[]>`SELECT id,source,reference,at,status,value::text,base::text
            FROM (${records}) filtered WHERE brand=${g.brand} AND product=${g.product} AND supplier=${g.supplier}
            AND segment=${g.segment} AND currency=${g.currency} ORDER BY at DESC,source,id
            LIMIT 26 OFFSET ${(q.page - 1) * 25}`;
        return { items: rows.slice(0, 25), hasMore: rows.length > 25, asOf };
    }
    const aggregate = q.report === 'support' ? Prisma.sql`avg(value)` : Prisma.sql`sum(value)`;
    const summary = prisma.$queryRaw<Summary[]>`SELECT brand,product,supplier,segment,currency,count(*)::int AS count,
        ${aggregate}::text AS value,sum(base)::text AS base FROM (${records}) filtered
        GROUP BY brand,product,supplier,segment,currency ORDER BY brand,product,supplier,segment,currency`;
    if (q.charts && (q.report === 'support' || q.report === 'revenue' || q.report === 'markup')) {
        const dayMs = 86400000;
        const end = Math.min(through.getTime() - 1, asOf.getTime());
        const days = Math.max(0, Math.floor((end - from.getTime()) / dayMs) + 1);
        const daysPerPoint = days <= 62 ? 1 : 7 * Math.ceil(days / (62 * 7));
        const isoDayAt = (index: number) => new Date(from.getTime() + index * dayMs).toISOString().slice(0, 10);
        const periods = Array.from({ length: Math.ceil(days / daysPerPoint) }, (_, i) => ({
            from: isoDayAt(i * daysPerPoint),
            to: isoDayAt(Math.min(days, (i + 1) * daysPerPoint) - 1),
        }));
        if (q.report === 'revenue' || q.report === 'markup') {
            const totals = prisma.$queryRaw<{ currency: string; bucket: number; amount: string | null }[]>`
                SELECT currency, (((at AT TIME ZONE 'UTC')::date - ${q.from}::date) / ${daysPerPoint}::int) AS bucket,
                    CASE WHEN count(value)=count(*) THEN sum(value)::text END AS amount
                FROM (${records}) filtered WHERE currency<>'' GROUP BY currency, bucket ORDER BY currency,bucket`;
            const [groups, rows] = await prisma.$transaction([summary, totals], { isolationLevel: 'RepeatableRead' });
            const currencies = new Map<string, (string | null)[]>();
            for (const row of rows) {
                const amounts = currencies.get(row.currency) ?? Array<string | null>(periods.length).fill('0');
                amounts[row.bucket] = row.amount;
                currencies.set(row.currency, amounts);
            }
            const sales = Array.from(currencies, ([currency, amounts]) => ({
                currency,
                daysPerPoint,
                periods: periods.map((p, i) => ({ ...p, amount: amounts[i] })),
            }));
            return { groups, asOf, sales };
        }
        const [groups, rows] = await prisma.$transaction(
            [summary, supportActivityQuery(q, from, through, asOf, daysPerPoint)],
            { isolationLevel: 'RepeatableRead' },
        );
        const counts = new Map(rows.filter((r) => r.kind === 'volume').map((r) => [Number(r.key), r.count]));
        const volume = periods.map((p, i) => ({ ...p, count: counts.get(i) ?? 0 }));
        const topics = rows.filter((r) => r.kind === 'topic').map(({ key, count }) => ({ key, count }));
        return { groups, asOf, activity: { daysPerPoint, volume, topics } };
    }
    return { groups: await summary, asOf };
}
