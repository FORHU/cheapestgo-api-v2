import { prisma } from '@/lib/prisma';
import { propertyContact } from '@/lib/hotels/propertyContact';
import { BookingsRepository } from '@/repositories/bookings.repository';
import { AppError } from '@/middleware/error.middleware';
import { checkName } from '@/lib/users/names';
import { canonicalBrandName, fromNoReply } from '@/lib/brand';
import { escapeHtml } from '@/lib/html';
import { sendTransactionalEmail } from '@/lib/email/send';
import { mailConfigured, sendMail } from '@/lib/email/mailer';
import { bookedHotelPhoto } from '@/lib/receipts/bookingPhotos';
import { buildHotelConfirmationHtml } from '@/lib/email/templates';
import { policyEmailText } from '@/lib/email/policyText';

/** Deliberately plain: the address is proven by the mail arriving, not by a regex. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Long enough for any real request to a hotel; short enough not to be a document. */
const REMARKS_MAX_LENGTH = 1000;

export class BookingsService {
    private repo = new BookingsRepository();

    /**
     * Change the contact details and special requests on a hotel booking (ported from v1's
     * `amendBooking`). A local change only: nothing about the stay is re-quoted, so nothing is
     * sent to the supplier.
     *
     * Three things the old route did not do, each of which mattered:
     *  - **It validated nothing.** A blank name or `not-an-email` was stored, and the address a
     *    booking's confirmation and cancellation emails go to is exactly the one field that must
     *    be real. v1 required all three.
     *  - **It capped nothing.** The holder name is the same kind of field as the profile name
     *    that was once saved at 13,708 characters (QA BG-9), and gets the same 30-character cap.
     *  - **It put what the customer typed straight into an email to whatever address they
     *    typed.** That is a way to send arbitrary HTML, links included, from the brand's own
     *    no-reply domain to anyone. Everything is escaped now, and sent under the brand the
     *    booking was made on rather than a literal CheapestGo.
     */
    async amend(userId: string, input: {
        bookingId: string;
        firstName: string;
        lastName:  string;
        email:     string;
        remarks?:  string | null;
    }) {
        const first = checkName(input.firstName ?? '', 'First name');
        if (!first.ok) throw new AppError(400, first.error!, 'VALIDATION_ERROR');
        const last = checkName(input.lastName ?? '', 'Last name');
        if (!last.ok) throw new AppError(400, last.error!, 'VALIDATION_ERROR');

        const email = String(input.email ?? '').trim();
        if (!EMAIL.test(email)) throw new AppError(400, 'Valid email required', 'VALIDATION_ERROR');

        const remarks = input.remarks == null ? null : String(input.remarks).slice(0, REMARKS_MAX_LENGTH);

        const before = await this.repo.findAmendable(input.bookingId);
        if (!before) throw new AppError(404, 'Booking not found', 'NOT_FOUND');
        if (before.user_id !== userId) throw new AppError(403, 'Not authorized to modify this booking', 'FORBIDDEN');

        await this.repo.amendContact(input.bookingId, { firstName: first.value, lastName: last.value, email, remarks });

        this.repo.notifyAdmins('Booking Amended', `Booking ${input.bookingId} contact details were changed by the guest.`);

        const previous = {
            firstName: before.holder_first_name ?? '',
            lastName:  before.holder_last_name ?? '',
            email:     before.holder_email ?? '',
            remarks:   before.special_requests ?? null,
        };
        this.sendAmendmentEmail({
            to:        email,
            bookingId: input.bookingId,
            hotelName: before.property_name ?? '',
            guestName: `${first.value} ${last.value}`.trim(),
            next:      { firstName: first.value, lastName: last.value, email, remarks },
            previous,
        }).catch((err) => console.error('[amend] Email error:', err?.message));

        return {
            success: true,
            data: {
                bookingId:     input.bookingId,
                status:        'confirmed',
                dbId:          before.id,
                propertyImage: before.property_image ?? undefined,
                roomName:      before.room_name ?? undefined,
                checkIn:       before.check_in ?? undefined,
                checkOut:      before.check_out ?? undefined,
                adults:        before.guests_adults ?? undefined,
                children:      before.guests_children ?? undefined,
                previous,
            },
        };
    }

