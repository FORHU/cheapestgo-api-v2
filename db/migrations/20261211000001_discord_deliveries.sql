-- migrate:up
-- Only an explicitly configured dispatcher activates a channel. Installing the schema
-- alone therefore never accumulates historical sales to announce at first setup.
CREATE TABLE discord_channels (
    brand text NOT NULL CHECK (brand IN ('cheapestgo', 'airanggo')),
    channel text NOT NULL CHECK (channel IN ('bookings', 'chats')),
    PRIMARY KEY (brand, channel)
);
CREATE TABLE discord_destinations (
    webhook_id text PRIMARY KEY,
    available_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE discord_deliveries (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    brand text NOT NULL,
    channel text NOT NULL,
    event_key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('confirmed', 'review', 'requested', 'chat')),
    product text NOT NULL CHECK (product IN ('Hotel', 'Flight', 'Golf', 'Support')),
    reference text NOT NULL,
    record_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    available_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    delivered_at timestamptz,
    FOREIGN KEY (brand, channel) REFERENCES discord_channels,
    UNIQUE (brand, channel, event_key)
);
CREATE INDEX discord_deliveries_pending ON discord_deliveries (brand, channel, available_at, id) WHERE delivered_at IS NULL;
ALTER TABLE hotel_bookings ADD COLUMN source_brand text;
ALTER TABLE golf_bookings ADD COLUMN source_brand text;
ALTER TABLE booking_sessions ADD COLUMN source_brand text;
ALTER TABLE support_conversations ADD COLUMN discord_guest_turn boolean NOT NULL DEFAULT false;

