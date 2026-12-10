-- Migration #14: trailer-aware matching completion.
-- Requires Migrations #1 to #13. None of #1-#13 is edited by this file.
--
-- The gap #14 closes: #13 computed the matching rule from the vehicle alone.
-- A tractor unit (کشنده) could therefore offer a load with no trailer at all,
-- and a trailer that was named on an offer was checked for ownership at insert
-- only -- never for capacity, body type or refrigeration, and never again at
-- acceptance.
--
-- #14 adds the trailer as the third argument of the rule. When an offer names a
-- trailer, the trailer becomes the effective provider of capacity, body type and
-- refrigeration capability: a bigger tractor cannot mask a trailer that is too
-- small, and a tractor's body type cannot mask a trailer body that does not fit.
--
-- Not in scope (planned as #15 and #16): shipment documents, the weighbridge,
-- the consignment-note gate, electronic confirmation and the escrow release gate.

-- ---------------------------------------------------------------------------
-- 14A. trailers gain the body type the rule needs.
--
-- Payload capacity is deliberately NOT duplicated: trailers.capacity_kg already
-- carries it, with exactly the semantics the rule needs (integer, NULL allowed,
-- CHECK capacity_kg IS NULL OR capacity_kg > 0), so a second column would create
-- two sources of truth for one number.
--
-- No index on body_type_code: #13 left vehicles.body_type_code unindexed because
-- the comparison is against a single load's declared type, never a filter over
-- many rows. The trailer column follows the same decision rather than carrying a
-- lone index the vehicle column does not have.
-- ---------------------------------------------------------------------------

ALTER TABLE public.trailers
  ADD COLUMN IF NOT EXISTS body_type_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'trailers_body_type_code_fkey'
       AND conrelid = 'public.trailers'::regclass
  ) THEN
    ALTER TABLE public.trailers
      ADD CONSTRAINT trailers_body_type_code_fkey
      FOREIGN KEY (body_type_code) REFERENCES public.body_types(code)
      ON DELETE RESTRICT;
  END IF;
END $$;

COMMENT ON COLUMN public.trailers.body_type_code IS
  'Body type the trailer can carry, drawn from public.body_types. Compared against loads.required_body_type_code and loads.requires_refrigeration when an offer names this trailer. Payload capacity stays in trailers.capacity_kg.';

