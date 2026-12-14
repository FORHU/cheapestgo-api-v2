import { getDuffelOrder } from '@/lib/flights/duffel';
import { ticketNumbersFrom } from '@/lib/flights/duffelTickets';
import { AppError } from '@/middleware/error.middleware';
import { findDuffelOrderId } from '@/repositories/adminBookings.repository';

export async function readStaffDuffelOrder(bookingId: string) {
    const orderId = await findDuffelOrderId(bookingId);
    if (!orderId) throw new AppError(404, 'This booking has no saved Duffel order.', 'DUFFEL_ORDER_MISSING');

    let order;
    try {
        order = await getDuffelOrder(orderId);
    } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 404) throw new AppError(404, 'Duffel could not find this order in the connected account.', 'DUFFEL_ORDER_NOT_FOUND');
        if (status === 429) throw new AppError(429, 'Duffel is receiving too many requests. Wait a moment before checking again.', 'DUFFEL_RATE_LIMIT');
        if (status === 401 || status === 403 || (err instanceof Error && err.message === 'DUFFEL_ACCESS_TOKEN not configured')) {
            throw new AppError(502, 'Duffel access is unavailable. Ask an administrator to check the connection.', 'DUFFEL_ACCESS');
        }
        throw new AppError(502, 'Duffel could not be reached. Try again shortly.', 'DUFFEL_UNAVAILABLE');
    }
    if (order?.id !== orderId || (order.documents != null && !Array.isArray(order.documents))) {
        throw new AppError(502, 'Duffel returned an unexpected order response. Try again shortly.', 'DUFFEL_RESPONSE');
    }

    const ticketCount = new Set(ticketNumbersFrom(order)).size;
    let status = 'booked';
    if (order.cancelled_at) status = 'cancelled';
    else if (ticketCount) status = 'ticketed';
    else if (order.payment_status?.awaiting_payment) status = 'awaiting_payment';

    return {
        status,
        ticketCount,
        airlineReference: order.booking_reference ?? null,
        orderedAt: order.created_at ?? null,
        cancelledAt: order.cancelled_at ?? null,
        checkedAt: new Date().toISOString(),
    };
}
