-- Migration 25 — dispute rulings behind a bound one-time MFA challenge
--
-- Phase 4-C. The Phase 4-C audit proved three things on #1-#24:
--   1. arbitration_rulings.mfa_verified is a boolean any ruling role may set,
--      because nothing but role + ruled_by = auth.uid() guards the INSERT;
--   2. the API ruling path writes mfa_verified = false, so it can never settle
--      a disputed escrow (release_approved fails the frozen CHECK, and the
--      disputed exit ignores an unverified ruling);
--   3. staff read zero rows on shipment_documents, ledger_* and psp_events on
--      their own client, so a ruling screen cannot see the evidence it judges.
--
-- This migration closes (1) and (3) and makes (2) possible:
--   * public.mfa_challenges — a one-time, actor/trip/outcome/content-bound
--     challenge row. No OTP, secret or factor material is stored. The upstream
--     factor verification that gates issuance rides on the real Supabase Auth
--     AAL path, which is a recorded debt; the database enforces binding,
--     expiry and one-time consumption only.
--   * tld_mfa_challenge_issue(...) — issues a challenge to an active ruler.
--   * tld_dispute_rule(...) — the only path that writes a settling ruling:
--     locks the escrow FOR UPDATE, re-derives the canonical content hash,
--     consumes the matching challenge, inserts the ruling with
--     mfa_verified = true, then invokes the frozen settlement function so the
--     ledger posts against the escrow snapshot and never against the current
--     platform_config.
--   * tld_dispute_list/detail/ledger/rulings — definer read RPCs for staff
--     inspection, because participant RLS does not expose those tables.
--   * a BEFORE INSERT guard on arbitration_rulings that refuses a settling or
--     mfa_verified row unless tld_dispute_rule set its per-transaction flag.
--
-- The guard bypasses only when current_user is not the client role
-- `authenticated`. That is the backend / service-role context (PostgREST always
-- runs a signed-in caller as `authenticated`), and it keeps the frozen suites
-- that seed rulings as the table owner working unchanged.
--
-- Nothing frozen changes: no enum, no contracts, no existing function, policy,
-- CHECK or trigger. The append-only trigger and the
-- arbitration_rulings_release_requires_mfa CHECK stay exactly as they were.

/* ------------------------------------------------------------------------- */
/* 0. Preconditions                                                           */
/* ------------------------------------------------------------------------- */