-- ---------------------------------------------------------------------------
-- 14B. Matching rule for a load against a vehicle AND an optional trailer.
--
-- The no-trailer path is #13's rule unchanged, code for code, so every #13
-- result and every #13 message stays identical. The trailer path substitutes the
-- trailer as the effective provider and prefixes the reason with 'trailer_'.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_offer_matching_violation(
  p_load_id    uuid,
  p_vehicle_id uuid,
  p_trailer_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_load           public.loads;
  v_vehicle        public.vehicles;
  v_trailer        public.trailers;
  v_has_trailer    boolean := p_trailer_id IS NOT NULL;
  v_capacity       integer;
  v_body_type_code text;
  v_source         text;
  v_reason         text;
  v_floor          bigint;
BEGIN
  SELECT * INTO v_load FROM public.loads WHERE id = p_load_id;
  IF NOT FOUND THEN
    RETURN 'load_not_found';
  END IF;

  SELECT * INTO v_vehicle FROM public.vehicles WHERE id = p_vehicle_id;
  IF NOT FOUND THEN
    RETURN 'vehicle_not_found';
  END IF;

  IF v_vehicle.vehicle_status IS DISTINCT FROM 'approved' THEN
    RETURN 'vehicle_status_not_approved';
  END IF;

  IF v_vehicle.freight_matching_enabled IS NOT TRUE THEN
    RETURN 'vehicle_not_enabled_for_matching';
  END IF;

  v_reason := public.tld_freight_plate_ineligibility(
    v_vehicle.vehicle_status,
    v_vehicle.vehicle_documents_verified,
    v_vehicle.plate_type,
    v_vehicle.plate_background_color,
    v_vehicle.plate_normalized
  );
  IF v_reason IS NOT NULL THEN
    RETURN v_reason;
  END IF;

  -- A tractor unit carries nothing itself: it needs a trailer before any
  -- capacity, body type or refrigeration question can be answered.
  IF v_vehicle.vehicle_type = 'tractor_unit' AND NOT v_has_trailer THEN
    RETURN 'trailer_required_for_tractor';
  END IF;

  IF v_has_trailer THEN
    SELECT * INTO v_trailer FROM public.trailers WHERE id = p_trailer_id;
    IF NOT FOUND THEN
      RETURN 'trailer_not_found';
    END IF;

    -- Eligibility only, not ownership: ownership is the offer guard's insert
    -- check, because at acceptance the caller is the shipper, not the trailer
    -- owner. Checking ownership here would reject every acceptance.
    IF v_trailer.vehicle_status IS DISTINCT FROM 'approved' THEN
      RETURN 'trailer_not_eligible';
    END IF;
  END IF;

  v_source         := CASE WHEN v_has_trailer THEN 'trailer' ELSE 'vehicle' END;
  v_capacity       := CASE WHEN v_has_trailer THEN v_trailer.capacity_kg ELSE v_vehicle.capacity_kg END;
  v_body_type_code := CASE WHEN v_has_trailer THEN v_trailer.body_type_code ELSE v_vehicle.body_type_code END;

  -- Capacity floor: the heavier of the cargo weight and the shipper's minimum demand.
  -- A NULL capacity is rejected once a floor exists: an unknown payload is not unlimited.
  v_floor := greatest(
    coalesce(v_load.weight_kg, 0),
    coalesce(v_load.required_min_capacity_kg, 0)
  );

  IF v_floor > 0 THEN
    IF v_capacity IS NULL THEN
      RETURN v_source || '_capacity_unknown';
    END IF;
    IF v_capacity < v_floor THEN
      RETURN v_source || '_capacity_insufficient';
    END IF;
  END IF;

  -- Body type only binds when the load declares one; cargo has no body, so an
  -- undeclared requirement must not reject anything.
  IF v_load.required_body_type_code IS NOT NULL
     AND v_body_type_code IS DISTINCT FROM v_load.required_body_type_code THEN
    RETURN v_source || '_body_type_mismatch';
  END IF;

  IF v_load.requires_refrigeration THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.body_types bt
       WHERE bt.code = v_body_type_code
         AND bt.is_refrigerated_capable
    ) THEN
      -- The vehicle's historical reason string is kept verbatim; the trailer gets
      -- a name of its own so a client can tell which asset is incapable.
      RETURN CASE WHEN v_has_trailer
                  THEN 'trailer_capability_missing'
                  ELSE 'vehicle_not_refrigeration_capable'
             END;
    END IF;
  END IF;

  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.tld_offer_matching_violation(uuid, uuid, uuid) IS
  'NULL when a vehicle and its optional trailer may take a load, otherwise the reason. Checks vehicle eligibility (approved, enabled, public commercial yellow ع plate), trailer eligibility when one is named (exists, approved), then capacity, declared body type and declared refrigeration from the trailer when named, otherwise from the vehicle. A tractor unit without a trailer is always rejected. Trips are not checked here: a trip reaches its vehicle and trailer only through offers.offer_id, and every offer passes this rule on insert and again at acceptance, so there is no second gate to keep in step.';

REVOKE EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 14C. The two-argument form is kept as a delegation, not as a second copy of
-- the rule: two copies would drift. A caller that does not know about trailers
-- (and a vehicle that needs none) gets exactly #13's answer.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_offer_matching_violation(
  p_load_id    uuid,
  p_vehicle_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RETURN public.tld_offer_matching_violation(p_load_id, p_vehicle_id, NULL);
END;
$function$;

COMMENT ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) IS
  'Delegates to the three-argument form with no trailer. Kept so #13 callers keep working; a trailer-capable offer must call tld_offer_matching_violation(uuid, uuid, uuid).';

REVOKE EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 14D. The offer guard. CREATE OR REPLACE of the #13 function, body preserved
-- verbatim except the two matching calls, which now pass the trailer the offer
-- names -- on insert and again at acceptance, so a trailer that lost its
-- approval while an offer sat pending cannot be accepted.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_offers_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_role public.user_role;
  v_role_status public.user_role_status;
  v_violation text;