CREATE FUNCTION discord_brand(raw_brand text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE lower(trim(raw_brand)) WHEN 'cheapestgo' THEN 'cheapestgo'
        WHEN 'airanggo' THEN 'airanggo' WHEN 'geomeego' THEN 'airanggo' END
$$;

CREATE FUNCTION discord_booking_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    product_name text;
    event_kind text;
    ref text;
    raw_brand text;
    destination text;
    identity_key text;
    record uuid := NEW.id;
BEGIN
    IF NOT EXISTS (SELECT FROM discord_channels WHERE channel = 'bookings') THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' THEN
        IF TG_TABLE_NAME = 'booking_sessions' THEN
            IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.lifecycle_status IS NOT DISTINCT FROM OLD.lifecycle_status THEN RETURN NEW; END IF;
        ELSIF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW;
        END IF;
    END IF;
    CASE TG_TABLE_NAME
    WHEN 'booking_sessions' THEN
        product_name := 'Flight'; ref := NEW.booking_reference; raw_brand := NEW.source_brand;
        IF NEW.lifecycle_status = 'NEEDS_REVIEW' OR (NEW.status = 'failed' AND NEW.payment_intent_id IS NOT NULL AND NEW.capture_method = 'automatic') THEN event_kind := 'review';
        ELSIF NEW.lifecycle_status = 'CONFIRMED' THEN event_kind := 'confirmed'; END IF;
    WHEN 'flight_bookings' THEN
        product_name := 'Flight'; raw_brand := NEW.source_brand; ref := NEW.booking_reference;
        record := coalesce(NEW.session_id, NEW.id);
        raw_brand := coalesce((SELECT source_brand FROM booking_sessions WHERE id = NEW.session_id), raw_brand);
        IF NEW.status IN ('confirmed', 'ticketed', 'awaiting_ticket', 'pnr_created') THEN
            -- A manual flight is confirmed only after the complete sale was recorded.
            IF EXISTS (SELECT FROM booking_sessions WHERE id = NEW.session_id AND lifecycle_status IN ('SUPPLIER_BOOKING','NEEDS_REVIEW')) THEN RETURN NEW; END IF;
            event_kind := 'confirmed';
        END IF;
    WHEN 'hotel_bookings' THEN
        IF TG_OP = 'UPDATE' AND OLD.status = 'CANCEL_REQUESTED' AND NEW.status = 'CONFIRMED' THEN RETURN NEW; END IF;
        product_name := 'Hotel'; ref := NEW.booking_reference; raw_brand := NEW.source_brand;
        IF NEW.status = 'NEEDS_REVIEW' THEN event_kind := 'review';
        ELSIF NEW.status = 'CONFIRMED' THEN event_kind := 'confirmed'; END IF;
        identity_key := coalesce(NEW.payment_intent_id, ref);
    WHEN 'bookings' THEN
        product_name := 'Hotel'; ref := coalesce(NEW.booking_reference, NEW.booking_id); raw_brand := NEW.source_brand;
        IF NEW.status = 'confirmed' THEN
            IF EXISTS (SELECT FROM hotel_bookings h WHERE h.booking_reference IN (NEW.booking_id, NEW.booking_reference) OR h.payment_intent_id = NEW.payment_intent_id) THEN RETURN NEW; END IF;
            event_kind := 'confirmed';
        END IF;
        identity_key := coalesce(NEW.payment_intent_id, ref);
    WHEN 'golf_bookings' THEN
        product_name := 'Golf'; ref := NEW.reference; raw_brand := NEW.source_brand;
        IF NEW.status = 'requested' THEN event_kind := 'requested';
        ELSIF NEW.status = 'confirmed' THEN event_kind := 'confirmed'; END IF;
    END CASE;
    -- Attempt and golf references are minted by brand. Never infer the tenant from the cron host.
    destination := discord_brand(raw_brand);
    IF nullif(trim(raw_brand), '') IS NULL AND ref ~ '^(CG|GG)-[0-9A-HJKMNP-TV-Z]{6}$' THEN
        destination := CASE left(ref, 2) WHEN 'GG' THEN 'airanggo' ELSE 'cheapestgo' END;
    END IF;
    IF event_kind IS NULL OR destination IS NULL OR (ref LIKE 'GG-%' AND destination <> 'airanggo')
       OR (ref LIKE 'CG-%' AND destination <> 'cheapestgo')
       OR NOT EXISTS (SELECT FROM discord_channels c WHERE c.brand = destination AND c.channel = 'bookings') THEN RETURN NEW; END IF;
    INSERT INTO discord_deliveries (brand, channel, event_key, kind, product, reference, record_id)
    VALUES (destination, 'bookings', concat_ws('/', product_name, coalesce(identity_key, record::text), event_kind), event_kind, product_name,
            CASE WHEN ref ~ '^(CG|GG)-[0-9A-HJKMNP-TV-Z]{6}$' THEN ref ELSE record::text END, record)
    ON CONFLICT (brand, channel, event_key) DO NOTHING;
    RETURN NEW;
END $$;
CREATE TRIGGER discord_flight_attempt AFTER INSERT OR UPDATE OF status, lifecycle_status ON booking_sessions FOR EACH ROW EXECUTE FUNCTION discord_booking_transition();
CREATE TRIGGER discord_flight_sale AFTER INSERT OR UPDATE OF status ON flight_bookings FOR EACH ROW EXECUTE FUNCTION discord_booking_transition();
CREATE TRIGGER discord_hotel_attempt AFTER INSERT OR UPDATE OF status ON hotel_bookings FOR EACH ROW EXECUTE FUNCTION discord_booking_transition();
CREATE TRIGGER discord_hotel_sale AFTER INSERT OR UPDATE OF status, source_brand ON bookings FOR EACH ROW EXECUTE FUNCTION discord_booking_transition();
CREATE TRIGGER discord_golf AFTER INSERT OR UPDATE OF status ON golf_bookings FOR EACH ROW EXECUTE FUNCTION discord_booking_transition();

CREATE FUNCTION discord_chat_turn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ref text; destination text;
BEGIN
    IF NEW.sender_type NOT IN ('agent', 'guest') OR NOT EXISTS (SELECT FROM discord_channels WHERE channel = 'chats') THEN RETURN NEW; END IF;
    -- The conditional update serializes concurrent messages for one conversation. An AI
    -- answer, translation or internal note never rearms the next customer notification.
    UPDATE support_conversations SET discord_guest_turn = (NEW.sender_type = 'guest')
    WHERE id = NEW.conversation_id AND EXISTS (
        SELECT FROM discord_channels c WHERE c.brand = discord_brand(source_brand) AND c.channel = 'chats'
    ) AND discord_guest_turn <> (NEW.sender_type = 'guest') RETURNING reference, discord_brand(source_brand) INTO ref, destination;
    IF FOUND AND NEW.sender_type = 'guest' THEN
        INSERT INTO discord_deliveries (brand, channel, event_key, kind, product, reference, record_id)
        VALUES (destination, 'chats', NEW.id::text, 'chat', 'Support', CASE WHEN ref ~ '^CS-[0-9A-HJKMNP-TV-Z]{6}$' THEN ref ELSE NEW.conversation_id::text END, NEW.conversation_id);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER discord_chat AFTER INSERT ON support_messages FOR EACH ROW EXECUTE FUNCTION discord_chat_turn();

-- migrate:down
DROP TRIGGER discord_chat ON support_messages;
DROP TRIGGER discord_golf ON golf_bookings;
DROP TRIGGER discord_hotel_sale ON bookings;
DROP TRIGGER discord_hotel_attempt ON hotel_bookings;
DROP TRIGGER discord_flight_sale ON flight_bookings;
DROP TRIGGER discord_flight_attempt ON booking_sessions;
DROP FUNCTION discord_chat_turn(), discord_booking_transition(), discord_brand(text);
ALTER TABLE support_conversations DROP COLUMN discord_guest_turn;
ALTER TABLE hotel_bookings DROP COLUMN source_brand;
ALTER TABLE golf_bookings DROP COLUMN source_brand;
ALTER TABLE booking_sessions DROP COLUMN source_brand;
DROP TABLE discord_deliveries, discord_channels, discord_destinations;