DO $pre$
BEGIN
  IF to_regclass('public.arbitration_rulings') IS NULL THEN
    RAISE EXCEPTION 'Migration #25 requires Migration #17 (public.arbitration_rulings)';
  END IF;
  IF to_regclass('public.escrows') IS NULL THEN
    RAISE EXCEPTION 'Migration #25 requires Migration #11 (public.escrows)';
  END IF;
  IF to_regprocedure('public.tld_escrow_release(uuid)') IS NULL
     OR to_regprocedure('public.tld_escrow_refund(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration #25 requires Migration #22 (escrow settlement functions)';
  END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'Migration #25 requires the auth schema (auth.uid())';
  END IF;
END
$pre$;

/* ------------------------------------------------------------------------- */
/* 1A. public.mfa_challenges                                                  */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.mfa_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  trip_id uuid NOT NULL REFERENCES public.trips (id) ON DELETE RESTRICT,
  intended_outcome text NOT NULL,
  content_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_by_ruling_id uuid REFERENCES public.arbitration_rulings (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mfa_challenges_outcome_valid CHECK (intended_outcome IN ('release_approved', 'release_denied')),
  CONSTRAINT mfa_challenges_content_hash_format CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT mfa_challenges_expiry_after_creation CHECK (expires_at > created_at),
  CONSTRAINT mfa_challenges_consumption_consistent CHECK (
    (consumed_at IS NULL AND consumed_by_ruling_id IS NULL)
    OR (consumed_at IS NOT NULL AND consumed_by_ruling_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS mfa_challenges_one_open_idx
  ON public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash)
  WHERE consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS mfa_challenges_trip_created_idx
  ON public.mfa_challenges (trip_id, created_at DESC);

ALTER TABLE public.mfa_challenges ENABLE ROW LEVEL SECURITY;

/* ------------------------------------------------------------------------- */
/* 1A-bis. Shared role predicates                                             */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_dispute_can_rule(p_actor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.users u
     WHERE u.id = p_actor_id
       AND u.role IN ('super_admin', 'dispute_arbitrator')
       AND u.role_status = 'active'
  );
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_can_rule(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_can_rule(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.tld_dispute_can_read(p_actor_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.users u
     WHERE u.id = p_actor_id
       AND u.role IN ('super_admin', 'dispute_arbitrator', 'finance_admin')
       AND u.role_status = 'active'
  );
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_can_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_can_read(uuid) TO authenticated;

DROP POLICY IF EXISTS mfa_challenges_select_staff ON public.mfa_challenges;
CREATE POLICY mfa_challenges_select_staff
  ON public.mfa_challenges
  FOR SELECT
  TO authenticated
  USING (public.tld_dispute_can_read(auth.uid()));

GRANT SELECT ON public.mfa_challenges TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1A-ter. Append-only guard with one controlled consume                      */
/* ------------------------------------------------------------------------- */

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
     AND NEW.consumed_by_ruling_id IS NOT NULL
     AND NEW.id = OLD.id
     AND NEW.actor_id = OLD.actor_id
     AND NEW.trip_id = OLD.trip_id
     AND NEW.intended_outcome = OLD.intended_outcome
     AND NEW.content_hash = OLD.content_hash
     AND NEW.expires_at = OLD.expires_at
     AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mfa challenges are append-only';
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_mfa_challenges_guard_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_mfa_challenges_guard_append_only ON public.mfa_challenges;
CREATE TRIGGER tld_mfa_challenges_guard_append_only
  BEFORE UPDATE OR DELETE ON public.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION public.tld_mfa_challenges_guard_append_only();

/* ------------------------------------------------------------------------- */
/* 1D. Direct-write guard on arbitration_rulings                              */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_arbitration_ruling_guard_direct_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  -- Backend / service-role context: not a signed-in client. PostgREST runs a
  -- signed-in caller as `authenticated`, so `role` is the client boundary.
  IF coalesce(current_setting('role', true), '') <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF coalesce(current_setting('tld.dispute_rule_active', true), '') = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.ruling IN ('release_approved', 'release_denied') OR NEW.mfa_verified THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'ruling settlement must go through tld_dispute_rule';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_arbitration_ruling_guard_direct_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_arbitration_ruling_guard_direct_write ON public.arbitration_rulings;
CREATE TRIGGER tld_arbitration_ruling_guard_direct_write
  BEFORE INSERT ON public.arbitration_rulings
  FOR EACH ROW EXECUTE FUNCTION public.tld_arbitration_ruling_guard_direct_write();

/* ------------------------------------------------------------------------- */
/* 1B. tld_mfa_challenge_issue(...) -> public.mfa_challenges                  */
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

  INSERT INTO public.mfa_challenges (actor_id, trip_id, intended_outcome, content_hash, expires_at)
  VALUES (v_actor, p_trip_id, p_intended_outcome, p_content_hash, now() + make_interval(secs => p_ttl_seconds))
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_mfa_challenge_issue(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_mfa_challenge_issue(uuid, text, text, integer) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1C. tld_dispute_rule(...) -> arbitration_rulings                           */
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
  -- it returns early only when auth.uid() IS NULL. The authority decision has
  -- already been made and recorded above; the settings are transaction-local
  -- and restored immediately after, so the caller's identity is intact for
  -- every other statement.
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
/* 1E. Definer read RPCs for staff inspection                                 */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_dispute_list(
  p_status text,
  p_limit integer,
  p_cursor timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_limit integer := coalesce(p_limit, 25);
  v_filter text := coalesce(p_status, 'open');
  v_items jsonb;
  v_next timestamptz;
BEGIN
  IF v_actor IS NULL OR NOT public.tld_dispute_can_read(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'dispute read authority is required';
  END IF;

  IF v_filter NOT IN ('open', 'final', 'all') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'dispute status filter is invalid';
  END IF;

  IF v_limit < 1 OR v_limit > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'dispute list limit is out of range';
  END IF;

  WITH rows AS (
    SELECT e.trip_id,
           e.id AS escrow_id,
           e.escrow_status::text AS escrow_status,
           e.gross_amount_irr,
           e.platform_fee_bps,
           e.tax_bps,
           e.platform_fee_irr,
           e.tax_on_fee_irr,
           e.net_driver_amount_irr,
           e.disputed_at,
           t.trip_status::text AS trip_status,
           t.dispute_reason,
           coalesce(e.disputed_at, e.updated_at) AS sort_at
      FROM public.escrows e
      JOIN public.trips t ON t.id = e.trip_id
     WHERE (
             (v_filter IN ('open', 'all') AND e.escrow_status = 'disputed')
          OR (v_filter IN ('final', 'all') AND e.escrow_status IN ('released', 'refunded'))
           )
       AND (p_cursor IS NULL OR coalesce(e.disputed_at, e.updated_at) < p_cursor)
     ORDER BY coalesce(e.disputed_at, e.updated_at) DESC, e.id DESC
     LIMIT v_limit + 1
  )
  SELECT coalesce(jsonb_agg(to_jsonb(r) - 'sort_at' ORDER BY r.sort_at DESC, r.escrow_id DESC), '[]'::jsonb),
         max(r.sort_at)
    INTO v_items, v_next
    FROM rows r;

  RETURN jsonb_build_object(
    'items', v_items,
    'nextCursor', CASE WHEN jsonb_array_length(v_items) > v_limit THEN v_next ELSE NULL END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_list(text, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_list(text, integer, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.tld_dispute_detail(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_result jsonb;
BEGIN
  IF v_actor IS NULL OR NOT public.tld_dispute_can_read(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'dispute read authority is required';
  END IF;

  SELECT jsonb_build_object(
    'trip', jsonb_build_object(
      'id', t.id,
      'tripStatus', t.trip_status::text,
      'disputeReason', t.dispute_reason,
      'disputedAt', t.disputed_at,
      'tareWeightKg', t.tare_weight_kg,
      'ladenWeightKg', t.laden_weight_kg,
      'declaredWeightKg', l.weight_kg,
      'weightDiscrepancyStatus', t.weight_discrepancy_status
    ),
    'escrow', jsonb_build_object(
      'id', e.id,
      'escrowStatus', e.escrow_status::text,
      'grossAmountIrr', e.gross_amount_irr,
      'platformFeeBps', e.platform_fee_bps,
      'taxBps', e.tax_bps,
      'platformFeeIrr', e.platform_fee_irr,
      'taxOnFeeIrr', e.tax_on_fee_irr,
      'netDriverAmountIrr', e.net_driver_amount_irr,
      'disputedAt', e.disputed_at,
      'disputeReason', e.dispute_reason
    ),
    'consignmentNoteNumber', (
      SELECT d.consignment_note_number
        FROM public.shipment_documents d
       WHERE d.trip_id = t.id AND d.consignment_note_number IS NOT NULL
       ORDER BY d.recorded_at DESC, d.id DESC
       LIMIT 1
    ),
    'documents', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', d.id,
               'documentType', d.document_type::text,
               'storageKey', d.storage_key,
               'contentSha256', d.content_sha256,
               'consignmentNoteNumber', d.consignment_note_number,
               'weightKg', d.weight_kg,
               'mimeType', d.mime_type,
               'recordedBy', d.recorded_by,
               'recordedAt', d.recorded_at
             ) ORDER BY d.recorded_at DESC, d.id DESC)
        FROM public.shipment_documents d
       WHERE d.trip_id = t.id
    ), '[]'::jsonb),
    'electronicConfirmations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id,
               'confirmationType', c.confirmation_type,
               'decision', c.decision,
               'contentHash', c.content_hash,
               'confirmedBy', c.confirmed_by,
               'confirmedAt', c.confirmed_at
             ) ORDER BY c.confirmed_at DESC, c.id DESC)
        FROM public.electronic_confirmations c
       WHERE c.trip_id = t.id
    ), '[]'::jsonb),
    'rulingCount', (
      SELECT count(*)::int FROM public.arbitration_rulings r WHERE r.trip_id = t.id
    )
  )
    INTO v_result
    FROM public.trips t
    JOIN public.loads l ON l.id = t.load_id
    LEFT JOIN LATERAL (
      SELECT x.* FROM public.escrows x WHERE x.trip_id = t.id ORDER BY x.created_at DESC LIMIT 1
    ) e ON true
   WHERE t.id = p_trip_id;

  IF v_result IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'escrow row is missing';
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_detail(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_detail(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.tld_dispute_ledger(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_escrow_id uuid;
  v_transactions jsonb;
  v_entries jsonb;
  v_debit bigint;
  v_credit bigint;
BEGIN
  IF v_actor IS NULL OR NOT public.tld_dispute_can_read(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'dispute read authority is required';
  END IF;

  SELECT x.id INTO v_escrow_id
    FROM public.escrows x
   WHERE x.trip_id = p_trip_id
   ORDER BY x.created_at DESC
   LIMIT 1;

  IF v_escrow_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'escrow row is missing';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id,
           'purpose', t.purpose,
           'idempotencyKey', t.idempotency_key,
           'reversesTransactionId', t.reverses_transaction_id,
           'createdAt', t.created_at
         ) ORDER BY t.created_at, t.id), '[]'::jsonb)
    INTO v_transactions
    FROM public.ledger_transactions t
   WHERE t.escrow_id = v_escrow_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'transactionId', e.transaction_id,
           'accountCode', e.account_code,
           'entryType', e.entry_type,
           'amountIrr', e.amount_irr
         ) ORDER BY e.transaction_id, e.account_code), '[]'::jsonb),
         coalesce(sum(e.amount_irr) FILTER (WHERE e.entry_type = 'debit'), 0),
         coalesce(sum(e.amount_irr) FILTER (WHERE e.entry_type = 'credit'), 0)
    INTO v_entries, v_debit, v_credit
    FROM public.ledger_entries e
    JOIN public.ledger_transactions t ON t.id = e.transaction_id
   WHERE t.escrow_id = v_escrow_id;

  RETURN jsonb_build_object(
    'escrowId', v_escrow_id,
    'transactions', v_transactions,
    'entries', v_entries,
    'totalDebitIrr', v_debit,
    'totalCreditIrr', v_credit,
    'balanced', v_debit = v_credit
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_ledger(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_ledger(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.tld_dispute_rulings(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
BEGIN
  IF v_actor IS NULL OR NOT public.tld_dispute_can_read(v_actor) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'dispute read authority is required';
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'id', r.id,
             'tripId', r.trip_id,
             'ruling', r.ruling,
             'ruledBy', r.ruled_by,
             'mfaVerified', r.mfa_verified,
             'reason', r.reason,
             'ruledAt', r.ruled_at
           ) ORDER BY r.ruled_at, r.id)
      FROM public.arbitration_rulings r
     WHERE r.trip_id = p_trip_id
  ), '[]'::jsonb);
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_dispute_rulings(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_dispute_rulings(uuid) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1F. Comments, nothing else                                                 */
/* ------------------------------------------------------------------------- */

COMMENT ON TABLE public.mfa_challenges IS
  'One-time MFA challenge bound to actor, trip, intended outcome and canonical ruling content hash. No OTP or factor secret is stored; the upstream factor check is Supabase Auth AAL and is a recorded debt.';

COMMENT ON FUNCTION public.tld_dispute_rule(uuid, text, text, uuid, text, text) IS
  'The only path that writes a settling ruling: binds and consumes an MFA challenge, then invokes the frozen escrow settlement so the ledger posts against the escrow snapshot.';
