-- migrate:up
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'support_agent', 'support_manager', 'finance_manager', 'operations_manager', 'monitoring_reader'));
INSERT INTO role_permissions (role, permission) VALUES
    ('admin', 'monitoring.summary.view'),
    ('admin', 'monitoring.diagnostics.view'),
    ('admin', 'monitoring.incidents.manage'),
    ('admin', 'monitoring.rules.manage'),
    ('monitoring_reader', 'monitoring.summary.view'),
    ('monitoring_reader', 'monitoring.diagnostics.view')
ON CONFLICT DO NOTHING;

CREATE TABLE monitoring_scheduled_jobs (
    endpoint text PRIMARY KEY, last_run timestamptz NOT NULL, status integer NOT NULL,
    duration_ms double precision NOT NULL, last_success timestamptz
);

-- migrate:down
DROP TABLE monitoring_scheduled_jobs;
-- Reassign readers and revoke their pending invitations before rolling back.
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'support_agent', 'support_manager', 'finance_manager', 'operations_manager'));
DELETE FROM role_permissions WHERE permission IN ('monitoring.summary.view', 'monitoring.diagnostics.view', 'monitoring.incidents.manage', 'monitoring.rules.manage');
