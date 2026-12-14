-- Migration #29: audit log — the append-only record of privileged changes that
-- phase 3 left open. Requires Migrations #1-#28.
--
-- Scope, and nothing beyond it:
--   1A. public.audit_log — append-only: who changed what, from what, to what.
--   1B. tld_audit_users_privileged() — an AFTER UPDATE trigger on public.users
--       that writes one row per privileged change (role, role_status, phone).
--   1C. RLS: staff read, nobody writes. Clients cannot insert, update or
--       delete; even the backend writes through the capture trigger, which is
--       SECURITY DEFINER and the only INSERT path.
--
-- The capture trigger is the writer, so a privileged change that does not
-- appear in audit_log did not happen through the guard-triggered path. The
-- actor is auth.uid(): a client session gets its real uuid, a backend
-- service-role session gets NULL, and that is recorded, not hidden.

DO $guard$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Migration #29 requires Migration #2 (public.users)';
  END IF;
  IF to_regprocedure('public.tld_current_user_role()') IS NULL THEN
    RAISE EXCEPTION 'Migration #29 requires Migration #2 (public.tld_current_user_role())';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 1A. audit_log — append-only                                                */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  action      text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 64),
  entity_type text NOT NULL CHECK (entity_type IN ('user')),
  entity_id   uuid NOT NULL,
  old_value   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(old_value) = 'object'),
  new_value   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(new_value) = 'object'),
  reason      text CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 1000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_log_actor_matches_entity CHECK (
    action NOT IN ('role_changed', 'role_status_changed', 'phone_changed')
    OR entity_type = 'user'
  )
);

CREATE INDEX IF NOT EXISTS audit_log_entity_idx
  ON public.audit_log (entity_type, entity_id, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_log_actor_idx
  ON public.audit_log (actor_id, created_at DESC);

COMMENT ON TABLE public.audit_log IS
  'append-only record of privileged changes; actor_id IS NULL means a backend service-role session';

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.audit_log FROM PUBLIC;

/* ------------------------------------------------------------------------- */
/* 1B. the capture trigger — the only INSERT path                             */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_audit_users_privileged()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF NEW.role::text IS DISTINCT FROM OLD.role::text THEN
    INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (v_actor, 'role_changed', 'user', NEW.id,
            jsonb_build_object('role', OLD.role::text),
            jsonb_build_object('role', NEW.role::text));
  END IF;

  IF NEW.role_status::text IS DISTINCT FROM OLD.role_status::text THEN
    INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (v_actor, 'role_status_changed', 'user', NEW.id,
            jsonb_build_object('role_status', OLD.role_status::text),
            jsonb_build_object('role_status', NEW.role_status::text));
  END IF;

  IF NEW.phone IS DISTINCT FROM OLD.phone THEN
    INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (v_actor, 'phone_changed', 'user', NEW.id,
            jsonb_build_object('phone', OLD.phone),
            jsonb_build_object('phone', NEW.phone));
  END IF;

  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.tld_audit_users_privileged() IS
  'Capture trigger for privileged users changes. SECURITY DEFINER so the write lands even though clients have no INSERT grant; actor_id is auth.uid(), NULL for backend sessions.';

REVOKE EXECUTE ON FUNCTION public.tld_audit_users_privileged() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_audit_users_capture ON public.users;
CREATE TRIGGER tld_audit_users_capture
  AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.tld_audit_users_privileged();

/* ------------------------------------------------------------------------- */
/* 1C. append-only guards, in the ledger idiom                                */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_audit_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'audit_log rows are append-only; corrections get a new row, never an edit';
END;
$function$;

COMMENT ON FUNCTION public.tld_audit_guard_append_only() IS
  'Append-only guard for audit_log. SECURITY DEFINER so even a table owner session (and any future definer path) cannot edit history.';

REVOKE EXECUTE ON FUNCTION public.tld_audit_guard_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_audit_log_append_only ON public.audit_log;
CREATE TRIGGER tld_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.tld_audit_guard_append_only();

CREATE OR REPLACE FUNCTION public.tld_audit_guard_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '0A000',
    MESSAGE = 'audit_log cannot be truncated';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_audit_guard_truncate() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_audit_log_no_truncate ON public.audit_log;
CREATE TRIGGER tld_audit_log_no_truncate
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.tld_audit_guard_truncate();

/* ------------------------------------------------------------------------- */
/* RLS: staff read through the definer helpers, no client writes              */
/* ------------------------------------------------------------------------- */

DO $policies$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'audit_log' AND policyname = 'audit_log_staff_select') THEN
    CREATE POLICY audit_log_staff_select ON public.audit_log
      FOR SELECT TO authenticated
      USING (public.tld_current_user_role() IN ('super_admin', 'ops_admin'));
  END IF;
END;
$policies$;

GRANT SELECT ON TABLE public.audit_log TO authenticated;
