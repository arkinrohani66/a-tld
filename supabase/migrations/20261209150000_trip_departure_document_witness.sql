-- Migration #20: document witness, weigh-ticket ordering, tare-gated departure.
--
-- Three additive rules, each one a database invariant rather than an API habit:
--
-- 1. Witness. A shipment document is only useful if its bytes can be proven
--    later; every new row must carry content_sha256 (the file digest the client
--    computed) and mime_type. The columns stay nullable so rows recorded before
--    this migration and every re-application of this file remain valid, and a
--    BEFORE INSERT trigger enforces presence for new rows. The database can only
--    validate the shape of a digest, never recompute it; verification belongs to
--    the storage phase, which does not exist yet.
--
-- 2. Weight order. #15 required a tare ticket before a loading photo but let a
--    laden ticket arrive first, and never compared the two weights. Here a
--    laden ticket requires an existing tare ticket for the same trip and must
--    exceed the newest one by (recorded_at, id). Tickets stay append-only, so a
--    corrected tare is simply a newer row.
--
-- 3. Departure. #15 gated scheduled -> en_route on the consignment note only.
--    A trip may not start without a tare ticket either. The check is added to
--    tld_trips_assert_departure_note, the BEFORE UPDATE trigger that fires on
--    every path (client, staff and the auth.uid() IS NULL backend), placed after
--    the consignment check so the existing message keeps its precedence.
--
-- Untouched on purpose: trip_status labels and every contracts-mirrored enum
-- (the #1 parity suite pins them), the trips policies including
-- trips_update_shipper_load and trips_update_staff, table grants, escrows and
-- ledger_* (no money moves in this phase), and Migrations #1-#19 byte for byte.
--
-- Re-appliable: columns use IF NOT EXISTS, constraints and triggers are created
-- only when absent, functions are CREATE OR REPLACE, and no row is rewritten.

-- ---------------------------------------------------------------------------
-- 1. Witness columns
-- ---------------------------------------------------------------------------

ALTER TABLE public.shipment_documents
  ADD COLUMN IF NOT EXISTS content_sha256 text,
  ADD COLUMN IF NOT EXISTS mime_type text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'shipment_documents'
       AND c.conname = 'shipment_documents_content_sha256_format'
  ) THEN
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_content_sha256_format
      CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'shipment_documents'
       AND c.conname = 'shipment_documents_mime_type_format'
  ) THEN
    -- Closed membership, not a pattern: the four media types the release
    -- accepts. A shape-only regex admitted image/heic, image/gif, image/svg+xml
    -- and application/octet-stream, so membership is the rule.
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_mime_type_format
      CHECK (
        mime_type IS NULL
        OR (
          mime_type = btrim(mime_type)
          AND mime_type IN (
            'image/jpeg',
            'image/png',
            'image/webp',
            'application/pdf'
          )
        )
      );
  END IF;
END;
$$;

COMMENT ON COLUMN public.shipment_documents.content_sha256 IS
  'Lower-case hex SHA-256 of the document bytes, computed by the client. Attestation, not verification: the database has no bytes. Migration #20.';
COMMENT ON COLUMN public.shipment_documents.mime_type IS
  'Media type of the document bytes; closed list: image/jpeg, image/png, image/webp, application/pdf. Migration #20.';

-- Presence is a row-level rule, not a column rule: historical rows and a
-- re-applied migration must stay valid, so it lives in a trigger.
CREATE OR REPLACE FUNCTION public.tld_shipment_docs_guard_content()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.content_sha256 IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'document_witness_content_sha256_required';
  END IF;

  IF NEW.mime_type IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'document_witness_mime_type_required';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_shipment_docs_guard_content() IS
  'Every new shipment document must carry content_sha256 and mime_type. Migration #20.';

DROP TRIGGER IF EXISTS tld_shipment_docs_guard_content ON public.shipment_documents;

CREATE TRIGGER tld_shipment_docs_guard_content
  BEFORE INSERT ON public.shipment_documents
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_shipment_docs_guard_content();

-- ---------------------------------------------------------------------------
-- 2. Weigh-ticket order and the laden > tare relation
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_shipment_docs_guard_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_tare bigint;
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

  IF NEW.document_type = 'laden_weighbridge_ticket' THEN
    -- The operative tare is the newest row: tickets are append-only, so a
    -- correction is a newer ticket rather than an UPDATE.
    SELECT sd.weight_kg
      INTO v_tare
      FROM public.shipment_documents sd
     WHERE sd.trip_id = NEW.trip_id
       AND sd.document_type = 'tare_weighbridge_ticket'
     ORDER BY sd.recorded_at DESC, sd.id DESC
     LIMIT 1;

    IF v_tare IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'tare_ticket_required_before_laden_ticket';
    END IF;

    IF NEW.weight_kg IS NULL OR NEW.weight_kg <= v_tare THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'laden_weight_must_exceed_tare_weight';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_shipment_docs_guard_order() IS
  'Document order guard: loading photo after tare, laden ticket after tare and heavier than it. Migrations #15 and #20.';

-- ---------------------------------------------------------------------------
-- 3. Departure requires the tare ticket as well as the consignment note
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

    IF NOT EXISTS (
      SELECT 1
        FROM public.shipment_documents sd
       WHERE sd.trip_id = NEW.id
         AND sd.document_type = 'tare_weighbridge_ticket'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'tare_ticket_required_before_departure';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_trips_assert_departure_note() IS
  'Departure gate for every path: consignment note first, then tare ticket. Migrations #15 and #20.';
