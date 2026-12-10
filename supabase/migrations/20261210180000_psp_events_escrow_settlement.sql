-- Migration #22: PSP event intake, escrow settlement edges and ledger postings.
-- Requires Migrations #1-#21.
--
-- Scope, and nothing beyond it:
--   1A. tld_internal.psp_webhook_secrets — the webhook secret, empty by design.
--   1B. psp_events — the append-only intake log for signed PSP events.
--   1C. tld_psp_event_record() — the single money entry point (the only new
--       SECURITY DEFINER function and the only one with PUBLIC EXECUTE).
--   1D. five escrow edge functions, SECURITY INVOKER, revoked from every client.
--   1E. tld_escrow_assert_invariants() re-issued with exactly two changes.
--   1F. tld_accept_offer() re-issued so the rate snapshot reads platform_config.
--
-- Deliberate REVOKE exception (rule J4): the five edge functions are INVOKER and
-- revoked from PUBLIC, anon and authenticated, because the only caller is the
-- dispatcher, which runs as its definer. The dispatcher itself keeps PUBLIC
-- EXECUTE: the webhook has no user session and must reach the database with the
-- anon key.

DO $guard$
BEGIN
  IF to_regclass('public.platform_config') IS NULL THEN
    RAISE EXCEPTION 'Migration #22 requires Migration #21 (public.platform_config)';
  END IF;
  IF to_regclass('public.arbitration_rulings') IS NULL THEN
    RAISE EXCEPTION 'Migration #22 requires Migration #17 (public.arbitration_rulings)';
  END IF;
  IF to_regclass('tld_internal.accept_offer_leases') IS NULL THEN
    RAISE EXCEPTION 'Migration #22 requires Migration #18 (tld_internal)';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 1A. tld_internal.psp_webhook_secrets                                      */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS tld_internal.psp_webhook_secrets (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  secret     text NOT NULL CHECK (char_length(secret) BETWEEN 32 AND 256),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tld_internal.psp_webhook_secrets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE tld_internal.psp_webhook_secrets FROM PUBLIC;

COMMENT ON TABLE tld_internal.psp_webhook_secrets IS
  'empty by design; insert via a backend connection; never commit a secret; rotate before any real PSP';
COMMENT ON COLUMN tld_internal.psp_webhook_secrets.secret IS
  'HMAC-SHA256 key for the PSP webhook. 32-256 characters; no default and no row, so a fresh database refuses every event until an operator inserts one.';

/* ------------------------------------------------------------------------- */
/* 1B. psp_events — append-only intake log                                    */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.psp_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     text NOT NULL UNIQUE CHECK (char_length(event_id) BETWEEN 1 AND 128),
  event_type   text NOT NULL CHECK (
    event_type IN ('payment_received', 'trip_started', 'trip_delivered', 'trip_disputed', 'arbitration_ruling')
  ),
  payload      jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  signature_ok boolean NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz NULL,
  escrow_id    uuid NULL REFERENCES public.escrows(id) ON DELETE RESTRICT,
  trip_id      uuid NULL REFERENCES public.trips(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS psp_events_escrow_idx ON public.psp_events (escrow_id);
CREATE INDEX IF NOT EXISTS psp_events_trip_idx ON public.psp_events (trip_id);

-- Append-only in client context, following the ledger guard pattern: the
-- backend connection (auth.uid() IS NULL) is the only writer, and it still
-- cannot delete a row because RETURN NEW cancels the delete.
CREATE OR REPLACE FUNCTION public.tld_psp_events_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'psp events are append-only';
END;
$function$;

DROP TRIGGER IF EXISTS tld_psp_events_guard_append_only ON public.psp_events;
CREATE TRIGGER tld_psp_events_guard_append_only
  BEFORE UPDATE OR DELETE ON public.psp_events
  FOR EACH ROW EXECUTE FUNCTION public.tld_psp_events_guard_append_only();

REVOKE EXECUTE ON FUNCTION public.tld_psp_events_guard_append_only() FROM PUBLIC;

ALTER TABLE public.psp_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS psp_events_select_staff ON public.psp_events;
CREATE POLICY psp_events_select_staff ON public.psp_events
  FOR SELECT USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

REVOKE ALL ON public.psp_events FROM PUBLIC;
GRANT SELECT ON public.psp_events TO authenticated;

COMMENT ON TABLE public.psp_events IS
  'Append-only log of verified PSP webhook events. One row per event_id; the row is written only after the signature, the timestamp window and the per-type payload have passed, so a rejected event leaves no trace and can be retried.';

/* ------------------------------------------------------------------------- */
/* 1C. tld_psp_event_record — the single money entry point                   */
/* ------------------------------------------------------------------------- */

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
      SELECT r.ruling INTO v_ruling
        FROM public.arbitration_rulings r
       WHERE r.trip_id = v_trip_id
         AND r.mfa_verified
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
  'The single money entry point: verifies the HMAC over timestamp.body, records the event, then runs the escrow chain to a fixed point. The whole call is one transaction, so a rejection stores nothing.';

GRANT EXECUTE ON FUNCTION public.tld_psp_event_record(text, text, bigint) TO PUBLIC;

/* ------------------------------------------------------------------------- */
/* 1D. The five edge functions — INVOKER, revoked from every client role      */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_escrow_fund(p_escrow_id uuid, p_amount_irr bigint)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_escrow   public.escrows%ROWTYPE;
  v_event_id text;
  v_tx_id    uuid;
BEGIN
  SELECT * INTO v_escrow FROM public.escrows WHERE id = p_escrow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'psp event target was not found';
  END IF;

  IF v_escrow.escrow_status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  IF p_amount_irr IS NULL OR p_amount_irr <> v_escrow.gross_amount_irr THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'escrow amount does not match the trip gross amount';
  END IF;

  UPDATE public.escrows
     SET escrow_status = 'funded'
   WHERE id = p_escrow_id;

  SELECT e.event_id INTO v_event_id
    FROM public.psp_events e
   WHERE e.escrow_id = p_escrow_id
   ORDER BY e.received_at DESC, e.id DESC
   LIMIT 1;

  INSERT INTO public.ledger_transactions (escrow_id, purpose, idempotency_key, metadata)
  VALUES (
    p_escrow_id,
    'funding',
    'funding:' || p_escrow_id::text,
    jsonb_build_object('event_id', coalesce(v_event_id, ''))
  )
  RETURNING id INTO v_tx_id;

  INSERT INTO public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
  VALUES
    (v_tx_id, 'escrow_cash', 'debit', v_escrow.gross_amount_irr),
    (v_tx_id, 'shipper_escrow_liability', 'credit', v_escrow.gross_amount_irr);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_escrow_lock(p_escrow_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_status public.escrow_status;
BEGIN
  SELECT e.escrow_status INTO v_status FROM public.escrows e WHERE e.id = p_escrow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'psp event target was not found';
  END IF;

  IF v_status <> 'funded' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  UPDATE public.escrows
     SET escrow_status = 'locked_for_trip'
   WHERE id = p_escrow_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_escrow_dispute(p_escrow_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_status public.escrow_status;
  v_reason text;
BEGIN
  SELECT e.escrow_status INTO v_status FROM public.escrows e WHERE e.id = p_escrow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'psp event target was not found';
  END IF;

  IF v_status <> 'locked_for_trip' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  -- escrows_dispute_reason_required ties dispute_reason to disputed_at, so the
  -- dispute stamp cannot be written without a reason. The latest trip_disputed
  -- event is the deterministic carrier of that reason.
  SELECT nullif(trim(e.payload->>'dispute_reason'), '') INTO v_reason
    FROM public.psp_events e
   WHERE e.escrow_id = p_escrow_id
     AND e.event_type = 'trip_disputed'
   ORDER BY e.received_at DESC, e.id DESC
   LIMIT 1;

  UPDATE public.escrows
     SET escrow_status = 'disputed',
         dispute_reason = coalesce(v_reason, 'psp event trip_disputed')
   WHERE id = p_escrow_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_escrow_release(p_escrow_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_escrow   public.escrows%ROWTYPE;
  v_event_id text;
  v_tx_id    uuid;
BEGIN
  SELECT * INTO v_escrow FROM public.escrows WHERE id = p_escrow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'psp event target was not found';
  END IF;

  IF v_escrow.escrow_status NOT IN ('locked_for_trip', 'disputed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  UPDATE public.escrows
     SET escrow_status = 'released'
   WHERE id = p_escrow_id;

  SELECT e.event_id INTO v_event_id
    FROM public.psp_events e
   WHERE e.escrow_id = p_escrow_id
   ORDER BY e.received_at DESC, e.id DESC
   LIMIT 1;

  INSERT INTO public.ledger_transactions (escrow_id, purpose, idempotency_key, metadata)
  VALUES (
    p_escrow_id,
    'release',
    'release:' || p_escrow_id::text,
    jsonb_build_object('event_id', coalesce(v_event_id, ''))
  )
  RETURNING id INTO v_tx_id;

  -- Amounts come from the escrow snapshot only, never from platform_config.
  INSERT INTO public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
  VALUES
    (v_tx_id, 'shipper_escrow_liability', 'debit', v_escrow.gross_amount_irr),
    (v_tx_id, 'driver_payable', 'credit', v_escrow.net_driver_amount_irr),
    (v_tx_id, 'platform_fee_revenue', 'credit', v_escrow.platform_fee_irr);

  IF v_escrow.tax_on_fee_irr > 0 THEN
    INSERT INTO public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
    VALUES (v_tx_id, 'tax_payable', 'credit', v_escrow.tax_on_fee_irr);
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_escrow_refund(p_escrow_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_status    public.escrow_status;
  v_funding   uuid;
  v_event_id  text;
  v_tx_id     uuid;
BEGIN
  SELECT e.escrow_status INTO v_status FROM public.escrows e WHERE e.id = p_escrow_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'psp event target was not found';
  END IF;

  IF v_status <> 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  UPDATE public.escrows
     SET escrow_status = 'refunded'
   WHERE id = p_escrow_id;

  SELECT t.id INTO v_funding
    FROM public.ledger_transactions t
   WHERE t.escrow_id = p_escrow_id
     AND t.purpose = 'funding'
     AND t.reverses_transaction_id IS NULL
   ORDER BY t.created_at
   LIMIT 1;

  IF v_funding IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'a refund needs the funding transaction it reverses';
  END IF;

  SELECT e.event_id INTO v_event_id
    FROM public.psp_events e
   WHERE e.escrow_id = p_escrow_id
   ORDER BY e.received_at DESC, e.id DESC
   LIMIT 1;

  -- purpose stays 'funding' (J2): a refund is the mirror reversal of the
  -- funding transaction, not a new purpose.
  INSERT INTO public.ledger_transactions (
    escrow_id, purpose, idempotency_key, reverses_transaction_id, metadata
  )
  VALUES (
    p_escrow_id,
    'funding',
    'refund:' || p_escrow_id::text,
    v_funding,
    jsonb_build_object('event_id', coalesce(v_event_id, ''))
  )
  RETURNING id INTO v_tx_id;

  INSERT INTO public.ledger_entries (transaction_id, account_code, entry_type, amount_irr)
  SELECT v_tx_id,
         e.account_code,
         (CASE WHEN e.entry_type = 'debit' THEN 'credit' ELSE 'debit' END)::public.ledger_entry_type,
         e.amount_irr
    FROM public.ledger_entries e
   WHERE e.transaction_id = v_funding;
END;
$function$;

-- Rule J4's REVOKE exception: these five are INVOKER and callable only from the
-- dispatcher, which runs as its definer. A client role reaching them directly
-- gets "permission denied for function", which is the point.
REVOKE EXECUTE ON FUNCTION public.tld_escrow_fund(uuid, bigint) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_escrow_lock(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_escrow_dispute(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_escrow_release(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_escrow_refund(uuid) FROM PUBLIC;

DO $revoke$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_fund(uuid, bigint) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_lock(uuid) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_dispute(uuid) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_release(uuid) FROM anon';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_refund(uuid) FROM anon';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_fund(uuid, bigint) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_lock(uuid) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_dispute(uuid) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_release(uuid) FROM authenticated';
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.tld_escrow_refund(uuid) FROM authenticated';
  END IF;
END;
$revoke$;

/* ------------------------------------------------------------------------- */
/* 1E. tld_escrow_assert_invariants — #17 verbatim, exactly two changes      */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_escrow_assert_invariants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_trip_status public.trip_status;
  v_weight_status text;
  -- #22 change 1: the disputed exit is decided by the trip's latest ruling.
  v_ruling       text;
  v_ruling_ok    boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT public.tld_escrow_trip_matches(
         NEW.trip_id, NEW.load_id, NEW.driver_id, NEW.shipper_id
       ) THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'an escrow must reference one trip on an accepted offer matching load, driver and shipper';
    END IF;

    IF NEW.escrow_status <> 'pending' THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'an escrow is created in pending status';
    END IF;

    IF NEW.driver_id = NEW.shipper_id THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'escrow driver and shipper must differ';
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.load_id IS DISTINCT FROM OLD.load_id
     OR NEW.driver_id IS DISTINCT FROM OLD.driver_id
     OR NEW.shipper_id IS DISTINCT FROM OLD.shipper_id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.gross_amount_irr IS DISTINCT FROM OLD.gross_amount_irr
     OR NEW.platform_fee_bps IS DISTINCT FROM OLD.platform_fee_bps
     OR NEW.tax_bps IS DISTINCT FROM OLD.tax_bps
     OR NEW.platform_fee_irr IS DISTINCT FROM OLD.platform_fee_irr
     OR NEW.tax_on_fee_irr IS DISTINCT FROM OLD.tax_on_fee_irr
     OR NEW.net_driver_amount_irr IS DISTINCT FROM OLD.net_driver_amount_irr
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'escrow identity, parties and money columns are immutable';
  END IF;

  IF NEW.escrow_status IS NOT DISTINCT FROM OLD.escrow_status THEN
    IF NEW.funded_at IS DISTINCT FROM OLD.funded_at
       OR NEW.locked_at IS DISTINCT FROM OLD.locked_at
       OR NEW.released_at IS DISTINCT FROM OLD.released_at
       OR NEW.refunded_at IS DISTINCT FROM OLD.refunded_at
       OR NEW.disputed_at IS DISTINCT FROM OLD.disputed_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'escrow lifecycle timestamps are system-managed';
    END IF;

    RETURN NEW;
  END IF;

  -- Transition table: a deliberate strict subset of the contracts escrow table.
  -- #22 change 1: disputed -> released|refunded opens only behind a valid,
  -- MFA-verified ruling for this trip; the outcome must match the ruling.
  IF OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') THEN
    SELECT r.ruling INTO v_ruling
      FROM public.arbitration_rulings r
     WHERE r.trip_id = OLD.trip_id
       AND r.mfa_verified
     ORDER BY r.ruled_at DESC, r.id DESC
     LIMIT 1;

    IF v_ruling = 'kept_in_dispute' THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'split settlement is not supported yet';
    END IF;

    -- coalesce, not a bare comparison: with no ruling v_ruling is NULL, and a
    -- NULL here would make NOT (... OR NULL) NULL and let the move through.
    v_ruling_ok := coalesce(
      (v_ruling = 'release_approved' AND NEW.escrow_status = 'released')
      OR (v_ruling = 'release_denied' AND NEW.escrow_status = 'refunded'),
      false);
  END IF;

  IF NOT (
       (OLD.escrow_status = 'pending' AND NEW.escrow_status = 'funded')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'locked_for_trip')
    OR (OLD.escrow_status = 'funded' AND NEW.escrow_status = 'refunded')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'released')
    OR (OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'disputed')
    OR (OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') AND v_ruling_ok)
  ) THEN
    IF OLD.escrow_status = 'disputed' AND NEW.escrow_status IN ('released', 'refunded') THEN
      RAISE EXCEPTION USING ERRCODE = '42501',
        MESSAGE = 'resolving a disputed escrow requires an arbitrator ruling and verified MFA';
    END IF;

    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'illegal escrow transition';
  END IF;

  -- A supplied value for a stamp the transition does not set is rejected, so a caller
  -- cannot pre-date or back-date a lifecycle event.
  IF (NEW.funded_at IS DISTINCT FROM OLD.funded_at AND NEW.escrow_status <> 'funded')
     OR (NEW.locked_at IS DISTINCT FROM OLD.locked_at AND NEW.escrow_status <> 'locked_for_trip')
     OR (NEW.released_at IS DISTINCT FROM OLD.released_at AND NEW.escrow_status <> 'released')
     OR (NEW.refunded_at IS DISTINCT FROM OLD.refunded_at AND NEW.escrow_status <> 'refunded')
     OR (NEW.disputed_at IS DISTINCT FROM OLD.disputed_at AND NEW.escrow_status <> 'disputed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'escrow lifecycle timestamps are system-managed';
  END IF;

  v_trip_status := public.tld_trip_status_for_escrow(OLD.trip_id);

  IF NEW.escrow_status = 'locked_for_trip'
     AND v_trip_status NOT IN ('en_route', 'arrived', 'completed') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'locking an escrow requires a started trip';
  END IF;

  -- #22 change 3: the disputed settlement branch takes its authority from the
  -- ruling, not from the trip status. A disputed trip is neither completed nor
  -- cancelled, so requiring either made settlement unreachable.
  IF NEW.escrow_status = 'released'
     AND v_trip_status <> 'completed'
     AND OLD.escrow_status IS DISTINCT FROM 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'releasing an escrow requires a completed trip';
  END IF;

  -- #17 release gate. The one branch this migration adds: a release must also
  -- carry the trip's delivery proof, its accepted electronic confirmation and a
  -- passing weight review. The review status is recorded on the trip here.
  IF OLD.escrow_status = 'locked_for_trip' AND NEW.escrow_status = 'released' THEN
    v_weight_status := public.tld_escrow_release_gate(OLD.trip_id);

    UPDATE public.trips
       SET weight_discrepancy_status = v_weight_status
     WHERE id = OLD.trip_id;
  END IF;

  IF NEW.escrow_status = 'refunded'
     AND v_trip_status <> 'cancelled'
     AND OLD.escrow_status IS DISTINCT FROM 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'refunding an escrow requires a cancelled trip';
  END IF;

  IF NEW.escrow_status = 'disputed' AND v_trip_status <> 'disputed' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'disputing an escrow requires a disputed trip';
  END IF;

  IF NEW.escrow_status = 'funded' THEN
    NEW.funded_at := now();
  ELSIF NEW.escrow_status = 'locked_for_trip' THEN
    NEW.locked_at := now();
  ELSIF NEW.escrow_status = 'released' THEN
    NEW.released_at := now();
  ELSIF NEW.escrow_status = 'refunded' THEN
    NEW.refunded_at := now();
  ELSIF NEW.escrow_status = 'disputed' THEN
    NEW.disputed_at := now();
  END IF;

  RETURN NEW;
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 1F. tld_accept_offer — #18 verbatim, rate snapshot reads platform_config  */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_accept_offer(p_offer_id uuid)
RETURNS TABLE (
  offer_id      uuid,
  load_id       uuid,
  trip_id       uuid,
  escrow_id     uuid,
  escrow_status public.escrow_status
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_uid       uuid;
  v_offer     public.offers%ROWTYPE;
  v_load      public.loads%ROWTYPE;
  v_violation text;
  v_trip_id   uuid;
  v_escrow_id uuid;
  v_gross     bigint;
  -- #22: the rates are data now, read from platform_config; everything else in
  -- this function is byte-identical to #18.
  v_fee_bps   integer;
  v_tax_bps   integer;
  v_fee       bigint;
  v_tax       bigint;
BEGIN
  SELECT c.platform_fee_bps, c.tax_bps
    INTO v_fee_bps, v_tax_bps
    FROM public.platform_config c
   WHERE c.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'platform config row is missing';
  END IF;

  -- 1. Never callable from an unauthenticated or claims-less context, even though
  --    the function is definer.
  v_uid := auth.uid();

  IF v_uid IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer acceptance requires an authenticated user';
  END IF;

  -- 2. Lock both rows, offer first then load, so two acceptances serialise.
  SELECT * INTO v_offer FROM public.offers WHERE id = p_offer_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer_accept_not_load_owner';
  END IF;

  SELECT * INTO v_load FROM public.loads WHERE id = v_offer.load_id FOR UPDATE;

  IF NOT FOUND OR v_load.shipper_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'offer_accept_not_load_owner';
  END IF;

  IF v_offer.offer_status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'offer_not_acceptable';
  END IF;

  IF v_load.load_status <> 'posted' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'offer_not_acceptable';
  END IF;

  -- 3. Matching is enforced at acceptance as well as at insert, so a vehicle
  --    unapproved after the offer cannot slip through.
  v_violation := public.tld_offer_matching_violation(
    v_load.id,
    v_offer.vehicle_id,
    v_offer.trailer_id
  );

  IF v_violation IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = v_violation;
  END IF;

  -- 4. Enter the narrow context the guards accept: the flag plus a lease row no
  --    client role can write.
  INSERT INTO tld_internal.accept_offer_leases (txid, offer_id)
  VALUES (txid_current(), p_offer_id)
  ON CONFLICT (txid) DO UPDATE SET offer_id = EXCLUDED.offer_id;

  PERFORM set_config('tld.backend_context', 'accept_offer', true);

  -- 5. Writes, in the order the acceptance means.
  UPDATE public.offers
     SET offer_status = 'accepted'
   WHERE id = p_offer_id;

  UPDATE public.offers AS o
     SET offer_status = 'rejected'
   WHERE o.load_id = v_load.id
     AND o.id <> p_offer_id
     AND o.offer_status = 'pending';

  UPDATE public.loads
     SET load_status = 'offer_accepted'
   WHERE id = v_load.id;

  INSERT INTO public.trips (offer_id, load_id, driver_id)
  VALUES (p_offer_id, v_load.id, v_offer.driver_id)
  RETURNING id INTO v_trip_id;

  v_gross := v_offer.amount_irr;
  v_fee   := floor(v_gross::numeric * v_fee_bps::numeric / 10000)::bigint;
  v_tax   := floor(v_fee::numeric * v_tax_bps::numeric / 10000)::bigint;

  INSERT INTO public.escrows (
    trip_id,
    load_id,
    driver_id,
    shipper_id,
    escrow_status,
    currency,
    gross_amount_irr,
    platform_fee_bps,
    tax_bps,
    platform_fee_irr,
    tax_on_fee_irr,
    net_driver_amount_irr
  )
  VALUES (
    v_trip_id,
    v_load.id,
    v_offer.driver_id,
    v_uid,
    'pending',
    'irr',
    v_gross,
    v_fee_bps,
    v_tax_bps,
    v_fee,
    v_tax,
    v_gross - v_fee - v_tax
  )
  RETURNING id INTO v_escrow_id;

  -- 6. Leave the context: both the flag and the lease disappear before returning.
  DELETE FROM tld_internal.accept_offer_leases WHERE txid = txid_current();
  PERFORM set_config('tld.backend_context', '', true);

  RETURN QUERY
    SELECT p_offer_id, v_load.id, v_trip_id, v_escrow_id, 'pending'::public.escrow_status;
END;
$function$;
