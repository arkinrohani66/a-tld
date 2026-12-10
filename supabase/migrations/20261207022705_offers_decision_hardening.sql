-- Migration #9: offers decision hardening — frozen decision payload and load-openness re-check at acceptance.
-- Requires Migrations #1–#8.
-- Changes only the body of public.tld_offers_guard_write().
-- No new table, column, policy, function, index or trigger.
-- No trips, escrow, ledger, dispute or wallet objects.

CREATE OR REPLACE FUNCTION public.tld_offers_guard_write()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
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

      -- Decision payload is frozen: the shipper decides and nothing else.
      -- The global rule above already covers id, load_id, driver_id, vehicle_id,
      -- trailer_id, amount_irr, currency and created_at; message and expires_at are
      -- the two columns only this rule covers. updated_at is excluded because the
      -- offers_updated_at trigger overwrites any client value before this guard runs.
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.load_id IS DISTINCT FROM OLD.load_id
         OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
         OR NEW.vehicle_id IS DISTINCT FROM OLD.vehicle_id
         OR NEW.trailer_id IS DISTINCT FROM OLD.trailer_id
         OR NEW.amount_irr IS DISTINCT FROM OLD.amount_irr
         OR NEW.currency IS DISTINCT FROM OLD.currency
         OR NEW.message IS DISTINCT FROM OLD.message
         OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
         OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'a shipper may only accept or reject an offer and may not edit its contents';
      END IF;

      IF OLD.offer_status = 'pending' AND NEW.offer_status = 'accepted' THEN
        -- Acceptance requires the load to still be open at this instant, so an
        -- accepted offer always implies a posted load with an active approved shipper.
        IF NOT public.tld_load_accepts_offers(OLD.load_id) THEN
          RAISE EXCEPTION USING ERRCODE = '42501',
            MESSAGE = 'the load is no longer open, so this offer can no longer be accepted';
        END IF;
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
  'Offers write guard. auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first. Drivers insert pending offers on open loads with their own approved vehicle and optional approved trailer, and may only withdraw their own pending offer or change its message. The owning active approved-KYC shipper may only accept or reject a pending offer and may not edit any other column, including message and expires_at. Acceptance additionally requires the load to still be open, via tld_load_accepts_offers, so an accepted offer always implies its load was posted and its shipper active and approved at the moment of acceptance. Rejection and withdrawal remain possible on a closed load. Expiry, competing-offer closure and the load transition to offer_accepted stay backend-controlled. This is not a complete OfferStatus state machine and @tld/contracts holds none.';

REVOKE EXECUTE ON FUNCTION public.tld_offers_guard_write() FROM PUBLIC;
