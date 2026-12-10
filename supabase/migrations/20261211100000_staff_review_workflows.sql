-- Migration #23: staff review workflows — KYC review, fleet verification and the
-- append-only decision trail that both write through.
-- Requires Migrations #1-#22.
--
-- Scope, and nothing beyond it:
--   1A. public.staff_review_events — the append-only trail of staff decisions.
--   1B. the three direct staff UPDATE policies are dropped, so a review can only
--       happen through the RPCs below and can never skip the trail.
--   1C. tld_staff_can_review(uuid) — the one role predicate, read from
--       public.users, never from a JWT claim.
--   1D. tld_kyc_review(uuid, text, text) — SECURITY DEFINER, returns the row.
--   1E. tld_fleet_review(text, uuid, text, text) — SECURITY DEFINER, returns jsonb.
--
-- Both RPCs are DEFINER because 1B removes the policies a direct UPDATE needed;
-- the definer is what makes them the only review path. auth.uid() is still the
-- caller's session, so every check and every reviewer column is the real actor.

DO $guard$
BEGIN
  IF to_regclass('public.kyc_records') IS NULL THEN
    RAISE EXCEPTION 'Migration #23 requires Migration #2 (public.kyc_records)';
  END IF;
  IF to_regclass('public.vehicles') IS NULL OR to_regclass('public.trailers') IS NULL THEN
    RAISE EXCEPTION 'Migration #23 requires Migration #3 (public.vehicles, public.trailers)';
  END IF;
  IF to_regprocedure('public.tld_current_user_role()') IS NULL THEN
    RAISE EXCEPTION 'Migration #23 requires Migration #2 (public.tld_current_user_role())';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 1A. staff_review_events — append-only decision trail                      */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.staff_review_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type   text NOT NULL CHECK (target_type IN ('kyc_record', 'vehicle', 'trailer')),
  target_id     uuid NOT NULL,
  actor_id      uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  decision      text NOT NULL CHECK (decision IN ('approved', 'rejected', 'needs_changes')),
  status_before text NOT NULL CHECK (char_length(status_before) BETWEEN 1 AND 64),
  status_after  text NOT NULL CHECK (char_length(status_after) BETWEEN 1 AND 64),
  reason        text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 1000),
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_review_events_target_idx
  ON public.staff_review_events (target_type, target_id, created_at DESC);

CREATE INDEX IF NOT EXISTS staff_review_events_actor_idx
  ON public.staff_review_events (actor_id, created_at DESC);

COMMENT ON TABLE public.staff_review_events IS
  'append-only record of every staff decision; a review that does not appear here did not happen';

ALTER TABLE public.staff_review_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.staff_review_events FROM PUBLIC;

DROP POLICY IF EXISTS staff_review_events_select_staff ON public.staff_review_events;
CREATE POLICY staff_review_events_select_staff ON public.staff_review_events
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
  );

-- No INSERT, UPDATE or DELETE policy exists on this table. The only writer is
-- the SECURITY DEFINER body of 1D/1E, which runs as the table owner; a client
-- session has no policy to write through and no grant to try with.

CREATE OR REPLACE FUNCTION public.tld_staff_review_events_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '23514',
    MESSAGE = 'staff review events are append-only';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_staff_review_events_guard_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_staff_review_events_guard_append_only ON public.staff_review_events;
CREATE TRIGGER tld_staff_review_events_guard_append_only
  BEFORE UPDATE OR DELETE ON public.staff_review_events
  FOR EACH ROW EXECUTE FUNCTION public.tld_staff_review_events_guard_append_only();

/* ------------------------------------------------------------------------- */
/* 1B. staff mutation is RPC-only                                             */
/* ------------------------------------------------------------------------- */
--
-- The audit fix of Phase 3-F: a direct UPDATE could change a review status
-- without leaving a trail. These three policies are the whole bypass. They are
-- dropped by their exact catalog names and never re-created; staff writes go
-- through 1D/1E, which write the trail in the same transaction. SELECT policies
-- are untouched, and so are the owner policies (kyc_update_own,
-- vehicles_update_own, trailers_update_own), because an applicant's own edit is
-- not a review decision.

DROP POLICY IF EXISTS kyc_update_staff ON public.kyc_records;
DROP POLICY IF EXISTS vehicles_update_staff ON public.vehicles;
DROP POLICY IF EXISTS trailers_update_staff ON public.trailers;

COMMENT ON TABLE public.kyc_records IS
  'staff KYC review is RPC-only (tld_kyc_review) so every decision leaves a staff_review_events row';
COMMENT ON TABLE public.vehicles IS
  'staff fleet review is RPC-only (tld_fleet_review) so every decision leaves a staff_review_events row';
COMMENT ON TABLE public.trailers IS
  'staff fleet review is RPC-only (tld_fleet_review) so every decision leaves a staff_review_events row';

