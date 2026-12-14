-- Migration 27 — a settled dispute needs a verified second factor, not a nonce
--
-- Why this exists. Migration #25 put the ruling behind a bound one-time
-- challenge, but the challenge proved only that the same actor had *asked* for
-- one. `tld_mfa_challenge_issue` checked the role and nothing else, and
-- `tld_dispute_rule` set `mfa_verified = true` because a live nonce existed.
-- A role, a nonce the role can mint for itself, and a boolean are not a second
-- factor: #25 said so in its own header and booked it as debt.
--
-- What counts as assurance here. The only trust source a database session can
-- consult is the verified token the gateway already parsed: PostgREST sets
-- `request.jwt.claims` from the signed access token, next to the claim
-- `auth.uid()` itself reads. GoTrue adds `aal` ("authenticator assurance
-- level") to that token and only returns `aal2` after a factor challenge was
-- verified in that session. So the one decision this migration makes is:
--
--   assurance = the request carries claims whose `sub` is the acting user and
--               whose `aal` is exactly 'aal2'.
--
-- Everything else — no claims, unparsable claims, claims for another subject,
-- `aal1`, a missing `aal`, a forged string — is *no assurance*, and both the
-- issuance and the settling ruling refuse. Enrollment is not consulted: a
-- verified factor on the account says nothing about the session that is
-- ruling now. There is no bypass flag, no service-role branch and no default
-- that grants assurance; the absence of the setting is a denial.
--
-- The trust boundary is stated once, plainly: this is exactly as strong as
-- `auth.uid()`. A client that reaches PostgreSQL directly with the database
-- credentials (owner or service_role) can set any setting, including this one;
-- it can also set `auth.uid()` and insert rows as the owner. That path is the
-- backend, not a client session, and it is already outside every RLS policy in
-- this schema. These functions remain usable by `authenticated` only, they are
-- SECURITY DEFINER, and the assurance is read before the transaction-local
-- "backend context" of #25 blanks the claim for the settlement call.
--
-- Forward-only: #25 is not edited or replaced, and the committed suite #25 is
-- unchanged (it applies #1-#25 and never sees this file). This file adds a
-- column, a constraint, a helper, two replacement function bodies, and removes
-- the client's write path to the rulings it guards.

/* ------------------------------------------------------------------------- */
/* 27A. Preconditions                                                         */
/* ------------------------------------------------------------------------- */

DO $do$
BEGIN
  IF to_regclass('public.mfa_challenges') IS NULL THEN
    RAISE EXCEPTION 'Migration #27 requires Migration #25 (public.mfa_challenges)';
  END IF;
  IF to_regclass('public.arbitration_rulings') IS NULL THEN
    RAISE EXCEPTION 'Migration #27 requires Migration #17 (public.arbitration_rulings)';
  END IF;
  IF to_regprocedure('public.tld_mfa_challenge_issue(uuid,text,text,integer)') IS NULL THEN
    RAISE EXCEPTION 'Migration #27 requires Migration #25 (public.tld_mfa_challenge_issue)';
  END IF;
  IF to_regprocedure('public.tld_dispute_rule(uuid,text,text,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'Migration #27 requires Migration #25 (public.tld_dispute_rule)';
  END IF;
END;
$do$;

/* ------------------------------------------------------------------------- */
/* 27B. The one assurance reader                                              */
/* ------------------------------------------------------------------------- */

-- Returns 'aal2' only when the request's claims prove it for the acting user.
-- Returns NULL for every other case: unauthenticated, no claims, claims that
-- are not a JSON object, claims belonging to another subject, aal1, a missing
-- aal, or any other value. Callers treat NULL as a refusal, never as "unknown,
-- carry on".
--
-- SECURITY DEFINER for one reason only: `auth.uid()` lives in the `auth`
-- schema, which a client role cannot read. The body touches no table, writes
-- nothing, and discloses only the caller's own assurance level (the same value
-- the caller already holds in its token), so the definer has nothing to grant.
CREATE OR REPLACE FUNCTION public.tld_request_assurance()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_claims text;
  v_json jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NULL;
  END IF;

  v_claims := nullif(btrim(coalesce(current_setting('request.jwt.claims', true), '')), '');
  IF v_claims IS NULL THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_json := v_claims::jsonb;
  EXCEPTION
    WHEN others THEN
      RETURN NULL;
  END;

  IF v_json IS NULL OR jsonb_typeof(v_json) <> 'object' THEN
    RETURN NULL;
  END IF;

  IF (v_json ->> 'sub') IS DISTINCT FROM v_actor::text THEN
    RETURN NULL;
  END IF;

  IF (v_json ->> 'aal') IS DISTINCT FROM 'aal2' THEN
    RETURN NULL;
  END IF;

  RETURN 'aal2';
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_request_assurance() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_request_assurance() TO authenticated;

/* ------------------------------------------------------------------------- */
/* 27C. The assurance a challenge was issued under                             */
/* ------------------------------------------------------------------------- */

-- Nullable on purpose. Every challenge that already exists was issued without
-- any assurance at all, so it stays NULL and can never be settlement proof
-- again; nothing is backfilled and no row is rewritten. The CHECK admits only
-- the one value the issuance path writes, so a later hand-written UPDATE
-- cannot promote an old nonce by setting 'aal1' or an invented level.
ALTER TABLE public.mfa_challenges
  ADD COLUMN IF NOT EXISTS assured_aal text;

DO $do$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
     WHERE c.conrelid = 'public.mfa_challenges'::regclass
       AND c.conname = 'mfa_challenges_assured_aal_valid'
  ) THEN
    ALTER TABLE public.mfa_challenges
      ADD CONSTRAINT mfa_challenges_assured_aal_valid
      CHECK (assured_aal IS NULL OR assured_aal = 'aal2');
  END IF;
END;
$do$;

COMMENT ON COLUMN public.mfa_challenges.assured_aal IS
  'The assurance level proven when the challenge was issued (#27). NULL means the challenge predates the gate and is not settlement proof.';

/* ------------------------------------------------------------------------- */
/* 27D. Issuance requires assurance                                           */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_mfa_challenge_issue(
  p_trip_id uuid,
  p_intended_outcome text,
  p_content_hash text,
  p_ttl_seconds integer
)
RETURNS public.mfa_challenges
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_assurance text;
  v_status public.escrow_status;
  v_row public.mfa_challenges%ROWTYPE;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mfa challenge requires an authenticated user';
  END IF;

  IF NOT public.tld_dispute_can_rule(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'ruling authority is required to request an mfa challenge';
  END IF;

  -- Before anything is written: no assurance, no challenge.
  v_assurance := public.tld_request_assurance();
  IF v_assurance IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'mfa challenge requires a verified second factor';
  END IF;

  IF p_intended_outcome IS NULL OR p_intended_outcome NOT IN ('release_approved', 'release_denied') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenge outcome is invalid';
  END IF;

  IF p_content_hash IS NULL OR p_content_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenge content hash is invalid';
  END IF;

  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 30 OR p_ttl_seconds > 900 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenge ttl is out of range';
  END IF;

  SELECT e.escrow_status INTO v_status
    FROM public.escrows e
   WHERE e.trip_id = p_trip_id
   ORDER BY e.created_at DESC
   LIMIT 1;

  IF v_status IS NULL OR v_status <> 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'trip is not in a disputed escrow state';
  END IF;

  INSERT INTO public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at, assured_aal)
  VALUES (v_actor, p_trip_id, p_intended_outcome, p_content_hash, now() + make_interval(secs => p_ttl_seconds), v_assurance)
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_mfa_challenge_issue(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_mfa_challenge_issue(uuid, text, text, integer) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 27E. A settling ruling requires assurance now and proof it was assured then */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_dispute_rule(
  p_trip_id uuid,
  p_outcome text,
  p_reason text,
  p_challenge_id uuid,
  p_expected_escrow_status text,
  p_content_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_assurance text;
  v_escrow public.escrows%ROWTYPE;
  v_challenge public.mfa_challenges%ROWTYPE;
  v_settling boolean;
  v_hash text;
  v_reason text;
  v_uid text;
  v_sub text;
  v_claims text;
  v_ruling public.arbitration_rulings%ROWTYPE;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'ruling requires an authenticated user';
  END IF;

  IF NOT public.tld_dispute_can_rule(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'ruling authority is required';
  END IF;

  -- Read once, at the top, before this function's own settlement block blanks
  -- the claims for the escrow guard. The value is a local, so the blanking
  -- below cannot lower the decision that was already taken.
  v_assurance := public.tld_request_assurance();

  IF p_outcome IS NULL OR p_outcome NOT IN ('release_approved', 'release_denied', 'kept_in_dispute') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ruling outcome is invalid';
  END IF;

  IF p_outcome = 'kept_in_dispute' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'split settlement is not supported yet';
  END IF;

  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  IF v_reason IS NULL OR char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ruling reason is required';
  END IF;

  IF p_expected_escrow_status IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ruling expected escrow status is required';
  END IF;

  SELECT * INTO v_escrow
    FROM public.escrows e
   WHERE e.trip_id = p_trip_id
   ORDER BY e.created_at DESC
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'escrow row is missing';
  END IF;

  IF v_escrow.escrow_status::text <> p_expected_escrow_status THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'dispute was modified by another decision';
  END IF;

  IF v_escrow.escrow_status <> 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'trip is not in a disputed escrow state';
  END IF;

  v_hash := encode(
    digest(
      v_actor::text || '|' || p_trip_id::text || '|' || p_outcome || '|' || v_escrow.id::text || '|'
      || v_escrow.gross_amount_irr::text || '|' || v_reason,
      'sha256'
    ),
    'hex'
  );

  IF p_content_hash IS NULL OR p_content_hash <> v_hash THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ruling content hash mismatch';
  END IF;

  v_settling := p_outcome IN ('release_approved', 'release_denied');

  IF v_settling THEN
    IF p_challenge_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'a valid unconsumed mfa challenge is required';
    END IF;

    SELECT * INTO v_challenge
      FROM public.mfa_challenges c
     WHERE c.id = p_challenge_id
     LIMIT 1
     FOR UPDATE;

    IF NOT FOUND
       OR v_challenge.actor_id <> v_actor
       OR v_challenge.trip_id <> p_trip_id
       OR v_challenge.intended_outcome <> p_outcome
       OR v_challenge.content_hash <> v_hash
       OR v_challenge.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'a valid unconsumed mfa challenge is required';
    END IF;

    IF v_challenge.expires_at <= now() THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenge has expired';
    END IF;

    -- The nonce must have been issued under a verified second factor, and the
    -- session ruling now must still carry one. A nonce from before #27 has no
    -- recorded assurance and is refused rather than trusted.
    IF v_challenge.assured_aal IS DISTINCT FROM 'aal2' THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'mfa challenge was issued without a verified second factor';
    END IF;

    IF v_assurance IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'dispute ruling requires a verified second factor';
    END IF;
  END IF;

  PERFORM set_config('tld.dispute_rule_active', 'on', true);

  INSERT INTO public.arbitration_rulings (trip_id, ruling, ruled_by, mfa_verified, reason, ruled_at)
  VALUES (p_trip_id, p_outcome, v_actor, v_settling, v_reason, now())
  RETURNING * INTO v_ruling;

  IF v_settling THEN
    PERFORM set_config('tld.mfa_challenge_consume', 'on', true);
    UPDATE public.mfa_challenges
       SET consumed_at = now(), consumed_by_ruling_id = v_ruling.id
     WHERE id = v_challenge.id;
    PERFORM set_config('tld.mfa_challenge_consume', 'off', true);
  END IF;

  PERFORM set_config('tld.dispute_rule_active', 'off', true);

  -- Settlement runs in the backend context that #11's escrow guard requires:
  -- it returns early only when auth.uid() IS NULL. The authority and assurance
  -- decisions have already been made and recorded above; the settings are
  -- transaction-local and restored immediately after.
  v_uid := current_setting('app.current_user_id', true);
  v_sub := current_setting('request.jwt.claim.sub', true);
  v_claims := current_setting('request.jwt.claims', true);
  PERFORM set_config('app.current_user_id', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);

  IF p_outcome = 'release_approved' THEN
    PERFORM public.tld_escrow_release(v_escrow.id);
  ELSIF p_outcome = 'release_denied' THEN
    PERFORM public.tld_escrow_refund(v_escrow.id);
  END IF;

  IF v_uid IS NOT NULL THEN
    PERFORM set_config('app.current_user_id', v_uid, true);
  END IF;
  IF v_sub IS NOT NULL THEN
    PERFORM set_config('request.jwt.claim.sub', v_sub, true);
  END IF;
  IF v_claims IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', v_claims, true);
  END IF;

  RETURN jsonb_build_object(
    'ruling', to_jsonb(v_ruling),
    'escrowStatus', (
      SELECT e.escrow_status::text FROM public.escrows e WHERE e.id = v_escrow.id
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_rule(uuid, text, text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_rule(uuid, text, text, uuid, text, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 27F. The challenge table stays unreachable for writes from a client        */
/* ------------------------------------------------------------------------- */

-- #25 created the table without an INSERT grant; this states the intent as a
-- privilege, so a later GRANT cannot slip in unnoticed. The table owner and
-- SECURITY DEFINER functions are unaffected.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.mfa_challenges FROM authenticated;

-- `anon` holds no grant on this table in any migration and has no reason to;
-- stated only where the role exists, so the file is portable to a database
-- that never created it.
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.mfa_challenges FROM anon;
  END IF;
END;
$do$;

/* ------------------------------------------------------------------------- */
/* 27G. Rulings are written by the ruling RPC, not by a client                */
/* ------------------------------------------------------------------------- */

-- #17 gave `authenticated` INSERT on `arbitration_rulings` with an RLS policy
-- binding `ruled_by = auth.uid()`, and #25 closed the settling rows with a
-- guard trigger. What remained was a client-authored row that no authority
-- decision stood behind: a non-settling `kept_in_dispute` note could be written
-- straight into the table by the arbitrator's own SQL, with no ruling RPC, no
-- challenge and no audit. #27 removes the grant, so the only writer of a ruling
-- is `tld_dispute_rule` (SECURITY DEFINER, owner rights), which is also the only
-- writer of `mfa_verified`.
--
-- The policy `arbitration_rulings_insert_arbitrators` stays in place and becomes
-- inert for `authenticated`: it still applies to any future role granted INSERT.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.arbitration_rulings FROM authenticated;

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.arbitration_rulings FROM anon;
  END IF;
END;
$do$;


-- The append-only guard of #25 remains the second line: even the owner cannot
-- rewrite a challenge row.

/* ------------------------------------------------------------------------- */
/* 27H. The PSP dispatcher reads proof, not the ruling's boolean              */
/* ------------------------------------------------------------------------- */

-- #22 selects the settlement ruling with `AND r.mfa_verified` alone, in the
-- webhook dispatcher and in the escrow invariant trigger. #27E made every new
-- ruling name the challenge it consumed, but the selection was never taught to
-- look: a ruling written before this migration carries `mfa_verified = true`
-- and no challenge at all, and it still settles a disputed escrow as soon as a
-- signed `trip_disputed` (or any other accepted) event arrives.
--
-- This section replaces the dispatcher so the selection demands the linkage
-- 27E writes: a consumed challenge whose token proved aal2 when it was issued.
-- A ruling without that evidence is treated exactly like "no ruling yet": no
-- stage runs, no money moves, the event is recorded and the escrow stays
-- disputed. Fail closed, not fail open.
--
-- The escrow invariant trigger keeps its `mfa_verified` arm on purpose: it is
-- backend-only (no client holds UPDATE on `escrows` and
-- `tld_escrow_guard_write` refuses every JWT context), and #22's suite pins the
-- documented behaviour of `tld_escrow_release`. Only the webhook selection —
-- the path a signed third party reaches — is narrowed here.

CREATE INDEX IF NOT EXISTS mfa_challenges_consumed_by_ruling_idx
  ON public.mfa_challenges (consumed_by_ruling_id)
  WHERE consumed_by_ruling_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.tld_psp_event_record(
  p_raw_body  text,
  p_signature text,
  p_timestamp bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_secret       text;
  v_signed       text;
  v_digest       text;
  v_payload      jsonb;
  v_event_id     text;
  v_event_type   text;
  v_escrow_id    uuid;
  v_trip_id      uuid;
  v_amount_irr   bigint;
  v_event_row_id uuid;
  v_status       public.escrow_status;
  v_trip_status  public.trip_status;
  v_ruling       text;
  v_steps        jsonb := '[]'::jsonb;
  v_iteration    integer := 0;
  v_done         boolean := false;
BEGIN
  -- The signature covers the timestamp as well, so a replayed body cannot be
  -- re-signed by moving the clock (AMENDMENT A1).
  SELECT s.secret INTO v_secret FROM tld_internal.psp_webhook_secrets s LIMIT 1;

  IF v_secret IS NULL OR char_length(trim(v_secret)) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'psp webhook secret is not configured';
  END IF;

  IF p_timestamp IS NULL
     OR abs(extract(epoch FROM now())::bigint - p_timestamp) > 300 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'psp webhook signature timestamp outside the allowed window';
  END IF;

  v_signed := p_timestamp::text || '.' || p_raw_body;
  v_digest := encode(
    hmac(convert_to(v_signed, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'),
    'hex'
  );

  IF v_digest <> lower(coalesce(p_signature, '')) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'psp webhook signature verification failed';
  END IF;

  -- Every value that drives money is read from the signed body, never from a
  -- separate parameter (AMENDMENT A2).
  BEGIN
    v_payload := p_raw_body::jsonb;

    IF v_payload IS NULL OR jsonb_typeof(v_payload) <> 'object' THEN
      RAISE EXCEPTION 'payload is not an object';
    END IF;

    v_event_id   := nullif(v_payload->>'event_id', '');
    v_event_type := nullif(v_payload->>'event_type', '');

    IF v_event_id IS NULL OR char_length(v_event_id) > 128 THEN
      RAISE EXCEPTION 'event_id is missing or too long';
    END IF;

    IF v_event_type IS NULL
       OR v_event_type NOT IN ('payment_received', 'trip_started', 'trip_delivered', 'trip_disputed', 'arbitration_ruling') THEN
      RAISE EXCEPTION 'event_type is not one of the five types';
    END IF;

    IF v_event_type = 'payment_received' THEN
      IF nullif(v_payload->>'escrow_id', '') IS NULL
         OR nullif(v_payload->>'amount_irr', '') IS NULL THEN
        RAISE EXCEPTION 'payment_received requires escrow_id and amount_irr';
      END IF;

      v_escrow_id  := (v_payload->>'escrow_id')::uuid;
      v_amount_irr := (v_payload->>'amount_irr')::bigint;

      IF v_amount_irr IS NULL OR v_amount_irr <= 0 THEN
        RAISE EXCEPTION 'amount_irr must be positive';
      END IF;
    ELSE
      IF nullif(v_payload->>'trip_id', '') IS NULL THEN
        RAISE EXCEPTION 'this event type requires trip_id';
      END IF;

      v_trip_id := (v_payload->>'trip_id')::uuid;
    END IF;
  EXCEPTION
    WHEN others THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'psp event payload is invalid';
  END;

  -- Resolve the targets before anything is written, so an unknown escrow or
  -- trip rolls the whole event back (J6).
  IF v_escrow_id IS NOT NULL THEN
    SELECT e.trip_id INTO v_trip_id FROM public.escrows e WHERE e.id = v_escrow_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0002',
        MESSAGE = 'psp event target was not found';
    END IF;
  END IF;

  IF v_trip_id IS NOT NULL THEN
    PERFORM 1 FROM public.trips t WHERE t.id = v_trip_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0002',
        MESSAGE = 'psp event target was not found';
    END IF;

    IF v_escrow_id IS NULL THEN
      SELECT e.id INTO v_escrow_id FROM public.escrows e WHERE e.trip_id = v_trip_id;

      IF NOT FOUND THEN
        v_escrow_id := NULL;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.psp_events (event_id, event_type, payload, signature_ok, escrow_id, trip_id)
  VALUES (v_event_id, v_event_type, v_payload, true, v_escrow_id, v_trip_id)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING id INTO v_event_row_id;

  IF v_event_row_id IS NULL THEN
    RETURN jsonb_build_object('duplicate', true);
  END IF;

  -- The progressive chain (J5). A stage runs only when its own precondition
  -- holds; when the stage runs and an invariant refuses it, the raise is
  -- propagated instead of being swallowed.
  WHILE NOT v_done AND v_iteration < 6 LOOP
    v_iteration := v_iteration + 1;
    v_done := true;

    IF v_escrow_id IS NULL THEN
      EXIT;
    END IF;

    SELECT e.escrow_status, t.trip_status
      INTO v_status, v_trip_status
      FROM public.escrows e
      JOIN public.trips t ON t.id = e.trip_id
     WHERE e.id = v_escrow_id;

    IF NOT FOUND THEN
      EXIT;
    END IF;

    IF v_status = 'pending' AND v_event_type = 'payment_received' THEN
      PERFORM public.tld_escrow_fund(v_escrow_id, v_amount_irr);
      v_steps := v_steps || to_jsonb('fund'::text);
      v_done := false;
    ELSIF v_status = 'funded' AND v_trip_status IN ('en_route', 'arrived', 'completed') THEN
      PERFORM public.tld_escrow_lock(v_escrow_id);
      v_steps := v_steps || to_jsonb('lock'::text);
      v_done := false;
    ELSIF v_status = 'locked_for_trip' AND v_trip_status = 'disputed' THEN
      PERFORM public.tld_escrow_dispute(v_escrow_id);
      v_steps := v_steps || to_jsonb('dispute'::text);
      v_done := false;
    ELSIF v_status = 'locked_for_trip' AND v_trip_status = 'completed' THEN
      PERFORM public.tld_escrow_release(v_escrow_id);
      v_steps := v_steps || to_jsonb('release'::text);
      v_done := false;
    ELSIF v_status = 'disputed' THEN
      -- 27H: mfa_verified is not evidence by itself. The ruling must name a
      -- consumed challenge whose token proved aal2 when it was issued, so a
      -- ruling written before the gate can never satisfy this selection.
      SELECT r.ruling INTO v_ruling
        FROM public.arbitration_rulings r
       WHERE r.trip_id = v_trip_id
         AND r.mfa_verified
         AND (
               -- A note that settles nothing needs no challenge; it only reaches
               -- the explicit "split settlement is not supported yet" refusal.
               r.ruling = 'kept_in_dispute'
               OR EXISTS (
                    SELECT 1
                      FROM public.mfa_challenges c
                     WHERE c.consumed_by_ruling_id = r.id
                       AND c.assured_aal = 'aal2'
                  )
             )
       ORDER BY r.ruled_at DESC, r.id DESC
       LIMIT 1;

      IF v_ruling = 'release_approved' THEN
        PERFORM public.tld_escrow_release(v_escrow_id);
        v_steps := v_steps || to_jsonb('release'::text);
        v_done := false;
      ELSIF v_ruling = 'release_denied' THEN
        PERFORM public.tld_escrow_refund(v_escrow_id);
        v_steps := v_steps || to_jsonb('refund'::text);
        v_done := false;
      ELSIF v_ruling = 'kept_in_dispute' THEN
        RAISE EXCEPTION USING ERRCODE = '23514',
          MESSAGE = 'split settlement is not supported yet';
      END IF;
    END IF;
  END LOOP;

  UPDATE public.psp_events
     SET processed_at = now()
   WHERE id = v_event_row_id;

  SELECT e.escrow_status INTO v_status FROM public.escrows e WHERE e.id = v_escrow_id;

  RETURN jsonb_build_object(
    'duplicate', false,
    'escrow_id', v_escrow_id,
    'escrow_status', v_status,
    'steps', v_steps
  );
END;
$function$;

COMMENT ON FUNCTION public.tld_psp_event_record(text, text, bigint) IS
  'The single money entry point: verifies the HMAC over timestamp.body, records the event, then runs the escrow chain to a fixed point. A disputed escrow settles only on a ruling that names a consumed aal2 challenge (#27H). The whole call is one transaction, so a rejection stores nothing.';

-- Re-issued for the same reason #22 issued it: the dispatcher is the public
-- door, and its authentication is the HMAC, not a role.
GRANT EXECUTE ON FUNCTION public.tld_psp_event_record(text, text, bigint) TO PUBLIC;
