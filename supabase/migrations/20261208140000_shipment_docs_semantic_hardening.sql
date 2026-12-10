-- Migration #16: shipment-document semantic hardening (corrective for the #15 audit).
-- Requires Migrations #1 to #15. None of #1-#15 is edited by this file.
--
-- What #15 left open, and what #16 closes:
--   16A. A consignment_note had no requirement on its own fields, so a note with a
--        NULL number, a NULL issuing company or a NULL issue date was accepted
--        (audit cases C2, C3, C4), and storage_key could be blank whitespace (C5).
--   16B. Weighbridge tickets had no weight requirement, so a tare or laden ticket
--        with a NULL weight was accepted (audit cases C7, C8).
--   16C. The recorded_by column could be pointed at another user by a role the
--        driver INSERT policy does not cover (an ops_admin was accepted filing a
--        document under a driver's id, audit case D-j).
--
-- Rules #15 already enforces, which #16 deliberately does not duplicate:
--   shipment_documents_weight_positive            (weight_kg > 0, audit C9)
--   shipment_documents_weight_on_tickets_only     (weight only on tickets, C10)
--   shipment_documents_consignment_metadata_only  (metadata only on notes, C11)
--
-- Everything here is additive and re-appliable: each constraint is guarded on
-- pg_constraint, the trigger is dropped and re-created, the function replaced.

-- 16A: a consignment note must carry its own fields, and no storage key may be blank.
--
-- The name sorts after #15's shipment_documents_consignment_number_not_empty so
-- that an empty-string number keeps reporting the constraint #15 named: CHECK
-- constraints are evaluated in constraint-name order, and existing callers and
-- suites match on that message. For a NULL number, #15's constraint accepts,
-- so this one is the only one that can reject.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.shipment_documents'::regclass
       AND conname = 'shipment_documents_required_consignment_fields'
  ) THEN
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_required_consignment_fields CHECK (
        document_type <> 'consignment_note'
        OR (
          consignment_note_number IS NOT NULL
          AND btrim(consignment_note_number) <> ''
          AND issuing_company IS NOT NULL
          AND btrim(issuing_company) <> ''
          AND issue_date IS NOT NULL
          AND storage_key IS NOT NULL
          AND btrim(storage_key) <> ''
        )
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.shipment_documents'::regclass
       AND conname = 'shipment_documents_storage_key_nonblank'
  ) THEN
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_storage_key_nonblank CHECK (btrim(storage_key) <> '');
  END IF;
END
$$;

-- 16B: a weighbridge ticket must carry a weight. The positive value itself is
-- #15's shipment_documents_weight_positive; this constraint only requires presence.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.shipment_documents'::regclass
       AND conname = 'shipment_documents_weighbridge_weight'
  ) THEN
    ALTER TABLE public.shipment_documents
      ADD CONSTRAINT shipment_documents_weighbridge_weight CHECK (
        document_type NOT IN ('tare_weighbridge_ticket', 'laden_weighbridge_ticket')
        OR weight_kg IS NOT NULL
      );
  END IF;
END
$$;

-- 16C: recorded_by must be the acting user for every JWT role.
--
-- The driver INSERT policy already required recorded_by = auth.uid() in its
-- WITH CHECK; the staff policy did not, so an ops_admin could file a document
-- under another user's id. A driver's forgery is therefore refused by the
-- policy (message the existing callers and suites match on), and this guard
-- covers every other authenticated role. Backend context (auth.uid() IS NULL)
-- returns early, like every other guard in this schema.
CREATE OR REPLACE FUNCTION public.tld_shipment_docs_guard_recorded_by()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF public.tld_current_user_role() = 'driver' THEN
    RETURN NEW;
  END IF;

  IF NEW.recorded_by IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'shipment_document recorded_by must be the acting user',
      DETAIL = 'recorded_by_must_be_self';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_shipment_docs_guard_recorded_by() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_shipment_docs_guard_recorded_by ON public.shipment_documents;
CREATE TRIGGER tld_shipment_docs_guard_recorded_by
  BEFORE INSERT ON public.shipment_documents
  FOR EACH ROW
  EXECUTE FUNCTION public.tld_shipment_docs_guard_recorded_by();

COMMENT ON CONSTRAINT shipment_documents_required_consignment_fields ON public.shipment_documents IS
  'A consignment_note must carry number, issuing company, issue date and a storage key (#16).';
COMMENT ON CONSTRAINT shipment_documents_storage_key_nonblank ON public.shipment_documents IS
  'storage_key must not be blank whitespace (#16).';
COMMENT ON CONSTRAINT shipment_documents_weighbridge_weight ON public.shipment_documents IS
  'A tare or laden weighbridge ticket must carry a weight (#16).';
