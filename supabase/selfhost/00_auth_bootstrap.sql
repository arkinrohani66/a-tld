-- Self-hosted auth bootstrap. NOT a Supabase migration: it is what GoTrue
-- provides on Supabase, recreated for a plain PostgreSQL deployment.
--
-- It is applied once by scripts/selfhost/setup-db.sh, before the TLD
-- migrations, and mirrors exactly what the local tests use
-- (supabase/tests/helpers/auth-stub.sql), so the same migrations run
-- unchanged in both places.
--
-- PostgREST reads the JWT claims into request.jwt.claims; auth.uid() is the
-- `sub` claim of the verified token, and the API's OTP service is the only
-- issuer of those tokens.

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.users (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone      text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Mirrors Supabase auth.uid(): the current request's user id, or NULL when no
-- user is authenticated. missing_ok = true means an unset GUC returns NULL
-- instead of raising, and an empty string maps to NULL.
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(
    coalesce(
      current_setting('request.jwt.claim.sub', true),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    ),
    ''
  )::uuid
$$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    'anon'
  )
$$;

-- The roles Supabase provides out of the box.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD 'authenticator';
  END IF;
END;
$$;

-- PostgREST connects as `authenticator` and switches to the JWT's role.
GRANT anon, authenticated, service_role TO authenticator;
