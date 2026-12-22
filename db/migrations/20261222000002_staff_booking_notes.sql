-- migrate:up
-- Notes staff leave on any booking — hotel, flight or a failed attempt — for the next person.
-- Never shown to the traveller.
CREATE TABLE staff_booking_notes (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_source text        NOT NULL CHECK (booking_source IN ('bookings','hotel_bookings','flight_bookings','booking_sessions','golf_bookings')),
    booking_id     uuid        NOT NULL,
    note           text        NOT NULL CHECK (length(note) BETWEEN 1 AND 2000),
    author_id      uuid,
    author_email   text,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_booking_notes_booking_idx ON staff_booking_notes (booking_source, booking_id, created_at);

-- migrate:down
DROP TABLE staff_booking_notes;