    /** What changed, before and after, every value escaped. */
    private async sendAmendmentEmail(p: {
        to: string; bookingId: string; hotelName: string; guestName: string;
        next:     { firstName: string; lastName: string; email: string; remarks: string | null };
        previous: { firstName: string; lastName: string; email: string; remarks: string | null };
    }) {
        if (!mailConfigured()) return;

        const rows: [string, string, string][] = [];
        const was = `${p.previous.firstName} ${p.previous.lastName}`.trim();
        const now = `${p.next.firstName} ${p.next.lastName}`.trim();
        if (was !== now) rows.push(['Guest name', was, now]);
        if (p.previous.email !== p.next.email) rows.push(['Email', p.previous.email, p.next.email]);
        if ((p.previous.remarks ?? '') !== (p.next.remarks ?? '')) rows.push(['Special requests', p.previous.remarks ?? '—', p.next.remarks ?? '—']);

        const brand = canonicalBrandName(process.env.BRAND_NAME ?? process.env.NEXT_PUBLIC_BRAND_NAME);
        const diff = rows.length
            ? `<table style="border-collapse:collapse;margin:16px 0;width:100%">${rows.map(([label, from, to]) =>
                `<tr><td style="padding:6px 8px;color:#64748b;font-size:13px">${escapeHtml(label)}</td>`
                + `<td style="padding:6px 8px;color:#94a3b8;font-size:13px;text-decoration:line-through">${escapeHtml(from)}</td>`
                + `<td style="padding:6px 8px;color:#1e293b;font-size:13px;font-weight:600">${escapeHtml(to)}</td></tr>`).join('')}</table>`
            : '';

        const sent = await sendMail({
            from:    fromNoReply(),
            to:      p.to,
            subject: `Booking Updated — #${p.bookingId}`,
            html: `<p>Hi ${escapeHtml(p.guestName)},</p>`
                + `<p>Your booking <strong>${escapeHtml(p.bookingId)}</strong> at <strong>${escapeHtml(p.hotelName)}</strong> has been updated.</p>`
                + diff
                + `<p style="color:#94a3b8;font-size:12px">&copy; ${new Date().getFullYear()} ${escapeHtml(brand)}</p>`,
        });
        if (!sent.ok) console.error(`[bookings] Amendment email for ${p.bookingId} not sent:`, sent.error);
    }

    async list(userId: string, tripType?: 'flight' | 'hotel') {
        const rows = await this.repo.listForUser(userId, tripType);
        return { success: true, data: rows };
    }

    async getDetails(bookingId: string, userId: string) {
        const booking = await this.repo.findByIdForUser(bookingId, userId);
        if (!booking) throw new AppError(404, 'Booking not found', 'NOT_FOUND');

        // Build structured cancellation policy from stored data (same as v1 TGX path)
        const isRefundable = booking.policy_type === 'free_cancellation';
        const stored = booking.cancellation_policy as any;
        const cancellationPolicies = stored ?? {
            refundableTag:    isRefundable ? 'RFN' : 'NRFN',
            cancelPolicyInfos: [],
        };

        return {
            success: true,
            data: {
                bookingId:    booking.booking_id,
                status:       booking.status ?? 'confirmed',
                provider:     booking.provider,
                propertyName: booking.property_name,
                propertyImage: booking.property_image,
                roomName:     booking.room_name,
                checkIn:      booking.check_in,
                checkOut:     booking.check_out,
                adults:       booking.guests_adults,
                children:     booking.guests_children,
                totalPrice:   Number(booking.total_price),
                currency:     booking.currency,
                holderFirstName: booking.holder_first_name,
                holderLastName:  booking.holder_last_name,
                holderEmail:     booking.holder_email,
                specialRequests: booking.special_requests,
                policyType:      booking.policy_type,
                cancellationPolicies,
                createdAt:    booking.created_at,
            },
        };
    }

    // ── Saved trips ───────────────────────────────────────────────────────────

    async getSavedTrips(userId: string) {
        return this.repo.getSavedTrips(userId);
    }

    /**
     * Shortlists a hotel or a flight. See mobile ADR-0004.
     *
     * **What is saved is the thing, not the price.** A hotel is named by its `hotelId`, never
     * by the rate that happened to be on screen: an Offer is a price for given dates and
     * lapses, while a shortlist is for coming back to weeks later. A flight keeps the
     * `provider` + `offerId` pair V2 already matches on.
     *
     * Hearting something twice is the same heart, not a second row — a client that lost its
     * answer and retried must not end up with the hotel listed twice.
     */
    async saveTrip(userId: string, data: {
        type:      'hotel' | 'flight';
        title:     string;
        subtitle?: string | null;
        price?:    number | null;
        currency?: string;
        imageUrl?: string | null;
        deepLink:  string;
        snapshot:  Record<string, unknown>;
    }) {
        const hotelId = typeof data.snapshot.hotelId === 'string' ? data.snapshot.hotelId : undefined;
        const offerId = typeof data.snapshot.offerId === 'string' ? data.snapshot.offerId : undefined;
        const provider = typeof data.snapshot.provider === 'string' ? data.snapshot.provider : undefined;

        if (data.type === 'hotel' && !hotelId) {
            throw new AppError(400, 'A saved stay needs snapshot.hotelId', 'VALIDATION_ERROR');
        }
        if (data.type === 'flight' && !offerId) {
            throw new AppError(400, 'A saved flight needs snapshot.offerId', 'VALIDATION_ERROR');
        }

        const existing = await this.repo.findSavedTrip(userId, { hotelId, provider, offerId });
        if (existing) return existing;

        return this.repo.saveTrip({ userId, ...data });
    }

