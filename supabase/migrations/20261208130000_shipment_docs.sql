-- Migration #15: shipment documents and consignment-note departure gate.
-- Requires Migrations #1 to #14. None of #1-#14 is edited by this file.
--
-- What #15 adds:
--   1. public.shipment_documents, the file-model table for physical shipping
--      paperwork (weighbridge tickets, photos, the consignment note). Files live
--      in external storage; this table stores the storage key plus ticket weight
--      and consignment metadata.
--   2. tare_weight_kg / laden_weight_kg on public.trips, denormalized summaries
--      the API layer fills from the latest weighbridge tickets. The DB does not
--      auto-compute them from shipment_documents in this phase.
--   3. The departure gate: a trip cannot move scheduled -> en_route without a
--      consignment_note document recorded for it.
--
-- Deliberately out of scope (planned for #16): electronic confirmation, OTP and
-- audit hash columns, the escrow release gate, the weight-discrepancy flag and
-- computation. Declared cargo weight already exists as loads.weight_kg; no
-- declared-weight column is added here.

-- ---------------------------------------------------------------------------
-- 15A. shipment_documents
--
-- document_type is a named enum: #1 established named enums for domain concepts
-- (user_role, vehicle_status, trip_status, offer_status, escrow_status), so the
-- document vocabulary follows the same pattern. electronic_confirmation is not
-- a member; that belongs to #16.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'shipment_document_type') THEN
    CREATE TYPE public.shipment_document_type AS ENUM (
      'tare_weighbridge_ticket',
      'laden_weighbridge_ticket',
      'loading_photo',
      'consignment_note',
      'delivery_photo',
      'receiver_confirmation'
    );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.shipment_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id         uuid NOT NULL REFERENCES public.trips(id) ON DELETE RESTRICT,
  document_type   public.shipment_document_type NOT NULL,
  storage_key     text NOT NULL CHECK (storage_key <> ''),
  consignment_note_number text,
  issuing_company text,
  issue_date      date,
  weight_kg       bigint,
  recorded_by     uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  -- Metadata belongs only to the rows it describes: consignment fields stay NULL
  -- on photos and weighbridge tickets, and weight stays NULL on everything that
  -- is not a weighbridge ticket.
  CONSTRAINT shipment_documents_consignment_metadata_only
    CHECK (
      (document_type = 'consignment_note')
      OR (consignment_note_number IS NULL AND issuing_company IS NULL AND issue_date IS NULL)
    ),
  CONSTRAINT shipment_documents_consignment_number_not_empty
    CHECK (consignment_note_number IS NULL OR consignment_note_number <> ''),
  CONSTRAINT shipment_documents_weight_on_tickets_only
    CHECK (
      (document_type IN ('tare_weighbridge_ticket', 'laden_weighbridge_ticket'))
      OR (weight_kg IS NULL)
    ),
  CONSTRAINT shipment_documents_weight_positive CHECK (weight_kg IS NULL OR weight_kg > 0)
);

-- The driver-and-trip lookup is the access path every policy and both guards use;
-- everything else is queried by trip too. One index on trip_id covers them.
CREATE INDEX IF NOT EXISTS shipment_documents_trip_id_idx
  ON public.shipment_documents (trip_id);

-- Documents are immutable after insert: no updated_at column, and the trigger
-- below refuses UPDATE and DELETE outright. The ledger_entries append-only guard
-- in #12 sets the pattern and also has no role bypass; this one follows it.

CREATE OR REPLACE FUNCTION public.tld_shipment_docs_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0004',
    MESSAGE = 'shipment_document_immutable';
END;
$function$;

DROP TRIGGER IF EXISTS tld_shipment_docs_guard_append_only ON public.shipment_documents;
CREATE TRIGGER tld_shipment_docs_guard_append_only
  BEFORE UPDATE OR DELETE ON public.shipment_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_shipment_docs_guard_append_only();

REVOKE EXECUTE ON FUNCTION public.tld_shipment_docs_guard_append_only() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.tld_shipment_docs_guard_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NEW.document_type = 'loading_photo' THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.shipment_documents sd
       WHERE sd.trip_id = NEW.trip_id
         AND sd.document_type = 'tare_weighbridge_ticket'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'tare_ticket_required_before_loading_photo';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_shipment_docs_guard_order ON public.shipment_documents;
CREATE TRIGGER tld_shipment_docs_guard_order
  BEFORE INSERT ON public.shipment_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_shipment_docs_guard_order();

REVOKE EXECUTE ON FUNCTION public.tld_shipment_docs_guard_order() FROM PUBLIC;

