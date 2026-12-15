-- migrate:up
-- PostgreSQL publishes NOTIFY only after commit. Duplicate wakeups in a
-- transaction may coalesce because the delivery rows themselves are durable.
CREATE FUNCTION notify_discord_chat_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('discord_chat_' || NEW.brand, '');
    RETURN NEW;
END $$;

CREATE TRIGGER discord_chat_wakeup AFTER INSERT ON discord_deliveries
    FOR EACH ROW WHEN (NEW.channel = 'chats')
    EXECUTE FUNCTION notify_discord_chat_delivery();

-- migrate:down
DROP TRIGGER discord_chat_wakeup ON discord_deliveries;
DROP FUNCTION notify_discord_chat_delivery();
