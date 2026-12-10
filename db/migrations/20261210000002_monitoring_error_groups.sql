-- migrate:up
CREATE TABLE monitoring_error_groups (
    fingerprint char(64) PRIMARY KEY,
    category text NOT NULL,
    operation text NOT NULL,
    error_kind text NOT NULL,
    occurrences bigint NOT NULL,
    first_seen timestamptz NOT NULL,
    last_seen timestamptz NOT NULL
);
CREATE INDEX monitoring_error_groups_last_seen ON monitoring_error_groups(last_seen DESC);

-- migrate:down
DROP TABLE monitoring_error_groups;
