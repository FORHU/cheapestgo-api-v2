-- migrate:up
-- Admin monitors the support inbox. Support Agents and Managers answer customers.
DELETE FROM role_permissions WHERE role = 'admin' AND permission = 'support.conversations.reply';

-- migrate:down
INSERT INTO role_permissions (role, permission) VALUES ('admin', 'support.conversations.reply')
ON CONFLICT DO NOTHING;
