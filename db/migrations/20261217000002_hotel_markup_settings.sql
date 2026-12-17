-- migrate:up
CREATE TABLE hotel_markup_settings (
    brand text PRIMARY KEY CHECK (brand IN ('CheapestGo','AirangGo')),
    enabled boolean NOT NULL
);
-- Before administrators could switch markup off, every prebook used the enabled policy.
ALTER TABLE hotel_prebook_quotes ADD COLUMN markup_enabled boolean NOT NULL DEFAULT true;

-- migrate:down
ALTER TABLE hotel_prebook_quotes DROP COLUMN markup_enabled;
DROP TABLE hotel_markup_settings;
