-- migrate:up
ALTER TABLE support_messages ADD COLUMN source_brand text;

CREATE OR REPLACE FUNCTION discord_chat_turn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ref text; destination text;
BEGIN
    IF NEW.sender_type = 'agent' THEN
        UPDATE support_conversations SET discord_guest_turn = false
        WHERE id = NEW.conversation_id AND discord_guest_turn;
    ELSIF NEW.sender_type = 'guest' THEN
        -- Older API instances can still write during rollout. Only those messages
        -- lack the sending storefront and need the conversation's original brand.
        UPDATE support_conversations sc SET discord_guest_turn = true
        FROM discord_channels ch
        WHERE sc.id = NEW.conversation_id AND NOT sc.discord_guest_turn
          AND ch.channel = 'chats' AND ch.brand = discord_brand(coalesce(NEW.source_brand, sc.source_brand))
        RETURNING sc.reference, ch.brand INTO ref, destination;
        IF FOUND THEN
            INSERT INTO discord_deliveries (brand, channel, event_key, kind, product, reference, record_id)
            VALUES (destination, 'chats', NEW.id::text, 'chat', 'Support',
                    CASE WHEN ref ~ '^CS-[0-9A-HJKMNP-TV-Z]{6}$' THEN ref ELSE NEW.conversation_id::text END,
                    NEW.conversation_id);
        END IF;
    END IF;
    RETURN NEW;
END $$;

-- migrate:down
CREATE OR REPLACE FUNCTION discord_chat_turn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ref text; destination text;
BEGIN
    IF NEW.sender_type NOT IN ('agent', 'guest') OR NOT EXISTS (SELECT FROM discord_channels WHERE channel = 'chats') THEN RETURN NEW; END IF;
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
ALTER TABLE support_messages DROP COLUMN source_brand;
