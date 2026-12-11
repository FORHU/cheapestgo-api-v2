-- The language the customer was reading when they booked.
--
-- Nothing recorded this. `users`, `bookings`, `hotel_bookings` and `booking_sessions` all had
-- no locale column, and the only `locale` anywhere in api-v2 was a destination-autocomplete
-- query parameter — so the server could not know what language to address anyone in, and every
-- confirmation email and receipt went out in English regardless of brand or reader.
--
-- The browser already knows: the locale is in the URL path (`/ko/checkout`), and app-v2's
-- routing defines en | ko | ja | zh. This is where it comes to rest.
--
-- Nullable, and deliberately not defaulted to 'en'. A booking taken before this existed did not
-- record a language, which is a different fact from one taken in English, and the documents
-- fall back to English either way. Defaulting would erase the distinction and make it impossible
-- to tell how much of the back catalogue is genuinely English-speaking.
--
-- Text rather than an enum: the set belongs to app-v2's routing table and will grow there first.
-- A value the API does not recognise is stored as null by the writer rather than rejected.

-- migrate:up
ALTER TABLE bookings        ADD COLUMN IF NOT EXISTS locale text;
ALTER TABLE flight_bookings ADD COLUMN IF NOT EXISTS locale text;

COMMENT ON COLUMN bookings.locale IS
    'BCP-47 language the customer was reading when they booked, e.g. ko. Null for bookings '
    'taken before this was recorded, and for an unrecognised value. Documents fall back to '
    'English.';
COMMENT ON COLUMN flight_bookings.locale IS
    'BCP-47 language the customer was reading when they booked. See bookings.locale.';

-- migrate:down
ALTER TABLE bookings        DROP COLUMN IF EXISTS locale;
ALTER TABLE flight_bookings DROP COLUMN IF EXISTS locale;
