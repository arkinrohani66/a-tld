-- Migration #11: escrows — one escrow per trip, created only by the backend.
-- Requires Migrations #1–#10.
-- Adds one table, two visibility/transition helpers, two BEFORE INSERT/UPDATE trigger
-- functions (invariant + actor guard), one updated_at trigger, six indexes, three
-- SELECT policies and a SELECT-only grant. The database enforces a deliberate strict
-- subset of the contracts escrow state machine: pending -> funded, funded ->
-- locked_for_trip, funded -> refunded, locked_for_trip -> released and
-- locked_for_trip -> disputed. Every edge out of disputed is refused, because no
-- arbitrator ruling or verified-MFA object exists yet. No ledger, payout, settlement,
-- fee, tax or refund object is created and no policy is added to a pre-existing table.

-- 11A. Helpers.

CREATE OR REPLACE FUNCTION public.tld_escrow_trip_matches(
  p_trip_id uuid,
  p_load_id uuid,
  p_driver_id uuid,
  p_shipper_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.trips t
      JOIN public.loads l ON l.id = t.load_id
     WHERE t.id = p_trip_id
       AND t.load_id = p_load_id
       AND t.driver_id = p_driver_id
       AND l.shipper_id = p_shipper_id
       AND public.tld_offer_is_accepted_for_trip(t.offer_id, t.load_id, t.driver_id)
  );
$function$;

COMMENT ON FUNCTION public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid) IS
  'Proves the escrow denormalised identifiers describe one real trip on an accepted offer. SECURITY DEFINER keeps escrow guards from evaluating trips/offers RLS, avoiding the 42P17 recursion shape. Never called from a policy.';

CREATE OR REPLACE FUNCTION public.tld_trip_status_for_escrow(p_trip_id uuid)
RETURNS public.trip_status
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT t.trip_status FROM public.trips t WHERE t.id = p_trip_id;
$function$;

COMMENT ON FUNCTION public.tld_trip_status_for_escrow(uuid) IS
  'Single read of the trip lifecycle used by the escrow transition preconditions. Never called from a policy.';