-- RLS follows the trips pattern: enable (not force), per-policy DROP/CREATE so the
-- migration is re-appliable, one policy per role family and statement, helper
-- functions for the predicate logic, staff read-all.
--
-- The INSERT policies allow a driver on their own trip or ops/super staff on any
-- trip; every other role (including shippers and finance_admin) is refused by the
-- absence of a policy. WITH CHECK carries the consignment-notation requirement:
-- a driver may only file documents in their own name.

ALTER TABLE public.shipment_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shipment_documents_select_driver_own ON public.shipment_documents;
CREATE POLICY shipment_documents_select_driver_own
  ON public.shipment_documents
  FOR SELECT
  USING (
    public.tld_current_user_is_trip_driver(
      (SELECT t.driver_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

DROP POLICY IF EXISTS shipment_documents_select_shipper_load ON public.shipment_documents;
CREATE POLICY shipment_documents_select_shipper_load
  ON public.shipment_documents
  FOR SELECT
  USING (
    public.tld_user_owns_load(
      (SELECT t.load_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

DROP POLICY IF EXISTS shipment_documents_select_staff ON public.shipment_documents;
CREATE POLICY shipment_documents_select_staff
  ON public.shipment_documents
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS shipment_documents_insert_driver_own ON public.shipment_documents;
CREATE POLICY shipment_documents_insert_driver_own
  ON public.shipment_documents
  FOR INSERT
  WITH CHECK (
    public.tld_current_user_role() = 'driver'
    AND public.tld_current_user_role_status() = 'active'
    AND recorded_by = auth.uid()
    AND public.tld_current_user_is_trip_driver(
      (SELECT t.driver_id FROM public.trips t WHERE t.id = trip_id)
    )
  );

DROP POLICY IF EXISTS shipment_documents_insert_staff ON public.shipment_documents;
CREATE POLICY shipment_documents_insert_staff
  ON public.shipment_documents
  FOR INSERT
  WITH CHECK (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

REVOKE ALL ON public.shipment_documents FROM PUBLIC;
GRANT SELECT, INSERT ON public.shipment_documents TO authenticated;
-- No UPDATE, no DELETE: the table is append-only by design.

-- ---------------------------------------------------------------------------
-- 15B. Weight columns on trips (additive, nullable)
--
-- Denormalized summaries derived from the latest tare/laden weighbridge ticket
-- for the trip. The API layer populates them when a document is recorded; the
-- database does not auto-compute them from shipment_documents in #15.
-- ---------------------------------------------------------------------------

ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS tare_weight_kg bigint,
  ADD COLUMN IF NOT EXISTS laden_weight_kg bigint;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'trips_tare_weight_positive' AND conrelid = 'public.trips'::regclass
  ) THEN
    ALTER TABLE public.trips
      ADD CONSTRAINT trips_tare_weight_positive CHECK (tare_weight_kg IS NULL OR tare_weight_kg > 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'trips_laden_weight_positive' AND conrelid = 'public.trips'::regclass
  ) THEN
    ALTER TABLE public.trips
      ADD CONSTRAINT trips_laden_weight_positive CHECK (laden_weight_kg IS NULL OR laden_weight_kg > 0);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 15C. The consignment-note departure gate
--
-- CREATE OR REPLACE of #10's tld_trips_guard_write, body preserved verbatim
-- except for one sub-check in the scheduled -> en_route branch. The immutability
-- and timestamp blocks above it stay untouched, so every other transition and
-- every error message is unchanged.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_trips_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_role   public.user_role;
  v_status public.user_role_status;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trips are created only by the backend after offer acceptance';
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.offer_id IS DISTINCT FROM OLD.offer_id
     OR NEW.load_id IS DISTINCT FROM OLD.load_id
     OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
     OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip identity, parties and schedule are immutable in client context';
  END IF;

  IF NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip completion is backend-controlled until proof-of-delivery exists';
  END IF;

  IF NEW.metadata IS DISTINCT FROM OLD.metadata THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip metadata is backend-controlled';
  END IF;

  IF (NEW.en_route_at IS DISTINCT FROM OLD.en_route_at AND NEW.trip_status <> 'en_route')
     OR (NEW.arrived_at IS DISTINCT FROM OLD.arrived_at AND NEW.trip_status <> 'arrived')
     OR (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at AND NEW.trip_status <> 'cancelled')
     OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND NEW.trip_status <> 'disputed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip lifecycle timestamps are system-managed';
  END IF;

  v_role := public.tld_current_user_role();
  v_status := public.tld_current_user_role_status();

  IF v_role = 'driver' THEN
    IF v_status IS DISTINCT FROM 'active' OR NOT public.tld_current_user_has_approved_kyc()
       OR NOT public.tld_current_user_is_trip_driver(OLD.driver_id) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'drivers may start, arrive, cancel before pickup, or dispute an active trip';
    END IF;

    IF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'en_route' THEN
      -- #15 departure gate: the consignment note must exist before the trip starts.
      -- The backend path (auth.uid() IS NULL) is gated separately in 15D by the
      -- BEFORE UPDATE constraint trigger tld_trips_assert_departure_note, because
      -- the early return below this block skips client-side checks by design.
      IF NOT EXISTS (
        SELECT 1
          FROM public.shipment_documents sd
         WHERE sd.trip_id = NEW.id
           AND sd.document_type = 'consignment_note'
      ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514',
          MESSAGE = 'consignment_note_required_before_departure';
      END IF;
      NEW.en_route_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status = 'en_route' AND NEW.trip_status = 'arrived' THEN
      NEW.arrived_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'cancelled' THEN
      NEW.cancelled_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status IN ('en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'drivers may start, arrive, cancel before pickup, or dispute an active trip';
  END IF;

  IF v_role IN ('individual_shipper', 'company_shipper') THEN
    IF v_status IS DISTINCT FROM 'active' OR NOT public.tld_current_user_has_approved_kyc()
       OR NOT public.tld_user_owns_load(OLD.load_id) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'shippers may cancel before pickup or dispute an active trip';
    END IF;

    IF OLD.trip_status = 'scheduled' AND NEW.trip_status = 'cancelled' THEN
      NEW.cancelled_at := now();
      RETURN NEW;
    ELSIF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'shippers may cancel before pickup or dispute an active trip';
  END IF;

  IF v_role IN ('super_admin', 'ops_admin') THEN
    IF v_status <> 'active' THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'staff may only cancel or mark trips disputed in this phase';
    END IF;

    IF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'cancelled' THEN
      -- trips_en_route_timestamp_consistency and trips_arrived_timestamp_consistency
      -- admit a start or arrival stamp only from en_route/arrived/completed/disputed,
      -- so a cancellation clears them; cancelled_at becomes the only terminal stamp.
      NEW.en_route_at := NULL;
      NEW.arrived_at := NULL;
      NEW.cancelled_at := now();
      RETURN NEW;
    END IF;

    IF OLD.trip_status IN ('scheduled', 'en_route', 'arrived') AND NEW.trip_status = 'disputed' THEN
      NEW.disputed_at := now();
      RETURN NEW;
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'staff may only cancel or mark trips disputed in this phase';
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'trip writes are not allowed for this role';
END;
$function$;

COMMENT ON FUNCTION public.tld_trips_guard_write() IS
  'Trip write guard. auth.uid() IS NULL is the trusted backend/service-role bypass and is evaluated first. The scheduled-to-en_route start is driver-only and, since Migration #15, requires a consignment_note document on the trip (SQLSTATE 23514 consignment_note_required_before_departure). Arrival, cancellation before pickup and dispute keep their #10 rules; completion stays backend-controlled until proof-of-delivery exists. This is not a complete TripStatus state machine and @tld/contracts holds none.';

REVOKE EXECUTE ON FUNCTION public.tld_trips_guard_write() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 15D. The gate for the backend path.
--
-- The client guard above checks the consignment note only inside the driver
-- branch, after the auth.uid() IS NULL early return: a backend status move from
-- scheduled to en_route would skip it. #12 solved the same shape for escrow
-- release with a standalone deferrable assertion; #15 reuses the shape with a
-- BEFORE UPDATE constraint trigger so the backend path is gated too, and no
-- #1-#14 file is edited.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_trips_assert_departure_note()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
BEGIN
  IF NEW.trip_status = 'en_route' AND OLD.trip_status = 'scheduled' THEN
    IF NOT EXISTS (
      SELECT 1
        FROM public.shipment_documents sd
       WHERE sd.trip_id = NEW.id
         AND sd.document_type = 'consignment_note'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'consignment_note_required_before_departure';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_trips_assert_departure_note ON public.trips;
CREATE TRIGGER tld_trips_assert_departure_note
  BEFORE UPDATE ON public.trips
  FOR EACH ROW EXECUTE FUNCTION public.tld_trips_assert_departure_note();

REVOKE EXECUTE ON FUNCTION public.tld_trips_assert_departure_note() FROM PUBLIC;

-- 15E. Privileges on the new trips columns ride on the existing trips grants:
-- authenticated already holds SELECT, UPDATE on public.trips, so the two new
-- nullable columns need nothing extra. No #10 file is edited.
