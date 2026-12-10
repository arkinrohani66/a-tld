-- Migration #24: platform_config rate changes with an append-only history.
-- Requires Migrations #1-#23.
--
-- Scope, and nothing beyond it:
--   1A. public.platform_config_history — the append-only trail of rate changes.
--   1B. tld_platform_config_get() — SECURITY DEFINER, the only rate read path.
--   1C. tld_platform_config_set(...) — SECURITY DEFINER, the only rate write path.
--   1D. nothing else.
--
-- public.platform_config itself is not altered: no ALTER TABLE, no CHECK, no
-- GRANT and no policy change. Its updated_at column is the optimistic
-- concurrency token. The existing platform_config_read policy stays inert on
-- purpose — authenticated holds no table privilege on the base table, so a
-- client cannot select the row directly and reads go through 1B instead. The
-- history table gets one SELECT policy and a SELECT grant; there is no write
-- policy, so the definer body of 1C is the only writer.
--
-- carrier_share_bps is deliberately absent from 1C's parameter list. It cannot
-- be changed by any API or UI in this phase; it stays 0 until the release
-- ledger posts a carrier line. The lock is structural, not conditional.

DO $guard$
BEGIN
  IF to_regclass('public.platform_config') IS NULL THEN
    RAISE EXCEPTION 'Migration #24 requires Migration #21 (public.platform_config)';
  END IF;
  IF to_regprocedure('public.tld_current_user_role()') IS NULL THEN
    RAISE EXCEPTION 'Migration #24 requires Migration #2 (public.tld_current_user_role())';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 1A. platform_config_history — append-only trail of rate changes           */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.platform_config_history (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id   uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  reason     text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 1000),
  before_rates jsonb NOT NULL CHECK (jsonb_typeof(before_rates) = 'object'),
  after_rates  jsonb NOT NULL CHECK (jsonb_typeof(after_rates) = 'object'),
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_config_history_changed_at_idx
  ON public.platform_config_history (changed_at DESC, id DESC);

COMMENT ON TABLE public.platform_config_history IS
  'append-only record of every platform rate change; a change that does not appear here did not happen';

ALTER TABLE public.platform_config_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.platform_config_history FROM PUBLIC;

DROP POLICY IF EXISTS platform_config_history_read ON public.platform_config_history;
CREATE POLICY platform_config_history_read ON public.platform_config_history
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'finance_admin')
    AND public.tld_current_user_role_status() = 'active'
  );

-- No INSERT, UPDATE or DELETE policy exists on this table. The only writer is
-- the SECURITY DEFINER body of 1C, which runs as the table owner; a client
-- session has no policy to write through.

GRANT SELECT ON TABLE public.platform_config_history TO authenticated;

CREATE OR REPLACE FUNCTION public.tld_platform_config_history_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '23514',
    MESSAGE = 'platform config history is append-only';
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_platform_config_history_guard_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_platform_config_history_guard_append_only ON public.platform_config_history;
CREATE TRIGGER tld_platform_config_history_guard_append_only
  BEFORE UPDATE OR DELETE ON public.platform_config_history
  FOR EACH ROW EXECUTE FUNCTION public.tld_platform_config_history_guard_append_only();

/* ------------------------------------------------------------------------- */
/* 1B. tld_platform_config_get() — the only rate read path                   */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_platform_config_get()
RETURNS public.platform_config
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_role  public.user_role;
  v_row   public.platform_config;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'platform config access requires an authenticated user';
  END IF;

  SELECT u.role INTO v_role
    FROM public.users u
   WHERE u.id = v_actor
     AND u.role_status = 'active'
     AND u.role IN ('super_admin', 'finance_admin');

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'finance role is required to view platform config';
  END IF;

  SELECT c.* INTO v_row FROM public.platform_config c WHERE c.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'platform config row is missing';
  END IF;

  RETURN v_row;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_platform_config_get() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_platform_config_get() TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1C. tld_platform_config_set(...) — the only rate write path               */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_platform_config_set(
  p_expected_updated_at timestamptz,
  p_platform_fee_bps integer,
  p_tax_bps integer,
  p_weight_discrepancy_threshold_bps integer,
  p_reason text
)
RETURNS public.platform_config
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_actor     uuid := auth.uid();
  v_reason    text := btrim(coalesce(p_reason, ''));
  v_before    public.platform_config;
  v_after     public.platform_config;
