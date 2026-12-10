-- Migration #8: offers — driver bids on posted loads, ownership guard and non-recursive visibility.
-- Requires Migrations #1–#7.
-- No trips, escrow, ledger, dispute or wallet objects.
-- No new policy on any pre-existing table.

-- 8A. Visibility helpers, SECURITY DEFINER.
-- Phase 1-G.0 step 4C proved that a policy on loads referencing offers, combined with a
-- policy on offers referencing loads, raises 42P17. This migration adds no policy to loads
-- and routes the offers-to-loads direction through helpers so a future loads-side policy
-- cannot recurse.

CREATE OR REPLACE FUNCTION public.tld_user_owns_load(p_load_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.loads l
     WHERE l.id = p_load_id
       AND l.shipper_id = auth.uid()
  );
$function$;

COMMENT ON FUNCTION public.tld_user_owns_load(uuid) IS
  'Returns whether the current JWT user is the shipper who owns the given load. SECURITY DEFINER so that offers RLS does not evaluate loads RLS, which Phase 1-G.0 measured as SQLSTATE 42P17 once any reverse reference exists. Returns false when auth.uid() is NULL.';

CREATE OR REPLACE FUNCTION public.tld_load_accepts_offers(p_load_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.loads l
     WHERE l.id = p_load_id
       AND l.load_status = 'posted'
  )
  AND public.tld_user_is_active_approved_shipper(
    (SELECT l.shipper_id FROM public.loads l WHERE l.id = p_load_id)
  );
$function$;

COMMENT ON FUNCTION public.tld_load_accepts_offers(uuid) IS
  'Returns whether a load is currently open for new offers: it is posted and its shipper is an active approved-KYC shipper. Mirrors the marketplace visibility rule of loads_select_driver_posted so a driver can never bid on a load that is invisible to them.';

