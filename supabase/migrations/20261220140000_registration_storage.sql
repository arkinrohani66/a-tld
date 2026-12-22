-- Migration #38: the storage bucket for registration documents.
--
-- The document rows (#37) carried only an opaque storage key and the
-- client-computed SHA-256. This migration creates the private bucket those
-- bytes live in, and the access rules for it:
--
--   * registration-documents is private (no public URL serves a KYC paper).
--   * A signed-in user may read and write objects under their own prefix
--     `<user uuid>/...` (the API mints a short-lived upload URL for exactly
--     such a path after checking ownership).
--   * Staff with an active review role may read every object.
--
-- The storage schema belongs to Supabase, so every statement is guarded: the
-- local PGlite test database has no storage schema and the migration is a
-- no-op there.

DO $storage$
BEGIN
  IF to_regclass('storage.objects') IS NULL OR to_regclass('storage.buckets') IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO storage.buckets (id, name, public)
  VALUES ('registration-documents', 'registration-documents', false)
  ON CONFLICT (id) DO NOTHING;
END
$storage$;

DO $policies$
BEGIN
  IF to_regclass('storage.objects') IS NULL THEN
    RETURN;
  END IF;

  -- The owner  : the first path segment is the caller's user id.
  DROP POLICY IF EXISTS registration_documents_select_own ON storage.objects;
  CREATE POLICY registration_documents_select_own ON storage.objects
    FOR SELECT
    USING (
      bucket_id = 'registration-documents'
      AND (storage.foldername(name))[1] = auth.uid()::text
    );

  DROP POLICY IF EXISTS registration_documents_insert_own ON storage.objects;
  CREATE POLICY registration_documents_insert_own ON storage.objects
    FOR INSERT
    WITH CHECK (
      bucket_id = 'registration-documents'
      AND (storage.foldername(name))[1] = auth.uid()::text
    );

  -- Staff review reads every registration document.
  DROP POLICY IF EXISTS registration_documents_select_staff ON storage.objects;
  CREATE POLICY registration_documents_select_staff ON storage.objects
    FOR SELECT
    USING (
      bucket_id = 'registration-documents'
      AND public.tld_current_user_role() IN ('super_admin', 'ops_admin')
      AND public.tld_current_user_role_status() = 'active'
    );

  -- No UPDATE and no DELETE for clients: a paper is replaced by a new object,
  -- the same append-only rule the metadata tables follow.
END
$policies$;
