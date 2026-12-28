-- migrate:up

-- Confirming that a person receives mail at their account's address
-- (src/services/emailConfirmation.service.ts).
--
-- `email_verified_at` is when the address was last proved: by a code from a confirmation email,
-- a completed password reset, a Google sign-in with a verified address, or a staff invitation's
-- link. Unset, the address is only what someone typed, so partners are told `email_verified:
-- false` and a later Google sign-in to the address ends the password that was set without proof.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

-- Accounts already here. Those with no password reached us through Google (or, for staff, an
-- emailed invitation), so their address was proved on the way in. Password accounts have no
-- proof on record: they stay unconfirmed, keep working, and are confirmed by the next password
-- reset, Google sign-in or the code offered on the account page. Nobody is locked out.
-- Accounts holding a reserved `.invalid` placeholder have no address to prove.
UPDATE users
   SET email_verified_at = created_at
 WHERE email_verified_at IS NULL
   AND (password_hash IS NULL OR role <> 'user')
   AND split_part(email, '@', 2) !~* '(^|\.)invalid$';

-- One emailed code. `signup` rows are sign-ups waiting for their code: the account does not exist
-- until the code is entered, so an address cannot be claimed by someone who cannot read its mail,
-- and an abandoned sign-up leaves nothing behind. The browser that started a sign-up holds the
-- token whose digest is `token_hash`; the code alone, without it, confirms nothing. `confirm`
-- rows are a signed-in account confirming the address it already has.
CREATE TABLE email_codes (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    purpose         text        NOT NULL CHECK (purpose IN ('signup', 'confirm')),
    email           text        NOT NULL,
    user_id         uuid        REFERENCES users(id) ON DELETE CASCADE,
    token_hash      text        UNIQUE,
    password_hash   text,
    first_name      text,
    last_name       text,
    locale          text,
    code_hash       text        NOT NULL,
    code_expires_at timestamptz NOT NULL,
    attempts        integer     NOT NULL DEFAULT 0,
    sends           integer     NOT NULL DEFAULT 1,
    last_sent_at    timestamptz NOT NULL DEFAULT now(),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK ((purpose = 'signup' AND token_hash IS NOT NULL AND password_hash IS NOT NULL)
        OR (purpose = 'confirm' AND user_id IS NOT NULL))
);
CREATE INDEX email_codes_email ON email_codes (email, created_at);
CREATE INDEX email_codes_user ON email_codes (user_id) WHERE user_id IS NOT NULL;

-- migrate:down

DROP TABLE email_codes;
ALTER TABLE users DROP COLUMN email_verified_at;
