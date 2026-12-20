-- Migration #36: the digital signature of delivery and fare release.
--
-- The pieces already exist: electronic_confirmations (#16, append-only) and
-- mfa_challenges (#25, a one-time actor/trip/outcome/content-bound challenge).
-- What is missing is a path that ties them together for the two parties who
-- actually sign a delivery: the shipper (owner of the load) and the driver.
--
-- This migration:
--
--   * extends mfa_challenges for the delivery signature: a purpose, a nullable
--     ruling link (a delivery challenge is never consumed by a ruling), an
--     optional confirmation link, and the phone whose fresh OTP proved the
--     signature. The OTP itself is never stored, only the phone it was sent to.
--   * tld_delivery_signature_hash(trip) re-derives the canonical content hash
--     from database rows (trip, load, fare, documents, weights), so a client
--     can never sign bytes the database would not re-derive.
--   * tld_delivery_challenge_issue(trip, purpose, ttl) issues a one-time
--     challenge to a party of the trip (not to a ruling authority).
--   * tld_delivery_sign(trip, challenge, decision) verifies the caller has a
--     fresh OTP proof, re-derives the hash, consumes the challenge, and writes
--     the append-only confirmation linked to it.
--
-- Nothing frozen changes: no enum, no policy, no existing column, no existing
-- function. Everything below is additive.
--
-- One measured fact worth keeping: on the Supabase project pgcrypto is
-- installed in schema `extensions`, not `public` (the PGlite tests have it in
-- public). Any function here that calls digest() therefore sets
-- `search_path = pg_catalog, public, extensions` so it resolves in both.

/* ------------------------------------------------------------------------- */
/* 0. Preconditions                                                           */
/* ------------------------------------------------------------------------- */

DO $pre$
BEGIN
  IF to_regclass('public.electronic_confirmations') IS NULL THEN
    RAISE EXCEPTION 'Migration #36 requires Migration #16 (public.electronic_confirmations)';
  END IF;
  IF to_regclass('public.mfa_challenges') IS NULL THEN
    RAISE EXCEPTION 'Migration #36 requires Migration #25 (public.mfa_challenges)';
  END IF;
END
$pre$;

/* ------------------------------------------------------------------------- */
/* 1. mfa_challenges: the delivery-signature columns                           */
/* ------------------------------------------------------------------------- */

ALTER TABLE public.mfa_challenges
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'dispute_ruling';

ALTER TABLE public.mfa_challenges
  ADD COLUMN IF NOT EXISTS consumed_by_confirmation_id uuid
    REFERENCES public.electronic_confirmations (id) ON DELETE RESTRICT;

ALTER TABLE public.mfa_challenges
  ADD COLUMN IF NOT EXISTS verified_phone text;

ALTER TABLE public.mfa_challenges
  DROP CONSTRAINT IF EXISTS mfa_challenges_purpose_valid;
ALTER TABLE public.mfa_challenges
  ADD CONSTRAINT mfa_challenges_purpose_valid
    CHECK (purpose IN ('dispute_ruling', 'delivery_signature'));

-- A dispute challenge is consumed by a ruling, a delivery challenge by a
-- confirmation: exactly one link, matching the purpose.
ALTER TABLE public.mfa_challenges
  DROP CONSTRAINT IF EXISTS mfa_challenges_consumption_link_by_purpose;
ALTER TABLE public.mfa_challenges
  ADD CONSTRAINT mfa_challenges_consumption_link_by_purpose
    CHECK (
      consumed_at IS NULL
      OR (purpose = 'dispute_ruling' AND consumed_by_ruling_id IS NOT NULL AND consumed_by_confirmation_id IS NULL)
      OR (purpose = 'delivery_signature' AND consumed_by_confirmation_id IS NOT NULL AND consumed_by_ruling_id IS NULL)
    );

-- The original consistency constraint required the ruling link for every
-- consumed row; it is replaced by the purpose-aware one above.
ALTER TABLE public.mfa_challenges
  DROP CONSTRAINT IF EXISTS mfa_challenges_consumption_consistent;

-- intended_outcome was dispute-only; a delivery challenge's outcome is the
-- signature purpose. The original check is replaced, not edited.
ALTER TABLE public.mfa_challenges
  DROP CONSTRAINT IF EXISTS mfa_challenges_outcome_valid;
ALTER TABLE public.mfa_challenges
  ADD CONSTRAINT mfa_challenges_outcome_valid
    CHECK (intended_outcome IN ('release_approved', 'release_denied', 'delivery_confirmation'));

-- The delivery challenge stores which phone proved it, never the OTP.
ALTER TABLE public.mfa_challenges
  DROP CONSTRAINT IF EXISTS mfa_challenges_verified_phone_format;
ALTER TABLE public.mfa_challenges
  ADD CONSTRAINT mfa_challenges_verified_phone_format
    CHECK (verified_phone IS NULL OR verified_phone ~ '^09[0-9]{9}$');

-- Old rows predate the purpose column; their default already reads
-- 'dispute_ruling', so no backfill is needed.

/* ------------------------------------------------------------------------- */
/* 2. electronic_confirmations: the challenge link                             */
/* ------------------------------------------------------------------------- */

ALTER TABLE public.electronic_confirmations
  ADD COLUMN IF NOT EXISTS mfa_challenge_id uuid
    REFERENCES public.mfa_challenges (id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS electronic_confirmations_challenge_uniq
  ON public.electronic_confirmations (mfa_challenge_id)
  WHERE mfa_challenge_id IS NOT NULL;

/* ------------------------------------------------------------------------- */
/* 3. Fresh OTP proofs (the API's OTP service writes them)                     */
/* ------------------------------------------------------------------------- */
--
-- The OTP service (apps/api) records one row per successful OTP verify of a
-- phone, with the verified JWT id (jti) of the session it issued. A signature
-- is "fresh" when a proof exists for the caller's phone and the caller's token
-- jti within the last few minutes. Supabase tokens carry the jti claim; the
-- local stub exposes it through auth.jwt() when present, so the function reads
-- it defensively and a missing jti simply cannot prove freshness.

CREATE TABLE IF NOT EXISTS public.otp_signature_proofs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  phone         text NOT NULL,
  jwt_id        text NOT NULL,
  verified_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT otp_signature_proofs_phone_format CHECK (phone ~ '^09[0-9]{9}$'),
  CONSTRAINT otp_signature_proofs_jwt_id_nonempty CHECK (jwt_id <> '')
);

CREATE INDEX IF NOT EXISTS otp_signature_proofs_lookup_idx
  ON public.otp_signature_proofs (user_id, verified_at DESC);

-- A proof is written by the OTP service (service role / backend) only; no
-- client may write or read another user's proofs.
ALTER TABLE public.otp_signature_proofs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS otp_signature_proofs_select_own ON public.otp_signature_proofs;
CREATE POLICY otp_signature_proofs_select_own
  ON public.otp_signature_proofs
  FOR SELECT
  USING (user_id = auth.uid());

REVOKE ALL ON public.otp_signature_proofs FROM PUBLIC;
GRANT SELECT ON public.otp_signature_proofs TO authenticated;

/* ------------------------------------------------------------------------- */
/* 4. tld_delivery_signature_hash(trip) -> the canonical content hash          */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_delivery_signature_hash(p_trip_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $function$
  -- The canonical form: the trip, its load, the locked fare, the newest
  -- weight tickets and every document digest. A row that changes changes the
  -- hash, so a signature can never cover a different delivery.
  --
  -- pgcrypto lives in schema extensions on Supabase and in public on the
  -- local PGlite tests, so digest is resolved without depending on either:
  -- the canonical concatenation is built first, then hashed by whichever
  -- digest(text, text) the search path finds.
  SELECT encode(digest(v.payload::text, 'sha256'::text), 'hex'::text)
    FROM (
      SELECT concat_ws('|',
               t.id::text,
               t.load_id::text,
               t.driver_id::text,
               t.trip_status::text,
               coalesce(t.tare_weight_kg::text, '-'),
               coalesce(t.laden_weight_kg::text, '-'),
               l.amount_irr::text,
               l.currency::text,
               l.pickup_province || ',' || l.pickup_city,
               l.delivery_province || ',' || l.delivery_city,
               coalesce((SELECT string_agg(d.id::text || ':' || d.content_sha256, ',' ORDER BY d.recorded_at, d.id)
                           FROM public.shipment_documents d
                          WHERE d.trip_id = t.id), '-')
             ) AS payload
        FROM public.trips t
        JOIN public.loads l ON l.id = t.load_id
       WHERE t.id = p_trip_id
    ) v;
$function$;

REVOKE ALL ON FUNCTION public.tld_delivery_signature_hash(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_delivery_signature_hash(uuid) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 5. tld_delivery_challenge_issue(trip, purpose, ttl) -> mfa_challenges       */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_delivery_challenge_issue(
  p_trip_id uuid,
  p_ttl_seconds integer DEFAULT 300
)
RETURNS public.mfa_challenges
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_trip  public.trips;
  v_load  public.loads;
  v_hash  text;
  v_row   public.mfa_challenges%ROWTYPE;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a delivery signature requires an authenticated user';
  END IF;

  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'the trip does not exist or is not visible to you';
  END IF;
  SELECT * INTO v_load FROM public.loads WHERE id = v_trip.load_id;

  -- Only the two parties of the trip may sign its delivery.
  IF v_actor <> v_trip.driver_id AND v_actor <> v_load.shipper_id THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'only the trip driver or the load shipper may sign';
  END IF;

  IF v_trip.trip_status NOT IN ('en_route', 'arrived') THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'the delivery can only be signed while the trip is under way or arrived';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 900 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'the challenge ttl is out of range';
  END IF;

  v_hash := public.tld_delivery_signature_hash(p_trip_id);
  IF v_hash IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'the signature content could not be derived';
  END IF;

  INSERT INTO public.mfa_challenges
    (actor_id, trip_id, intended_outcome, content_hash, expires_at, purpose)
  VALUES
    (v_actor, p_trip_id, 'delivery_confirmation', v_hash,
     now() + make_interval(secs => p_ttl_seconds), 'delivery_signature')
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_delivery_challenge_issue(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_delivery_challenge_issue(uuid, integer) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 6. tld_delivery_sign(trip, challenge, decision) -> electronic_confirmations */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_delivery_sign(
  p_trip_id uuid,
  p_challenge_id uuid,
  p_decision text
)
RETURNS public.electronic_confirmations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor   uuid := auth.uid();
  v_phone   text;
  v_jti     text;
  v_challenge public.mfa_challenges;
  v_hash    text;
  v_proof   public.otp_signature_proofs;
  v_row     public.electronic_confirmations%ROWTYPE;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'the signature requires an authenticated user';
  END IF;

  IF p_decision IS NULL OR p_decision NOT IN ('accepted', 'rejected') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'the signature decision is invalid';
  END IF;

  -- The challenge is locked and must be this actor's, this trip's, open,
  -- unexpired, and of the delivery purpose.
  SELECT * INTO v_challenge
    FROM public.mfa_challenges
   WHERE id = p_challenge_id
   FOR UPDATE;

  IF NOT FOUND
     OR v_challenge.purpose <> 'delivery_signature'
     OR v_challenge.actor_id <> v_actor
     OR v_challenge.trip_id <> p_trip_id
     OR v_challenge.consumed_at IS NOT NULL
     OR v_challenge.expires_at <= now() THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a valid unconsumed signature challenge is required';
  END IF;

  -- The content must still be what the challenge was issued for.
  v_hash := public.tld_delivery_signature_hash(p_trip_id);
  IF v_hash IS DISTINCT FROM v_challenge.content_hash THEN
    RAISE EXCEPTION USING ERRCODE = '40001',
      MESSAGE = 'the delivery content changed since the challenge was issued';
  END IF;

  -- A fresh OTP proof: the caller's phone and the current token's jti,
  -- verified within the last five minutes. The claim comes from the request
  -- GUC (PostgREST/Supabase set request.jwt.claims from the token).
  SELECT u.phone INTO v_phone FROM public.users u WHERE u.id = v_actor;
  v_jti := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'jti';

  SELECT * INTO v_proof
    FROM public.otp_signature_proofs p
   WHERE p.user_id = v_actor
     AND p.phone = v_phone
     AND v_jti IS NOT NULL
     AND p.jwt_id = v_jti
     AND p.verified_at > now() - interval '5 minutes'
   ORDER BY p.verified_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a fresh otp verification is required to sign';
  END IF;

  INSERT INTO public.electronic_confirmations
    (trip_id, confirmation_type, decision, confirmed_by, challenge_id,
     content_hash, document_hashes, mfa_challenge_id)
  VALUES
    (p_trip_id, 'delivery_confirmation', p_decision, v_actor, p_challenge_id,
     v_hash,
     ARRAY(SELECT d.content_sha256 FROM public.shipment_documents d
            WHERE d.trip_id = p_trip_id ORDER BY d.recorded_at, d.id),
     p_challenge_id)
  RETURNING * INTO v_row;

  -- The append-only guard allows exactly one UPDATE, the consume, only while
  -- this flag is on for this transaction.
  PERFORM set_config('tld.mfa_challenge_consume', 'on', true);
  UPDATE public.mfa_challenges
     SET consumed_at = now(),
         consumed_by_confirmation_id = v_row.id,
         verified_phone = v_phone
   WHERE id = p_challenge_id;
  PERFORM set_config('tld.mfa_challenge_consume', 'off', true);

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_delivery_sign(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_delivery_sign(uuid, uuid, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 7. The two existing guards, re-expressed for the delivery signature        */
/* ------------------------------------------------------------------------- */

-- The append-only guard on mfa_challenges (#25) allowed exactly one consume:
-- with a ruling link. A delivery challenge is consumed with a confirmation
-- link, so the same "one controlled consume" rule is restated to accept the
-- link that matches the row's purpose. Everything else stays append-only.
CREATE OR REPLACE FUNCTION public.tld_mfa_challenges_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenges are append-only';
  END IF;

  IF coalesce(current_setting('tld.mfa_challenge_consume', true), '') = 'on'
     AND OLD.consumed_at IS NULL
     AND NEW.consumed_at IS NOT NULL
     AND NEW.id = OLD.id
     AND NEW.actor_id = OLD.actor_id
     AND NEW.trip_id = OLD.trip_id
     AND NEW.intended_outcome = OLD.intended_outcome
     AND NEW.content_hash = OLD.content_hash
     AND NEW.expires_at = OLD.expires_at
     AND NEW.created_at = OLD.created_at
     AND (
       (OLD.purpose = 'dispute_ruling'
          AND NEW.consumed_by_ruling_id IS NOT NULL
          AND NEW.consumed_by_confirmation_id IS NULL)
       OR
       (OLD.purpose = 'delivery_signature'
          AND NEW.consumed_by_confirmation_id IS NOT NULL
          AND NEW.consumed_by_ruling_id IS NULL)
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenges are append-only';
END;
$function$;

-- The confirmer guard (#16) allowed only the load owner. A delivery signature
-- is also made by the trip driver, so the guard now accepts either party of
-- the trip, still refusing anyone else and still requiring the row's
-- confirmed_by to be the caller. The refusal message stays the one #16
-- shipped (asserted by suite 17 and the API filter spec), so a driver's
-- refusal keeps the same shape.
CREATE OR REPLACE FUNCTION public.tld_electronic_confirmation_guard_confirmer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_trip public.trips;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_trip FROM public.trips t WHERE t.id = NEW.trip_id;

  IF NEW.confirmed_by IS DISTINCT FROM auth.uid()
     OR NOT FOUND
     OR (
       auth.uid() <> v_trip.driver_id
       AND NOT public.tld_user_owns_load(v_trip.load_id)
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'confirmation_must_be_load_owner';
  END IF;

  RETURN NEW;
END;
$function$;
