-- Migration #6: loads table and RLS.
-- Requires Migrations #1–#5.
-- No offers, trips, escrow, ledger, dispute or wallet objects.

-- 6A. Helper: approved KYC check.
--
-- SECURITY DEFINER avoids coupling load visibility to the caller's
-- kyc_records RLS visibility. auth.uid() NULL returns false, which is the
-- backend/service-role path: it does not claim an approved KYC.
CREATE OR REPLACE FUNCTION public.tld_current_user_has_approved_kyc()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.kyc_records k
    WHERE k.user_id = auth.uid()
      AND k.kyc_status = 'approved'
  );
$$;

REVOKE EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_current_user_has_approved_kyc() TO authenticated;

COMMENT ON FUNCTION public.tld_current_user_has_approved_kyc() IS
  'Checks whether auth.uid() has an approved KYC row. SECURITY DEFINER avoids coupling load visibility to the caller''s kyc_records RLS visibility. Used by loads RLS. auth.uid() NULL returns false.';

-- 6B. Table.
CREATE TABLE IF NOT EXISTS public.loads (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipper_id                  uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  load_status                 public.load_status NOT NULL DEFAULT 'draft',
  cargo_title                 text NOT NULL,
  cargo_description           text,
  pickup_province             text NOT NULL,
  pickup_city                 text NOT NULL,
  pickup_address              text,
  delivery_province           text NOT NULL,
  delivery_city               text NOT NULL,
  delivery_address            text,
  pickup_window_starts_at     timestamptz,
  pickup_window_ends_at       timestamptz,
  delivery_window_starts_at   timestamptz,
  delivery_window_ends_at     timestamptz,
  required_vehicle_type       public.vehicle_type,
  weight_kg                   integer,
  amount_irr                  bigint NOT NULL,
  currency                    public.currency NOT NULL DEFAULT 'irr',
  notes                       text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loads_cargo_title_nonempty CHECK (char_length(trim(cargo_title)) > 0),
  CONSTRAINT loads_pickup_province_nonempty CHECK (char_length(trim(pickup_province)) > 0),
  CONSTRAINT loads_pickup_city_nonempty CHECK (char_length(trim(pickup_city)) > 0),
  CONSTRAINT loads_delivery_province_nonempty CHECK (char_length(trim(delivery_province)) > 0),
  CONSTRAINT loads_delivery_city_nonempty CHECK (char_length(trim(delivery_city)) > 0),
  CONSTRAINT loads_weight_kg_positive CHECK (weight_kg IS NULL OR weight_kg > 0),
  CONSTRAINT loads_amount_irr_nonnegative CHECK (amount_irr >= 0),
  CONSTRAINT loads_currency_irr_only CHECK (currency = 'irr'),
  CONSTRAINT loads_pickup_window_order CHECK (
    pickup_window_starts_at IS NULL OR pickup_window_ends_at IS NULL
    OR pickup_window_starts_at <= pickup_window_ends_at
  ),
  CONSTRAINT loads_delivery_window_order CHECK (
    delivery_window_starts_at IS NULL OR delivery_window_ends_at IS NULL
    OR delivery_window_starts_at <= delivery_window_ends_at
  )
);

COMMENT ON TABLE public.loads IS
  'Freight load postings. amount_irr is stored as bigint rials; canonical Money string validation is enforced at API/contracts boundary because PostgreSQL coerces fractional input before bigint CHECK evaluation. This table does not store platform fee, tax, escrow, ledger or offer/trip state. Drivers may see posted loads only when active and KYC-approved.';
COMMENT ON COLUMN public.loads.amount_irr IS
  'Gross shipper-visible load amount in Iranian rials. Stored as bigint. API must accept only canonical Money JSON strings from @tld/contracts.';

-- 6C. updated_at trigger.
CREATE OR REPLACE TRIGGER loads_updated_at
  BEFORE UPDATE ON public.loads
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_updated_at_touch();

-- 6D. Write guard for client/JWT contexts.
CREATE OR REPLACE FUNCTION public.tld_loads_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  staff_roles public.user_role[] := ARRAY['super_admin', 'ops_admin']::public.user_role[];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.shipper_id IS DISTINCT FROM OLD.shipper_id THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'load shipper_id is immutable in client context';
    END IF;

    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'load created_at is immutable in client context';
    END IF;

    IF NEW.load_status IS DISTINCT FROM OLD.load_status THEN
      IF public.tld_current_user_role() = ANY (staff_roles) THEN
        NULL; -- super_admin and ops_admin may set any LoadStatus value in this phase
      ELSIF OLD.load_status = 'draft'
            AND NEW.load_status IN ('draft', 'posted', 'cancelled') THEN
        NULL;
      ELSIF OLD.load_status = 'posted'
            AND NEW.load_status IN ('posted', 'cancelled') THEN
        NULL;
      ELSE
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'load status transition is not allowed for this role';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.tld_loads_guard_write() FROM PUBLIC;

COMMENT ON FUNCTION public.tld_loads_guard_write() IS
  'Guards client-context load ownership and status transitions. Shippers can manage draft, posted and cancelled only. Operational statuses offer_accepted, in_progress, delivered and disputed are reserved for future offer/trip/service-role flows. auth.uid() NULL is backend/service-role bypass.';

CREATE OR REPLACE TRIGGER tld_loads_guard_write
  BEFORE UPDATE ON public.loads
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_loads_guard_write();

-- 6E. Indexes.
CREATE INDEX IF NOT EXISTS loads_shipper_id_idx ON public.loads(shipper_id);
CREATE INDEX IF NOT EXISTS loads_status_idx ON public.loads(load_status);
CREATE INDEX IF NOT EXISTS loads_posted_visibility_idx
  ON public.loads(load_status, pickup_province, pickup_city, delivery_province, delivery_city)
  WHERE load_status = 'posted';

-- 6F. Row level security.
ALTER TABLE public.loads ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_select_shipper_own'
  ) THEN
    CREATE POLICY loads_select_shipper_own ON public.loads
      FOR SELECT
      USING (shipper_id = auth.uid());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_select_staff'
  ) THEN
    CREATE POLICY loads_select_staff ON public.loads
      FOR SELECT
      USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_select_driver_posted'
  ) THEN
    CREATE POLICY loads_select_driver_posted ON public.loads
      FOR SELECT
      USING (
        load_status = 'posted'
        AND public.tld_current_user_role() = 'driver'
        AND public.tld_current_user_role_status() = 'active'
        AND public.tld_current_user_has_approved_kyc()
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_insert_shipper_own'
  ) THEN
    CREATE POLICY loads_insert_shipper_own ON public.loads
      FOR INSERT
      WITH CHECK (
        shipper_id = auth.uid()
        AND public.tld_current_user_role() IN ('individual_shipper', 'company_shipper')
        AND public.tld_current_user_role_status() = 'active'
        AND load_status = 'draft'
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_update_shipper_own'
  ) THEN
    CREATE POLICY loads_update_shipper_own ON public.loads
      FOR UPDATE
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
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_update_ops'
  ) THEN
    CREATE POLICY loads_update_ops ON public.loads
      FOR UPDATE
      USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
      )
      WITH CHECK (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'loads' AND policyname = 'loads_delete_superadmin'
  ) THEN
    CREATE POLICY loads_delete_superadmin ON public.loads
      FOR DELETE
      USING (
        public.tld_current_user_role() = 'super_admin'
      );
  END IF;
END
$$;

-- 6G. Authenticated privileges. anon receives nothing. No INSERT on users and
-- no DELETE on kyc_records is granted here.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.loads
  TO authenticated;