REVOKE EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_load_accepts_offers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_user_owns_load(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tld_load_accepts_offers(uuid) TO authenticated;

-- 8B. Table public.offers.
CREATE TABLE IF NOT EXISTS public.offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  load_id      uuid NOT NULL REFERENCES public.loads(id) ON DELETE RESTRICT,
  driver_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  vehicle_id   uuid NOT NULL REFERENCES public.vehicles(id) ON DELETE RESTRICT,
  trailer_id   uuid REFERENCES public.trailers(id) ON DELETE RESTRICT,
  offer_status public.offer_status NOT NULL DEFAULT 'pending',
  amount_irr   bigint NOT NULL,
  currency     public.currency NOT NULL DEFAULT 'irr',
  message      text,
  expires_at   timestamptz,
  accepted_at  timestamptz,
  closed_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Named CHECK constraints, guarded so the migration is re-appliable.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_amount_nonnegative'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_amount_nonnegative CHECK (amount_irr >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_currency_irr_only'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_currency_irr_only CHECK (currency = 'irr');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_message_nonempty'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_message_nonempty
      CHECK (message IS NULL OR char_length(trim(message)) > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_expires_after_creation'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_expires_after_creation
      CHECK (expires_at IS NULL OR expires_at > created_at);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_accepted_at_consistency'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_accepted_at_consistency
      CHECK ((offer_status = 'accepted') = (accepted_at IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'offers' AND c.conname = 'offers_closed_at_consistency'
  ) THEN
    ALTER TABLE public.offers ADD CONSTRAINT offers_closed_at_consistency
      CHECK ((offer_status IN ('rejected', 'withdrawn', 'expired')) = (closed_at IS NOT NULL));
  END IF;
END $$;

COMMENT ON TABLE public.offers IS
  'Driver bids on posted loads. amount_irr is the driver''s quoted price in Iranian rials, stored as bigint; canonical Money string validation stays at the API/contracts boundary because PostgreSQL coerces fractional input before bigint CHECK evaluation. This table stores no platform fee, tax, net amount, escrow or ledger value. Accepting an offer does not move the load to offer_accepted in this phase; that transition is backend/service-role controlled because the Migration #7 load guard rejects it from any JWT context.';

COMMENT ON COLUMN public.offers.amount_irr IS
  'Driver quoted gross amount in rials. bigint. API must accept only canonical Money JSON strings from @tld/contracts.';

COMMENT ON COLUMN public.offers.vehicle_id IS
  'Must reference a vehicle owned by the bidding driver whose vehicle_status is approved, enforced by tld_offers_guard_write in client context.';

COMMENT ON COLUMN public.offers.trailer_id IS
  'Optional. When present it must be an approved trailer owned by the bidding driver.';

COMMENT ON COLUMN public.offers.accepted_at IS
  'System-managed. Set by tld_offers_guard_write when the owning shipper accepts a pending offer.';

COMMENT ON COLUMN public.offers.closed_at IS
  'System-managed. Set by tld_offers_guard_write when an offer becomes rejected or withdrawn. The expired status is backend-controlled and sets it from the backend path.';

-- 8C. Indexes.
CREATE INDEX IF NOT EXISTS offers_load_id_idx ON public.offers(load_id);
CREATE INDEX IF NOT EXISTS offers_driver_id_idx ON public.offers(driver_id);
CREATE INDEX IF NOT EXISTS offers_status_idx ON public.offers(offer_status);
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_active_per_load_driver
  ON public.offers(load_id, driver_id)
  WHERE offer_status IN ('pending', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_load
  ON public.offers(load_id)
  WHERE offer_status = 'accepted';

-- 8D. updated_at trigger.
CREATE OR REPLACE TRIGGER offers_updated_at
BEFORE UPDATE ON public.offers
FOR EACH ROW
EXECUTE FUNCTION public.tld_updated_at_touch();

-- 8E. Guard trigger function.
CREATE OR REPLACE FUNCTION public.tld_offers_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_role public.user_role;
  v_role_status public.user_role_status;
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
  'Offer write guard. auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first. Drivers insert pending offers on open loads with their own approved vehicle (and an optional approved trailer); drivers may only withdraw their own pending offer or edit its message; the owning active approved-KYC shipper may accept or reject a pending offer; expiry and the corresponding load transition to offer_accepted are backend-controlled. This is not a complete OfferStatus state machine and @tld/contracts holds none.';

REVOKE EXECUTE ON FUNCTION public.tld_offers_guard_write() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_offers_guard_write
BEFORE INSERT OR UPDATE ON public.offers
FOR EACH ROW
EXECUTE FUNCTION public.tld_offers_guard_write();

-- 8F. RLS.
ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS offers_select_driver_own ON public.offers;
CREATE POLICY offers_select_driver_own ON public.offers
  FOR SELECT TO public
  USING (driver_id = auth.uid());

DROP POLICY IF EXISTS offers_select_shipper_load ON public.offers;
CREATE POLICY offers_select_shipper_load ON public.offers
  FOR SELECT TO public
  USING (public.tld_user_owns_load(load_id));

DROP POLICY IF EXISTS offers_select_staff ON public.offers;
CREATE POLICY offers_select_staff ON public.offers
  FOR SELECT TO public
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS offers_insert_driver_own ON public.offers;
CREATE POLICY offers_insert_driver_own ON public.offers
  FOR INSERT TO public
  WITH CHECK (
    driver_id = auth.uid()
    AND public.tld_current_user_role() = 'driver'
    AND public.tld_current_user_role_status() = 'active'
    AND public.tld_current_user_has_approved_kyc()
    AND offer_status = 'pending'
    AND accepted_at IS NULL
    AND closed_at IS NULL
  );

DROP POLICY IF EXISTS offers_update_driver_own ON public.offers;
CREATE POLICY offers_update_driver_own ON public.offers
  FOR UPDATE TO public
  USING (
    driver_id = auth.uid()
    AND public.tld_current_user_role() = 'driver'
    AND public.tld_current_user_role_status() = 'active'
    AND offer_status = 'pending'
  )
  WITH CHECK (
    driver_id = auth.uid()
    AND offer_status IN ('pending', 'withdrawn')
  );

DROP POLICY IF EXISTS offers_update_shipper_load ON public.offers;
CREATE POLICY offers_update_shipper_load ON public.offers
  FOR UPDATE TO public
  USING (
    public.tld_user_owns_load(load_id)
    AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
    AND public.tld_current_user_role_status() = 'active'
    AND offer_status = 'pending'
  )
  WITH CHECK (
    public.tld_user_owns_load(load_id)
    AND offer_status IN ('pending', 'accepted', 'rejected')
  );

-- 8G. Privileges. No DELETE, nothing for anon.
GRANT SELECT, INSERT, UPDATE ON public.offers TO authenticated;
