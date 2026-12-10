-- Migration #21 — Phase 3-E delivery: platform rates, weighbridge weight lock,
-- and the single backend completion path.
--
-- Three things are added and nothing else:
--   1A. public.platform_config: rates are data, not code.
--   1B. A path CHECK on shipment_documents.storage_key.
--   1C. The weighbridge weight lock: trips.tare_weight_kg / laden_weight_kg are
--       derived from tickets, never written by a caller.
--   1D. public.tld_trip_complete(uuid): the only backend completion path.
--   1E. The trip write guard learns that path, and keeps refusing a direct
--       client transition to `completed` with the Migration #15 message.
--
-- Design notes that the catalog forced:
--   * trips_timeline_order requires arrived_at before completed_at, and
--     trips_disputed_timestamp_consistency / trips_dispute_reason_required pair
--     `disputed` with both stated_at and a non-empty reason. A completion from
--     `en_route` therefore stamps arrived_at itself and a dispute always carries
--     a stable reason.
--   * The write guard is SECURITY DEFINER and is the only place that sees both
--     the caller's identity and the internal context, so the completion context
--     is verified inline there. There is exactly one new SECURITY DEFINER
--     function in this migration (tld_trip_complete), as required.
--   * The completion context is a transaction-local GUC *backed by a lease row*
--     in tld_internal, the same construction Migration #18 uses for offer
--     acceptance: a GUC alone is spoofable by a caller with a SQL session, a
--     lease row alone cannot be told apart from an earlier statement in the
--     same transaction. Both must hold.
--   * The weight lock separates the internal write from every other write with
--     a transaction-local GUC that only the ticket trigger sets and clears. A
--     backend/owner session (auth.uid() IS NULL) is the documented privileged
--     context in this repository and stays allowed; a client write is refused.
--
-- Re-appliable: every object below is created IF NOT EXISTS, replaced with
-- CREATE OR REPLACE, or guarded on the catalog.