    async deleteSavedTrip(id: string, userId: string) {
        const result = await this.repo.deleteSavedTrip(id, userId);
        if (!result.count) throw new AppError(404, 'Saved trip not found', 'NOT_FOUND');
        return { success: true };
    }

    // ── Price alerts ──────────────────────────────────────────────────────────

    async getPriceAlerts(userId: string) {
        return this.repo.getPriceAlerts(userId);
    }

    async createPriceAlert(userId: string, data: {
        origin?:     string;
        destination: string;
        targetPrice: number;
        currency:    string;
        tripType:    string;
        details?:    any;
    }) {
        return this.repo.createPriceAlert({ userId, ...data });
    }

    async deletePriceAlert(id: string, userId: string) {
        await this.repo.deletePriceAlert(id, userId);
        return { success: true };
    }

    /**
     * Send a booking confirmation to an address the traveller names.
     *
     * A deliberate resend, so it skips the dedup guard that stops the *automatic*
     * post-booking mail firing twice — that guard exists to protect against a retry, not
     * to stop someone forwarding their own confirmation to whoever they are travelling
     * with. Nothing is written to the email log for the same reason: this is not the
     * booking's confirmation, it is a copy of it.
     *
     * The address is not validated against the account on purpose. The whole point is to
     * reach a companion, an assistant or a front desk.
     */
    async share(userId: string, bookingRowId: string, to: string) {
        const booking = await this.repo.findByRowIdForUser(bookingRowId, userId);
        if (!booking) throw new AppError(404, 'Booking not found', 'NOT_FOUND');

        const nights = Math.max(1, Math.round(
            (new Date(booking.check_out).getTime() - new Date(booking.check_in).getTime()) / 86_400_000,
        ));

        // The same property details and reservation number the original confirmation carries.
        // A forwarded copy that drops them is worse than the original at the one job it has:
        // telling whoever is travelling where to go and what the hotel knows it as.
        const meta = (booking.provider_metadata ?? {}) as { hotelCode?: string | null; supplierRef?: string | null; board?: string | null };
        const property = await propertyContact(meta.hotelCode);

        // The deadline was hardcoded to null here, so a shared copy of a refundable booking
        // printed the vaguer sentence with no date on it while the original named one.
        // try/catch, not .catch: reaching a model the generated client does not have throws
        // synchronously, and a shared copy must not fail over a missing deadline.
        let freeCancelDeadline: Date | null = null;
        try {
            const snapshot = booking.booking_id
                ? await prisma.booking_policy_snapshots.findUnique({
                    where:  { booking_id: booking.booking_id },
                    select: { free_cancel_deadline: true },
                })
                : null;
            freeCancelDeadline = snapshot?.free_cancel_deadline ?? null;
        } catch (err: any) {
            console.error('[share] could not read the policy snapshot:', err?.message);
        }

        const result = await sendTransactionalEmail({
            bookingId: booking.booking_id,
            to,
            subject:   `Booking Confirmation — ${booking.property_name || 'your stay'}`,
            emailType: 'confirmation',
            metadata:  { shared: true, byUserId: userId },
            allowDuplicate: true,
            receipt:   { bookingId: booking.id, type: 'hotel' },
            html: buildHotelConfirmationHtml({
                brand:           booking.source_brand,
                bookingRef:      booking.booking_id ?? booking.id,
                bookingDbId:     booking.id,
                guestName:       `${booking.holder_first_name ?? ''} ${booking.holder_last_name ?? ''}`.trim(),
                propertyName:    booking.property_name ?? '',
                propertyImage:   await bookedHotelPhoto(booking.property_image, meta.hotelCode ?? booking.hotel_id),
                locale:            booking.locale,
                propertyAddress:   property.address,
                propertyPhone:     property.phone,
                checkInTime:       property.checkInTime,
                checkOutTime:      property.checkOutTime,
                supplierReference: meta.supplierRef ?? null,
                board:             meta.board ?? null,
                roomName:        booking.room_name ?? '',
                checkIn:         booking.check_in.toISOString().slice(0, 10),
                checkOut:        booking.check_out.toISOString().slice(0, 10),
                nights,
                adults:          booking.guests_adults ?? undefined,
                children:        booking.guests_children ?? undefined,
                totalPrice:      Number(booking.charged_price ?? booking.total_price),
                currency:        booking.currency ?? 'PHP',
                discountAmount:  Number(booking.discount_amount ?? 0),
                policyText:      policyEmailText({
                    policyType:         (booking.policy_type as never) ?? 'non_refundable',
                    freeCancelDeadline,
                }, booking.locale),
                specialRequests: booking.special_requests,
            }),
        });

        if (!result.success) throw new AppError(502, 'Could not send the confirmation just now.', 'EMAIL_FAILED');
        return { success: true, sentTo: to };
    }

}
