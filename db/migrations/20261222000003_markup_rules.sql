-- migrate:up
-- Staff-managed markup rules. With no rule enabled, every price is what the environment's
-- markup settings give today. A rule replaces the rate, the flat fee and the cap for the
-- bookings it matches; the most specific matching rule wins.
CREATE TABLE markup_rules (
    id          uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    product     text          NOT NULL CHECK (product IN ('flight', 'hotel')),
    brand       text          CHECK (brand IN ('CheapestGo', 'AirangGo')),
    -- An IATA airport (3 letters) or an ISO country (2 letters). Flights only.
    origin      text          CHECK (origin ~ '^[A-Z]{2,3}$'),
    destination text          CHECK (destination ~ '^[A-Z]{2,3}$'),
    rate        numeric(6,4)  NOT NULL CHECK (rate >= 0 AND rate <= 0.5),
    flat_usd    numeric(6,2)  NOT NULL CHECK (flat_usd >= 0 AND flat_usd <= 50),
    cap         numeric(6,4)  NOT NULL CHECK (cap >= 0 AND cap <= 1),
    starts_at   timestamptz,
    ends_at     timestamptz,
    enabled     boolean       NOT NULL DEFAULT true,
    note        text,
    created_by  text,
    created_at  timestamptz   NOT NULL DEFAULT now(),
    updated_at  timestamptz   NOT NULL DEFAULT now(),
    CHECK (product = 'flight' OR (origin IS NULL AND destination IS NULL)),
    CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX markup_rules_product_idx ON markup_rules (product, enabled);

-- The terms a quote was priced with, so checkout and capture charge the same as the quote.
ALTER TABLE hotel_prebook_quotes
    ADD COLUMN markup_rule_id  uuid,
    ADD COLUMN markup_rate     numeric(6,4),
    ADD COLUMN markup_flat_usd numeric(6,2),
    ADD COLUMN markup_cap      numeric(6,4);
ALTER TABLE booking_sessions
    ADD COLUMN markup_rule_id  uuid,
    ADD COLUMN markup_rate     numeric(6,4),
    ADD COLUMN markup_flat_usd numeric(6,2),
    ADD COLUMN markup_cap      numeric(6,4);

-- migrate:down
ALTER TABLE booking_sessions DROP COLUMN markup_rule_id, DROP COLUMN markup_rate, DROP COLUMN markup_flat_usd, DROP COLUMN markup_cap;
ALTER TABLE hotel_prebook_quotes DROP COLUMN markup_rule_id, DROP COLUMN markup_rate, DROP COLUMN markup_flat_usd, DROP COLUMN markup_cap;
DROP TABLE markup_rules;
