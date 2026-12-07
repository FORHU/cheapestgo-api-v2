-- Demote two administrators to ordinary users, on the live database.
--
--   clydeantonio.work@gmail.com
--   billydhenclir@gmail.com
--
-- Run it the first time exactly as it is: it ends in ROLLBACK, so it shows what it would do
-- and changes nothing. Read the three result sets, and only then change the last line to
-- COMMIT and run it again.
--
-- Why SQL rather than the console: POST /api/admin/users/:id/promote does the same thing and
-- writes the same audit row, and it is the better route when the console is reachable. This
-- exists for when it is not. It therefore writes the audit row itself — a role change that
-- leaves no trace of who made it is worse than one made through the UI.
--
-- `role` is read fresh on every request (`adoptCurrentRole` in requirePermission), so the
-- change takes effect on their next call. Existing sessions do not need revoking and are
-- deliberately left alone.

BEGIN;

-- 1. Who these accounts are now. If a row is missing here, the email is wrong — stop.
SELECT id, email, role, banned_at, created_at
  FROM users
 WHERE email IN ('clydeantonio.work@gmail.com', 'billydhenclir@gmail.com')
 ORDER BY email;

-- 2. The guard that matters: never demote the last administrator.
--
-- `validateRoleChange` refuses to let an admin demote *themselves*, for a reason that applies
-- just as much here — there is no way back into a console nobody can open, and nothing in the
-- app can restore it. Demoting two at once is exactly how an account set that looks fine
-- becomes an empty one, so this counts what would be left and refuses rather than finding out.
DO $$
DECLARE
    remaining integer;
BEGIN
    SELECT count(*) INTO remaining
      FROM users
     WHERE role = 'admin'
       AND banned_at IS NULL
       AND email NOT IN ('clydeantonio.work@gmail.com', 'billydhenclir@gmail.com');

    IF remaining = 0 THEN
        RAISE EXCEPTION
            'Refusing: this would leave no active administrator. Promote someone else first.';
    END IF;

    RAISE NOTICE 'Administrators remaining after this change: %', remaining;
END $$;

-- 3. The change, and the record of it.
--
-- Only accounts that are actually administrators are touched: `role = 'admin'` in the WHERE
-- means running this twice is harmless, and an account already demoted is not re-logged.
WITH demoted AS (
    UPDATE users
       SET role       = 'user',
           updated_at = now()
     WHERE email IN ('clydeantonio.work@gmail.com', 'billydhenclir@gmail.com')
       AND role = 'admin'
    RETURNING id, email
)
INSERT INTO admin_audit_log (action, admin_email, target_id, details, previous_value, new_value, reason)
SELECT 'promote_user',
       -- No session behind this one, so the actor is the operator who ran the script rather
       -- than a signed-in administrator. Said plainly instead of borrowing someone's name.
       'script:demote-admins.sql',
       demoted.id,
       jsonb_build_object('newRole', 'user', 'email', demoted.email),
       jsonb_build_object('role', 'admin'),
       jsonb_build_object('role', 'user'),
       'Demoted to user by operator request'
  FROM demoted;

-- 4. What they are now.
SELECT id, email, role, updated_at
  FROM users
 WHERE email IN ('clydeantonio.work@gmail.com', 'billydhenclir@gmail.com')
 ORDER BY email;

-- Change to COMMIT once the output above is what you want.
ROLLBACK;
