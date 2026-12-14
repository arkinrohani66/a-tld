-- Migration 28 — the escrow invariant and the weight review ask for the same proof
--
-- Why this exists. Migration #27 closed the settlement door inside the PSP
-- webhook (`tld_psp_event_record`): a disputed escrow settles only on a ruling
-- that names a consumed challenge whose token proved aal2. Two doors were left
-- open, and both read `mfa_verified` as if the boolean were evidence:
--
--   1. `public.tld_escrow_assert_invariants` — the BEFORE UPDATE trigger on
--      `public.escrows`. A backend or service-role caller (auth.uid() IS NULL,
--      which the write guard admits on purpose) could take a disputed escrow to
--      `released`/`refunded` on a ruling written before any gate existed. The
--      trigger is the last line of defence for money movement, so the webhook
--      rule has to live there too.
--   2. `public.tld_trip_weight_review` — returned `flagged_arbitrated`, the
--      status that lets a release past the #17 gate, for any
--      `release_approved` ruling with the boolean set. It now asks for the
--      linkage #27E writes.
--
-- What does NOT change: `kept_in_dispute` still settles nothing and still
-- reaches the explicit "split settlement is not supported yet" refusal, so the
-- contract suite #22 pins for it is preserved. A legacy `kept_in_dispute`
-- ruling therefore keeps its message; a legacy `release_approved` or
-- `release_denied` ruling is now treated exactly like "no ruling yet" —
-- fail-closed, no money moves.
--
-- Trust boundary, stated plainly: `assured_aal` is written by
-- `tld_mfa_challenge_issue` from `tld_request_assurance()`, which reads the
-- `aal` claim of the caller's token. That is as strong as the token itself, and
-- the database trusts the token exactly as much as it already trusts
-- `auth.uid()` in every policy. It is not a hardware attestation. What it does
-- buy: a ruling can no longer be manufactured by writing a boolean, and a
-- challenge is single-use (`consumed_by_ruling_id` is the linkage).
--
-- Forward-only: two CREATE OR REPLACE, no table, no column, no new function and
-- no grant change beyond re-issuing the ones already in place. Applying this
-- twice is a no-op.

