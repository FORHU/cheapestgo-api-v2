import { prisma } from '@/lib/prisma';
import { AppError } from '@/middleware/error.middleware';
import { listAdminBookings } from '@/repositories/adminBookings.repository';
import { publicEmail } from '@/lib/users/accountEmail';

/**
 * One customer in one place: who they are, what they booked, what they asked support, and the
 * alerts, saved trips and promo codes the site keeps for them.
 *
 * Read-only. The actions staff can take (suspend, reactivate, switch an alert off) have their
 * own routes and their own audit rows.
 */
export async function customerProfile(userId: string) {
    const user = await prisma.users.findUnique({
        where: { id: userId },
        select: { id: true, email: true, first_name: true, last_name: true, role: true, created_at: true, banned_at: true },
    });
    if (!user) throw new AppError(404, 'Customer not found', 'NOT_FOUND');

    const [bookings, priceAlerts, savedTrips, conversations, vouchers] = await Promise.all([
        listAdminBookings(1, userId),
        prisma.price_alerts.findMany({
            where: { user_id: userId }, orderBy: { created_at: 'desc' }, take: 50,
            select: { id: true, origin: true, destination: true, cabin_class: true, adults: true, current_price: true,
                target_price: true, currency: true, is_active: true, last_checked_at: true, created_at: true },
        }),
        prisma.saved_trips.findMany({
            where: { user_id: userId }, orderBy: { created_at: 'desc' }, take: 50,
            select: { id: true, type: true, title: true, subtitle: true, price: true, currency: true, created_at: true },
        }),
        prisma.support_conversations.findMany({
            where: { user_id: userId }, orderBy: { created_at: 'desc' }, take: 20,
            select: { id: true, reference: true, status: true, created_at: true, last_message_at: true },
        }),
        prisma.voucher_usage.findMany({
            where: { user_id: userId }, orderBy: { used_at: 'desc' }, take: 20,
            select: { id: true, booking_id: true, discount_applied: true, currency: true, used_at: true,
                vouchers: { select: { code: true } } },
        }),
    ]);

    const num = (d: { toString(): string } | null) => (d == null ? null : Number(d.toString()));
    return {
        customer: {
            id: user.id, email: publicEmail(user.email),
            name: [user.first_name, user.last_name].filter(Boolean).join(' ') || publicEmail(user.email)?.split('@')[0] || 'No email on file',
            role: user.role, joined: user.created_at, status: user.banned_at ? 'banned' : 'active', bannedAt: user.banned_at,
        },
        bookings: { total: bookings.total, recent: bookings.bookings },
        priceAlerts: priceAlerts.map(a => ({ id: a.id, origin: a.origin, destination: a.destination, cabinClass: a.cabin_class,
            adults: a.adults, currentPrice: num(a.current_price), targetPrice: num(a.target_price), currency: a.currency,
            active: a.is_active, lastCheckedAt: a.last_checked_at, createdAt: a.created_at })),
        savedTrips: savedTrips.map(t => ({ id: t.id, type: t.type, title: t.title, subtitle: t.subtitle,
            price: num(t.price), currency: t.currency, createdAt: t.created_at })),
        conversations: conversations.map(c => ({ id: c.id, reference: c.reference, status: c.status,
            createdAt: c.created_at, lastMessageAt: c.last_message_at })),
        vouchersUsed: vouchers.map(v => ({ id: v.id, code: v.vouchers.code, bookingId: v.booking_id,
            discount: num(v.discount_applied), currency: v.currency, usedAt: v.used_at })),
    };
}
