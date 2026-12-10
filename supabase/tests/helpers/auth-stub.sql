-- PGlite test stub. Not a Supabase migration. Do not deploy.
--
-- Supabase GoTrue owns schema auth, the auth.users table, the auth.uid() helper
-- and the authenticated role. PGlite has none of them, so the local database
-- tests create this minimal substitute before applying any migration.
--
-- Applied only by supabase/tests/*.test.ts, never by the Supabase CLI: it lives
-- under supabase/tests/, outside the migrations directory that gets pushed.

CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text
);

-- Mirrors Supabase auth.uid(): the current request's user id, or NULL when no
-- user is authenticated. missing_ok = true means an unset GUC returns NULL
-- instead of raising, and an empty string maps to NULL so the ::uuid cast never
-- sees an invalid literal. The tests set app.current_user_id with
-- set_config(..., true) inside a transaction, so ROLLBACK always clears it.
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(current_setting('app.current_user_id', true), '')::uuid
$$;

-- Roles Supabase provides out of the box.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
END;
$$;

-- Dedicated non-owner role for the RLS behaviour tests. It owns nothing in
-- public, so row level security applies to it. Its table GRANTs are issued by
-- the test suite after the migrations run, because public.users and
-- public.kyc_records do not exist yet when this file is applied.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tld_test_user') THEN
    CREATE ROLE tld_test_user NOLOGIN;
  END IF;
END;
$$;
