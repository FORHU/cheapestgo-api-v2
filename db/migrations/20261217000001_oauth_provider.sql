-- migrate:up

-- A partner permitted to ask us who someone is. One row per integration, not per user.
--
-- `redirect_uris` is an array and is matched by exact string, never by prefix: a prefix match
-- on an open redirect at the partner's end turns their bug into our account takeover.
CREATE TABLE oauth_clients (
    client_id          text PRIMARY KEY,
    client_secret_hash text        NOT NULL,
    name               text        NOT NULL,
    redirect_uris      text[]      NOT NULL DEFAULT '{}',
    allowed_scopes     text[]      NOT NULL DEFAULT '{openid,email,profile}',
    is_active          boolean     NOT NULL DEFAULT true,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);

-- One row per person per partner. The ABSENCE of a row is what shows the consent screen, so
-- deleting a row is how "ask me again" is implemented — there is no separate flag.
CREATE TABLE oauth_consents (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id  text        NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    scopes     text[]      NOT NULL DEFAULT '{}',
    granted_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE UNIQUE INDEX oauth_consents_user_client ON oauth_consents(user_id, client_id);

-- A partner's own identifier for a person we already know, written only once an email has been
-- proved. Shopro identifies by Korean mobile number and we identify by email, so this is the
-- join between the two — and it is deliberately not derivable from a matching address.
CREATE TABLE identity_links (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider        text        NOT NULL,
    external_subject text       NOT NULL,
    verified_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX identity_links_provider_subject ON identity_links(provider, external_subject);
CREATE INDEX identity_links_user ON identity_links(user_id);

-- Append-only. Who asked for what, for whom, and whether it was granted. Authentication is the
-- one area where "we think it did not happen" is not an acceptable answer to a customer.
CREATE TABLE oauth_events (
    id         bigserial   PRIMARY KEY,
    event      text        NOT NULL,
    client_id  text,
    user_id    uuid,
    ip         text,
    detail     jsonb       NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_events_created_at ON oauth_events(created_at DESC);
CREATE INDEX oauth_events_client     ON oauth_events(client_id, created_at DESC);

-- migrate:down
DROP TABLE oauth_events;
DROP TABLE identity_links;
DROP TABLE oauth_consents;
DROP TABLE oauth_clients;
