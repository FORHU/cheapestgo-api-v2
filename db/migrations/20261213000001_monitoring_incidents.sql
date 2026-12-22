-- A durable record of incidents (#215).
--
-- `monitoring/metrics.ts` already shows what is firing, by asking Alertmanager. That is a live
-- view and nothing in it survives a restart of either process: there is no way to ask whether
-- this failure has happened before, who looked at it last time, or what they did about it.
--
-- Alertmanager posts here through the internal webhook. The email it sends does not depend on
-- this table — an alert must reach a person whether or not the database is up (#214) — so this
-- is the record, never the delivery.
--
-- Additive only. This database is shared with v1 and api-v2 owns its schema (ADR-0001).

-- migrate:up
CREATE TABLE IF NOT EXISTS monitoring_incidents (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Alertmanager's own fingerprint. One incident per fingerprint: the same condition firing,
    -- clearing and firing again is one row with a history, not a row per occurrence.
    fingerprint      text        NOT NULL UNIQUE,
    alertname        text        NOT NULL,
    service          text        NOT NULL,
    environment      text,
    severity         text        NOT NULL,
    -- firing | acknowledged | resolved. Text rather than an enum: a new state should not need a
    -- migration on a shared database to introduce.
    status           text        NOT NULL DEFAULT 'firing',
    summary          text,
    description      text,
    first_seen       timestamptz NOT NULL DEFAULT now(),
    last_seen        timestamptz NOT NULL DEFAULT now(),
    -- How many times the condition has fired since it was first seen. The number that tells you
    -- whether this is new or the fourth time this week.
    occurrences      integer     NOT NULL DEFAULT 1,
    acknowledged_by  text,
    acknowledged_at  timestamptz,
    resolution_notes text,
    resolved_at      timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);

-- The console lists open incidents newest first; everything else is a lookup by fingerprint.
CREATE INDEX IF NOT EXISTS monitoring_incidents_open_idx
    ON monitoring_incidents (status, last_seen DESC) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS monitoring_incidents_service_idx
    ON monitoring_incidents (service, last_seen DESC);

-- Every change of state, including the ones nobody made: a transition row is written when
-- Alertmanager reports firing or resolved, and when a person acknowledges or resolves by hand.
CREATE TABLE IF NOT EXISTS monitoring_incident_transitions (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    incident_id uuid        NOT NULL REFERENCES monitoring_incidents(id) ON DELETE CASCADE,
    at          timestamptz NOT NULL DEFAULT now(),
    from_status text,
    to_status   text        NOT NULL,
    -- 'alertmanager' for an automatic transition, otherwise the staff email. Not a foreign key:
    -- the history has to outlive the account that made it.
    actor       text        NOT NULL,
    note        text
);

CREATE INDEX IF NOT EXISTS monitoring_incident_transitions_incident_idx
    ON monitoring_incident_transitions (incident_id, at DESC);

COMMENT ON TABLE monitoring_incidents IS
    'Durable incident record fed by Alertmanager webhooks. The email alert does not depend on '
    'this table; this is the record, not the delivery.';

-- migrate:down
DROP TABLE IF EXISTS monitoring_incident_transitions;
DROP TABLE IF EXISTS monitoring_incidents;
