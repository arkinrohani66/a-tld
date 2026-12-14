-- Migration 26 — the finance read surface
--
-- Phase 5-F. The Phase 4-C audit found that the ledger and the escrows are
-- complete but invisible: `apps/api` can post a settlement (Migration #22) and
-- rule a dispute (Migration #25), yet no route lists an escrow or reads a
-- ledger, and the panel has no finance screen at all. RLS already lets
-- `finance_admin` and `super_admin` SELECT `escrows`, `ledger_transactions` and
-- `ledger_entries`, so this migration adds no table, no column, no policy and
-- no trigger. It adds three read functions and one shared role gate:
--
--   * tld_finance_require_reader() — the one authority on who may read the
--     finance surface. 42501 when the caller is not a signed-in, active
--     super_admin or finance_admin. RLS alone is not enough for the summary:
--     a participant policy would silently return zero rows instead of a
--     refusal, and a zero-row dashboard looks like "no money", not "no access".
--   * tld_finance_summary() — per-status counts and IRR totals over the
--     escrows, plus ledger totals and the debit/credit balance flag.
--   * tld_finance_escrow_page(status, limit, cursor) — a keyset page ordered by
--     (created_at DESC, id DESC). The cursor is "created_at|id"; a keyset is
--     used rather than an offset so a settlement landing between two page
--     fetches cannot duplicate or skip a row.
--   * tld_finance_ledger(escrow_id) — one escrow with its transactions, its
--     entries and its per-escrow debit/credit totals.
--
-- All four are SECURITY INVOKER, so the RLS policies of Migration #11 and #12
-- decide the rows; the gate above only decides whether the caller may ask at
-- all. Amounts leave as text: int8 sums exceed the exact range of a JSON
-- number in JavaScript, and the panel must print every rial.
--
-- Nothing frozen changes: no enum, no contracts, no existing function, policy,
-- CHECK or trigger. Safe to apply twice: CREATE OR REPLACE only.

/* ------------------------------------------------------------------------- */
/* 0. Preconditions                                                           */
/* ------------------------------------------------------------------------- */

DO $pre$
BEGIN
  IF to_regclass('public.escrows') IS NULL THEN
    RAISE EXCEPTION 'Migration #26 requires Migration #11 (public.escrows)';
  END IF;
  IF to_regclass('public.ledger_transactions') IS NULL
     OR to_regclass('public.ledger_entries') IS NULL THEN
    RAISE EXCEPTION 'Migration #26 requires Migration #12 (public.ledger_*)';
  END IF;
  IF to_regprocedure('public.tld_current_user_role()') IS NULL
     OR to_regprocedure('public.tld_current_user_role_status()') IS NULL THEN
    RAISE EXCEPTION 'Migration #26 requires Migration #3 (tld_current_user_role*)';
  END IF;
  IF to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'Migration #26 requires the auth schema (auth.uid())';
  END IF;
END
$pre$;

/* ------------------------------------------------------------------------- */
/* 1. The one read gate                                                       */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_finance_require_reader()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- SECURITY DEFINER only because `authenticated` has no USAGE on the auth
  -- schema, so the caller cannot evaluate auth.uid() itself. The function reads
  -- that one GUC and nothing else; the payload functions below stay SECURITY
  -- INVOKER so the RLS policies of Migrations #11 and #12 still pick the rows.
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'finance reads require an authenticated user' USING ERRCODE = '42501';
  END IF;

  IF public.tld_current_user_role() IS NULL
     OR public.tld_current_user_role() NOT IN ('super_admin', 'finance_admin') THEN
    RAISE EXCEPTION 'finance read role is required' USING ERRCODE = '42501';
  END IF;

  -- IS DISTINCT FROM, never <>, so a role row with a NULL status is refused.
  IF public.tld_current_user_role_status() IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'finance reads require an active staff role' USING ERRCODE = '42501';
  END IF;
END
$function$;

COMMENT ON FUNCTION public.tld_finance_require_reader() IS
  'Raises 42501 unless the caller is a signed-in, active super_admin or finance_admin. Called by every tld_finance_* read function; the payload rows are still filtered by the RLS policies of Migrations #11 and #12 because those functions are SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.tld_finance_require_reader() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_finance_require_reader() TO authenticated;

/* ------------------------------------------------------------------------- */
/* 2. Summary                                                                 */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_finance_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_by_status jsonb;
  v_total bigint;
  v_transactions bigint;
  v_entries bigint;
  v_debit text;
  v_credit text;
BEGIN
  PERFORM public.tld_finance_require_reader();

  WITH grouped AS (
    SELECT e.escrow_status::text                        AS status,
           count(*)                                     AS cnt,
           sum(e.gross_amount_irr)::text                AS gross,
           sum(e.platform_fee_irr)::text                AS fee,
           sum(e.tax_on_fee_irr)::text                  AS tax,
           sum(e.net_driver_amount_irr)::text            AS net
      FROM public.escrows e
     GROUP BY e.escrow_status
  )
  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'status',          g.status,
               'count',           g.cnt,
               'grossIrr',        g.gross,
               'platformFeeIrr',  g.fee,
               'taxIrr',          g.tax,
               'netDriverIrr',    g.net
             )
             ORDER BY g.status
           ),
           '[]'::jsonb
         ),
         coalesce(sum(g.cnt), 0)
    INTO v_by_status, v_total
    FROM grouped g;

  SELECT count(*) INTO v_transactions FROM public.ledger_transactions;

  SELECT count(*),
         coalesce(sum(le.amount_irr) FILTER (WHERE le.entry_type = 'debit'), 0)::text,
         coalesce(sum(le.amount_irr) FILTER (WHERE le.entry_type = 'credit'), 0)::text
    INTO v_entries, v_debit, v_credit
    FROM public.ledger_entries le;

  RETURN jsonb_build_object(
    'escrows', jsonb_build_object(
      'total',    v_total,
      'byStatus', v_by_status
    ),
    'ledger', jsonb_build_object(
      'transactionCount', v_transactions,
      'entryCount',       v_entries,
      'debitIrr',         v_debit,
      'creditIrr',        v_credit,
      'balanced',         v_debit = v_credit
    )
  );
