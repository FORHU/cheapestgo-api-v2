-- migrate:up
-- Airline-initiated changes Duffel reports on an order (a retimed or cancelled flight). One row
-- per Duffel change, so a repeated webhook delivery updates the row it already wrote.
CREATE TABLE flight_schedule_changes (
    id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    duffel_change_id  text        NOT NULL UNIQUE,
    duffel_order_id   text        NOT NULL,
    flight_booking_id uuid        REFERENCES flight_bookings(id) ON DELETE SET NULL,
    -- The storefront whose Duffel account holds the order. Only that instance can act on it.
    brand             text,
    available_actions text[]      NOT NULL DEFAULT '{}',
    action_taken      text        CHECK (action_taken IN ('accepted', 'cancelled', 'changed')),
    action_taken_at   timestamptz,
    -- Compact slices: origin, destination, times and flight numbers. No passenger data.
    added             jsonb       NOT NULL DEFAULT '[]',
    removed           jsonb       NOT NULL DEFAULT '[]',
    detected_at       timestamptz NOT NULL,
    resolved_at       timestamptz,
    resolved_by       text,
    resolution_note   text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flight_schedule_changes_open_idx ON flight_schedule_changes (resolved_at, detected_at DESC);
CREATE INDEX flight_schedule_changes_booking_idx ON flight_schedule_changes (flight_booking_id);
CREATE INDEX flight_schedule_changes_order_idx ON flight_schedule_changes (duffel_order_id);

-- migrate:down
DROP TABLE flight_schedule_changes;
