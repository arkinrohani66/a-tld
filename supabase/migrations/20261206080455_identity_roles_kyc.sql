-- Migration #2: identity, roles and KYC.
-- Requires Migration #1 (extensions, enum types, base helpers).
-- References auth.users managed by Supabase GoTrue.
-- Local PGlite tests use supabase/tests/helpers/auth-stub.sql as a substitute.
--
-- Enum labels are exactly those of @tld/contracts (packages/contracts/src/enums.ts)
-- as created by Migration #1:
--   public.user_role         driver, ops_admin, finance_admin, super_admin, dispute_arbitrator
--   public.user_role_status  active, suspended, revoked
--   public.kyc_status        pending, under_review, approved, rejected, expired
--   public.language          fa, en
--
-- Ordering note: the 2b role helpers are emitted after the tables they read.
-- PostgreSQL parses LANGUAGE sql bodies at CREATE FUNCTION time, so a helper
-- placed before public.users fails with relation "public.users" does not exist.
--
-- 2g emits the privilege-escalation guard triggers last, after both tables and
-- the role helpers exist.

-- 2c. public.users table

CREATE TABLE IF NOT EXISTS public.users (
  id              uuid                     PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role            public.user_role         NOT NULL,
  role_status     public.user_role_status  NOT NULL DEFAULT 'active',
  preferred_lang  public.language          NOT NULL DEFAULT 'fa',
  phone           text                     NOT NULL UNIQUE,
  created_at      timestamptz              NOT NULL DEFAULT now(),
  updated_at      timestamptz              NOT NULL DEFAULT now(),

  CONSTRAINT users_phone_format CHECK (phone ~ '^09[0-9]{9}$')
);

COMMENT ON TABLE  public.users                 IS 'Platform user profile linked to Supabase auth.users. Source of truth for role and status.';
COMMENT ON COLUMN public.users.phone           IS 'Normalized Iranian mobile: 09XXXXXXXXX (11 digits). Validated by @tld/contracts isValidIranianMobile before insert.';
COMMENT ON COLUMN public.users.role            IS 'Primary role. Values mirror user_role enum from @tld/contracts.';
COMMENT ON COLUMN public.users.role_status     IS 'Lifecycle status of the role. Values mirror user_role_status from @tld/contracts.';

CREATE OR REPLACE TRIGGER users_updated_at
  BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.tld_updated_at_touch();

-- 2d. public.kyc_records table

CREATE TABLE IF NOT EXISTS public.kyc_records (
  id               uuid                 PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid                 NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  kyc_status       public.kyc_status    NOT NULL DEFAULT 'pending',

  national_id      citext,
  full_name        text,
  birth_date       date,

  legal_id         citext,
  company_name     text,

  submitted_at     timestamptz,
  reviewed_at      timestamptz,
  reviewed_by      uuid                 REFERENCES public.users(id),
  rejection_note   text,

  created_at       timestamptz          NOT NULL DEFAULT now(),
  updated_at       timestamptz          NOT NULL DEFAULT now(),

  CONSTRAINT kyc_national_id_length  CHECK (national_id  IS NULL OR char_length(national_id)  = 10),
  CONSTRAINT kyc_legal_id_length     CHECK (legal_id     IS NULL OR char_length(legal_id)     = 11),
  CONSTRAINT kyc_individual_fields   CHECK (
    national_id IS NULL OR (full_name IS NOT NULL)
  ),
  CONSTRAINT kyc_legal_fields CHECK (
    legal_id IS NULL OR (company_name IS NOT NULL)
  ),
  CONSTRAINT kyc_not_both_id_types CHECK (
    NOT (national_id IS NOT NULL AND legal_id IS NOT NULL)
  )
);

COMMENT ON TABLE  public.kyc_records              IS 'One KYC record per user. Individual users supply national_id; legal entities supply legal_id. Checksum validation happens in @tld/contracts before insert.';
COMMENT ON COLUMN public.kyc_records.national_id  IS 'Normalized 10-digit Iranian national ID (citext). Checksum verified by @tld/contracts isValidNationalId before storage. NOT encrypted in Phase 1; encryption hardening is a future task.';
COMMENT ON COLUMN public.kyc_records.legal_id     IS 'Normalized 11-digit Iranian legal entity ID (citext). Checksum verified by @tld/contracts isValidLegalId before storage. NOT encrypted in Phase 1; encryption hardening is a future task.';
COMMENT ON COLUMN public.kyc_records.reviewed_by  IS 'ops_admin or super_admin who performed the review.';

