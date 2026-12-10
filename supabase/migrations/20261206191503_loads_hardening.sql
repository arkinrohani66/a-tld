-- Migration #7: loads hardening — publication KYC, immutable posted terms, active staff and safe marketplace visibility.
-- Requires Migrations #1–#6.
-- No offers, trips, escrow, ledger, dispute or wallet objects.

-- 7A. Lifecycle timestamp columns (idempotent).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'loads' AND column_name = 'posted_at'
  ) THEN
    ALTER TABLE public.loads ADD COLUMN posted_at timestamptz;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'loads' AND column_name = 'cancelled_at'
  ) THEN
    ALTER TABLE public.loads ADD COLUMN cancelled_at timestamptz;
  END IF;
END $$;

-- 7B. Backfill existing rows before the consistency constraints are added.
UPDATE public.loads
   SET posted_at = COALESCE(updated_at, created_at, now())
 WHERE load_status <> 'draft' AND posted_at IS NULL;

UPDATE public.loads
   SET cancelled_at = COALESCE(updated_at, now())
 WHERE load_status = 'cancelled' AND cancelled_at IS NULL;

UPDATE public.loads
   SET cancelled_at = NULL
 WHERE load_status <> 'cancelled' AND cancelled_at IS NOT NULL;

-- 7C. Consistency constraints (PostgreSQL has no ADD CONSTRAINT IF NOT EXISTS).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'loads' AND c.conname = 'loads_posted_at_consistency'
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_posted_at_consistency CHECK (
        (load_status = 'draft' AND posted_at IS NULL)
        OR (load_status <> 'draft' AND posted_at IS NOT NULL)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = 'loads' AND c.conname = 'loads_cancelled_at_consistency'
  ) THEN
    ALTER TABLE public.loads
      ADD CONSTRAINT loads_cancelled_at_consistency CHECK (
        (load_status = 'cancelled' AND cancelled_at IS NOT NULL)
        OR (load_status <> 'cancelled' AND cancelled_at IS NULL)
      );
  END IF;
END $$;

COMMENT ON COLUMN public.loads.posted_at IS
  'Set by tld_loads_guard_write when a client publishes draft -> posted. Backend/service-role may set it for trusted imports. Non-draft statuses require posted_at.';
COMMENT ON COLUMN public.loads.cancelled_at IS
  'Set by tld_loads_guard_write when a client or active operational staff cancels a load. Only cancelled loads may have cancelled_at.';

COMMENT ON TABLE public.loads IS
  'Heavy road freight loads. posted_at and cancelled_at are system-managed lifecycle timestamps written by tld_loads_guard_write. Client publishing (draft -> posted) requires approved KYC on the shipper. Posted commercial terms are immutable in client/JWT context; correcting them means cancelling and creating a new load. Statuses after posted (offer_accepted, in_progress, delivered, disputed) remain backend/service-role controlled until offers and trips exist.';

-- 7D. Helper: is the target user an active, KYC-approved shipper?
CREATE OR REPLACE FUNCTION public.tld_user_is_active_approved_shipper(target_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT EXISTS (
           SELECT 1
             FROM public.users u
            WHERE u.id = target_user_id
              AND u.role IN ('individual_shipper', 'company_shipper')
              AND u.role_status = 'active'
         )
     AND EXISTS (
           SELECT 1
             FROM public.kyc_records k
            WHERE k.user_id = target_user_id
              AND k.kyc_status = 'approved'
         );
$function$;

COMMENT ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) IS
  'Returns only whether a target user is an active approved-KYC shipper. Used by loads marketplace RLS so drivers do not see posted loads from suspended, revoked or non-approved shippers. SECURITY DEFINER avoids coupling driver load visibility to users/kyc_records RLS.';

REVOKE EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_user_is_active_approved_shipper(uuid) TO authenticated;

-- 7E. Replace the update guard: identity and lifecycle immutability, immutable posted
-- commercial terms, active-shipper transitions and active-staff cancellation only.
CREATE OR REPLACE FUNCTION public.tld_loads_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_role public.user_role;
  v_role_status public.user_role_status;
  v_commercial_changed boolean;
BEGIN
  IF auth.uid() IS NULL THEN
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

REVOKE EXECUTE ON FUNCTION public.tld_loads_guard_write() FROM PUBLIC;

-- 7F. Replace the loads policies: KYC on publication, active staff, safe marketplace
-- visibility, and no hard delete from the client API.
DROP POLICY IF EXISTS loads_select_shipper_own ON public.loads;
CREATE POLICY loads_select_shipper_own ON public.loads
  FOR SELECT TO public
  USING (shipper_id = auth.uid());

DROP POLICY IF EXISTS loads_select_staff ON public.loads;
CREATE POLICY loads_select_staff ON public.loads
  FOR SELECT TO public
  USING (
    public.tld_current_user_role() IN (
      'super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator'
    )
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS loads_select_driver_posted ON public.loads;
CREATE POLICY loads_select_driver_posted ON public.loads
  FOR SELECT TO public
  USING (
    load_status = 'posted'
    AND public.tld_current_user_role() = 'driver'
    AND public.tld_current_user_role_status() = 'active'
    AND public.tld_current_user_has_approved_kyc()
    AND public.tld_user_is_active_approved_shipper(shipper_id)
  );

DROP POLICY IF EXISTS loads_insert_shipper_own ON public.loads;
CREATE POLICY loads_insert_shipper_own ON public.loads
  FOR INSERT TO public
  WITH CHECK (
    shipper_id = auth.uid()
    AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
    AND public.tld_current_user_role_status() = 'active'
    AND load_status = 'draft'
    AND posted_at IS NULL
    AND cancelled_at IS NULL
  );

DROP POLICY IF EXISTS loads_update_shipper_own ON public.loads;
CREATE POLICY loads_update_shipper_own ON public.loads
  FOR UPDATE TO public
  USING (
    shipper_id = auth.uid()
    AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
    AND public.tld_current_user_role_status() = 'active'
    AND load_status IN ('draft', 'posted')
  )
  WITH CHECK (
    shipper_id = auth.uid()
    AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
    AND public.tld_current_user_role_status() = 'active'
    AND load_status IN ('draft', 'posted', 'cancelled')
  );

DROP POLICY IF EXISTS loads_update_ops ON public.loads;
CREATE POLICY loads_update_ops ON public.loads
  FOR UPDATE TO public
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
  )
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
    AND load_status IN ('draft', 'posted', 'cancelled')
  );

DROP POLICY IF EXISTS loads_delete_superadmin ON public.loads;

-- 7G. Hard delete leaves the client API: loads are cancelled, never deleted by JWT clients.
REVOKE DELETE ON public.loads FROM authenticated;
