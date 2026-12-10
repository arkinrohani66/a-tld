-- Migration #13: cargo-to-vehicle matching.
-- Requires Migrations #1 to #12. None of #1-#12 is edited by this file.
--
-- Closes the three gaps measured after #12:
--   GAP-A  a 1 000 kg vehicle could bid on a 20 000 kg load: capacity was never compared.
--   GAP-B  plate eligibility lived only in @tld/contracts, so the API boundary was the only
--          place the yellow-with-ع rule existed; the database accepted any approved vehicle.
--   GAP-C  a load could not declare a body type, a minimum capacity or refrigeration, so
--          matching could not be expressed at all.
--
-- Deliberate scope: shipment documents, electronic delivery confirmation and the escrow
-- release gate belong to #14 and #15. This migration only links loads to vehicles.
--
-- Matching is data-driven on purpose. Cargo categories and body types are rows in lookup
-- tables, not enum members: adding "cement bulk" or "curtain-side" must not need a migration,
-- and the matched set of values must live where the API can read it.

-- ---------------------------------------------------------------------------
-- 13A. Lookup tables: body_types and cargo_categories.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.body_types (
  code                    text PRIMARY KEY,
  title_fa                text NOT NULL,
  title_en                text NOT NULL,
  -- The only body capability the load model can express today. Other capabilities
  -- (hazard permit, oversize route permit) have no column on vehicles in #13 and are
  -- deliberately not invented here; they are an API rule until #14.
  is_refrigerated_capable boolean NOT NULL DEFAULT false,
  sort_order              integer NOT NULL DEFAULT 0,
  is_active               boolean NOT NULL DEFAULT true,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT body_types_code_format
    CHECK (code ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT body_types_title_fa_not_blank CHECK (btrim(title_fa) <> ''),
  CONSTRAINT body_types_title_en_not_blank CHECK (btrim(title_en) <> ''),
  CONSTRAINT body_types_sort_order_not_negative CHECK (sort_order >= 0)
);

COMMENT ON TABLE public.body_types IS
  'Admin-managed lookup of vehicle body types used for cargo matching. Rows, not enum members: adding a body type is data, not a migration.';

CREATE TABLE IF NOT EXISTS public.cargo_categories (
  code       text PRIMARY KEY,
  title_fa   text NOT NULL,
  title_en   text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cargo_categories_code_format
    CHECK (code ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT cargo_categories_title_fa_not_blank CHECK (btrim(title_fa) <> ''),
  CONSTRAINT cargo_categories_title_en_not_blank CHECK (btrim(title_en) <> ''),
  CONSTRAINT cargo_categories_sort_order_not_negative CHECK (sort_order >= 0)
);

COMMENT ON TABLE public.cargo_categories IS
  'Admin-managed lookup of cargo categories a shipper can attach to a load. Free text stays in loads.cargo_title/cargo_description.';

-- Seed is idempotent so a second application is a no-op, and never overwrites an
-- admin edit.
INSERT INTO public.body_types (code, title_fa, title_en, is_refrigerated_capable, sort_order) VALUES
  ('flatbed',            'کفی',              'Flatbed',            false, 10),
  ('curtain_side',       'چادری',            'Curtain-side',       false, 20),
  ('tipper',             'کمپرسی',           'Tipper',             false, 30),
  ('tanker',             'تانکر',            'Tanker',             false, 40),
  ('refrigerated',       'یخچالی',           'Refrigerated',       true,  50),
  ('box',                'یخچالی بسته',      'Box',                false, 60),
  ('lowbed',             'کم‌ارتفاع',         'Lowbed',             false, 70),
  ('container_chassis',  'شاسی کانتینر',     'Container chassis',  false, 80)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.cargo_categories (code, title_fa, title_en, sort_order) VALUES
  ('general',               'عمومی',                'General cargo',        10),
  ('construction_materials','مصالح ساختمانی',       'Construction materials', 20),
  ('steel',                 'آهن و فولاد',          'Steel',                30),
  ('cement_bulk',           'سیمان فله',            'Bulk cement',          40),
  ('food',                  'مواد غذایی',           'Food',                 50),
  ('perishable',            'فاسدشدنی',             'Perishable',           60),
  ('liquid',                'مایعات',               'Liquids',              70),
  ('machinery',             'ماشین‌آلات',           'Machinery',            80),
  ('container',             'کانتینر',              'Container',            90),
  ('other',                 'سایر',                 'Other',               100)
ON CONFLICT (code) DO NOTHING;

ALTER TABLE public.body_types      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cargo_categories ENABLE ROW LEVEL SECURITY;

-- Read: any authenticated user (a driver must see the vocabulary a load uses).
-- Write: super_admin only. Replaced with DROP + CREATE, not a guarded CREATE, so a
-- database that already ran an earlier revision of this policy gets the new definition.
DROP POLICY IF EXISTS body_types_select_authenticated ON public.body_types;
CREATE POLICY body_types_select_authenticated ON public.body_types
  FOR SELECT TO public
  USING (true);

DROP POLICY IF EXISTS body_types_write_super_admin ON public.body_types;
CREATE POLICY body_types_write_super_admin ON public.body_types
  FOR ALL TO public
  USING (public.tld_current_user_role() = 'super_admin'
         AND public.tld_current_user_role_status() = 'active')
  WITH CHECK (public.tld_current_user_role() = 'super_admin'
         AND public.tld_current_user_role_status() = 'active');

DROP POLICY IF EXISTS cargo_categories_select_authenticated ON public.cargo_categories;
CREATE POLICY cargo_categories_select_authenticated ON public.cargo_categories
  FOR SELECT TO public
  USING (true);

DROP POLICY IF EXISTS cargo_categories_write_super_admin ON public.cargo_categories;
CREATE POLICY cargo_categories_write_super_admin ON public.cargo_categories
  FOR ALL TO public
  USING (public.tld_current_user_role() = 'super_admin'
         AND public.tld_current_user_role_status() = 'active')
  WITH CHECK (public.tld_current_user_role() = 'super_admin'
         AND public.tld_current_user_role_status() = 'active');

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.body_types, public.cargo_categories TO authenticated;

-- ---------------------------------------------------------------------------
-- 13B. Matching columns. Ratio of new columns to new tables is deliberately
-- small: the existing load and vehicle model already carries most of what
-- matching needs (weight_kg, capacity_kg, required_vehicle_type, plates).
-- ---------------------------------------------------------------------------

ALTER TABLE public.loads
  ADD COLUMN IF NOT EXISTS cargo_category_code      text,
  ADD COLUMN IF NOT EXISTS required_body_type_code  text,
  ADD COLUMN IF NOT EXISTS required_min_capacity_kg bigint,
  ADD COLUMN IF NOT EXISTS is_hazardous             boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_oversized             boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS requires_refrigeration   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS required_temp_c          smallint;

ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS body_type_code            text,
  ADD COLUMN IF NOT EXISTS freight_matching_enabled  boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.loads.cargo_category_code IS
  'Optional structured cargo category for matching. loads.cargo_title/cargo_description stay the free-text truth of what the cargo is.';
COMMENT ON COLUMN public.loads.required_min_capacity_kg IS
  'Optional minimum vehicle payload the shipper demands. Compared together with weight_kg: the effective floor is GREATEST(weight_kg, required_min_capacity_kg).';
COMMENT ON COLUMN public.loads.is_hazardous IS
  'Declares a hazardous cargo. #13 has no vehicle hazard permit column, so this flag is enforced by the API, not by a matching guard.';
COMMENT ON COLUMN public.loads.is_oversized IS
  'Declares an oversize cargo. Dimensions live in #14 documents; #13 records the flag only.';
COMMENT ON COLUMN public.vehicles.freight_matching_enabled IS
  'Set by ops/backend when a vehicle becomes usable for freight matching. A client may only set it true for an approved, document-verified vehicle on a public commercial yellow plate carrying ع.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'loads_cargo_category_code_fkey'
       AND conrelid = 'public.loads'::regclass
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_cargo_category_code_fkey
      FOREIGN KEY (cargo_category_code) REFERENCES public.cargo_categories(code)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'loads_required_body_type_code_fkey'
       AND conrelid = 'public.loads'::regclass
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_required_body_type_code_fkey
      FOREIGN KEY (required_body_type_code) REFERENCES public.body_types(code)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'vehicles_body_type_code_fkey'
       AND conrelid = 'public.vehicles'::regclass
  ) THEN
    ALTER TABLE public.vehicles
      ADD CONSTRAINT vehicles_body_type_code_fkey
      FOREIGN KEY (body_type_code) REFERENCES public.body_types(code)
      ON DELETE RESTRICT;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'loads_required_min_capacity_kg_positive'
       AND conrelid = 'public.loads'::regclass
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_required_min_capacity_kg_positive
      CHECK (required_min_capacity_kg IS NULL OR required_min_capacity_kg > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'loads_required_temp_c_range'
       AND conrelid = 'public.loads'::regclass
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_required_temp_c_range
      CHECK (required_temp_c IS NULL OR required_temp_c BETWEEN -40 AND 30);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'loads_required_temp_c_requires_refrigeration'
       AND conrelid = 'public.loads'::regclass
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_required_temp_c_requires_refrigeration
      CHECK (required_temp_c IS NULL OR requires_refrigeration);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 13C. Plate eligibility as a scalar rule.
--
-- Split in two on purpose: the row helper serves readers of an existing vehicle row,
-- while the BEFORE INSERT trigger needs the same rule applied to NEW, before the row
-- exists. One rule, two entry points, no duplicated logic.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_freight_plate_ineligibility(
  p_vehicle_status       public.vehicle_status,
  p_documents_verified   boolean,
  p_plate_type           public.plate_type,
  p_plate_background_color public.plate_background_color,
  p_plate_normalized     text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT CASE
    WHEN p_vehicle_status IS DISTINCT FROM 'approved' THEN 'vehicle_status_not_approved'
    WHEN coalesce(p_documents_verified, false) IS FALSE THEN 'vehicle_documents_not_verified'
    WHEN p_plate_type IS DISTINCT FROM 'public' THEN 'plate_not_public_commercial'
    WHEN p_plate_background_color IS DISTINCT FROM 'yellow' THEN 'plate_background_not_yellow'
    WHEN p_plate_normalized IS NULL
         OR strpos(p_plate_normalized, 'ع') = 0 THEN 'plate_missing_commercial_letter'
    ELSE NULL
  END;
$function$;

COMMENT ON FUNCTION public.tld_freight_plate_ineligibility(public.vehicle_status, boolean, public.plate_type, public.plate_background_color, text) IS
  'Returns NULL when the vehicle may take part in freight matching, otherwise a stable machine-readable reason. A yellow taxi (ت), yellow agricultural (ک), white private, red, green, diplomatic or temporary plate is never eligible: eligibility is the public commercial plate, yellow background AND the ع letter, together.';

CREATE OR REPLACE FUNCTION public.tld_vehicle_freight_ineligibility_reason(p_vehicle_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT coalesce(
    (
      SELECT public.tld_freight_plate_ineligibility(
               v.vehicle_status,
               v.vehicle_documents_verified,
               v.plate_type,
               v.plate_background_color,
               v.plate_normalized)
        FROM public.vehicles v
       WHERE v.id = p_vehicle_id
    ),
    'vehicle_not_found'
  );
$function$;

COMMENT ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) IS
  'NULL when the vehicle may take part in freight matching, otherwise the reason. The row-level entry point for the same rule the activation trigger applies to NEW.';

REVOKE EXECUTE ON FUNCTION public.tld_freight_plate_ineligibility(public.vehicle_status, boolean, public.plate_type, public.plate_background_color, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_freight_plate_ineligibility(public.vehicle_status, boolean, public.plate_type, public.plate_background_color, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tld_vehicle_freight_ineligibility_reason(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 13D. Activation guard: the point a vehicle becomes usable for freight matching.
--
-- #1-#12 validate fleet writes through tld_fleet_guard_write and vehicle review through
-- tld_fleet_guard_review. Neither is touched here: replacing the review guard would make
-- approval itself depend on plate data, which the review flow deliberately keeps separate.
-- Instead the new rule fires on the one transition that turns a vehicle into a matching
-- candidate, so approval history stays intact and the rule cannot be skipped.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_vehicles_guard_freight_matching()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_reason text;
BEGIN
  -- Trusted backend/service-role bypass. First check by convention: ops provisions fleet
  -- rows in a context without auth.uid(), and a guard that runs there would break inserts.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Disabling is always allowed; only staying inside matching is gated.
  IF NEW.freight_matching_enabled IS NOT TRUE THEN
    RETURN NEW;
  END IF;

  v_reason := public.tld_freight_plate_ineligibility(
    NEW.vehicle_status,
    NEW.vehicle_documents_verified,
    NEW.plate_type,
    NEW.plate_background_color,
    NEW.plate_normalized
  );

  IF v_reason IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = format('vehicle cannot be enabled for freight matching: %s', v_reason);
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_vehicles_guard_freight_matching ON public.vehicles;
CREATE TRIGGER tld_vehicles_guard_freight_matching
  BEFORE INSERT OR UPDATE ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_vehicles_guard_freight_matching();

REVOKE EXECUTE ON FUNCTION public.tld_vehicles_guard_freight_matching() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 13E. Matching rule for a load against a vehicle.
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
DECLARE
  v_load    public.loads;
  v_vehicle public.vehicles;
  v_reason  text;
  v_floor   bigint;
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

  -- Capacity floor: the heavier of the cargo weight and the shipper's minimum demand.
  -- A NULL capacity is rejected once a floor exists: an unknown payload is not unlimited.
  v_floor := greatest(
    coalesce(v_load.weight_kg, 0),
    coalesce(v_load.required_min_capacity_kg, 0)
  );

  IF v_floor > 0 THEN
    IF v_vehicle.capacity_kg IS NULL THEN
      RETURN 'vehicle_capacity_unknown';
    END IF;
    IF v_vehicle.capacity_kg < v_floor THEN
      RETURN 'vehicle_capacity_insufficient';
    END IF;
  END IF;

  -- Body type only binds when the load declares one; cargo has no body, so an
  -- undeclared requirement must not reject anything.
  IF v_load.required_body_type_code IS NOT NULL
     AND v_vehicle.body_type_code IS DISTINCT FROM v_load.required_body_type_code THEN
    RETURN 'vehicle_body_type_mismatch';
  END IF;

  IF v_load.requires_refrigeration THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.body_types bt
       WHERE bt.code = v_vehicle.body_type_code
         AND bt.is_refrigerated_capable
    ) THEN
      RETURN 'vehicle_not_refrigeration_capable';
    END IF;
  END IF;

  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) IS
  'NULL when a vehicle may bid on a load, otherwise the reason. Checks eligibility (approved, enabled, public commercial yellow ع plate), capacity against GREATEST(weight_kg, required_min_capacity_kg), a declared body type and a declared refrigeration requirement.';

REVOKE EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_offer_matching_violation(uuid, uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 13F. The offer guard. CREATE OR REPLACE of the #9 function, body preserved verbatim
-- and extended: replacing is the only way to add a rule without editing #9, and it keeps
-- one guard for one table instead of stacking triggers whose firing order decides which
-- message a client sees.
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

    v_violation := public.tld_offer_matching_violation(NEW.load_id, NEW.vehicle_id);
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
    -- between the offer and the decision, and #13 must not let a stale offer through.
    IF OLD.offer_status = 'pending' AND NEW.offer_status = 'accepted' THEN
      v_violation := public.tld_offer_matching_violation(NEW.load_id, NEW.vehicle_id);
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
  'Offer write guard. auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first. Drivers insert pending offers on open loads with their own approved vehicle (and an optional approved trailer); drivers may only withdraw their own pending offer or edit its message; the owning active approved-KYC shipper may accept or reject a pending offer; expiry and the corresponding load transition to offer_accepted are backend-controlled. Migration #13 adds one rule to both paths: the offered vehicle must pass tld_offer_matching_violation (freight matching enabled, public commercial yellow ع plate, capacity floor, declared body type, declared refrigeration) on insert and again when a pending offer is accepted. This is not a complete OfferStatus state machine and @tld/contracts holds none.';

REVOKE EXECUTE ON FUNCTION public.tld_offers_guard_write() FROM PUBLIC;