CREATE OR REPLACE TRIGGER kyc_records_updated_at
  BEFORE UPDATE ON public.kyc_records
  FOR EACH ROW EXECUTE FUNCTION public.tld_updated_at_touch();

-- 2b. Role helpers
--
-- SECURITY DEFINER so a policy can read the caller's role and role_status
-- without a direct SELECT on public.users inside the policy expression. A
-- policy that queried public.users itself would be filtered by the SELECT
-- policies of that same table: for any caller whose own row is not visible the
-- subquery yields NULL and the guard silently rejects valid statements.
-- Running as the owner means row level security does not apply to the lookup.

CREATE OR REPLACE FUNCTION public.tld_current_user_role()
  RETURNS public.user_role
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public
AS $$
  SELECT role FROM public.users WHERE id = auth.uid()
$$;

COMMENT ON FUNCTION public.tld_current_user_role() IS
  'Returns the user_role of the currently authenticated user. Used by RLS policies. Returns NULL when no matching users row exists. SECURITY DEFINER: reads public.users as the owner, so it is not filtered by the SELECT policies of that table.';

CREATE OR REPLACE FUNCTION public.tld_current_user_role_status()
  RETURNS public.user_role_status
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public
AS $$
  SELECT role_status FROM public.users WHERE id = auth.uid()
$$;

COMMENT ON FUNCTION public.tld_current_user_role_status() IS
  'Returns the user_role_status of the currently authenticated user. Used by the users_update_own WITH CHECK so a user cannot promote or reactivate their own role. Returns NULL when no matching users row exists. SECURITY DEFINER: reads public.users as the owner, so it is not filtered by the SELECT policies of that table.';

REVOKE EXECUTE ON FUNCTION public.tld_current_user_role() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_current_user_role_status() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.tld_current_user_role() TO authenticated;
GRANT  EXECUTE ON FUNCTION public.tld_current_user_role_status() TO authenticated;

-- 2e. Row Level Security

ALTER TABLE public.users        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kyc_records  ENABLE ROW LEVEL SECURITY;

-- 2f. Idempotency.
--
-- Policies Phase 1-C.1 does not change are created only when pg_policies does
-- not already hold that name, so a second application neither errors nor
-- duplicates. The four policies Phase 1-C.1 hardened are replaced
-- authoritatively with DROP POLICY IF EXISTS + CREATE POLICY: a guarded
-- CREATE IF NOT EXISTS would leave the old, weaker definition in place on a
-- database that already applied the previous revision of this migration.

-- Users table policies

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_own'
  ) THEN
    CREATE POLICY users_select_own ON public.users
      FOR SELECT USING (id = auth.uid());
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_staff'
  ) THEN
    CREATE POLICY users_select_staff ON public.users
      FOR SELECT USING (
        tld_current_user_role() IN (
          'super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator'
        )
      );
  END IF;
END;
$$;

DROP POLICY IF EXISTS users_update_own ON public.users;
CREATE POLICY users_update_own ON public.users
  FOR UPDATE USING (id = auth.uid())
  WITH CHECK (
    id = auth.uid()
    AND role = tld_current_user_role()
    AND role_status = tld_current_user_role_status()
  );

DROP POLICY IF EXISTS users_update_admin ON public.users;
CREATE POLICY users_update_admin ON public.users
  FOR UPDATE USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND (
      public.tld_current_user_role() = 'super_admin'
      OR role NOT IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    )
  )
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND (
      public.tld_current_user_role() = 'super_admin'
      OR role NOT IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    )
  );

DROP POLICY IF EXISTS users_delete_superadmin ON public.users;
CREATE POLICY users_delete_superadmin ON public.users
  FOR DELETE USING (
    public.tld_current_user_role() = 'super_admin'
    AND id <> auth.uid()
  );