BEGIN
  -- Trusted backend/service-role bypass. Evaluated first on purpose: a guard that checks
  -- owner_id = auth.uid() before this point rejects backend inserts with 42501.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  v_role := public.tld_current_user_role();
  v_role_status := public.tld_current_user_role_status();

  IF TG_OP = 'INSERT' THEN
    IF v_role <> 'driver'
       OR v_role_status <> 'active'
       OR NOT public.tld_current_user_has_approved_kyc() THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'only active approved-KYC drivers may submit offers';
    END IF;

    IF NEW.driver_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'offers may be submitted only for the authenticated driver';
    END IF;

    IF NOT public.tld_load_accepts_offers(NEW.load_id) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'offers may be submitted only for posted loads from active approved shippers';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.vehicles v
       WHERE v.id = NEW.vehicle_id
         AND v.owner_id = auth.uid()
         AND v.vehicle_status = 'approved'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'offer vehicle must be an approved vehicle owned by the bidding driver';
    END IF;

    v_violation := public.tld_offer_matching_violation(NEW.load_id, NEW.vehicle_id, NEW.trailer_id);
    IF v_violation IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = format('offer vehicle cannot take this load: %s', v_violation);
    END IF;

    IF NEW.trailer_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.trailers t
         WHERE t.id = NEW.trailer_id
           AND t.owner_id = auth.uid()
           AND t.vehicle_status = 'approved'
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'offer trailer must be an approved trailer owned by the bidding driver';
      END IF;
    END IF;

    IF NEW.offer_status <> 'pending'
       OR NEW.accepted_at IS NOT NULL
       OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'new offers must start as pending with system-managed timestamps unset';
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.load_id IS DISTINCT FROM OLD.load_id
       OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
       OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id
       OR NEW.trailer_id IS DISTINCT FROM OLD.trailer_id
       OR NEW.amount_irr IS DISTINCT FROM OLD.amount_irr
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'offer identity, parties, vehicle and price are immutable in client context';
    END IF;

    IF NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
       OR NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'offer lifecycle timestamps are system-managed';
    END IF;

    -- Re-checked at acceptance, not only at insert: a load can be edited back to posted
    -- between the offer and the decision, and #14 must not let a stale offer through --
    -- including one whose trailer lost its approval after the bid.
    IF OLD.offer_status = 'pending' AND NEW.offer_status = 'accepted' THEN
      v_violation := public.tld_offer_matching_violation(NEW.load_id, NEW.vehicle_id, NEW.trailer_id);
      IF v_violation IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = format('offer cannot be accepted: %s', v_violation);
      END IF;
    END IF;

    IF v_role = 'driver' AND v_role_status = 'active' AND OLD.driver_id = auth.uid() THEN
      IF OLD.offer_status = 'pending' AND NEW.offer_status = 'withdrawn' THEN
        NEW.accepted_at := OLD.accepted_at;
        NEW.closed_at := now();
        RETURN NEW;
      END IF;

      IF OLD.offer_status = 'pending' AND NEW.offer_status = 'pending' THEN
        IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
          RAISE EXCEPTION USING ERRCODE = '42501',
            MESSAGE = 'drivers may only withdraw their own pending offer';
        END IF;
        NEW.accepted_at := OLD.accepted_at;
        NEW.closed_at := OLD.closed_at;
        RETURN NEW;
      END IF;

      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'drivers may only withdraw their own pending offer';
    END IF;

    IF v_role IN ('individual_shipper', 'company_shipper')
       AND v_role_status = 'active'
       AND public.tld_user_owns_load(OLD.load_id) THEN
      IF NOT public.tld_current_user_has_approved_kyc() THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'approved KYC is required to decide an offer';
      END IF;

      IF OLD.offer_status = 'pending' AND NEW.offer_status = 'accepted' THEN
        NEW.accepted_at := now();
        NEW.closed_at := NULL;
        RETURN NEW;
      END IF;

      IF OLD.offer_status = 'pending' AND NEW.offer_status = 'rejected' THEN
        NEW.closed_at := now();
        NEW.accepted_at := NULL;
        RETURN NEW;
      END IF;

      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'shippers may only accept or reject a pending offer on their own load';
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer writes are not allowed for this role';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_offers_guard_write() IS
  'Offer write guard. auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first. Drivers insert pending offers on open loads with their own approved vehicle (and an optional approved trailer); drivers may only withdraw their own pending offer or edit its message; the owning active approved-KYC shipper may accept or reject a pending offer; expiry and the corresponding load transition to offer_accepted are backend-controlled. Migrations #13 and #14 add one rule to both paths: the offered vehicle, and the trailer it names, must pass tld_offer_matching_violation (freight matching enabled, public commercial yellow ع plate, trailer eligibility, capacity floor, declared body type, declared refrigeration) on insert and again when a pending offer is accepted. This is not a complete OfferStatus state machine and @tld/contracts holds none.';

REVOKE EXECUTE ON FUNCTION public.tld_offers_guard_write() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 14E. Trips stay out of this migration on purpose. public.trips has no vehicle
-- or trailer column: it reaches both through offers.offer_id, and every offer
-- that exists has already passed the guard above, on insert and at acceptance.
-- A trip-level re-check would add a second gate with no new information, and it
-- would reject trips whose vehicle predates freight_matching_enabled.
-- ---------------------------------------------------------------------------
