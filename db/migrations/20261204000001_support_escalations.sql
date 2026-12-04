-- migrate:up
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN
    ('user', 'admin', 'support_agent', 'support_manager', 'finance_manager', 'operations_manager'));

INSERT INTO role_permissions (role, permission) VALUES
    ('admin', 'support.conversations.escalate'),
    ('support_agent', 'support.conversations.escalate'),
    ('support_manager', 'support.conversations.escalate'),
    ('support_manager', 'support.escalations.receive'),
    ('finance_manager', 'support.escalations.receive'),
    ('operations_manager', 'support.escalations.receive');

CREATE TABLE support_escalations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id uuid NOT NULL REFERENCES support_conversations(id) ON DELETE CASCADE,
    department text NOT NULL CHECK (department IN ('support_manager', 'finance', 'operations')),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 4000),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'handled')),
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    handled_by uuid REFERENCES users(id) ON DELETE SET NULL,
    handled_at timestamptz,
    CHECK ((status = 'handled') = (handled_at IS NOT NULL))
);
CREATE UNIQUE INDEX support_escalations_open ON support_escalations (conversation_id, department) WHERE status = 'open';
CREATE INDEX support_escalations_queue ON support_escalations (department, status, created_at DESC, id DESC);
CREATE INDEX support_escalations_thread ON support_escalations (conversation_id, created_at DESC);

-- migrate:down
-- Reclassify department managers and revoke their pending invitations before rolling back.
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'support_agent', 'support_manager'));
DROP TABLE support_escalations;
DELETE FROM role_permissions WHERE permission IN ('support.conversations.escalate', 'support.escalations.receive');