END
$function$;

COMMENT ON FUNCTION public.tld_finance_summary() IS
  'Per-status escrow counts and IRR totals, plus ledger transaction/entry counts and the debit=credit flag. Every amount is text. SECURITY INVOKER: the totals cover only the rows the caller''s RLS policies return.';

REVOKE ALL ON FUNCTION public.tld_finance_summary() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_finance_summary() TO authenticated;

/* ------------------------------------------------------------------------- */
/* 3. Escrow page                                                             */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_finance_escrow_page(
  p_status text DEFAULT 'all',
  p_limit  integer DEFAULT 25,
  p_cursor text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_limit      integer := least(greatest(coalesce(p_limit, 25), 1), 100);
  v_status     text := coalesce(p_status, 'all');
  v_cursor_ts  timestamptz;
  v_cursor_id  uuid;
  v_items      jsonb;
  v_next       text;
BEGIN
  PERFORM public.tld_finance_require_reader();

  IF v_status <> 'all'
     AND v_status NOT IN (SELECT s::text FROM unnest(enum_range(NULL::public.escrow_status)) AS s) THEN
    RAISE EXCEPTION 'finance status filter is invalid' USING ERRCODE = '22023';
  END IF;

  IF p_cursor IS NOT NULL THEN
    BEGIN
      v_cursor_ts := split_part(p_cursor, '|', 1)::timestamptz;
      v_cursor_id := split_part(p_cursor, '|', 2)::uuid;
    EXCEPTION
      WHEN others THEN
        RAISE EXCEPTION 'finance cursor is invalid' USING ERRCODE = '22023';
    END;

    IF v_cursor_ts IS NULL OR v_cursor_id IS NULL THEN
      RAISE EXCEPTION 'finance cursor is invalid' USING ERRCODE = '22023';
    END IF;
  END IF;

  WITH page AS (
    SELECT e.*
      FROM public.escrows e
     WHERE (v_status = 'all' OR e.escrow_status::text = v_status)
       AND (v_cursor_ts IS NULL OR (e.created_at, e.id) < (v_cursor_ts, v_cursor_id))
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT v_limit
  )
  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'escrowId',            p.id,
               'tripId',              p.trip_id,
               'loadId',              p.load_id,
               'driverId',            p.driver_id,
               'shipperId',           p.shipper_id,
               'status',              p.escrow_status::text,
               'grossAmountIrr',      p.gross_amount_irr::text,
               'platformFeeBps',      p.platform_fee_bps,
               'taxBps',              p.tax_bps,
               'platformFeeIrr',      p.platform_fee_irr::text,
               'taxOnFeeIrr',         p.tax_on_fee_irr::text,
               'netDriverAmountIrr',  p.net_driver_amount_irr::text,
               'createdAt',           p.created_at,
               'fundedAt',            p.funded_at,
               'lockedAt',            p.locked_at,
               'releasedAt',          p.released_at,
               'refundedAt',          p.refunded_at,
               'disputedAt',          p.disputed_at,
               'disputeReason',       p.dispute_reason
             )
             ORDER BY p.created_at DESC, p.id DESC
           ),
           '[]'::jsonb
         )
    INTO v_items
    FROM page p;

  IF jsonb_array_length(v_items) = v_limit THEN
    SELECT (e.created_at::text || '|' || e.id::text)
      INTO v_next
      FROM public.escrows e
     WHERE e.id = (v_items -> -1 ->> 'escrowId')::uuid;
  END IF;

  RETURN jsonb_build_object('items', v_items, 'nextCursor', v_next);