DO $$
BEGIN
  IF to_regclass('public.mfa_challenges') IS NULL THEN
    RAISE EXCEPTION 'Migration #28 requires Migration #25 (public.mfa_challenges)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'mfa_challenges'
       AND column_name = 'assured_aal'
  ) THEN
    RAISE EXCEPTION 'Migration #28 requires Migration #27 (public.mfa_challenges.assured_aal)';
  END IF;

  IF to_regclass('public.arbitration_rulings') IS NULL THEN
    RAISE EXCEPTION 'Migration #28 requires Migration #17 (public.arbitration_rulings)';
  END IF;

  IF to_regprocedure('public.tld_escrow_assert_invariants()') IS NULL THEN
    RAISE EXCEPTION 'Migration #28 requires Migration #22 (public.tld_escrow_assert_invariants)';
  END IF;

  IF to_regprocedure('public.tld_trip_weight_review(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration #28 requires Migration #17 (public.tld_trip_weight_review)';
  END IF;
END;
$$;

/* ------------------------------------------------------------------------- */
/* 28A. tld_escrow_assert_invariants — #22 verbatim, one selection changed    */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_escrow_assert_invariants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_trip_status public.trip_status;
  v_weight_status text;
  -- #22 change 1: the disputed exit is decided by the trip's latest ruling.
  v_ruling       text;
  v_ruling_ok    boolean := false;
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
  -- #22 change 1: disputed -> released|refunded opens only behind a valid,
  -- MFA-verified ruling for this trip; the outcome must match the ruling.
  IF OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') THEN
    -- 28A: `mfa_verified` is not evidence by itself — the same rule #27H applied
    -- to the webhook applies to the trigger, which is the last door to the
    -- money. The ruling must name a consumed challenge whose token proved aal2,
    -- so a ruling written before any gate is treated like "no ruling yet" and
    -- the move is refused below.
    SELECT r.ruling INTO v_ruling
      FROM public.arbitration_rulings r
     WHERE r.trip_id = OLD.trip_id
       AND r.mfa_verified
       AND (
             -- A note that settles nothing needs no challenge; it only reaches
             -- the explicit "split settlement is not supported yet" refusal.
             r.ruling = 'kept_in_dispute'
             OR EXISTS (
                  SELECT 1
                    FROM public.mfa_challenges c
                   WHERE c.consumed_by_ruling_id = r.id
                     AND c.assured_aal = 'aal2'
                )
           )
     ORDER BY r.ruled_at DESC, r.id DESC
     LIMIT 1;

    IF v_ruling = 'kept_in_dispute' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'split settlement is not supported yet';
    END IF;

    -- coalesce, not a bare comparison: with no ruling v_ruling is NULL, and a
    -- NULL here would make NOT (... OR NULL) NULL and let the move through.
    v_ruling_ok := coalesce(
      (v_ruling = 'release_approved' AND NEW.escrow_status = 'released')
      OR (v_ruling = 'release_denied' AND NEW.escrow_status = 'refunded'),
      false);
  END IF;

  IF NOT (
       (OLD.escrow_status = 'pending' AND NEW.escrow_status = 'funded')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'locked_for_trip')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'refunded')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'released')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'disputed')
    OR (OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') AND v_ruling_ok)
  ) THEN
    IF OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'resolving a disputed escrow requires an arbitrator ruling and verified MFA';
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

  -- #22 change 3: the disputed settlement branch takes its authority from the
  -- ruling, not from the trip status. A disputed trip is neither completed nor
  -- cancelled, so requiring either made settlement unreachable.
  IF NEW.escrow_status = 'released'
     AND v_trip_status <> 'completed'
     AND OLD.escrow_status IS DISTINCT FROM 'disputed' THEN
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

  IF NEW.escrow_status = 'refunded'
     AND v_trip_status <> 'cancelled'
     AND OLD.escrow_status IS DISTINCT FROM 'disputed' THEN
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
  'Escrow state machine. A disputed escrow leaves dispute only on a ruling that names a consumed aal2 challenge (#28A); a ruling carrying only mfa_verified is treated as no ruling. kept_in_dispute keeps its explicit refusal.';

/* ------------------------------------------------------------------------- */
/* 28B. tld_trip_weight_review — #17 verbatim, the arbitrated branch changed  */
/* ------------------------------------------------------------------------- */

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

  -- 28B: the arbitrated status is what lets a release past the #17 gate, so it
  -- asks for the proof #27E writes rather than the boolean alone. A ruling with
  -- mfa_verified and no consumed aal2 challenge leaves the review pending, and
  -- the gate refuses with weight_discrepancy_pending_review.
  IF EXISTS (
    SELECT 1 FROM public.arbitration_rulings r
     WHERE r.trip_id = p_trip
       AND r.ruling = 'release_approved'
       AND r.mfa_verified
       AND EXISTS (
             SELECT 1
               FROM public.mfa_challenges c
              WHERE c.consumed_by_ruling_id = r.id
                AND c.assured_aal = 'aal2'
           )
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

COMMENT ON FUNCTION public.tld_trip_weight_review(uuid) IS
  'Pure weight review for a trip. flagged_arbitrated requires a release_approved ruling that names a consumed aal2 challenge (#28B); the boolean alone leaves it flagged_pending.';

-- Re-issued, not added: #17 issued exactly these two statements for the review
-- and #7 revoked PUBLIC on the trigger function. CREATE OR REPLACE keeps the
-- existing ACL, so this block is here to make the state explicit and re-appliable.
REVOKE EXECUTE ON FUNCTION public.tld_escrow_assert_invariants() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_trip_weight_review(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_trip_weight_review(uuid) TO authenticated;
