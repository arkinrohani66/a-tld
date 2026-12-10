-- Migration #18: atomic offer acceptance.
-- Reopens the frozen #1-#17 database additively for one proven reason (Phase 3-C
-- Step 1): trips, escrows and ledger writes are backend-only, so a shipper could
-- accept an offer and leave the load with no trip and no money. tld_accept_offer()
-- closes that gap in a single transaction without a service-role key.
-- Requires Migrations #1-#17.

-- ---------------------------------------------------------------------------
-- 18A. Context lease. Kept outside the exposed schema: the guards trust the
-- context flag only while a lease row for this transaction exists, and no client
-- role can insert one.
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS tld_internal;
REVOKE ALL ON SCHEMA tld_internal FROM PUBLIC;

CREATE TABLE IF NOT EXISTS tld_internal.accept_offer_leases (
  txid       bigint PRIMARY KEY,
  offer_id   uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE tld_internal.accept_offer_leases FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 18B. The predicate the guards ask. SECURITY DEFINER so it can read the lease
-- table regardless of the caller's grants.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tld_accept_offer_context_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT coalesce(current_setting('tld.backend_context', true), '') = 'accept_offer'
     AND EXISTS (
           SELECT 1
             FROM tld_internal.accept_offer_leases l
            WHERE l.txid = txid_current()
         );
$function$;

REVOKE ALL ON FUNCTION public.tld_accept_offer_context_active() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 18C. Acceptance: offer -> accepted, siblings -> rejected, load ->
-- offer_accepted, trip row, pending escrow. Money is derived here from the offer
-- row; the caller never sends an amount and this function never touches the
-- ledger.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tld_accept_offer(p_offer_id uuid)
RETURNS TABLE (
  offer_id      uuid,
  load_id       uuid,
  trip_id       uuid,
  escrow_id     uuid,
  escrow_status public.escrow_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_uid       uuid;
  v_offer     public.offers%ROWTYPE;
  v_load      public.loads%ROWTYPE;
  v_violation text;
  v_trip_id   uuid;
  v_escrow_id uuid;
  v_gross     bigint;
  v_fee_bps   integer := 500;
  v_tax_bps   integer := 0;
  v_fee       bigint;
  v_tax       bigint;
BEGIN
  -- 1. Never callable from an unauthenticated or claims-less context, even though
  --    the function is definer.
  v_uid := auth.uid();

  IF v_uid IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer acceptance requires an authenticated user';
  END IF;

  -- 2. Lock both rows, offer first then load, so two acceptances serialise.
  SELECT * INTO v_offer FROM public.offers WHERE id = p_offer_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer_accept_not_load_owner';
  END IF;

  SELECT * INTO v_load FROM public.loads WHERE id = v_offer.load_id FOR UPDATE;

  IF NOT FOUND OR v_load.shipper_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer_accept_not_load_owner';
  END IF;

  IF v_offer.offer_status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'offer_not_acceptable';
  END IF;

  IF v_load.load_status <> 'posted' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'offer_not_acceptable';
  END IF;

  -- 3. Matching is enforced at acceptance as well as at insert, so a vehicle
  --    unapproved after the offer cannot slip through.
  v_violation := public.tld_offer_matching_violation(
    v_load.id,
    v_offer.vehicle_id,
    v_offer.trailer_id
  );

  IF v_violation IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = v_violation;
  END IF;

  -- 4. Enter the narrow context the guards accept: the flag plus a lease row no
  --    client role can write.
  INSERT INTO tld_internal.accept_offer_leases (txid, offer_id)
  VALUES (txid_current(), p_offer_id)
  ON CONFLICT (txid) DO UPDATE SET offer_id = EXCLUDED.offer_id;

  PERFORM set_config('tld.backend_context', 'accept_offer', true);

  -- 5. Writes, in the order the acceptance means.
  UPDATE public.offers
     SET offer_status = 'accepted'
   WHERE id = p_offer_id;

  UPDATE public.offers AS o
     SET offer_status = 'rejected'
   WHERE o.load_id = v_load.id
     AND o.id <> p_offer_id
     AND o.offer_status = 'pending';

  UPDATE public.loads
     SET load_status = 'offer_accepted'
   WHERE id = v_load.id;

  INSERT INTO public.trips (offer_id, load_id, driver_id)
  VALUES (p_offer_id, v_load.id, v_offer.driver_id)
  RETURNING id INTO v_trip_id;

  v_gross := v_offer.amount_irr;
  v_fee   := floor(v_gross::numeric * v_fee_bps::numeric / 10000)::bigint;
  v_tax   := floor(v_fee::numeric * v_tax_bps::numeric / 10000)::bigint;

  INSERT INTO public.escrows (
    trip_id,
    load_id,
    driver_id,
    shipper_id,
    escrow_status,
    currency,
    gross_amount_irr,
    platform_fee_bps,
    tax_bps,
    platform_fee_irr,
    tax_on_fee_irr,
    net_driver_amount_irr
  )
  VALUES (
    v_trip_id,
    v_load.id,
    v_offer.driver_id,
    v_uid,
    'pending',
    'irr',
    v_gross,
    v_fee_bps,
    v_tax_bps,
    v_fee,
    v_tax,
    v_gross - v_fee - v_tax
  )
  RETURNING id INTO v_escrow_id;

  -- 6. Leave the context: both the flag and the lease disappear before returning.
  DELETE FROM tld_internal.accept_offer_leases WHERE txid = txid_current();
  PERFORM set_config('tld.backend_context', '', true);

  RETURN QUERY
    SELECT p_offer_id, v_load.id, v_trip_id, v_escrow_id, 'pending'::public.escrow_status;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_accept_offer(uuid) FROM PUBLIC;

DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.tld_accept_offer(uuid) FROM anon';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.tld_accept_offer(uuid) FROM authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tld_accept_offer(uuid) TO authenticated';
  END IF;
END $grants$;

COMMENT ON FUNCTION public.tld_accept_offer(uuid) IS
  'Accepts one pending offer on a posted load owned by the caller and, in the same transaction, rejects the load''s other pending offers, moves the load to offer_accepted, creates the scheduled trip and a pending escrow whose gross comes from the offer row. Fees are derived here from the escrow rate columns, the ledger is untouched, and no service-role key or JWT claim is manipulated.';

-- ---------------------------------------------------------------------------
-- 18D. The three guards, re-issued additively: trips, escrows and loads now also
-- accept the narrow acceptance context. The ledger guard is deliberately NOT
-- touched — ledger writes stay backend-only, which suite 18 proves.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tld_trips_guard_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_role   public.user_role;
  v_status public.user_role_status;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Migration #18: only public.tld_accept_offer() may write here in a JWT
  -- context. The flag alone is spoofable by a role with a SQL session, so the
  -- flag must also be backed by a lease row in tld_internal, which no client
  -- role can insert.
  IF public.tld_accept_offer_context_active() THEN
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
      -- #15 departure gate: the consignment note must exist before the trip starts.
      -- The backend path (auth.uid() IS NULL) is gated separately in 15D by the
      -- BEFORE UPDATE constraint trigger tld_trips_assert_departure_note, because
      -- the early return below this block skips client-side checks by design.
      IF NOT EXISTS (
        SELECT 1
          FROM public.shipment_documents sd
         WHERE sd.trip_id = NEW.id
           AND sd.document_type = 'consignment_note'
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514',
          MESSAGE = 'consignment_note_required_before_departure';
      END IF;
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
    END IF;

    IF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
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

CREATE OR REPLACE FUNCTION public.tld_escrow_guard_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- Service-role/backend context. Keep this bypass as the first executable statement.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Migration #18: only public.tld_accept_offer() may write here in a JWT
  -- context. The flag alone is spoofable by a role with a SQL session, so the
  -- flag must also be backed by a lease row in tld_internal, which no client
  -- role can insert.
  IF public.tld_accept_offer_context_active() THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'escrow writes are backend-controlled in this phase';
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_loads_guard_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_role public.user_role;
  v_role_status public.user_role_status;
  v_commercial_changed boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Migration #18: only public.tld_accept_offer() may write here in a JWT
  -- context. The flag alone is spoofable by a role with a SQL session, so the
  -- flag must also be backed by a lease row in tld_internal, which no client
  -- role can insert.
  IF public.tld_accept_offer_context_active() THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.shipper_id IS DISTINCT FROM OLD.shipper_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'load identity, shipper_id and created_at are immutable in client context';
  END IF;

  IF NEW.posted_at IS DISTINCT FROM OLD.posted_at
     OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'load lifecycle timestamps are system-managed';
  END IF;

  v_commercial_changed := (
       NEW.cargo_title IS DISTINCT FROM OLD.cargo_title
    OR NEW.cargo_description IS DISTINCT FROM OLD.cargo_description
    OR NEW.pickup_province IS DISTINCT FROM OLD.pickup_province
    OR NEW.pickup_city IS DISTINCT FROM OLD.pickup_city
    OR NEW.pickup_address IS DISTINCT FROM OLD.pickup_address
    OR NEW.delivery_province IS DISTINCT FROM OLD.delivery_province
    OR NEW.delivery_city IS DISTINCT FROM OLD.delivery_city
    OR NEW.delivery_address IS DISTINCT FROM OLD.delivery_address
    OR NEW.pickup_window_starts_at IS DISTINCT FROM OLD.pickup_window_starts_at
    OR NEW.pickup_window_ends_at IS DISTINCT FROM OLD.pickup_window_ends_at
    OR NEW.delivery_window_starts_at IS DISTINCT FROM OLD.delivery_window_starts_at
    OR NEW.delivery_window_ends_at IS DISTINCT FROM OLD.delivery_window_ends_at
    OR NEW.required_vehicle_type IS DISTINCT FROM OLD.required_vehicle_type
    OR NEW.weight_kg IS DISTINCT FROM OLD.weight_kg
    OR NEW.amount_irr IS DISTINCT FROM OLD.amount_irr
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.notes IS DISTINCT FROM OLD.notes
  );

  IF OLD.load_status <> 'draft' AND v_commercial_changed THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'posted load commercial terms are immutable; cancel and create a new load instead';
  END IF;

  v_role := public.tld_current_user_role();
  v_role_status := public.tld_current_user_role_status();

  -- 7E.1 Active shipper acting on its own load.
  IF v_role IN ('individual_shipper', 'company_shipper')
     AND v_role_status = 'active'
     AND OLD.shipper_id = auth.uid() THEN

    IF OLD.load_status = 'draft' AND NEW.load_status = 'draft' THEN
      NEW.posted_at := NULL;
      NEW.cancelled_at := NULL;
      RETURN NEW;
    END IF;

    IF OLD.load_status = 'draft' AND NEW.load_status = 'posted' THEN
      IF NOT public.tld_current_user_has_approved_kyc() THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'approved KYC is required to publish a load';
      END IF;
      IF v_commercial_changed THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'publish the finalized draft without changing commercial terms in the same statement';
      END IF;
      NEW.posted_at := now();
      NEW.cancelled_at := NULL;
      RETURN NEW;
    END IF;

    IF OLD.load_status = 'draft' AND NEW.load_status = 'cancelled' THEN
      IF v_commercial_changed THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'cancel the load without changing commercial terms in the same statement';
      END IF;
      NEW.posted_at := now();
      NEW.cancelled_at := now();
      RETURN NEW;
    END IF;

    IF OLD.load_status = 'posted' AND NEW.load_status = 'posted' THEN
      NEW.posted_at := OLD.posted_at;
      NEW.cancelled_at := NULL;
      RETURN NEW;
    END IF;

    IF OLD.load_status = 'posted' AND NEW.load_status = 'cancelled' THEN
      IF v_commercial_changed THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'cancel the load without changing commercial terms in the same statement';
      END IF;
      NEW.posted_at := OLD.posted_at;
      NEW.cancelled_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'load status transition is not allowed for this role';
  END IF;

  -- 7E.2 Active operational staff: cancellation of draft/posted loads only.
  IF v_role IN ('super_admin', 'ops_admin') AND v_role_status = 'active' THEN

    IF NEW.load_status = 'cancelled' AND OLD.load_status IN ('draft', 'posted') THEN
      IF v_commercial_changed THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'staff cancellation cannot change load commercial terms';
      END IF;
      IF OLD.load_status = 'draft' THEN
        NEW.posted_at := now();
      ELSE
        NEW.posted_at := OLD.posted_at;
      END IF;
      NEW.cancelled_at := now();
      RETURN NEW;
    END IF;

    IF NEW.load_status = OLD.load_status AND OLD.load_status IN ('draft', 'posted') THEN
      IF v_commercial_changed THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'staff cannot change load commercial terms in client context';
      END IF;
      NEW.posted_at := OLD.posted_at;
      IF OLD.load_status = 'draft' THEN
        NEW.cancelled_at := NULL;
      END IF;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'load status transition is backend-controlled';
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'load writes are not allowed for this role';
END;
$function$;