BEGIN
  -- 1. authenticated session
  IF v_actor IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'platform config access requires an authenticated user';
  END IF;

  -- 2. active super_admin or active finance_admin
  PERFORM 1
     FROM public.users u
    WHERE u.id = v_actor
      AND u.role_status = 'active'
      AND u.role IN ('super_admin', 'finance_admin');

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'finance role is required to change platform config';
  END IF;

  -- 3. reason: present, non-blank, at most 1000 characters after trim
  IF char_length(v_reason) < 1 OR char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config change reason is required';
  END IF;

  -- 4. every settable rate is present
  IF p_platform_fee_bps IS NULL
     OR p_tax_bps IS NULL
     OR p_weight_discrepancy_threshold_bps IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config rate is out of range';
  END IF;

  -- 5. every settable rate is a basis-point value
  IF p_platform_fee_bps < 0 OR p_platform_fee_bps > 10000
     OR p_tax_bps < 0 OR p_tax_bps > 10000
     OR p_weight_discrepancy_threshold_bps < 0 OR p_weight_discrepancy_threshold_bps > 10000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config rate is out of range';
  END IF;

  -- 6. the product safety ceiling
  IF p_platform_fee_bps > 2000
     OR p_tax_bps > 2000
     OR p_weight_discrepancy_threshold_bps > 2000 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config rate exceeds the safety ceiling';
  END IF;

  -- 7. the concurrency token
  IF p_expected_updated_at IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config expected version is required';
  END IF;

  -- 8. the singleton row, locked for the rest of the transaction
  SELECT c.* INTO v_before FROM public.platform_config c WHERE c.id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'platform config row is missing';
  END IF;

  -- 9. optimistic concurrency: the caller's token is the row as it stood
  IF v_before.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'platform config was modified by another change';
  END IF;

  -- 10. a change must change something
  IF v_before.platform_fee_bps = p_platform_fee_bps
     AND v_before.tax_bps = p_tax_bps
     AND v_before.weight_discrepancy_threshold_bps = p_weight_discrepancy_threshold_bps THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'platform config change must alter at least one value';
  END IF;

  -- carrier_share_bps is not in this SET list and is not a parameter.
  UPDATE public.platform_config
     SET platform_fee_bps = p_platform_fee_bps,
         tax_bps = p_tax_bps,
         weight_discrepancy_threshold_bps = p_weight_discrepancy_threshold_bps,
         updated_at = now()
   WHERE id
  RETURNING * INTO v_after;

  INSERT INTO public.platform_config_history (actor_id, reason, before_rates, after_rates)
  VALUES (
    v_actor,
    v_reason,
    jsonb_build_object(
      'platform_fee_bps', v_before.platform_fee_bps,
      'tax_bps', v_before.tax_bps,
      'carrier_share_bps', v_before.carrier_share_bps,
      'weight_discrepancy_threshold_bps', v_before.weight_discrepancy_threshold_bps,
      'updated_at', v_before.updated_at
    ),
    jsonb_build_object(
      'platform_fee_bps', v_after.platform_fee_bps,
      'tax_bps', v_after.tax_bps,
      'carrier_share_bps', v_after.carrier_share_bps,
      'weight_discrepancy_threshold_bps', v_after.weight_discrepancy_threshold_bps,
      'updated_at', v_after.updated_at
    )
  );

  RETURN v_after;
END;
$function$;

REVOKE ALL ON FUNCTION public.tld_platform_config_set(timestamptz, integer, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_platform_config_set(timestamptz, integer, integer, integer, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 1D. nothing else                                                          */
/* ------------------------------------------------------------------------- */
--
-- No enum change, no contracts change, no trigger on platform_config, no change
-- to any existing function or policy. The current row is not touched: after
-- this migration it is still fee 500, tax 0, carrier share 0, threshold 500.
