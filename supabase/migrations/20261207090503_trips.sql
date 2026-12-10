-- Migration #10: trips — the first trip object, created only from an accepted offer.
-- Requires Migrations #1–#9.
-- Adds one table, two visibility helpers, one BEFORE INSERT/UPDATE guard, one
-- offer-match trigger, six policies (three SELECT, three UPDATE), four indexes and
-- two unique indexes. No escrow, ledger, payout, proof-of-delivery, document or
-- live-location object. No policy is added to any pre-existing table.

-- 10A. SECURITY DEFINER helpers.
-- Phase 1-I.0 measured that a policy reading public.offers from public.trips is one
-- reverse policy away from SQLSTATE 42P17, and that a policy subquery against a table
-- the caller cannot SELECT fails with 42501. Both helpers keep the offers direction out
-- of trips RLS.

CREATE OR REPLACE FUNCTION public.tld_offer_is_accepted_for_trip(
  p_offer_id uuid,
  p_load_id uuid,
  p_driver_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.offers o
     WHERE o.id = p_offer_id
       AND o.load_id = p_load_id
       AND o.driver_id = p_driver_id
       AND o.offer_status = 'accepted'
  );
$function$;

COMMENT ON FUNCTION public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid) IS
  'Returns whether the supplied offer/load/driver triple matches an accepted offer. SECURITY DEFINER prevents trips RLS and trip guards from directly evaluating offers RLS, avoiding the recursion shape measured as SQLSTATE 42P17 in Phase 1-I.0.';