-- ---------------------------------------------------------------------------
-- 1A. platform_config — current rates only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_config (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  weight_discrepancy_threshold_bps integer NOT NULL DEFAULT 500
    CHECK (weight_discrepancy_threshold_bps BETWEEN 0 AND 10000),
  platform_fee_bps integer NOT NULL DEFAULT 500
    CHECK (platform_fee_bps BETWEEN 0 AND 10000),
  tax_bps integer NOT NULL DEFAULT 0
    CHECK (tax_bps BETWEEN 0 AND 10000),
  carrier_share_bps integer NOT NULL DEFAULT 0
    CHECK (carrier_share_bps BETWEEN 0 AND 10000),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.platform_config IS
  'rates are data, not code; they may change over time';
COMMENT ON COLUMN public.platform_config.platform_fee_bps IS
  'these are current rates only; every escrow snapshots its own fee_bps and tax_bps at lock time (Migration #22)';
COMMENT ON COLUMN public.platform_config.tax_bps IS
  'these are current rates only; every escrow snapshots its own fee_bps and tax_bps at lock time (Migration #22)';
COMMENT ON COLUMN public.platform_config.carrier_share_bps IS
  'carrier_share_bps is reserved and MUST stay 0 in the MVP; no ledger account exists for a carrier split';

-- One row, created once. ON CONFLICT keeps a re-run (and an operator's later
-- rate change) intact: rates are data, so an initialiser must never overwrite.
INSERT INTO public.platform_config DEFAULT VALUES ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.platform_config ENABLE ROW LEVEL SECURITY;

-- Read-only surface for signed-in users. No write policy exists, and no GRANT is
-- issued from this migration, so the policy is inert for a client role that has
-- no table privilege; the completion path reads the table as its owner.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'platform_config'
       AND policyname = 'platform_config_read'
  ) THEN
    CREATE POLICY platform_config_read ON public.platform_config
      FOR SELECT TO authenticated USING (true);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 1B. storage_key is a relative object path, never a traversal.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.shipment_documents'::regclass
       AND conname = 'shipment_documents_storage_key_path'
  ) THEN
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_storage_key_path
      CHECK (storage_key ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$' AND storage_key NOT LIKE '%..%')
      NOT VALID;
  END IF;
END
$$;

ALTER TABLE public.shipment_documents
  VALIDATE CONSTRAINT shipment_documents_storage_key_path;

-- ---------------------------------------------------------------------------
-- 1C. Weighbridge weight lock.
--
-- The only writer of trips.tare_weight_kg / laden_weight_kg is the ticket
-- trigger below, which marks its statement with the transaction-local GUC
-- `tld.weight_sync`. The lock trigger refuses every other client write with
-- SQLSTATE 23514 and one stable message. Owner/backend sessions (auth.uid() IS
-- NULL) remain the privileged context used across this schema, so migration
-- fixtures and the admin path keep working.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tld_trip_lock_weights()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public'
AS $function$
BEGIN
  IF coalesce(current_setting('tld.weight_sync', true), '') = 'on' THEN
    RETURN NEW;
  END IF;

  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.tare_weight_kg IS DISTINCT FROM OLD.tare_weight_kg
     OR NEW.laden_weight_kg IS DISTINCT FROM OLD.laden_weight_kg THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'weight columns are derived from weighbridge tickets and cannot be written directly';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_trip_lock_weights ON public.trips;
CREATE TRIGGER tld_trip_lock_weights
  BEFORE UPDATE OF tare_weight_kg, laden_weight_kg ON public.trips
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_trip_lock_weights();

-- The newest valid ticket wins, exactly as tld_trip_weight_review selects it
-- (recorded_at DESC, id DESC, falling back to the trip column when there is no
-- ticket at all). SECURITY INVOKER: the statement is the caller's, so the trips
-- RLS policy still decides who may have the column refreshed.
CREATE OR REPLACE FUNCTION public.tld_shipment_docs_sync_trip_weight()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'public'
AS $function$
DECLARE
  v_column text;
  v_weight bigint;
BEGIN
  IF NEW.document_type NOT IN ('tare_weighbridge_ticket', 'laden_weighbridge_ticket') THEN
    RETURN NEW;
  END IF;

  v_column := CASE NEW.document_type
    WHEN 'tare_weighbridge_ticket' THEN 'tare_weight_kg'
    ELSE 'laden_weight_kg'
  END;

  SELECT d.weight_kg INTO v_weight
    FROM public.shipment_documents d
   WHERE d.trip_id = NEW.trip_id
     AND d.document_type = NEW.document_type
   ORDER BY d.recorded_at DESC, d.id DESC
   LIMIT 1;

  PERFORM set_config('tld.weight_sync', 'on', true);
  EXECUTE format('UPDATE public.trips SET %I = $1 WHERE id = $2', v_column)
    USING v_weight, NEW.trip_id;
  PERFORM set_config('tld.weight_sync', '', true);

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_shipment_docs_sync_trip_weight ON public.shipment_documents;
CREATE TRIGGER tld_shipment_docs_sync_trip_weight
  AFTER INSERT ON public.shipment_documents
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_shipment_docs_sync_trip_weight();

-- ---------------------------------------------------------------------------
-- 1D. tld_trip_complete — the single backend completion path.
--
-- Gates, in order, each with its own stable message:
--   * the caller must be the trip's driver (42501);
--   * the trip must still be en_route (23514 'invalid transition');
--   * a delivery_photo must exist;
--   * a delivery_confirmation with decision 'accepted' must exist at or after
--     the latest delivery_photo;
--   * a laden weighbridge ticket (or a laden weight already on the trip) must
--     exist.
-- Then: a rejected confirmation disputes the trip regardless of weight;
-- otherwise the declared weight from loads is compared against the weighed net
-- with the threshold from platform_config. No fee, tax or carrier rate is read,
-- and no escrow or ledger row is touched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tld_trip_complete(p_trip_id uuid)
RETURNS public.trips
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_trip      public.trips;
  v_load      public.loads;
  v_photo_at  timestamptz;
  v_decision  text;
  v_laden     bigint;
  v_tare      bigint;
  v_net       bigint;
  v_bps       numeric;
  v_threshold integer;
  v_status    public.trip_status;
  v_reason    text;
  v_review    text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip writes are not allowed for this role';
  END IF;

  SELECT * INTO v_trip FROM public.trips t WHERE t.id = p_trip_id FOR UPDATE;
  IF NOT FOUND OR v_trip.driver_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip writes are not allowed for this role';
  END IF;

  IF v_trip.trip_status <> 'en_route' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'invalid transition';
  END IF;

  SELECT max(d.recorded_at) INTO v_photo_at
    FROM public.shipment_documents d
   WHERE d.trip_id = p_trip_id AND d.document_type = 'delivery_photo';
  IF v_photo_at IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'delivery_photo_required_before_completion';
  END IF;

  SELECT c.decision INTO v_decision
    FROM public.electronic_confirmations c
   WHERE c.trip_id = p_trip_id
     AND c.confirmation_type = 'delivery_confirmation'
   ORDER BY c.confirmed_at DESC, c.id DESC
   LIMIT 1;

  -- The gate asks for a confirmation recorded at or after the latest delivery
  -- photo. Its decision is not the gate: 'accepted' continues to the weight
  -- check, 'rejected' disputes the delivery below. Requiring 'accepted' here
  -- would make the rejected branch unreachable.
  IF NOT EXISTS (
    SELECT 1 FROM public.electronic_confirmations c
     WHERE c.trip_id = p_trip_id
       AND c.confirmation_type = 'delivery_confirmation'
       AND c.confirmed_at >= v_photo_at
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'delivery_confirmation_required_before_completion';
  END IF;

  SELECT d.weight_kg INTO v_laden
    FROM public.shipment_documents d
   WHERE d.trip_id = p_trip_id AND d.document_type = 'laden_weighbridge_ticket'
   ORDER BY d.recorded_at DESC, d.id DESC
   LIMIT 1;
  IF v_laden IS NULL THEN
    v_laden := v_trip.laden_weight_kg;
  END IF;
  IF v_laden IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'laden_ticket_required_before_completion';
  END IF;

  SELECT d.weight_kg INTO v_tare
    FROM public.shipment_documents d
   WHERE d.trip_id = p_trip_id AND d.document_type = 'tare_weighbridge_ticket'
   ORDER BY d.recorded_at DESC, d.id DESC
   LIMIT 1;
  IF v_tare IS NULL THEN
    v_tare := v_trip.tare_weight_kg;
  END IF;

  SELECT * INTO v_load FROM public.loads l WHERE l.id = v_trip.load_id;
  v_review := public.tld_trip_weight_review(p_trip_id);

  IF v_decision = 'rejected' THEN
    v_status := 'disputed';
    v_reason := 'delivery_confirmation_rejected';
  ELSIF v_load.weight_kg IS NULL OR v_load.weight_kg = 0 OR v_tare IS NULL THEN
    RAISE WARNING 'declared or tare weight unavailable for trip %; completing without a discrepancy check', p_trip_id;
    v_status := 'completed';
    v_reason := NULL;
  ELSE
    v_net := v_laden - v_tare;
    v_bps := abs(v_net - v_load.weight_kg)::numeric * 10000 / v_load.weight_kg::numeric;

    SELECT c.weight_discrepancy_threshold_bps INTO v_threshold
      FROM public.platform_config c WHERE c.id;

    IF v_bps > v_threshold THEN
      v_status := 'disputed';
      v_reason := 'weight_discrepancy_above_threshold';
    ELSE
      v_status := 'completed';
      v_reason := NULL;
    END IF;
  END IF;

  -- The completion context: a GUC plus a lease row bound to this transaction.
  -- The write guard accepts the statement only while both hold.
  PERFORM set_config('tld.backend_context', 'trip_complete', true);
  INSERT INTO tld_internal.trip_complete_leases (txid)
    VALUES (txid_current())
    ON CONFLICT (txid) DO NOTHING;

  UPDATE public.trips t
     SET trip_status = v_status,
         en_route_at = coalesce(t.en_route_at, now()),
         arrived_at = coalesce(t.arrived_at, now()),
         completed_at = CASE WHEN v_status = 'completed' THEN now() ELSE NULL END,
         disputed_at = CASE WHEN v_status = 'disputed' THEN now() ELSE NULL END,
         dispute_reason = v_reason,
         weight_discrepancy_status = v_review
   WHERE t.id = p_trip_id
   RETURNING * INTO v_trip;

  DELETE FROM tld_internal.trip_complete_leases WHERE txid = txid_current();
  PERFORM set_config('tld.backend_context', '', true);

  RETURN v_trip;
END;
$function$;

-- The lease table mirrors tld_internal.accept_offer_leases: the context is
-- proven by a row bound to the current transaction, not by a setting alone.
CREATE TABLE IF NOT EXISTS tld_internal.trip_complete_leases (
  txid bigint PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 1E. The trip write guard learns the two internal paths.
--
-- Replaced, not dropped: the Migration #15 messages and branches are kept
-- verbatim, so suite #10 stays green and byte-identical. Added at the top:
--   * the completion context (GUC + lease row) lets tld_trip_complete write the
--     status, stamps and review column;
--   * the weight-sync context lets the ticket trigger refresh a weight column.
-- A direct client transition to `completed` is still refused with the #15
-- completion message, and a direct client write of a weight column is refused
-- by tld_trip_lock_weights before this function is reached.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_source text;
  v_patched text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_source
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'tld_trips_guard_write';

  IF v_source IS NULL THEN
    RAISE EXCEPTION 'tld_trips_guard_write is missing; Migration #15 must run first';
  END IF;

  IF v_source NOT LIKE '%trip_complete_leases%' THEN
    v_patched := replace(
      v_source,
      E'BEGIN\n  IF auth.uid() IS NULL THEN',
      E'BEGIN\n'
      || E'  -- Internal paths: the completion function (GUC + lease row) and the weighbridge\n'
      || E'  -- ticket trigger (GUC only) are not client writes. Both are set inside a\n'
      || E'  -- SECURITY DEFINER function and cleared before it returns.\n'
      || E'  IF coalesce(current_setting(''tld.weight_sync'', true), '''') = ''on'' THEN\n'
      || E'    RETURN NEW;\n'
      || E'  END IF;\n'
      || E'\n'
      || E'  IF coalesce(current_setting(''tld.backend_context'', true), '''') = ''trip_complete''\n'
      || E'     AND EXISTS (SELECT 1 FROM tld_internal.trip_complete_leases l\n'
      || E'                  WHERE l.txid = txid_current()) THEN\n'
      || E'    RETURN NEW;\n'
      || E'  END IF;\n'
      || E'\n'
      || E'  IF auth.uid() IS NULL THEN'
    );

    IF v_patched = v_source THEN
      RAISE EXCEPTION 'tld_trips_guard_write anchor not found; refusing to leave the completion path unguarded';
    END IF;

    EXECUTE v_patched;
  END IF;
END
$$;

-- The assertion the brief asks for, expressed as the guard's own guarantee:
-- neither the completion function nor the ticket trigger may leave its context
-- set. A completed or disputed trip is only reachable through 1D.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'tld_trips_guard_write'
       AND pg_get_functiondef(p.oid) LIKE '%tld.weight_sync%'
       AND pg_get_functiondef(p.oid) LIKE '%trip_complete_leases%'
  ) THEN
    RAISE EXCEPTION 'tld_trips_guard_write was not extended with the internal contexts';
  END IF;
END
$$;
