-- migrate:up
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'support_agent', 'support_manager'));

DELETE FROM role_permissions WHERE permission = 'support.conversations.assign';
INSERT INTO role_permissions (role, permission) VALUES
    ('support_manager', 'support.conversations.view'),
    ('support_manager', 'support.conversations.reply'),
    ('support_manager', 'support.conversations.resolve'),
    ('support_manager', 'support.conversations.assign')
ON CONFLICT DO NOTHING;

-- migrate:down
-- Reclassify manager accounts and revoke pending manager invitations before rollback.
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'support_agent'));
DELETE FROM role_permissions WHERE role = 'support_manager' AND permission IN
    ('support.conversations.view', 'support.conversations.reply', 'support.conversations.resolve', 'support.conversations.assign');
INSERT INTO role_permissions (role, permission) VALUES ('admin', 'support.conversations.assign') ON CONFLICT DO NOTHING;
