-- migrate:up
ALTER TABLE booking_sessions ADD COLUMN locale text;

-- migrate:down
ALTER TABLE booking_sessions DROP COLUMN locale;
