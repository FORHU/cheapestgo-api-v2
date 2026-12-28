-- migrate:up

-- Telling a partner that one of its members deleted their AirangGo account
-- (src/services/partnerEvents.service.ts, docs/partner-account-events.md).
--
-- `events_uri` is where the partner receives signed events (RFC 8935 push). Unset, events for that
-- partner are kept and sent once it is set.
ALTER TABLE oauth_clients ADD COLUMN events_uri text;

-- One signed event per partner per deletion, kept until the partner acknowledges it. The token is
-- signed when the account is deleted, by the deployment that issued the person's partner sign-ins,
-- so any process can deliver it later. It carries only our issuer and the person's subject.
CREATE TABLE partner_event_deliveries (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id       text        NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    jti             text        NOT NULL UNIQUE,
    event_type      text        NOT NULL,
    subject         text        NOT NULL,
    token           text        NOT NULL,
    attempts        integer     NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    delivered_at    timestamptz,
    failed_at       timestamptz,
    last_error      text,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX partner_event_deliveries_due ON partner_event_deliveries (next_attempt_at)
    WHERE delivered_at IS NULL AND failed_at IS NULL;

-- migrate:down

DROP TABLE partner_event_deliveries;
ALTER TABLE oauth_clients DROP COLUMN events_uri;