/* ------------------------------------------------------------------------- */
/* 1C. tld_staff_can_review(uuid) — the role predicate                        */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_staff_can_review(p_actor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.users u
     WHERE u.id = p_actor_id
       AND u.role IN ('super_admin', 'ops_admin')
       AND u.role_status = 'active'
  );
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_staff_can_review(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_staff_can_review(uuid) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1D. tld_kyc_review(uuid, text, text)                                       */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_kyc_review(
  p_kyc_record_id uuid,
  p_decision text,
  p_reason text
)
RETURNS public.kyc_records
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_actor   uuid := auth.uid();
  v_record  public.kyc_records;
  v_updated public.kyc_records;
  v_before  text;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff review requires an authenticated user';
  END IF;

  IF NOT public.tld_staff_can_review(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff role is required to review records';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'kyc review decision is invalid';
  END IF;

  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'review reason is required';
  END IF;

  SELECT * INTO v_record
    FROM public.kyc_records
   WHERE id = p_kyc_record_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'kyc record was not found';
  END IF;

  IF v_record.user_id = v_actor THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff cannot review their own record';
  END IF;

  IF v_record.kyc_status NOT IN ('pending', 'under_review') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'kyc record cannot be reviewed from this status';
  END IF;

  v_before := v_record.kyc_status::text;

  INSERT INTO public.staff_review_events (
    target_type, target_id, actor_id, decision, status_before, status_after, reason
  ) VALUES (
    'kyc_record', p_kyc_record_id, v_actor, p_decision, v_before, p_decision, p_reason
  );

  UPDATE public.kyc_records
     SET kyc_status  = p_decision::public.kyc_status,
         reviewed_by = v_actor,
         reviewed_at = now(),
         rejection_note = p_reason
   WHERE id = p_kyc_record_id
   RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_kyc_review(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_kyc_review(uuid, text, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1E. tld_fleet_review(text, uuid, text, text)                               */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_fleet_review(
  p_target_type text,
  p_target_id uuid,
  p_decision text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_actor  uuid := auth.uid();
  v_owner  uuid;
  v_status public.vehicle_status;
  v_before text;
  v_after  text;
  v_verify boolean;
  v_reviewed_at timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff review requires an authenticated user';
  END IF;

  IF NOT public.tld_staff_can_review(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff role is required to review records';
  END IF;

  IF p_target_type IS NULL OR p_target_type NOT IN ('vehicle', 'trailer') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'fleet review target type is invalid';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'needs_changes') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'fleet review decision is invalid';
  END IF;

  IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(p_reason) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'review reason is required';
  END IF;

  IF p_target_type = 'vehicle' THEN
    SELECT owner_id, vehicle_status INTO v_owner, v_status
      FROM public.vehicles WHERE id = p_target_id FOR UPDATE;
  ELSE
    SELECT owner_id, vehicle_status INTO v_owner, v_status
      FROM public.trailers WHERE id = p_target_id FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'fleet review target was not found';
  END IF;

  IF v_owner = v_actor THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff cannot review their own fleet record';
  END IF;

  IF v_status NOT IN ('pending_docs', 'under_review') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'fleet record cannot be reviewed from this status';
  END IF;

  v_before := v_status::text;

  IF p_decision = 'approved' THEN
    v_after  := 'approved';
    v_verify := true;
  ELSE
    v_after  := 'pending_docs';
    v_verify := false;
  END IF;

  IF p_target_type = 'vehicle' THEN
    UPDATE public.vehicles
       SET vehicle_status = v_after::public.vehicle_status,
           vehicle_documents_verified = v_verify,
           reviewed_by = v_actor,
           reviewed_at = now(),
           review_note = p_reason
     WHERE id = p_target_id
     RETURNING reviewed_at INTO v_reviewed_at;
  ELSE
    UPDATE public.trailers
       SET vehicle_status = v_after::public.vehicle_status,
           vehicle_documents_verified = v_verify,
           reviewed_by = v_actor,
           reviewed_at = now(),
           review_note = p_reason
     WHERE id = p_target_id
     RETURNING reviewed_at INTO v_reviewed_at;
  END IF;

  INSERT INTO public.staff_review_events (
    target_type, target_id, actor_id, decision, status_before, status_after, reason
  ) VALUES (
    p_target_type, p_target_id, v_actor, p_decision, v_before, v_after, p_reason
  );

  RETURN jsonb_build_object(
    'targetType', p_target_type,
    'id', p_target_id,
    'status', v_after,
    'documentsVerified', v_verify,
    'reviewedBy', v_actor,
    'reviewedAt', v_reviewed_at,
    'reviewNote', p_reason
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_fleet_review(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_fleet_review(text, uuid, text, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1F. client roles that exist in this database                               */
/* ------------------------------------------------------------------------- */

DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_kyc_review(uuid, text, text) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_fleet_review(text, uuid, text, text) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_staff_can_review(uuid) FROM anon';
    EXECUTE 'REVOKE ALL ON TABLE public.staff_review_events FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.staff_review_events FROM authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.staff_review_events TO authenticated';
  END IF;
END;
$roles$;