REVOKE EXECUTE ON FUNCTION public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_escrow_trip_matches(uuid, uuid, uuid, uuid) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tld_trip_status_for_escrow(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_trip_status_for_escrow(uuid) TO authenticated;

-- 11B. Table. Rates are configuration snapshots written by the backend, so no column is
-- generated: Phase 1-K.0 4C proved a generated column cannot read configuration.

CREATE TABLE IF NOT EXISTS public.escrows (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id               uuid NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
  load_id               uuid NOT NULL REFERENCES public.loads(id) ON DELETE RESTRICT,
  driver_id             uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  shipper_id            uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  escrow_status         public.escrow_status NOT NULL DEFAULT 'pending',
  currency              public.currency NOT NULL DEFAULT 'irr',
  gross_amount_irr      int8 NOT NULL,
  platform_fee_bps      integer NOT NULL DEFAULT 500,
  tax_bps               integer NOT NULL DEFAULT 0,
  platform_fee_irr      int8 NOT NULL,
  tax_on_fee_irr        int8 NOT NULL,
  net_driver_amount_irr int8 NOT NULL,
  funded_at             timestamptz,
  locked_at             timestamptz,
  released_at           timestamptz,
  refunded_at           timestamptz,
  disputed_at           timestamptz,
  dispute_reason        text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  metadata              jsonb NOT NULL DEFAULT '{}'::jsonb
);

DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_currency_irr'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_currency_irr
      CHECK (currency = 'irr');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_gross_nonnegative'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_gross_nonnegative
      CHECK (gross_amount_irr >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_fee_bps_range'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_fee_bps_range
      CHECK (platform_fee_bps BETWEEN 0 AND 10000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_tax_bps_range'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_tax_bps_range
      CHECK (tax_bps BETWEEN 0 AND 10000);
  END IF;

  -- The contracts fee calculator rounds down per component with integer division on
  -- BASIS_POINTS_DENOMINATOR = 10000. numeric arithmetic keeps the intermediate product
  -- exact above int8 range; floor() then truncates for non-negative operands.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_platform_fee_floor'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_platform_fee_floor
      CHECK (platform_fee_irr = floor(gross_amount_irr::numeric * platform_fee_bps::numeric / 10000)::int8);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_tax_on_fee_floor'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_tax_on_fee_floor
      CHECK (tax_on_fee_irr = floor(platform_fee_irr::numeric * tax_bps::numeric / 10000)::int8);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_net_amount'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_net_amount
      CHECK (net_driver_amount_irr = gross_amount_irr - platform_fee_irr - tax_on_fee_irr);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_net_nonnegative'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_net_nonnegative
      CHECK (net_driver_amount_irr >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_metadata_object'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_metadata_object
      CHECK (jsonb_typeof(metadata) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_dispute_reason_nonempty'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_dispute_reason_nonempty
      CHECK (dispute_reason IS NULL OR char_length(trim(dispute_reason)) > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_dispute_reason_required'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_dispute_reason_required
      CHECK ((disputed_at IS NOT NULL) = (dispute_reason IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_status_timestamps'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_status_timestamps
      CHECK (
        CASE escrow_status
          WHEN 'pending' THEN
            funded_at IS NULL AND locked_at IS NULL AND released_at IS NULL
            AND refunded_at IS NULL AND disputed_at IS NULL
          WHEN 'funded' THEN
            funded_at IS NOT NULL AND locked_at IS NULL AND released_at IS NULL
            AND refunded_at IS NULL AND disputed_at IS NULL
          WHEN 'locked_for_trip' THEN
            funded_at IS NOT NULL AND locked_at IS NOT NULL AND released_at IS NULL
            AND refunded_at IS NULL AND disputed_at IS NULL
          WHEN 'disputed' THEN
            funded_at IS NOT NULL AND locked_at IS NOT NULL AND disputed_at IS NOT NULL
            AND released_at IS NULL AND refunded_at IS NULL
          WHEN 'released' THEN
            funded_at IS NOT NULL AND locked_at IS NOT NULL AND released_at IS NOT NULL
            AND refunded_at IS NULL
          WHEN 'refunded' THEN
            -- Two paths, matching the contracts table: funded -> refunded leaves locked_at
            -- and disputed_at NULL, disputed -> refunded carries both.
            funded_at IS NOT NULL AND refunded_at IS NOT NULL AND released_at IS NULL
            AND ((disputed_at IS NULL AND locked_at IS NULL)
                 OR (disputed_at IS NOT NULL AND locked_at IS NOT NULL))
        END
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.escrows'::regclass AND conname = 'escrows_timeline_order'
  ) THEN
    ALTER TABLE public.escrows ADD CONSTRAINT escrows_timeline_order
      CHECK (
        (locked_at IS NULL OR (funded_at IS NOT NULL AND locked_at >= funded_at))
        AND (disputed_at IS NULL OR (locked_at IS NOT NULL AND disputed_at >= locked_at))
        AND (released_at IS NULL OR (locked_at IS NOT NULL AND released_at >= locked_at))
        AND (refunded_at IS NULL OR (funded_at IS NOT NULL AND refunded_at >= funded_at))
      );
  END IF;
END $constraints$;

COMMENT ON TABLE public.escrows IS
  'One escrow per trip. load_id, driver_id and shipper_id are denormalised so visibility stays non-recursive and never reads trips or offers from RLS. This table stores no ledger entries: money movement is not recorded here. Amounts are rials in int8, mirroring MAX_PG_BIGINT in the contracts money module.';

COMMENT ON COLUMN public.escrows.platform_fee_bps IS
  'Snapshot of the fee configuration at creation so the floor arithmetic stays reproducible when configuration changes.';

COMMENT ON COLUMN public.escrows.tax_bps IS
  'Snapshot of the tax configuration at creation so the floor arithmetic stays reproducible when configuration changes.';

COMMENT ON COLUMN public.escrows.metadata IS
  'Backend-owned JSON object. It is not a payment, PSP, settlement or audit store.';

-- 11C. Indexes. No plain unique on load_id: Phase 1-K.0 5B proved it makes a
-- re-offered load unpayable forever. A second escrow per load is allowed once the
-- previous one is released or refunded, so history survives.

CREATE INDEX IF NOT EXISTS escrows_load_id_idx ON public.escrows(load_id);
CREATE INDEX IF NOT EXISTS escrows_driver_id_idx ON public.escrows(driver_id);
CREATE INDEX IF NOT EXISTS escrows_shipper_id_idx ON public.escrows(shipper_id);
CREATE INDEX IF NOT EXISTS escrows_status_idx ON public.escrows(escrow_status);
CREATE UNIQUE INDEX IF NOT EXISTS escrows_one_per_trip ON public.escrows(trip_id);
CREATE UNIQUE INDEX IF NOT EXISTS escrows_one_active_per_load
  ON public.escrows(load_id)
  WHERE escrow_status NOT IN ('released', 'refunded');

-- 11D. updated_at trigger.

CREATE OR REPLACE TRIGGER escrows_updated_at
BEFORE UPDATE ON public.escrows
FOR EACH ROW
EXECUTE FUNCTION public.tld_updated_at_touch();

-- 11E. Invariant trigger. No auth.uid() bypass: backend writes obey it too.

CREATE OR REPLACE FUNCTION public.tld_escrow_assert_invariants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_trip_status public.trip_status;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT public.tld_escrow_trip_matches(
         NEW.trip_id, NEW.load_id, NEW.driver_id, NEW.shipper_id
       ) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'an escrow must reference one trip on an accepted offer matching load, driver and shipper';
    END IF;

    IF NEW.escrow_status <> 'pending' THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'an escrow is created in pending status';
    END IF;

    IF NEW.driver_id = NEW.shipper_id THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'escrow driver and shipper must differ';
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.load_id IS DISTINCT FROM OLD.load_id
     OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
     OR NEW.shipper_id IS DISTINCT FROM OLD.shipper_id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.gross_amount_irr IS DISTINCT FROM OLD.gross_amount_irr
     OR NEW.platform_fee_bps IS DISTINCT FROM OLD.platform_fee_bps
     OR NEW.tax_bps IS DISTINCT FROM OLD.tax_bps
     OR NEW.platform_fee_irr IS DISTINCT FROM OLD.platform_fee_irr
     OR NEW.tax_on_fee_irr IS DISTINCT FROM OLD.tax_on_fee_irr
     OR NEW.net_driver_amount_irr IS DISTINCT FROM OLD.net_driver_amount_irr
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'escrow identity, parties and money columns are immutable';
  END IF;

  IF NEW.escrow_status IS NOT DISTINCT FROM OLD.escrow_status THEN
    IF NEW.funded_at IS DISTINCT FROM OLD.funded_at
       OR NEW.locked_at IS DISTINCT FROM OLD.locked_at
       OR NEW.released_at IS DISTINCT FROM OLD.released_at
       OR NEW.refunded_at IS DISTINCT FROM OLD.refunded_at
       OR NEW.disputed_at IS DISTINCT FROM OLD.disputed_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'escrow lifecycle timestamps are system-managed';
    END IF;

    RETURN NEW;
  END IF;

  -- Transition table: a deliberate strict subset of the contracts escrow table.
  IF NOT (
       (OLD.escrow_status = 'pending' AND NEW.escrow_status = 'funded')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'locked_for_trip')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'refunded')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'released')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'disputed')
  ) THEN
    IF OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'resolving a disputed escrow requires an arbitrator ruling and verified MFA, which have no database object yet';
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  -- A supplied value for a stamp the transition does not set is rejected, so a caller
  -- cannot pre-date or back-date a lifecycle event.
  IF (NEW.funded_at IS DISTINCT FROM OLD.funded_at AND NEW.escrow_status <> 'funded')
     OR (NEW.locked_at IS DISTINCT FROM OLD.locked_at AND NEW.escrow_status <> 'locked_for_trip')
     OR (NEW.released_at IS DISTINCT FROM OLD.released_at AND NEW.escrow_status <> 'released')
     OR (NEW.refunded_at IS DISTINCT FROM OLD.refunded_at AND NEW.escrow_status <> 'refunded')
     OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND NEW.escrow_status <> 'disputed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'escrow lifecycle timestamps are system-managed';
  END IF;

  v_trip_status := public.tld_trip_status_for_escrow(OLD.trip_id);

  IF NEW.escrow_status = 'locked_for_trip'
     AND v_trip_status NOT IN ('en_route', 'arrived', 'completed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'locking an escrow requires a started trip';
  END IF;

  IF NEW.escrow_status = 'released' AND v_trip_status <> 'completed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'releasing an escrow requires a completed trip';
  END IF;

  IF NEW.escrow_status = 'refunded' AND v_trip_status <> 'cancelled' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'refunding an escrow requires a cancelled trip';
  END IF;

  IF NEW.escrow_status = 'disputed' AND v_trip_status <> 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'disputing an escrow requires a disputed trip';
  END IF;

  IF NEW.escrow_status = 'funded' THEN
    NEW.funded_at := now();
  ELSIF NEW.escrow_status = 'locked_for_trip' THEN
    NEW.locked_at := now();
  ELSIF NEW.escrow_status = 'released' THEN
    NEW.released_at := now();
  ELSIF NEW.escrow_status = 'refunded' THEN
    NEW.refunded_at := now();
  ELSIF NEW.escrow_status = 'disputed' THEN
    NEW.disputed_at := now();
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_escrow_assert_invariants() IS
  'Asserts the escrow reference, status, immutability, transition and trip-precondition invariants. Intentionally has no auth.uid() bypass: backend writes obey it too.';

-- 11F. Actor guard. Backend writes are the only writers in this phase.

CREATE OR REPLACE FUNCTION public.tld_escrow_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  -- Service-role/backend context. Keep this bypass as the first executable statement.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'escrow writes are backend-controlled in this phase';
END;
$function$;

COMMENT ON FUNCTION public.tld_escrow_guard_write() IS
  'Guards every JWT-context write to public.escrows. auth.uid() IS NULL is the service-role/backend context; keep that bypass as the first executable statement. No role in JWT context may write an escrow in Migration #11.';

CREATE OR REPLACE TRIGGER tld_escrow_assert_invariants
BEFORE INSERT OR UPDATE ON public.escrows
FOR EACH ROW
EXECUTE FUNCTION public.tld_escrow_assert_invariants();

CREATE OR REPLACE TRIGGER tld_escrow_guard_write
BEFORE INSERT OR UPDATE ON public.escrows
FOR EACH ROW
EXECUTE FUNCTION public.tld_escrow_guard_write();

REVOKE EXECUTE ON FUNCTION public.tld_escrow_assert_invariants() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_escrow_guard_write() FROM PUBLIC;

-- 11G. RLS: SELECT only. Shipper visibility uses the denormalised shipper_id, so no
-- policy names public.trips or public.offers.

ALTER TABLE public.escrows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS escrows_select_driver_own ON public.escrows;
CREATE POLICY escrows_select_driver_own ON public.escrows
  FOR SELECT USING (driver_id = auth.uid());

DROP POLICY IF EXISTS escrows_select_shipper_own ON public.escrows;
CREATE POLICY escrows_select_shipper_own ON public.escrows
  FOR SELECT USING (shipper_id = auth.uid());

DROP POLICY IF EXISTS escrows_select_staff ON public.escrows;
CREATE POLICY escrows_select_staff ON public.escrows
  FOR SELECT USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

-- 11H. Privileges.

REVOKE ALL ON public.escrows FROM PUBLIC;
GRANT SELECT ON public.escrows TO authenticated;
