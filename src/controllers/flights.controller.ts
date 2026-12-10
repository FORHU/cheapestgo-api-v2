import { workflowStep } from '@/lib/observability/workflow';
import { Request, Response, NextFunction } from 'express';
import { revalidateFlight } from '@/lib/flights/revalidate';
import { z } from 'zod';
import { FlightsService } from '@/services/flights.service';

const svc = new FlightsService();

/**
 * The currency the traveller picked, as the pricing function wants it. Optional — left out, a
 * flight is priced in the airline's own currency — and a code, not free text: it goes straight
 * to the exchange-rate lookup and on to Stripe.
 */
const displayCurrency = z.string().regex(/^[A-Za-z]{3}$/).transform((c) => c.toUpperCase()).optional();

const searchSchema = z.object({
    origin:        z.string(),
    destination:   z.string(),
    departureDate: z.string(),
    returnDate:    z.string().optional().nullable(),
    adults:        z.coerce.number().int().min(1).default(1),
    children:      z.coerce.number().int().min(0).default(0),
    infants:       z.coerce.number().int().min(0).default(0),
    cabinClass:    z.string().optional().default('economy'),
    tripType:      z.enum(['one-way', 'round-trip', 'multi-city']).optional().default('one-way'),
    segments:      z.array(z.any()).optional(),
    filters:       z.record(z.any()).optional(),
    /** Prices each result in this currency as well, in `displayPrice`. */
    currency:      displayCurrency,
});

export class FlightsController {

    search = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const body = searchSchema.parse(req.body);
            const { filters, currency, ...params } = body;
            const result = await svc.search(params as any, filters as any, currency);
            res.json(result);
        } catch (err) { next(err); }
    };

    /**
     * Is this fare still buyable at the price shown? Answered before the card is entered —
     * see revalidateFlight. Soft failures come back 200 with priceChanged false, because a
     * provider hiccup must not block a booking the order path can still complete.
     */
    revalidate = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await revalidateFlight(req.body ?? {});
            res.status(result.badRequest ? 400 : 200).json(result);
        } catch (err) { next(err); }
    };

    /** The offer being bought, for the checkout's summary of the flight. */
    offer = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const offerId  = z.string().min(1).parse(req.params.offerId);
            const tripType = z.enum(['one-way', 'round-trip', 'multi-city']).optional().parse(req.query.tripType);
            const currency = displayCurrency.parse(req.query.currency);
            res.json(await svc.getOffer(offerId, tripType, currency));
        } catch (err) { next(err); }
    };

    book = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await svc.book({
                ...req.body,
                // Validated here, since the body is otherwise handed on as it came.
                displayCurrency: displayCurrency.parse(req.body?.displayCurrency),
                userId: req.user!.sub,
            });
            res.json(result);
        } catch (err) { next(err); }
    };

    confirm = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { paymentIntentId, sessionId } = z.object({
                paymentIntentId: z.string(),
                sessionId:       z.string(),
            }).parse(req.body);
            const result = await svc.confirm(paymentIntentId, sessionId, req.user!.sub);
            workflowStep('confirmation', 'succeeded', paymentIntentId);
            res.json(result);
        } catch (err) { workflowStep('confirmation', err?.code === 'BOOKING_PROCESSING' ? 'pending' : 'failed'); next(err); }
    };

    bookingStatus = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const sessionId = z.string().parse(req.query.sessionId);
            const result = await svc.getBookingStatus(sessionId, req.user!.sub);
            res.json(result);
        } catch (err) { next(err); }
    };

    bags = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { offerId, passengerIds } = z.object({
                offerId:      z.string(),
                passengerIds: z.array(z.string()).optional().default([]),
            }).parse(req.body);
            const result = await svc.getBags(offerId, passengerIds);
            res.json(result);
        } catch (err) { next(err); }
    };

    seatMap = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { offerId, segments } = z.object({
                offerId:  z.string(),
                segments: z.array(z.object({ origin: z.string(), destination: z.string() })).optional(),
            }).parse(req.body);
            const result = await svc.getSeatMap(offerId, segments);
            res.json(result);
        } catch (err) { next(err); }
    };

    fareRules = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { fareSourceCode } = z.object({ fareSourceCode: z.string() }).parse(req.body);
            const result = await svc.getFareRules(fareSourceCode);
            res.json(result);
        } catch (err) { next(err); }
    };

    offerRefresh = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { rawOffer } = z.object({ rawOffer: z.record(z.any()) }).parse(req.body);
            const result = await svc.offerRefresh(rawOffer);
            res.json(result);
        } catch (err) { next(err); }
    };

    cancelQuote = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId } = z.object({ bookingId: z.string() }).parse(req.body);
            const result = await svc.cancelQuote(bookingId, req.user!.sub);
            res.json(result);
        } catch (err) { next(err); }
    };

    cancelBooking = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId, cancellationId } = z.object({
                bookingId:      z.string(),
                cancellationId: z.string().optional(),
            }).parse(req.body);
            const result = await svc.cancelBooking(bookingId, req.user!.sub, cancellationId);
            res.json(result);
        } catch (err) { next(err); }
    };

    /** The booking page asking whether its flight was cancelled at Duffel since it was stored. */
    refreshStatus = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId } = z.object({ bookingId: z.string() }).parse(req.body);
            const result = await svc.refreshStatus(bookingId, req.user!.sub);
            res.json(result);
        } catch (err) { next(err); }
    };

    priceCalendar = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const params = z.object({
                origin:      z.string(),
                destination: z.string(),
                year:        z.coerce.number().int(),
                month:       z.coerce.number().int().min(1).max(12),
                adults:      z.coerce.number().int().min(1).default(1),
                cabin:       z.string().optional().default('economy'),
                returnDate:  z.string().optional().nullable(),
                provider:    z.string().optional().nullable(),
            }).parse(req.query);
            const result = await svc.getPriceCalendar(params);
            res.json(result);
        } catch (err) { next(err); }
    };

    priceCalendarLive = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { origin, destination, adults = 1, cabin = 'economy', dates, returnDate, provider } =
                z.object({
                    origin:      z.string().regex(/^[A-Z]{3}$/),
                    destination: z.string().regex(/^[A-Z]{3}$/),
                    adults:      z.coerce.number().int().min(1).default(1),
                    cabin:       z.string().optional().default('economy'),
                    dates:       z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).min(1).max(7),
                    returnDate:  z.string().optional().nullable(),
                    provider:    z.string().optional().nullable(),
                }).parse(req.body);

            const result = await svc.getPriceCalendarLive({ origin, destination, adults, cabin, dates, returnDate, provider });
            res.json(result);
        } catch (err) { next(err); }
    };

    // ── Mystifly-only stubs (not available in v2 without Supabase edge functions) ──

    tripDetails = async (_req: Request, res: Response) => {
        res.status(503).json({ success: false, error: 'Trip details not available', code: 'MYSTIFLY_NOT_LIVE' });
    };

    ticketDisplay = async (_req: Request, res: Response) => {
        res.status(503).json({ success: false, error: 'Ticket display not available', code: 'MYSTIFLY_NOT_LIVE' });
    };

    bookingNote = async (_req: Request, res: Response) => {
        res.status(503).json({ success: false, error: 'Booking notes not available', code: 'MYSTIFLY_NOT_LIVE' });
    };
}
