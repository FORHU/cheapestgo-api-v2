-- migrate:up
-- An account's email as staff and partners may see it: NULL for the reserved `.invalid`
-- addresses held by accounts with no email (made by SHOPRO sign-in, deleted, or withdrawn).
-- Mirrors `publicEmail` in src/lib/users/accountEmail.ts for queries written in SQL.
CREATE OR REPLACE FUNCTION public_email(address text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT CASE WHEN address IS NULL OR split_part(address, '@', 2) ~* '(^|\.)invalid$' THEN NULL ELSE address END $$;

-- migrate:down
DROP FUNCTION public_email(text);
