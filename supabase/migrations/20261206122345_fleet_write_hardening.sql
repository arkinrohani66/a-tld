-- Migration #5: fleet insert, ownership and authenticated-grant hardening.
-- Requires Migrations #1 to #4.
--
-- Closes the two write-boundary gaps measured in Phase 1-E.0:
--   GAP-A  a driver could pre-seed reviewed_by / reviewed_at / review_note on
--          their own pending_docs row, so staff review metadata was forgeable.
--   GAP-B  an ops_admin could move an existing fleet row to another owner
--          through vehicles_update_staff / trailers_update_staff, which pin
--          neither owner_id in WITH CHECK nor the trigger.
--
-- Every object below is either dropped and recreated or granted idempotently,
-- so a second application is a no-op rather than an error.

-- 5a. Client inserts may not carry staff review metadata.
--
-- The insert policies are replaced, not added to, because a guarded
-- CREATE POLICY IF NOT EXISTS would leave the weaker earlier definition in
-- place on a database that already applied the previous revision. The
-- backend/service-role path bypasses RLS entirely and is still responsible
-- for trusted audit data on imported rows.
DROP POLICY IF EXISTS vehicles_insert_own ON public.vehicles;
CREATE POLICY vehicles_insert_own ON public.vehicles
  FOR INSERT
  WITH CHECK (
    owner_id = auth.uid()
    AND vehicle_status = 'pending_docs'
    AND vehicle_documents_verified = false
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND review_note IS NULL
  );

DROP POLICY IF EXISTS trailers_insert_own ON public.trailers;
CREATE POLICY trailers_insert_own ON public.trailers
  FOR INSERT
  WITH CHECK (
    owner_id = auth.uid()
    AND vehicle_status = 'pending_docs'
    AND vehicle_documents_verified = false
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND review_note IS NULL
  );

-- 5b. Ownership is immutable for every client and JWT role.
--
-- The check runs before the reviewer checks so that a forged ownership change
-- reports its own reason instead of being masked by a reviewer-column error.
-- It runs after the auth.uid() gate: the backend service role has no current
-- user and keeps the ability to transfer ownership.
--
-- Reviewer metadata semantics after this migration:
--   * approved -> suspended does not rewrite reviewer metadata in this phase.
--   * retired and suspended are operational status actions, not approval or
--     rejection review events, so they leave reviewed_by/reviewed_at alone.
--   * full status-history auditing is deferred to a future append-only audit
--     table; this migration keeps the current single-row model.
CREATE OR REPLACE FUNCTION public.tld_fleet_guard_review()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'fleet owner_id may be changed only by the backend service role';
  END IF;

  IF public.tld_current_user_role() NOT IN ('super_admin', 'ops_admin')
     AND (NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
          OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
          OR NEW.review_note IS DISTINCT FROM OLD.review_note) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'reviewer columns may be changed only by staff';
  END IF;

  IF OLD.vehicle_status = 'approved'
     AND (NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
          OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'reviewed_by and reviewed_at are immutable once a fleet row is approved';
  END IF;

  IF NEW.vehicle_status IS DISTINCT FROM OLD.vehicle_status
     AND NEW.vehicle_status = 'approved' THEN
    IF NOT (NEW.reviewed_by = auth.uid() AND NEW.reviewed_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'fleet approval requires reviewed_by = current user and reviewed_at set';
    END IF;
  END IF;

  IF NEW.vehicle_status IS DISTINCT FROM OLD.vehicle_status
     AND NEW.vehicle_status = 'pending_docs'
     AND OLD.vehicle_status = 'under_review' THEN
    IF NOT (NEW.reviewed_by = auth.uid() AND NEW.reviewed_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'fleet rejection requires reviewed_by = current user and reviewed_at set';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- The function is reachable through the table triggers alone; no client role
-- needs to call it directly.
REVOKE EXECUTE ON FUNCTION public.tld_fleet_guard_review() FROM PUBLIC;

COMMENT ON FUNCTION public.tld_fleet_guard_review() IS
  'Guards fleet row writes for client/JWT roles: owner_id is immutable, reviewer columns are staff-only, review metadata is immutable once approved, and approve/reject transitions require attribution. Returns early when auth.uid() IS NULL, which is the backend service-role path.';

COMMENT ON COLUMN public.vehicles.reviewed_by IS
  'Staff user who last approved or rejected the row. Set by staff only; the client insert policy requires NULL and the guard blocks non-staff writes.';
COMMENT ON COLUMN public.vehicles.reviewed_at IS
  'Timestamp of the last approve/reject decision. Set by staff only; immutable once the row is approved.';
COMMENT ON COLUMN public.trailers.reviewed_by IS
  'Staff user who last approved or rejected the row. Set by staff only; the client insert policy requires NULL and the guard blocks non-staff writes.';
COMMENT ON COLUMN public.trailers.reviewed_at IS
  'Timestamp of the last approve/reject decision. Set by staff only; immutable once the row is approved.';

-- 5c. Explicit privileges for the authenticated role.
--
-- Up to Migration #4 the suites granted these themselves and production relied
-- on Supabase default privileges, which left the boundary undocumented and
-- untestable. Stating them here makes the matrix reviewable and keeps the
-- dangerous edges closed: no INSERT on public.users (signup is a backend
-- operation) and no DELETE on public.kyc_records (a KYC document trail is
-- never erased by a client).
GRANT USAGE ON SCHEMA public TO authenticated;

GRANT SELECT, UPDATE, DELETE ON public.users TO authenticated;

GRANT SELECT, INSERT, UPDATE ON public.kyc_records TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.vehicles, public.trailers
  TO authenticated;
