-- Migration #17: OTP-backed electronic confirmation, weight-discrepancy review
-- and the escrow release gate.
--
-- Requires Migrations #1 to #16. None of #1-#16 is edited by this file; the one
-- function this migration replaces (#11's tld_escrow_assert_invariants) is
-- re-issued verbatim except for the narrow LOCKED_FOR_TRIP -> RELEASED branch,
-- and its money columns, transition table and stamping stay untouched.
--
-- PLAN (Step 1 evidence, implemented here):
--   * the extended guard is public.tld_escrow_assert_invariants() from #11;
--   * arbitration_rulings is new: no disputes/arbitration table exists in #1-#16;
--   * new load column: requires_laden_weighbridge; new trip column:
--     weight_discrepancy_status. trips.tare_weight_kg / laden_weight_kg already
--     exist (#15) and no net-weight column is added: net = laden - tare is
--     computed, never stored;
--   * new tables: electronic_confirmations, arbitration_rulings. No new enum type.
--   * No raw OTP or used code is stored: only challenge_id (an opaque uuid),
--     content_hash and document_hashes.
--
-- MFA trust boundary: mfa_verified is a boolean asserted by the arbitration
-- caller, exactly as the contracts' escrow context assumes. There is no MFA
-- representation in this database and this migration does not invent one; the
-- table CHECK only refuses a release_approved ruling that does not carry it.

-- ---------------------------------------------------------------------------
-- 17A. The load's "laden ticket required" flag
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'loads'
       AND column_name = 'requires_laden_weighbridge'
  ) THEN
    ALTER TABLE public.loads
      ADD COLUMN requires_laden_weighbridge boolean NOT NULL DEFAULT false;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 17B. The trip's weight-review sub-state
--
-- Separate from trip_status on purpose: the lifecycle enum is untouched, and
-- this column tracks only the weighbridge review outcome.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'trips'
       AND column_name = 'weight_discrepancy_status'
  ) THEN
    ALTER TABLE public.trips
      ADD COLUMN weight_discrepancy_status text NOT NULL DEFAULT 'not_applicable';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'trips_weight_discrepancy_status_valid'
       AND conrelid = 'public.trips'::regclass
  ) THEN
    ALTER TABLE public.trips
      ADD CONSTRAINT trips_weight_discrepancy_status_valid
      CHECK (weight_discrepancy_status IN (
        'not_applicable', 'within_tolerance', 'flagged_pending',
        'flagged_accepted', 'flagged_rejected', 'flagged_arbitrated'
      ));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 17C. Electronic confirmations (append-only)
--
-- The OTP itself never reaches the database: challenge_id identifies the
-- challenge, content_hash pins what the confirmer saw, document_hashes pins the
-- files it covered. There is deliberately no otp/ code/ column.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.electronic_confirmations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id           uuid NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
  confirmation_type text NOT NULL
    CHECK (confirmation_type IN ('delivery_confirmation', 'weight_discrepancy_confirmation')),
  decision          text NOT NULL CHECK (decision IN ('accepted', 'rejected')),
  confirmed_by      uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  challenge_id      uuid NOT NULL,
  content_hash      text NOT NULL CHECK (content_hash <> ''),
  document_hashes   text[] NOT NULL DEFAULT '{}',
  ip_address        inet,
  device_summary    text,
  confirmed_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT electronic_confirmations_challenge_opaque
    CHECK (challenge_id::text <> '')
);

CREATE INDEX IF NOT EXISTS electronic_confirmations_trip_idx
  ON public.electronic_confirmations (trip_id);

CREATE OR REPLACE FUNCTION public.tld_electronic_confirmation_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0004',
    MESSAGE = 'electronic_confirmation_immutable';
END;
$function$;

DROP TRIGGER IF EXISTS tld_electronic_confirmation_guard_append_only
  ON public.electronic_confirmations;
CREATE TRIGGER tld_electronic_confirmation_guard_append_only
  BEFORE UPDATE OR DELETE ON public.electronic_confirmations
  FOR EACH ROW EXECUTE FUNCTION public.tld_electronic_confirmation_guard_append_only();

REVOKE EXECUTE ON FUNCTION public.tld_electronic_confirmation_guard_append_only() FROM PUBLIC;

