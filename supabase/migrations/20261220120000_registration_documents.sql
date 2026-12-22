-- Migration #37: a driver's own registration with documents.
--
-- The platform could review KYC and fleet records (#2, #4) but a new driver
-- had no way to submit them: no API route, no app screen, and no document
-- metadata for the papers themselves. This migration adds the two metadata
-- tables and nothing that decides a review:
--
--   * public.kyc_documents      one row per uploaded identity paper
--                               (national card, licence, ...), tied to the
--                               owner's kyc_records row.
--   * public.vehicle_documents  one row per uploaded vehicle paper
--                               (registration, insurance, ...), tied to the
--                               owner's vehicles row.
--
-- The bytes never reach the database (the same rule as shipment_documents):
-- storage_key is an opaque reference and content_sha256 is the client's
-- attestation of what it uploaded. Both tables are append-only for clients;
-- a staff review reads them, and a re-upload is a new row.
--
-- kyc_status and vehicle_status keep their existing machines: a driver's
-- submission moves kyc_status pending -> under_review (or leaves it pending)
-- and vehicle_status pending_docs -> under_review, and only a staff review of
-- the existing #4/#23 path sets approved or rejected.

/* ------------------------------------------------------------------------- */
/* 0. Preconditions                                                           */
/* ------------------------------------------------------------------------- */

DO $pre$
BEGIN
  IF to_regclass('public.kyc_records') IS NULL THEN
    RAISE EXCEPTION 'Migration #37 requires Migration #2 (public.kyc_records)';
  END IF;
  IF to_regclass('public.vehicles') IS NULL THEN
    RAISE EXCEPTION 'Migration #37 requires Migration #4 (public.vehicles)';
  END IF;
END
$pre$;

/* ------------------------------------------------------------------------- */
/* 1. The two metadata tables                                                 */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.kyc_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kyc_id         uuid NOT NULL REFERENCES public.kyc_records (id) ON DELETE CASCADE,
  owner_id       uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  document_kind  text NOT NULL,
  storage_key    text NOT NULL,
  content_sha256 text NOT NULL,
  mime_type      text NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT kyc_documents_kind_valid
    CHECK (document_kind IN ('national_card', 'driver_licence', 'birth_certificate', 'company_registration')),
  CONSTRAINT kyc_documents_storage_key_nonblank CHECK (storage_key <> ''),
  CONSTRAINT kyc_documents_content_sha256_format CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT kyc_documents_mime_type_format CHECK (mime_type ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$')
);

CREATE INDEX IF NOT EXISTS kyc_documents_kyc_idx ON public.kyc_documents (kyc_id);

CREATE TABLE IF NOT EXISTS public.vehicle_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vehicle_id     uuid NOT NULL REFERENCES public.vehicles (id) ON DELETE CASCADE,
  owner_id       uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  document_kind  text NOT NULL,
  storage_key    text NOT NULL,
  content_sha256 text NOT NULL,
  mime_type      text NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vehicle_documents_kind_valid
    CHECK (document_kind IN ('registration_card', 'insurance', 'technical_inspection', 'trailer_card')),
  CONSTRAINT vehicle_documents_storage_key_nonblank CHECK (storage_key <> ''),
  CONSTRAINT vehicle_documents_content_sha256_format CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT vehicle_documents_mime_type_format CHECK (mime_type ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$')
);

CREATE INDEX IF NOT EXISTS vehicle_documents_vehicle_idx ON public.vehicle_documents (vehicle_id);

/* ------------------------------------------------------------------------- */
/* 2. RLS: the owner submits and reads, staff reads, nobody edits             */
/* ------------------------------------------------------------------------- */

ALTER TABLE public.kyc_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS kyc_documents_select_own ON public.kyc_documents;
CREATE POLICY kyc_documents_select_own ON public.kyc_documents
  FOR SELECT USING (owner_id = auth.uid());

DROP POLICY IF EXISTS kyc_documents_insert_own ON public.kyc_documents;
CREATE POLICY kyc_documents_insert_own ON public.kyc_documents
  FOR INSERT WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS kyc_documents_select_staff ON public.kyc_documents;
CREATE POLICY kyc_documents_select_staff ON public.kyc_documents
  FOR SELECT USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

DROP POLICY IF EXISTS vehicle_documents_select_own ON public.vehicle_documents;
CREATE POLICY vehicle_documents_select_own ON public.vehicle_documents
  FOR SELECT USING (owner_id = auth.uid());

DROP POLICY IF EXISTS vehicle_documents_insert_own ON public.vehicle_documents;
CREATE POLICY vehicle_documents_insert_own ON public.vehicle_documents
  FOR INSERT WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS vehicle_documents_select_staff ON public.vehicle_documents;
CREATE POLICY vehicle_documents_select_staff ON public.vehicle_documents
  FOR SELECT USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

REVOKE ALL ON public.kyc_documents FROM PUBLIC;
REVOKE ALL ON public.vehicle_documents FROM PUBLIC;
GRANT SELECT, INSERT ON public.kyc_documents TO authenticated;
GRANT SELECT, INSERT ON public.vehicle_documents TO authenticated;

/* ------------------------------------------------------------------------- */
/* 3. Append-only for clients                                                 */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_registration_documents_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  -- The backend (service role) may curate; a signed-in client may not edit.
  IF auth.uid() IS NULL THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'P0004',
    MESSAGE = 'registration_document_immutable';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_registration_documents_guard_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_kyc_documents_guard_append_only ON public.kyc_documents;
CREATE TRIGGER tld_kyc_documents_guard_append_only
  BEFORE UPDATE OR DELETE ON public.kyc_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_registration_documents_guard_append_only();

DROP TRIGGER IF EXISTS tld_vehicle_documents_guard_append_only ON public.vehicle_documents;
CREATE TRIGGER tld_vehicle_documents_guard_append_only
  BEFORE UPDATE OR DELETE ON public.vehicle_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_registration_documents_guard_append_only();

/* ------------------------------------------------------------------------- */
/* 4. One invariant the owner path needs: a document belongs to its owner's  */
/*    own kyc row / vehicle, never to someone else's. Enforced here because  */
/*    the API layer is not the authority.                                     */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_kyc_documents_guard_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.kyc_records k
     WHERE k.id = NEW.kyc_id AND k.user_id = NEW.owner_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'the document must belong to the caller''s own kyc record';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_kyc_documents_guard_owner ON public.kyc_documents;
CREATE TRIGGER tld_kyc_documents_guard_owner
  BEFORE INSERT ON public.kyc_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_kyc_documents_guard_owner();

CREATE OR REPLACE FUNCTION public.tld_vehicle_documents_guard_owner()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.vehicles v
     WHERE v.id = NEW.vehicle_id AND v.owner_id = NEW.owner_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'the document must belong to the caller''s own vehicle';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tld_vehicle_documents_guard_owner ON public.vehicle_documents;
CREATE TRIGGER tld_vehicle_documents_guard_owner
  BEFORE INSERT ON public.vehicle_documents
  FOR EACH ROW EXECUTE FUNCTION public.tld_vehicle_documents_guard_owner();
