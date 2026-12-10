-- Migration #3: fleet — motorized vehicles and standalone trailers. Requires Migrations #1 and #2.
--
-- Enum labels used below are the runtime values of @tld/contracts
-- (packages/contracts/src/enums.ts): vehicle_type, vehicle_status, plate_type,
-- plate_background_color. No new enum label is introduced here.
--
-- Staff rejection model: a rejected vehicle or trailer is stored as
-- vehicle_status = 'pending_docs' with vehicle_documents_verified = false, so the
-- driver can correct it and resubmit. There is no rejected VehicleStatus label.
--
-- No guard triggers and no new functions in this phase; only the reusable
-- tld_updated_at_touch() trigger from Migration #1 is referenced.

CREATE TABLE IF NOT EXISTS public.vehicles (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                   uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  vehicle_type               public.vehicle_type NOT NULL,
  vehicle_status             public.vehicle_status NOT NULL DEFAULT 'pending_docs',
  plate_text                 text NOT NULL,
  plate_normalized           text NOT NULL,
  plate_type                 public.plate_type NOT NULL,
  plate_background_color     public.plate_background_color NOT NULL,
  vehicle_documents_verified boolean NOT NULL DEFAULT false,
  make                       text,
  model_name                 text,
  manufacture_year           smallint,
  capacity_kg                integer,
  notes                      text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vehicles_plate_text_nonempty CHECK (char_length(trim(plate_text)) > 0),
  CONSTRAINT vehicles_plate_normalized_nonempty CHECK (char_length(trim(plate_normalized)) > 0),
  CONSTRAINT vehicles_motorized_type CHECK (vehicle_type NOT IN ('trailer', 'semi_trailer')),
  CONSTRAINT vehicles_manufacture_year_range
    CHECK (manufacture_year IS NULL OR manufacture_year BETWEEN 1300 AND 1430),
  CONSTRAINT vehicles_capacity_kg_positive CHECK (capacity_kg IS NULL OR capacity_kg > 0)
);

COMMENT ON TABLE public.vehicles IS
  'Motorized freight vehicles. plate_text is raw user input and plate_normalized is the canonical form produced by normalizeIranianPlate() in @tld/contracts; no plate format CHECK is enforced. freight_eligible is not stored and must be computed with assessCommercialFreightEligibility() from @tld/contracts. Staff rejection means vehicle_status=''pending_docs'' plus vehicle_documents_verified=false. Plate uniqueness is enforced only among rows of this table whose status is not retired; cross-table plate uniqueness is not enforced.';

COMMENT ON COLUMN public.vehicles.manufacture_year IS
  'Solar Hijri year of manufacture (1300-1430).';

CREATE OR REPLACE TRIGGER vehicles_updated_at
  BEFORE UPDATE ON public.vehicles
  FOR EACH ROW EXECUTE FUNCTION public.tld_updated_at_touch();

CREATE TABLE IF NOT EXISTS public.trailers (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                   uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  trailer_type               public.vehicle_type NOT NULL,
  vehicle_status             public.vehicle_status NOT NULL DEFAULT 'pending_docs',
  plate_text                 text,
  plate_normalized           text,
  plate_type                 public.plate_type,
  plate_background_color     public.plate_background_color,
  vehicle_documents_verified boolean NOT NULL DEFAULT false,
  capacity_kg                integer,
  notes                      text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trailers_type_check CHECK (trailer_type IN ('trailer', 'semi_trailer')),
  CONSTRAINT trailers_plate_consistency
    CHECK (num_nulls(plate_text, plate_normalized, plate_type, plate_background_color) IN (0, 4)),
  CONSTRAINT trailers_capacity_kg_positive CHECK (capacity_kg IS NULL OR capacity_kg > 0)
);

COMMENT ON TABLE public.trailers IS
  'Standalone trailer units. The trailer plate format is unconfirmed, so the four plate fields are nullable, all four are set together or all four are empty, and no format CHECK is enforced. A trailer is coupled to a vehicle at the trip level, not here. freight_eligible is not stored and must be computed with assessCommercialFreightEligibility() from @tld/contracts. Staff rejection means vehicle_status=''pending_docs'' plus vehicle_documents_verified=false. Plate uniqueness is enforced only among rows of this table that have a plate and whose status is not retired; cross-table plate uniqueness is not enforced.';

