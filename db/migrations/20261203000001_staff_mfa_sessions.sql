-- migrate:up
ALTER TABLE password_reset_tokens ADD COLUMN token_hash text UNIQUE;
CREATE TABLE staff_mfa (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret text,
    last_step bigint,
    challenge_hash text UNIQUE,
    challenge_expires_at timestamptz,
    enrollment_hash text,
    pending_secret text,
    attempts integer NOT NULL DEFAULT 0,
    window_end timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE staff_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    user_agent text
);
CREATE INDEX staff_sessions_user_expiry ON staff_sessions(user_id, expires_at);
CREATE INDEX staff_sessions_expiry ON staff_sessions(expires_at);

CREATE FUNCTION notify_staff_session_end() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('support_chat', json_build_object('endedStaffSession', OLD.id)::text);
    RETURN OLD;
END;
$$;
CREATE TRIGGER notify_staff_session_end AFTER DELETE ON staff_sessions
FOR EACH ROW EXECUTE FUNCTION notify_staff_session_end();

-- Shared account rows can also change outside this service. Invalidate both stages
-- of sign-in in the same transaction as the change, keeping the enrolled factor.
CREATE FUNCTION invalidate_staff_auth() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM staff_sessions WHERE user_id = NEW.id;
    UPDATE staff_mfa SET challenge_hash = NULL, enrollment_hash = NULL, pending_secret = NULL
      WHERE user_id = NEW.id;
    RETURN NEW;
END;
$$;
CREATE TRIGGER invalidate_staff_auth AFTER UPDATE OF password_hash, role, banned_at, email ON users
FOR EACH ROW WHEN ((OLD.password_hash, OLD.role, OLD.banned_at, OLD.email)
    IS DISTINCT FROM (NEW.password_hash, NEW.role, NEW.banned_at, NEW.email))
EXECUTE FUNCTION invalidate_staff_auth();

-- migrate:down
DROP TRIGGER invalidate_staff_auth ON users;
DROP FUNCTION invalidate_staff_auth();
DROP TABLE staff_sessions;
DROP FUNCTION notify_staff_session_end();
DROP TABLE staff_mfa;
ALTER TABLE password_reset_tokens DROP COLUMN token_hash;
