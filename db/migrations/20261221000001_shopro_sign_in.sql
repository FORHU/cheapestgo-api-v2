-- migrate:up

-- SHOPRO sign-in (src/services/shopro.service.ts). `identity_links` already holds the join
-- between a partner's identifier and our account; SHOPRO's is the pair (issuer, subject), with
-- the issuer stored as `provider`, so QA and production identities can never meet.
--
-- `created_user` records whether the account was made by this link. Only such an account is
-- cleared when SHOPRO says the person has left SHOPRO: an AirangGo account someone had before
-- linking stays theirs, and loses only the link.
ALTER TABLE identity_links ADD COLUMN created_user boolean NOT NULL DEFAULT false;

-- One account holds at most one identity per provider, or a second SHOPRO account could be
-- quietly attached to someone else's.
CREATE UNIQUE INDEX identity_links_user_provider ON identity_links(user_id, provider);

-- Signed events SHOPRO sends us, by their own id, so a resend is acknowledged without being
-- acted on twice. `completed_at` is set only once the event has been fully handled; a row
-- without one is an attempt that failed part way and may be retried.
CREATE TABLE partner_identity_events (
    provider     text        NOT NULL,
    event_id     text        NOT NULL,
    subject      text        NOT NULL,
    event_types  text[]      NOT NULL DEFAULT '{}',
    outcome      text,
    received_at  timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    PRIMARY KEY (provider, event_id)
);

-- migrate:down
DROP TABLE partner_identity_events;
DROP INDEX identity_links_user_provider;
ALTER TABLE identity_links DROP COLUMN created_user;