END
$function$;

COMMENT ON FUNCTION public.tld_finance_escrow_page(text, integer, text) IS
  'A keyset page of escrows ordered by (created_at DESC, id DESC), optionally filtered by escrow_status. nextCursor is "created_at|id" and is NULL on the last page. Amounts are text. SECURITY INVOKER: RLS decides the rows.';

REVOKE ALL ON FUNCTION public.tld_finance_escrow_page(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_finance_escrow_page(text, integer, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 4. Per-escrow ledger                                                       */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_finance_ledger(p_escrow_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $function$
DECLARE
  v_escrow  jsonb;
  v_tx      jsonb;
  v_entries jsonb;
  v_debit   text;
  v_credit  text;
BEGIN
  PERFORM public.tld_finance_require_reader();

  IF p_escrow_id IS NULL THEN
    RAISE EXCEPTION 'finance ledger requires an escrow id' USING ERRCODE = '22023';
  END IF;

  SELECT to_jsonb(x)
    INTO v_escrow
    FROM (
      SELECT e.id                              AS "escrowId",
             e.trip_id                         AS "tripId",
             e.load_id                         AS "loadId",
             e.driver_id                       AS "driverId",
             e.shipper_id                      AS "shipperId",
             e.escrow_status::text             AS "status",
             e.gross_amount_irr::text          AS "grossAmountIrr",
             e.platform_fee_bps                AS "platformFeeBps",
             e.tax_bps                         AS "taxBps",
             e.platform_fee_irr::text          AS "platformFeeIrr",
             e.tax_on_fee_irr::text            AS "taxOnFeeIrr",
             e.net_driver_amount_irr::text     AS "netDriverAmountIrr",
             e.funded_at                       AS "fundedAt",
             e.locked_at                       AS "lockedAt",
             e.released_at                     AS "releasedAt",
             e.refunded_at                     AS "refundedAt",
             e.disputed_at                     AS "disputedAt",
             e.dispute_reason                  AS "disputeReason",
             e.created_at                      AS "createdAt"
        FROM public.escrows e
       WHERE e.id = p_escrow_id
    ) x;

  IF v_escrow IS NULL THEN
    RAISE EXCEPTION 'escrow row is missing' USING ERRCODE = 'P0002';
  END IF;

  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id',                   t.id,
               'purpose',              t.purpose,
               'idempotencyKey',       t.idempotency_key,
               'reversesTransactionId', t.reverses_transaction_id,
               'createdAt',            t.created_at
             )
             ORDER BY t.created_at DESC, t.id DESC
           ),
           '[]'::jsonb
         )
    INTO v_tx
    FROM public.ledger_transactions t
   WHERE t.escrow_id = p_escrow_id;

  SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id',            le.id,
               'transactionId', le.transaction_id,
               'accountCode',   le.account_code::text,
               'entryType',     le.entry_type::text,
               'amountIrr',     le.amount_irr::text,
               'createdAt',     le.created_at
             )
             ORDER BY le.created_at, le.id
           ),
           '[]'::jsonb
         ),
         coalesce(sum(le.amount_irr) FILTER (WHERE le.entry_type = 'debit'), 0)::text,
         coalesce(sum(le.amount_irr) FILTER (WHERE le.entry_type = 'credit'), 0)::text
    INTO v_entries, v_debit, v_credit
    FROM public.ledger_entries le
    JOIN public.ledger_transactions t ON t.id = le.transaction_id
   WHERE t.escrow_id = p_escrow_id;

  RETURN jsonb_build_object(
    'escrow',         v_escrow,
    'transactions',   v_tx,
    'entries',        v_entries,
    'totalDebitIrr',  v_debit,
    'totalCreditIrr', v_credit,
    'balanced',       v_debit = v_credit
  );
END
$function$;

COMMENT ON FUNCTION public.tld_finance_ledger(uuid) IS
  'One escrow with every ledger transaction, every entry and the per-escrow debit/credit totals. 404 (P0002) when the escrow is not visible to the caller. SECURITY INVOKER: RLS decides the rows.';

REVOKE ALL ON FUNCTION public.tld_finance_ledger(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_finance_ledger(uuid) TO authenticated;