CREATE OR REPLACE FUNCTION public.tld_current_user_is_trip_driver(p_driver_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT auth.uid() IS NOT NULL AND auth.uid() = p_driver_id;
$function$;

COMMENT ON FUNCTION public.tld_current_user_is_trip_driver(uuid) IS
  'Returns whether the current JWT user is the trip driver. SECURITY DEFINER is used for consistency with trip visibility helpers; it does not grant access by itself.';

REVOKE EXECUTE ON FUNCTION public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_current_user_is_trip_driver(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_offer_is_accepted_for_trip(uuid, uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tld_current_user_is_trip_driver(uuid) TO authenticated;

-- 10B. Table public.trips.

CREATE TABLE IF NOT EXISTS public.trips (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id            uuid NOT NULL REFERENCES public.offers(id) ON DELETE RESTRICT,
  load_id             uuid NOT NULL REFERENCES public.loads(id) ON DELETE RESTRICT,
  driver_id           uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  trip_status         public.trip_status NOT NULL DEFAULT 'scheduled',
  scheduled_at        timestamptz NOT NULL DEFAULT now(),
  en_route_at         timestamptz,
  arrived_at          timestamptz,
  completed_at        timestamptz,
  cancelled_at        timestamptz,
  disputed_at         timestamptz,
  cancellation_reason text,
  dispute_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  metadata            jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Named CHECK constraints, each guarded so the migration can be applied twice.
-- en_route_at and arrived_at deliberately use one-directional checks, not equivalence:
-- Phase 1-I.0 proved an equivalence check rejects a cumulative timeline, and a completed
-- trip may carry en_route_at, arrived_at and completed_at together.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_metadata_object'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_metadata_object
      CHECK (jsonb_typeof(metadata) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_cancellation_reason_nonempty'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_cancellation_reason_nonempty
      CHECK (cancellation_reason IS NULL OR char_length(trim(cancellation_reason)) > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_dispute_reason_nonempty'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_dispute_reason_nonempty
      CHECK (dispute_reason IS NULL OR char_length(trim(dispute_reason)) > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_scheduled_timestamp_order'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_scheduled_timestamp_order
      CHECK (scheduled_at IS NOT NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_en_route_timestamp_consistency'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_en_route_timestamp_consistency
      CHECK (trip_status IN ('en_route', 'arrived', 'completed', 'disputed') OR en_route_at IS NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_arrived_timestamp_consistency'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_arrived_timestamp_consistency
      CHECK (trip_status IN ('arrived', 'completed', 'disputed') OR arrived_at IS NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_completed_timestamp_consistency'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_completed_timestamp_consistency
      CHECK ((trip_status = 'completed') = (completed_at IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_cancelled_timestamp_consistency'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_cancelled_timestamp_consistency
      CHECK ((trip_status = 'cancelled') = (cancelled_at IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_disputed_timestamp_consistency'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_disputed_timestamp_consistency
      CHECK ((trip_status = 'disputed') = (disputed_at IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_timeline_order'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_timeline_order
      CHECK (
        (en_route_at IS NULL OR en_route_at >= scheduled_at)
        AND (arrived_at IS NULL OR (en_route_at IS NOT NULL AND arrived_at >= en_route_at))
        AND (completed_at IS NULL OR (arrived_at IS NOT NULL AND completed_at >= arrived_at))
        AND (cancelled_at IS NULL OR cancelled_at >= scheduled_at)
        AND (disputed_at IS NULL OR disputed_at >= scheduled_at)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_cancelled_reason_required'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_cancelled_reason_required
      CHECK ((trip_status = 'cancelled') = (cancellation_reason IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.trips'::regclass AND conname = 'trips_dispute_reason_required'
  ) THEN
    ALTER TABLE public.trips ADD CONSTRAINT trips_dispute_reason_required
      CHECK ((trip_status = 'disputed') = (dispute_reason IS NOT NULL));
  END IF;
END $$;

COMMENT ON TABLE public.trips IS
  'Trips created from accepted offers. load_id and driver_id are denormalised intentionally to keep RLS non-recursive. This table does not store escrow, ledger, payout, proof-of-delivery, document or live location data.';

COMMENT ON COLUMN public.trips.offer_id IS
  'Accepted offer that produced this trip. Guarded by tld_trips_guard_write through tld_offer_is_accepted_for_trip.';

COMMENT ON COLUMN public.trips.load_id IS
  'Denormalised from the accepted offer so shipper visibility can use tld_user_owns_load(load_id) without reading offers from RLS.';

COMMENT ON COLUMN public.trips.driver_id IS
  'Denormalised from the accepted offer so driver visibility and driver transitions do not need to read offers from RLS.';

COMMENT ON COLUMN public.trips.metadata IS
  'Backend-owned JSON object for non-authoritative integration metadata. It is not a proof-of-delivery, payment, settlement or audit store.';

-- 10C. Indexes. No plain UNIQUE(load_id): Phase 1-I.0 proved it blocks a replacement
-- trip after completion and cannot be created on data that already holds one.

CREATE INDEX IF NOT EXISTS trips_offer_id_idx ON public.trips(offer_id);
CREATE INDEX IF NOT EXISTS trips_load_id_idx ON public.trips(load_id);
CREATE INDEX IF NOT EXISTS trips_driver_id_idx ON public.trips(driver_id);
CREATE INDEX IF NOT EXISTS trips_status_idx ON public.trips(trip_status);
CREATE UNIQUE INDEX IF NOT EXISTS trips_one_per_offer ON public.trips(offer_id);
CREATE UNIQUE INDEX IF NOT EXISTS trips_one_active_per_load
  ON public.trips(load_id)
  WHERE trip_status NOT IN ('completed', 'cancelled');

-- 10D. updated_at trigger.

CREATE OR REPLACE TRIGGER trips_updated_at
BEFORE UPDATE ON public.trips
FOR EACH ROW
EXECUTE FUNCTION public.tld_updated_at_touch();

-- 10E. Guard trigger function.

CREATE OR REPLACE FUNCTION public.tld_trips_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_role   public.user_role;
  v_status public.user_role_status;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trips are created only by the backend after offer acceptance';
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.offer_id IS DISTINCT FROM OLD.offer_id
     OR NEW.load_id IS DISTINCT FROM OLD.load_id
     OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
     OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip identity, parties and schedule are immutable in client context';
  END IF;

  IF NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip completion is backend-controlled until proof-of-delivery exists';
  END IF;

  IF NEW.metadata IS DISTINCT FROM OLD.metadata THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip metadata is backend-controlled';
  END IF;

  IF (NEW.en_route_at IS DISTINCT FROM OLD.en_route_at AND NEW.trip_status <> 'en_route')
     OR (NEW.arrived_at IS DISTINCT FROM OLD.arrived_at AND NEW.trip_status <> 'arrived')
     OR (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at AND NEW.trip_status <> 'cancelled')
     OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND NEW.trip_status <> 'disputed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip lifecycle timestamps are system-managed';
  END IF;

  v_role := public.tld_current_user_role();
  v_status := public.tld_current_user_role_status();

  IF v_role = 'driver' THEN
    IF v_status IS DISTINCT FROM 'active' OR NOT public.tld_current_user_has_approved_kyc()
       OR NOT public.tld_current_user_is_trip_driver(OLD.driver_id) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'drivers may start, arrive, cancel before pickup, or dispute an active trip';
    END IF;

    IF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'en_route' THEN
      NEW.en_route_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status = 'en_route' AND NEW.trip_status = 'arrived' THEN
      NEW.arrived_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'cancelled' THEN
      NEW.cancelled_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status IN ('en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'drivers may start, arrive, cancel before pickup, or dispute an active trip';
  END IF;

  IF v_role IN ('individual_shipper', 'company_shipper') THEN
    IF v_status IS DISTINCT FROM 'active' OR NOT public.tld_current_user_has_approved_kyc()
       OR NOT public.tld_user_owns_load(OLD.load_id) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'shippers may cancel before pickup or dispute an active trip';
    END IF;

    IF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'cancelled' THEN
      NEW.cancelled_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'shippers may cancel before pickup or dispute an active trip';
  END IF;

  IF v_role IN ('super_admin', 'ops_admin') THEN
    IF v_status <> 'active' THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'staff may only cancel or mark trips disputed in this phase';
    END IF;

    IF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'cancelled' THEN
      -- trips_en_route_timestamp_consistency and trips_arrived_timestamp_consistency
      -- admit a start or arrival stamp only from en_route/arrived/completed/disputed,
      -- so a cancellation clears them; cancelled_at becomes the only terminal stamp.
      NEW.en_route_at := NULL;
      NEW.arrived_at := NULL;
      NEW.cancelled_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff may only cancel or mark trips disputed in this phase';
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'trip writes are not allowed for this role';
END;
$function$;

COMMENT ON FUNCTION public.tld_trips_guard_write() IS
  'Guards every JWT-context write to public.trips: no client INSERT, immutable identity columns, backend-only completion and metadata, status-paired lifecycle timestamps, and a per-role transition matrix (driver, shipper, ops/super admin). Returns NEW immediately when auth.uid() IS NULL, which is the service-role/backend context; keep that bypass as the first executable statement or backend writes start failing with 42501. Source of truth: Phase 1-J brief, Migration #10.';

REVOKE EXECUTE ON FUNCTION public.tld_trips_guard_write() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_trips_guard_write
BEFORE INSERT OR UPDATE ON public.trips
FOR EACH ROW
EXECUTE FUNCTION public.tld_trips_guard_write();

-- 10F. Offer-match trigger function. This one intentionally has no auth.uid() bypass:
-- even backend writes must reference an accepted offer that matches load and driver.

CREATE OR REPLACE FUNCTION public.tld_trips_assert_offer_match()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NOT public.tld_offer_is_accepted_for_trip(NEW.offer_id, NEW.load_id, NEW.driver_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a trip must reference an accepted offer matching offer_id, load_id and driver_id';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_trips_assert_offer_match() IS
  'Asserts that a trip references an accepted offer whose offer_id, load_id and driver_id match the row. This trigger intentionally has no auth.uid() bypass because even backend writes must reference an accepted offer.';

REVOKE EXECUTE ON FUNCTION public.tld_trips_assert_offer_match() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_trips_assert_offer_match
BEFORE INSERT OR UPDATE OF offer_id, load_id, driver_id ON public.trips
FOR EACH ROW
EXECUTE FUNCTION public.tld_trips_assert_offer_match();

-- 10G. Row level security: three SELECT policies, three UPDATE policies.
-- No INSERT policy, no DELETE policy, no anon policy, no policy on loads or offers.
-- The UPDATE policies expose only the three non-terminal statuses, so a completed,
-- cancelled or disputed trip is read-only in every JWT context.

ALTER TABLE public.trips ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trips_select_driver_own ON public.trips;
CREATE POLICY trips_select_driver_own
  ON public.trips
  FOR SELECT
  USING (driver_id = auth.uid());

DROP POLICY IF EXISTS trips_select_shipper_load ON public.trips;
CREATE POLICY trips_select_shipper_load
  ON public.trips
  FOR SELECT
  USING (public.tld_user_owns_load(load_id));

DROP POLICY IF EXISTS trips_select_staff ON public.trips;
CREATE POLICY trips_select_staff
  ON public.trips
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS trips_update_driver_own ON public.trips;
CREATE POLICY trips_update_driver_own
  ON public.trips
  FOR UPDATE
  USING (
    driver_id = auth.uid()
    AND public.tld_current_user_role() = 'driver'
    AND public.tld_current_user_role_status() = 'active'
    AND trip_status IN ('scheduled', 'en_route', 'arrived')
  )
  WITH CHECK (
    driver_id = auth.uid()
    AND trip_status IN ('en_route', 'arrived', 'cancelled', 'disputed')
  );

DROP POLICY IF EXISTS trips_update_shipper_load ON public.trips;
CREATE POLICY trips_update_shipper_load
  ON public.trips
  FOR UPDATE
  USING (
    public.tld_user_owns_load(load_id)
    AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
    AND public.tld_current_user_role_status() = 'active'
    AND trip_status IN ('scheduled', 'en_route', 'arrived')
  )
  WITH CHECK (
    public.tld_user_owns_load(load_id)
    AND trip_status IN ('cancelled', 'disputed')
  );

DROP POLICY IF EXISTS trips_update_staff ON public.trips;
CREATE POLICY trips_update_staff
  ON public.trips
  FOR UPDATE
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
    AND trip_status IN ('scheduled', 'en_route', 'arrived')
  )
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
    AND trip_status IN ('cancelled', 'disputed')
  );

-- 10H. Privileges. Clients read and update trips; only the backend inserts.

REVOKE ALL ON public.trips FROM PUBLIC;
GRANT SELECT, UPDATE ON public.trips TO authenticated;
