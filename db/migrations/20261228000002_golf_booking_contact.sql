-- migrate:up
-- Golf bookings: how to reach the lead player, and who else is playing (CONTEXT.md, "Golf Booking").
--
-- The team confirms every request with the course by hand, and a course wants a number to reach the
-- group on the day and, often, every player's name on its sheet. `contact_phone` is the number as the
-- customer gave it, dial code first. `player_names` are the other players, in the order given; the lead
-- player stays in `lead_name`. Both are optional: older clients send neither, and a group may not know
-- every name when it books.
--
-- Additive only, and re-running it by hand is harmless.

ALTER TABLE golf_bookings ADD COLUMN IF NOT EXISTS contact_phone text;
ALTER TABLE golf_bookings ADD COLUMN IF NOT EXISTS player_names text[] NOT NULL DEFAULT '{}';

ALTER TABLE golf_bookings DROP CONSTRAINT IF EXISTS golf_bookings_player_names_check;
ALTER TABLE golf_bookings ADD CONSTRAINT golf_bookings_player_names_check
    CHECK (cardinality(player_names) <= 3);

-- migrate:down
ALTER TABLE golf_bookings DROP CONSTRAINT IF EXISTS golf_bookings_player_names_check;
ALTER TABLE golf_bookings DROP COLUMN IF EXISTS player_names;
ALTER TABLE golf_bookings DROP COLUMN IF EXISTS contact_phone;
