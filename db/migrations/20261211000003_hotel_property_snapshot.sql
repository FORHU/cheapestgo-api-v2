-- The property as it was when the booking was made.
--
-- Every document a guest keeps — the confirmation email, the receipt, the voucher they carry to
-- a front desk — reads the hotel's address, phone and desk hours out of `hotel_content`. That
-- table is a catalogue: shared, mutable, and filled by three different jobs that write different
-- columns. The bulk portfolio sync writes 1.27M rows with no contact details at all; the job that
-- does fetch them covers the thirty most-searched cities. So a booked hotel can sit there for a
-- month with a null phone number and nothing will ever fill it.
--
-- CG-EK8YNF was exactly that: TravelgateX had the telephone and both schedules the whole time —
-- confirmed by querying it live on 2026-12-11 — and the guest's voucher printed a hotel name and
-- nothing else, the day before he checked in.
--
-- Enriching the catalogue would not fix it. A catalogue row can change under a booking: a
-- re-sync, a delisting, or the hotel changing its number silently rewrites what a past guest was
-- told. A booking is a contract at a point in time and its paperwork has to hold still. This is
-- the same rule the cancellation terms already follow (ADR-0023), applied to the property.
--
-- Nullable on purpose: bookings taken before this exists have none, and every reader falls back
-- to `hotel_content` and then to showing less. A missing phone number must never be an error.

-- migrate:up
ALTER TABLE hotel_bookings ADD COLUMN IF NOT EXISTS property_snapshot jsonb;

COMMENT ON COLUMN hotel_bookings.property_snapshot IS
    'The property as the supplier described it when this booking was made: address, phone, '
    'email, check-in/check-out schedule, coordinates. Read in preference to hotel_content by '
    'every guest-facing document, because the catalogue can change under a booking.';

-- migrate:down
ALTER TABLE hotel_bookings DROP COLUMN IF EXISTS property_snapshot;