CREATE OR REPLACE TRIGGER trailers_updated_at
  BEFORE UPDATE ON public.trailers
  FOR EACH ROW EXECUTE FUNCTION public.tld_updated_at_touch();

CREATE INDEX IF NOT EXISTS vehicles_owner_id_idx ON public.vehicles (owner_id);
CREATE INDEX IF NOT EXISTS trailers_owner_id_idx ON public.trailers (owner_id);

CREATE UNIQUE INDEX IF NOT EXISTS vehicles_plate_normalized_active_uniq
  ON public.vehicles (plate_normalized)
  WHERE vehicle_status <> 'retired';

CREATE UNIQUE INDEX IF NOT EXISTS trailers_plate_normalized_active_uniq
  ON public.trailers (plate_normalized)
  WHERE plate_normalized IS NOT NULL AND vehicle_status <> 'retired';

ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trailers ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_select_own'
  ) THEN
    CREATE POLICY vehicles_select_own ON public.vehicles
      FOR SELECT USING (owner_id = auth.uid());
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_select_staff'
  ) THEN
    CREATE POLICY vehicles_select_staff ON public.vehicles
      FOR SELECT USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_insert_own'
  ) THEN
    CREATE POLICY vehicles_insert_own ON public.vehicles
      FOR INSERT WITH CHECK (
        owner_id = auth.uid()
        AND vehicle_status = 'pending_docs'
        AND vehicle_documents_verified = false
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_update_own'
  ) THEN
    CREATE POLICY vehicles_update_own ON public.vehicles
      FOR UPDATE
      USING (
        owner_id = auth.uid()
        AND vehicle_status = 'pending_docs'
      )
      WITH CHECK (
        owner_id = auth.uid()
        AND vehicle_status IN ('pending_docs', 'under_review')
        AND vehicle_documents_verified = false
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_update_staff'
  ) THEN
    CREATE POLICY vehicles_update_staff ON public.vehicles
      FOR UPDATE
      USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
      )
      WITH CHECK (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
        AND (
          vehicle_status <> 'pending_docs'
          OR vehicle_documents_verified = false
        )
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'vehicles' AND policyname = 'vehicles_delete_staff'
  ) THEN
    CREATE POLICY vehicles_delete_staff ON public.vehicles
      FOR DELETE USING (public.tld_current_user_role() = 'super_admin');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_select_own'
  ) THEN
    CREATE POLICY trailers_select_own ON public.trailers
      FOR SELECT USING (owner_id = auth.uid());
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_select_staff'
  ) THEN
    CREATE POLICY trailers_select_staff ON public.trailers
      FOR SELECT USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_insert_own'
  ) THEN
    CREATE POLICY trailers_insert_own ON public.trailers
      FOR INSERT WITH CHECK (
        owner_id = auth.uid()
        AND vehicle_status = 'pending_docs'
        AND vehicle_documents_verified = false
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_update_own'
  ) THEN
    CREATE POLICY trailers_update_own ON public.trailers
      FOR UPDATE
      USING (
        owner_id = auth.uid()
        AND vehicle_status = 'pending_docs'
      )
      WITH CHECK (
        owner_id = auth.uid()
        AND vehicle_status IN ('pending_docs', 'under_review')
        AND vehicle_documents_verified = false
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_update_staff'
  ) THEN
    CREATE POLICY trailers_update_staff ON public.trailers
      FOR UPDATE
      USING (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
      )
      WITH CHECK (
        public.tld_current_user_role() IN ('super_admin', 'ops_admin')
        AND (
          vehicle_status <> 'pending_docs'
          OR vehicle_documents_verified = false
        )
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'trailers' AND policyname = 'trailers_delete_staff'
  ) THEN
    CREATE POLICY trailers_delete_staff ON public.trailers
      FOR DELETE USING (public.tld_current_user_role() = 'super_admin');
  END IF;
END
$$;
