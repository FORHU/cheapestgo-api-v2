import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingsService } from '@/services/bookings.service';
import emailRouter from '@/routes/email.route';

const mocks = vi.hoisted(() => ({
    booking: vi.fn(),
    snapshot: vi.fn(),
    send: vi.fn(),
    share: vi.fn(),
}));

vi.mock('@/config', () => ({ config: { SITE_URL: 'https://example.test' } }));
vi.mock('@/lib/prisma', () => ({ prisma: {
    bookings: { findFirst: mocks.booking, findUnique: mocks.booking },
    booking_policy_snapshots: { findUnique: mocks.snapshot },
} }));
vi.mock('@/lib/email/send', () => ({ sendTransactionalEmail: mocks.share }));
vi.mock('@/lib/email/mailer', () => ({ mailConfigured: () => true, sendMail: mocks.send }));

const id = 'a0000001-0000-4000-8000-000000000001';
const booking = {
    id, booking_id: 'DEMO-HOTEL', locale: 'ko', property_name: '東京 호텔', room_name: 'Twin',
    status: 'confirmed', holder_first_name: '김민지', holder_last_name: 'Park', holder_email: 'guest@example.test',
    check_in: new Date('2026-12-18T00:00:00Z'), check_out: new Date('2026-12-21T00:00:00Z'),
    created_at: new Date('2026-12-11T12:00:00Z'), guests_adults: 1, guests_children: 1,
    currency: 'USD', total_price: 313.19, policy_type: 'tiered',
    booking_policy_snapshots_booking_policy_snapshots_booking_idTobookings: {
        free_cancel_deadline: new Date('2026-12-11T16:00:00Z'), summary: 'Refundable rate',
        policy_tiers: [{ cancel_deadline: new Date('2026-12-12T16:00:00Z'), penalty_type: 'percent', penalty_amount: 25 }],
    },
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.booking.mockResolvedValue(booking);
    mocks.snapshot.mockResolvedValue(booking.booking_policy_snapshots_booking_policy_snapshots_booking_idTobookings);
    mocks.share.mockResolvedValue({ success: true });
    mocks.send.mockResolvedValue({ ok: true, id: 'fixture' });
});

describe('copies of the original hotel confirmation', () => {
    it('shares the stored language, deadline and receipt reference', async () => {
        await new BookingsService().share('owner', id, 'companion@example.test');
        expect(mocks.share).toHaveBeenCalledWith(expect.objectContaining({
            to: 'companion@example.test', subject: '예약 확인 — 東京 호텔', receipt: { bookingId: id, type: 'hotel' },
        }));
        const html = mocks.share.mock.calls[0][0].html;
        expect(html).toContain('<html lang="ko">');
        expect(html).toContain('무료로 취소');
        expect(html).toContain('US$313.19');
        expect(html).not.toContain('US$313.19 USD');
    });

    it('resends the localized detailed confirmation with a real, font-embedded PDF', async () => {
        const route = emailRouter.stack.find(layer => layer.route?.path === '/')!.route!;
        const send = route.stack[route.stack.length - 1].handle;
        const res = { json: vi.fn() };
        const next = vi.fn();
        await send({ user: { sub: 'owner', email: booking.holder_email }, body: { type: 'booking_confirmation', bookingId: id } } as never, res as never, next);
        expect(next).not.toHaveBeenCalled();
        const mail = mocks.send.mock.calls[0][0];
        expect(mail.subject).toContain('예약 확정 — 東京 호텔');
        expect(mail.html).toContain('<html lang="ko">');
        expect(mail.html).toContain('25%');
        expect(mail.html).toContain('어린이 1명');
        expect(mail.html).not.toContain('Free cancellation until');
        const pdf = Buffer.from(mail.attachments[0].content, 'base64').toString('latin1');
        expect(pdf).toMatch(/\/BaseFont\s+\/[A-Z]+\+NotoSansCJKkr-Regular/);
        expect(pdf).toMatch(/\/BaseFont\s+\/[A-Z]+\+NotoSansCJKkr-Bold/);
    });
});
