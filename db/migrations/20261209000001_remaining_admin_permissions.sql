-- migrate:up
--
-- The five permissions #139 needed named, so that the last 22 routes in admin.route.ts can be
-- gated individually and the blanket `requireRole('admin')` above them can come out.
--
-- Granted to `admin` and to nobody else, deliberately. Every one of those routes sits behind
-- that blanket role check today, so admin is exactly who reaches them now — this migration is
-- written to change who can do what by nothing at all. Widening any of them is a later,
-- separate decision with a screen behind it, not a side effect of finishing an audit.
INSERT INTO role_permissions (role, permission) VALUES
    ('admin', 'content.view'),
    ('admin', 'content.manage'),
    ('admin', 'notifications.view'),
    ('admin', 'notifications.manage'),
    ('admin', 'communication.send')
ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permissions WHERE permission IN
    ('content.view', 'content.manage', 'notifications.view', 'notifications.manage', 'communication.send');