-- KYC table policies

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'kyc_records' AND policyname = 'kyc_select_own'
  ) THEN
    CREATE POLICY kyc_select_own ON public.kyc_records
      FOR SELECT USING (user_id = auth.uid());
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'kyc_records' AND policyname = 'kyc_select_staff'
  ) THEN
    CREATE POLICY kyc_select_staff ON public.kyc_records
      FOR SELECT USING (
        tld_current_user_role() IN (
          'super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator'
        )
      );
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'kyc_records' AND policyname = 'kyc_insert_own'
  ) THEN
    CREATE POLICY kyc_insert_own ON public.kyc_records
      FOR INSERT WITH CHECK (user_id = auth.uid());
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'kyc_records' AND policyname = 'kyc_update_own'
  ) THEN
    CREATE POLICY kyc_update_own ON public.kyc_records
      FOR UPDATE USING (
        user_id = auth.uid()
        AND kyc_status IN ('pending', 'rejected', 'expired')
      )
      WITH CHECK (
        user_id = auth.uid()
        AND kyc_status IN ('pending', 'rejected', 'expired')
        AND reviewed_by IS NULL
        AND reviewed_at IS NULL
      );
  END IF;
END;
$$;

DROP POLICY IF EXISTS kyc_update_staff ON public.kyc_records;
CREATE POLICY kyc_update_staff ON public.kyc_records
  FOR UPDATE USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND user_id <> auth.uid()
  )
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND user_id <> auth.uid()
    AND (reviewed_by IS NULL OR reviewed_by = auth.uid())
  );

-- 2g. Privilege-escalation guards
--
-- RLS decides which rows a caller may target. These BEFORE UPDATE triggers
-- decide which columns may change inside a row the caller already targeted,
-- and they also fire for the owner role, which is how a service-role backend
-- stays covered. auth.uid() IS NULL means service-role/backend context: every
-- check is skipped there, because the backend is the only path allowed to
-- perform privileged writes. A client JWT always carries a uid.
--
-- The user_role labels in staff_roles are exactly the four staff labels of
-- @tld/contracts UserRole; they are also the labels used by users_update_admin.

CREATE OR REPLACE FUNCTION public.tld_users_guard_privileged_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  staff_roles public.user_role[] := ARRAY[
    'super_admin',
    'ops_admin',
    'finance_admin',
    'dispute_arbitrator'
  ]::public.user_role[];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'immutable columns id and created_at may not be changed';
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF NOT (public.tld_current_user_role() = 'super_admin' AND OLD.id <> auth.uid()) THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = 'role may be changed only by a super_admin acting on another account';
    END IF;
  END IF;

  IF NEW.role_status IS DISTINCT FROM OLD.role_status THEN
    IF NOT (
      OLD.id <> auth.uid()
      AND (
        public.tld_current_user_role() = 'super_admin'
        OR (
          public.tld_current_user_role() = 'ops_admin'
          AND OLD.role <> ALL(staff_roles)
        )
      )
    ) THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = 'role_status may not be self-changed; ops_admin may not change another staff member status';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.tld_users_guard_privileged_columns() IS
  'Guard trigger for users privileged columns. auth.uid() IS NULL means service-role/backend context; all mutations are allowed from backend service-role paths only.';

REVOKE EXECUTE ON FUNCTION public.tld_users_guard_privileged_columns() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_users_guard_privileged_columns
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_users_guard_privileged_columns();

CREATE OR REPLACE FUNCTION public.tld_kyc_guard_review()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.user_id <> OLD.user_id THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'user_id is immutable';
  END IF;

  IF NEW.kyc_status IS DISTINCT FROM OLD.kyc_status
     AND NEW.kyc_status IN ('approved', 'rejected') THEN
    IF NOT (NEW.reviewed_by = auth.uid() AND NEW.reviewed_at IS NOT NULL) THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = 'kyc approval or rejection requires reviewed_by = current user and reviewed_at set';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.tld_kyc_guard_review() IS
  'Guard trigger for KYC review fields. Approval or rejection requires reviewed_by to match auth.uid() and reviewed_at to be set. auth.uid() IS NULL means backend service-role context.';

REVOKE EXECUTE ON FUNCTION public.tld_kyc_guard_review() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_kyc_guard_review
  BEFORE UPDATE ON public.kyc_records
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_kyc_guard_review();
