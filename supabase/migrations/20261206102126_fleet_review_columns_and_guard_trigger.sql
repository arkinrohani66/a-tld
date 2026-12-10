-- Migration #4: fleet review columns and guard trigger. Requires Migrations #1, #2 and #3.
--
-- Adds the review trail that Phase 1-D deferred: who reviewed a vehicle or
-- trailer, when, and an optional note. A guard trigger enforces the review
-- contract that a row policy alone cannot express (it cannot compare OLD and
-- NEW), and the staff update policies require reviewer fields at approval.
--
-- Review contract:
--   approval (-> approved) requires reviewed_by = the current user and reviewed_at set
--   rejection (under_review -> pending_docs) requires the same, so a rejected row
--     records who rejected it and when
--   once a row is approved, reviewed_by and reviewed_at are immutable
--   only super_admin and ops_admin may change any of the three review columns
--   the service-role path (auth.uid() IS NULL) is exempt: it is the backend
--     service-role context and is not a human review
--
-- No new table, no new enum label, no policy on any other table.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'vehicles' AND column_name = 'reviewed_by'
  ) THEN
    ALTER TABLE public.vehicles ADD COLUMN reviewed_by uuid REFERENCES public.users(id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'vehicles' AND column_name = 'reviewed_at'
  ) THEN
    ALTER TABLE public.vehicles ADD COLUMN reviewed_at timestamptz;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'vehicles' AND column_name = 'review_note'
  ) THEN
    ALTER TABLE public.vehicles ADD COLUMN review_note text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'reviewed_by'
  ) THEN
    ALTER TABLE public.trailers ADD COLUMN reviewed_by uuid REFERENCES public.users(id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'reviewed_at'
  ) THEN
    ALTER TABLE public.trailers ADD COLUMN reviewed_at timestamptz;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trailers' AND column_name = 'review_note'
  ) THEN
    ALTER TABLE public.trailers ADD COLUMN review_note text;
  END IF;
END
$$;

COMMENT ON COLUMN public.vehicles.reviewed_by IS
  'Staff member who approved or rejected the row; equals auth.uid() at that moment. NULL before a review and for service-role writes.';
COMMENT ON COLUMN public.vehicles.reviewed_at IS
  'When the row was approved or rejected. NULL before a review.';
COMMENT ON COLUMN public.vehicles.review_note IS
  'Optional staff note for the review; visible to the owner through the row policies.';
COMMENT ON COLUMN public.trailers.reviewed_by IS
  'Staff member who approved or rejected the row; equals auth.uid() at that moment. NULL before a review and for service-role writes.';
COMMENT ON COLUMN public.trailers.reviewed_at IS
  'When the row was approved or rejected. NULL before a review.';
COMMENT ON COLUMN public.trailers.review_note IS
  'Optional staff note for the review; visible to the owner through the row policies.';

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

COMMENT ON FUNCTION public.tld_fleet_guard_review() IS
  'BEFORE UPDATE guard for public.vehicles and public.trailers: staff-only review columns, immutable reviewer fields after approval, and reviewer attribution on approval and rejection. Skips the service-role context (auth.uid() IS NULL).';

REVOKE EXECUTE ON FUNCTION public.tld_fleet_guard_review() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_fleet_guard_review
  BEFORE UPDATE ON public.vehicles
  FOR EACH ROW EXECUTE FUNCTION public.tld_fleet_guard_review();

CREATE OR REPLACE TRIGGER tld_fleet_guard_review
  BEFORE UPDATE ON public.trailers
  FOR EACH ROW EXECUTE FUNCTION public.tld_fleet_guard_review();

DROP POLICY IF EXISTS vehicles_update_staff ON public.vehicles;
CREATE POLICY vehicles_update_staff ON public.vehicles
  FOR UPDATE
  USING (public.tld_current_user_role() IN ('super_admin', 'ops_admin'))
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND (vehicle_status <> 'pending_docs' OR vehicle_documents_verified = false)
    AND (vehicle_status <> 'approved' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
  );

DROP POLICY IF EXISTS trailers_update_staff ON public.trailers;
CREATE POLICY trailers_update_staff ON public.trailers
  FOR UPDATE
  USING (public.tld_current_user_role() IN ('super_admin', 'ops_admin'))
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND (vehicle_status <> 'pending_docs' OR vehicle_documents_verified = false)
    AND (vehicle_status <> 'approved' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
  );

DROP POLICY IF EXISTS vehicles_delete_staff ON public.vehicles;
CREATE POLICY vehicles_delete_staff ON public.vehicles
  FOR DELETE USING (public.tld_current_user_role() = 'super_admin');

DROP POLICY IF EXISTS trailers_delete_staff ON public.trailers;
CREATE POLICY trailers_delete_staff ON public.trailers
  FOR DELETE USING (public.tld_current_user_role() = 'super_admin');