-- Only the load owner confirms in MVP. Backend context (auth.uid() IS NULL) is
-- the service-role path and passes, the same convention every other guard uses.
CREATE OR REPLACE FUNCTION public.tld_electronic_confirmation_guard_confirmer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_load_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT t.load_id INTO v_load_id FROM public.trips t WHERE t.id = NEW.trip_id;

  IF NEW.confirmed_by IS DISTINCT FROM auth.uid()
     OR v_load_id IS NULL
     OR NOT public.tld_user_owns_load(v_load_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'confirmation_must_be_load_owner';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_electronic_confirmation_guard_confirmer
  ON public.electronic_confirmations;
CREATE TRIGGER tld_electronic_confirmation_guard_confirmer
  BEFORE INSERT ON public.electronic_confirmations
  FOR EACH ROW EXECUTE FUNCTION public.tld_electronic_confirmation_guard_confirmer();

REVOKE EXECUTE ON FUNCTION public.tld_electronic_confirmation_guard_confirmer() FROM PUBLIC;

ALTER TABLE public.electronic_confirmations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS electronic_confirmations_select_owner ON public.electronic_confirmations;
CREATE POLICY electronic_confirmations_select_owner
  ON public.electronic_confirmations
  FOR SELECT
  USING (
    public.tld_user_owns_load(
      (SELECT t.load_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

DROP POLICY IF EXISTS electronic_confirmations_select_driver_own ON public.electronic_confirmations;
CREATE POLICY electronic_confirmations_select_driver_own
  ON public.electronic_confirmations
  FOR SELECT
  USING (
    public.tld_current_user_is_trip_driver(
      (SELECT t.driver_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

DROP POLICY IF EXISTS electronic_confirmations_select_staff ON public.electronic_confirmations;
CREATE POLICY electronic_confirmations_select_staff
  ON public.electronic_confirmations
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS electronic_confirmations_insert_owner ON public.electronic_confirmations;
CREATE POLICY electronic_confirmations_insert_owner
  ON public.electronic_confirmations
  FOR INSERT
  WITH CHECK (
    confirmed_by = auth.uid()
    AND public.tld_user_owns_load(
      (SELECT t.load_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

REVOKE ALL ON public.electronic_confirmations FROM PUBLIC;
GRANT SELECT, INSERT ON public.electronic_confirmations TO authenticated;
-- No UPDATE, no DELETE: the table is append-only by design.

-- ---------------------------------------------------------------------------
-- 17D. Arbitration rulings (append-only)
--
-- This is the object #11's message promised ("no database object yet"). #17
-- adds the record; the DISPUTED branch of #11 is left exactly as it was.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.arbitration_rulings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id      uuid NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
  ruling       text NOT NULL
    CHECK (ruling IN ('release_approved', 'release_denied', 'kept_in_dispute')),
  ruled_by     uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  mfa_verified boolean NOT NULL,
  reason       text NOT NULL CHECK (reason <> ''),
  ruled_at     timestamptz NOT NULL DEFAULT now(),
  -- An arbitrator cannot force a release without the MFA assertion.
  CONSTRAINT arbitration_rulings_release_requires_mfa
    CHECK (ruling <> 'release_approved' OR mfa_verified)
);

CREATE INDEX IF NOT EXISTS arbitration_rulings_trip_idx
  ON public.arbitration_rulings (trip_id);

CREATE OR REPLACE FUNCTION public.tld_arbitration_ruling_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0004',
    MESSAGE = 'arbitration_ruling_immutable';
END;
$function$;

DROP TRIGGER IF EXISTS tld_arbitration_ruling_guard_append_only
  ON public.arbitration_rulings;
CREATE TRIGGER tld_arbitration_ruling_guard_append_only
  BEFORE UPDATE OR DELETE ON public.arbitration_rulings
  FOR EACH ROW EXECUTE FUNCTION public.tld_arbitration_ruling_guard_append_only();

REVOKE EXECUTE ON FUNCTION public.tld_arbitration_ruling_guard_append_only() FROM PUBLIC;

ALTER TABLE public.arbitration_rulings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS arbitration_rulings_select_arbitrators ON public.arbitration_rulings;
CREATE POLICY arbitration_rulings_select_arbitrators
  ON public.arbitration_rulings
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('dispute_arbitrator', 'super_admin', 'finance_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS arbitration_rulings_insert_arbitrators ON public.arbitration_rulings;
CREATE POLICY arbitration_rulings_insert_arbitrators
  ON public.arbitration_rulings
  FOR INSERT
  WITH CHECK (
    public.tld_current_user_role() IN ('dispute_arbitrator', 'super_admin')
    AND public.tld_current_user_role_status() = 'active'
    AND ruled_by = auth.uid()
  );

REVOKE ALL ON public.arbitration_rulings FROM PUBLIC;
GRANT SELECT, INSERT ON public.arbitration_rulings TO authenticated;

-- ---------------------------------------------------------------------------
-- 17E. The weight review, computed but never stored twice
--
-- Returns the review status for a trip. Pure computation: the caller decides
-- whether a status permits release. Net weight is derived here, never a column.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_trip_weight_review(p_trip uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_load_id  uuid;
  v_declared integer;
  v_requires boolean;
  v_tare     bigint;
  v_laden    bigint;
  v_net      bigint;
  v_pct      numeric;
BEGIN
  SELECT t.load_id INTO v_load_id FROM public.trips t WHERE t.id = p_trip;
  IF v_load_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'weight_review_trip_missing';
  END IF;

  SELECT l.weight_kg, l.requires_laden_weighbridge
    INTO v_declared, v_requires
    FROM public.loads l WHERE l.id = v_load_id;

  SELECT d.weight_kg INTO v_laden
    FROM public.shipment_documents d
   WHERE d.trip_id = p_trip AND d.document_type = 'laden_weighbridge_ticket'
   ORDER BY d.recorded_at DESC, d.id DESC LIMIT 1;
  IF v_laden IS NULL THEN
    SELECT t.laden_weight_kg INTO v_laden FROM public.trips t WHERE t.id = p_trip;
  END IF;

  IF v_laden IS NULL THEN
    RETURN 'not_applicable';
  END IF;

  SELECT d.weight_kg INTO v_tare
    FROM public.shipment_documents d
   WHERE d.trip_id = p_trip AND d.document_type = 'tare_weighbridge_ticket'
   ORDER BY d.recorded_at DESC, d.id DESC LIMIT 1;
  IF v_tare IS NULL THEN
    SELECT t.tare_weight_kg INTO v_tare FROM public.trips t WHERE t.id = p_trip;
  END IF;

  -- A laden ticket without a tare weight cannot be reviewed: it waits, and the
  -- release gate refuses it as pending.
  IF v_tare IS NULL THEN
    RETURN 'flagged_pending';
  END IF;

  v_net := v_laden - v_tare;

  IF v_declared IS NULL OR v_declared = 0 THEN
    RETURN 'not_applicable';
  END IF;

  v_pct := abs(v_net - v_declared)::numeric / v_declared::numeric;
  IF v_pct <= 0.05 THEN
    RETURN 'within_tolerance';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.electronic_confirmations c
     WHERE c.trip_id = p_trip
       AND c.confirmation_type = 'weight_discrepancy_confirmation'
       AND c.decision = 'accepted'
  ) THEN
    RETURN 'flagged_accepted';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.arbitration_rulings r
     WHERE r.trip_id = p_trip
       AND r.ruling = 'release_approved'
       AND r.mfa_verified
  ) THEN
    RETURN 'flagged_arbitrated';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.electronic_confirmations c
     WHERE c.trip_id = p_trip
       AND c.confirmation_type = 'weight_discrepancy_confirmation'
       AND c.decision = 'rejected'
  ) THEN
    RETURN 'flagged_rejected';
  END IF;

  RETURN 'flagged_pending';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_trip_weight_review(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_trip_weight_review(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 17F. The release gate
--
-- R1 delivery photo, R2 accepted delivery confirmation, R3 the required laden
-- ticket, R4 the weight review. Returns the status to persist on the trip; the
-- caller (the escrow guard) writes it.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_escrow_release_gate(p_trip uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_status text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.shipment_documents d
     WHERE d.trip_id = p_trip AND d.document_type = 'delivery_photo'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'delivery_photo_required_before_release';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.electronic_confirmations c
     WHERE c.trip_id = p_trip
       AND c.confirmation_type = 'delivery_confirmation'
       AND c.decision = 'accepted'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'delivery_confirmation_required_before_release';
  END IF;

  IF EXISTS (SELECT 1 FROM public.loads l
               JOIN public.trips t ON t.load_id = l.id
              WHERE t.id = p_trip AND l.requires_laden_weighbridge)
     AND NOT EXISTS (
       SELECT 1 FROM public.shipment_documents d
        WHERE d.trip_id = p_trip AND d.document_type = 'laden_weighbridge_ticket'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trips t
        WHERE t.id = p_trip AND t.laden_weight_kg IS NOT NULL
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'laden_ticket_required_before_release';
  END IF;

  v_status := public.tld_trip_weight_review(p_trip);

  IF v_status = 'flagged_pending' THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'weight_discrepancy_pending_review';
  END IF;

  IF v_status = 'flagged_rejected' THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'weight_discrepancy_rejected_requires_dispute';
  END IF;

  RETURN v_status;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_escrow_release_gate(uuid) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 17G. #11's invariant guard, re-issued verbatim except for the release branch.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_escrow_assert_invariants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_trip_status public.trip_status;
  v_weight_status text;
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

  -- #17 release gate. The one branch this migration adds: a release must also
  -- carry the trip's delivery proof, its accepted electronic confirmation and a
  -- passing weight review. The review status is recorded on the trip here.
  IF OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'released' THEN
    v_weight_status := public.tld_escrow_release_gate(OLD.trip_id);

    UPDATE public.trips
       SET weight_discrepancy_status = v_weight_status
     WHERE id = OLD.trip_id;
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
  'Asserts the escrow reference, status, immutability, transition and trip-precondition invariants. Intentionally has no auth.uid() bypass: backend writes obey it too. #17 adds the LOCKED_FOR_TRIP -> RELEASED gate (delivery photo, electronic confirmation, weight review).';
