-- Migration #12: ledger — append-only double-entry ledger attached to escrows.
-- Requires Migrations #1-#11.
-- Purposes: funding and release only; reversal is a correction mechanism. No refund/dispute
-- accounting (contracts has no builder). No dispute/wallet/payout/PSP/settlement objects.
-- No policy on pre-existing tables. No cascade into escrows/trips/loads/offers.
--
-- Safe to apply twice: DO-block guards on pg_constraint, pg_policies and pg_indexes,
-- CREATE OR REPLACE for functions, DROP TRIGGER IF EXISTS + CREATE for triggers.

/* ------------------------------------------------------------------------- */
/* 12A. ledger_transactions (header)                                          */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.ledger_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  escrow_id uuid NOT NULL REFERENCES public.escrows(id) ON DELETE RESTRICT,
  purpose text NOT NULL,
  idempotency_key text NOT NULL,
  reverses_transaction_id uuid REFERENCES public.ledger_transactions(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE public.ledger_transactions IS
  'One header per posting event. A header with reverses_transaction_id set is a correcting reversal of that transaction. Parties are not denormalised because only finance_admin and super_admin read the ledger, so no policy joins another table.';

COMMENT ON COLUMN public.ledger_transactions.id IS
  'Database counterpart of the contracts transaction ref; entries join to it by transaction_id, mirroring the transactionRef grouping that assertLedgerBalanced enforces in TypeScript.';

COMMENT ON COLUMN public.ledger_transactions.idempotency_key IS
  'Backend de-duplication key for the posting request, not an accounting reference, and never used for grouping.';

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ledger_tx_purpose_valid'
      AND conrelid = 'public.ledger_transactions'::regclass
  ) THEN
    ALTER TABLE public.ledger_transactions
      ADD CONSTRAINT ledger_tx_purpose_valid
      CHECK (purpose IN ('funding', 'release'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ledger_tx_metadata_object'
      AND conrelid = 'public.ledger_transactions'::regclass
  ) THEN
    ALTER TABLE public.ledger_transactions
      ADD CONSTRAINT ledger_tx_metadata_object
      CHECK (jsonb_typeof(metadata) = 'object');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ledger_tx_no_self_reverse'
      AND conrelid = 'public.ledger_transactions'::regclass
  ) THEN
    ALTER TABLE public.ledger_transactions
      ADD CONSTRAINT ledger_tx_no_self_reverse
      CHECK (reverses_transaction_id IS NULL OR reverses_transaction_id <> id);
  END IF;
END $guard$;

/* ------------------------------------------------------------------------- */
/* 12B. ledger_entries (lines)                                               */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES public.ledger_transactions(id) ON DELETE RESTRICT,
  account_code public.ledger_account_code NOT NULL,
  entry_type public.ledger_entry_type NOT NULL,
  amount_irr int8 NOT NULL,
  currency public.currency NOT NULL DEFAULT 'irr',
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON COLUMN public.ledger_entries.amount_irr IS
  'Rials as int8, bounded by the balance against the escrow snapshot. 0 is a valid line: a zero-fee release emits a 0-amount platform_fee_revenue credit.';

-- The amount check is >= 0, not > 0. A zero-fee release legitimately emits a
-- 0-amount platform_fee_revenue credit; a > 0 check would reject valid contract output.
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ledger_entry_amount_nonnegative'
      AND conrelid = 'public.ledger_entries'::regclass
  ) THEN
    ALTER TABLE public.ledger_entries
      ADD CONSTRAINT ledger_entry_amount_nonnegative
      CHECK (amount_irr >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ledger_entry_currency_irr'
      AND conrelid = 'public.ledger_entries'::regclass
  ) THEN
    ALTER TABLE public.ledger_entries
      ADD CONSTRAINT ledger_entry_currency_irr
      CHECK (currency = 'irr');
  END IF;
END $guard$;

/* ------------------------------------------------------------------------- */
/* 12C. Indexes                                                              */
/* ------------------------------------------------------------------------- */

CREATE INDEX IF NOT EXISTS ledger_tx_escrow_id_idx
  ON public.ledger_transactions (escrow_id);

CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_idempotency_key_uniq
  ON public.ledger_transactions (idempotency_key);

-- Excludes reversals so a funding and its reversal can coexist.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_one_per_purpose_uniq
  ON public.ledger_transactions (escrow_id, purpose)
  WHERE reverses_transaction_id IS NULL;

-- Blocks a double reversal of the same transaction.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_tx_reverses_uniq
  ON public.ledger_transactions (reverses_transaction_id)
  WHERE reverses_transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ledger_entries_transaction_id_idx
  ON public.ledger_entries (transaction_id);

CREATE INDEX IF NOT EXISTS ledger_entries_account_code_idx
  ON public.ledger_entries (account_code);

/* ------------------------------------------------------------------------- */
/* 12D. Read-only escrow snapshot                                            */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_ledger_escrow_snapshot(p_escrow_id uuid)
RETURNS TABLE (
  escrow_status public.escrow_status,
  gross_amount_irr int8,
  platform_fee_irr int8,
  tax_on_fee_irr int8,
  net_driver_amount_irr int8,
  funded_at timestamptz,
  released_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
  SELECT e.escrow_status,
         e.gross_amount_irr,
         e.platform_fee_irr,
         e.tax_on_fee_irr,
         e.net_driver_amount_irr,
         e.funded_at,
         e.released_at
    FROM public.escrows e
   WHERE e.id = p_escrow_id;
$function$;

COMMENT ON FUNCTION public.tld_ledger_escrow_snapshot(uuid) IS
  'Single read of the escrow snapshot used by the deferred balance trigger; never called from a policy.';

/* ------------------------------------------------------------------------- */
/* 12E. Append-only and truncate guards (no bypass)                          */
/* ------------------------------------------------------------------------- */

-- This guard binds every normal caller including the service role, which has neither
-- superuser nor BYPASSRLS over triggers. However a database superuser can disable row
-- triggers with SET session_replication_role = 'replica', so the deployment must never
-- run the application with a superuser role. This cannot be enforced in SQL.
CREATE OR REPLACE FUNCTION public.tld_ledger_guard_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'ledger rows are append-only; correct with a reversal transaction';
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_ledger_guard_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '42501',
    MESSAGE = 'ledger tables cannot be truncated';
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 12F. Backend-only write guard (bypass-first)                              */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_ledger_guard_write()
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
    MESSAGE = 'ledger writes are backend-controlled';
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 12G. Header-insert validation (immediate)                                 */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_ledger_assert_transaction()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_original public.ledger_transactions;
BEGIN
  IF NEW.reverses_transaction_id IS NULL THEN
    -- purpose is already restricted to the two-value set by ledger_tx_purpose_valid;
    -- the deferred trigger enforces totals and status against the final state.
    RETURN NEW;
  END IF;

  SELECT * INTO v_original
    FROM public.ledger_transactions
   WHERE id = NEW.reverses_transaction_id;

  IF NOT FOUND THEN
    -- Let the foreign key raise 23503 for an unknown target.
    RETURN NEW;
  END IF;

  IF v_original.reverses_transaction_id IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'cannot reverse a reversal';
  END IF;

  IF NEW.escrow_id IS DISTINCT FROM v_original.escrow_id THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a reversal must target the same escrow';
  END IF;

  RETURN NEW;
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 12H. Deferred balance, escrow-total and reversal-mirror trigger            */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_ledger_assert_balanced()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_header public.ledger_transactions;
  v_snapshot record;
  v_debit int8 := 0;
  v_credit int8 := 0;
  v_count int;
  v_shipper int8 := 0;
  v_driver int8 := 0;
  v_fee int8 := 0;
  v_tax int8 := 0;
  v_other int8 := 0;
BEGIN
  SELECT * INTO v_header
    FROM public.ledger_transactions
   WHERE id = NEW.transaction_id;

  SELECT coalesce(sum(amount_irr) FILTER (WHERE entry_type = 'debit'), 0),
         coalesce(sum(amount_irr) FILTER (WHERE entry_type = 'credit'), 0)
    INTO v_debit, v_credit
    FROM public.ledger_entries
   WHERE transaction_id = NEW.transaction_id;

  IF v_debit <> v_credit THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'ledger transaction is not balanced';
  END IF;

  IF v_header.reverses_transaction_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
        FROM (
          SELECT account_code, entry_type, amount_irr, count(*) AS line_count
            FROM public.ledger_entries
           WHERE transaction_id = NEW.transaction_id
           GROUP BY account_code, entry_type, amount_irr
        ) mirrored
        FULL JOIN (
          SELECT account_code,
                 (CASE WHEN entry_type = 'debit' THEN 'credit' ELSE 'debit' END)::public.ledger_entry_type
                   AS entry_type,
                 amount_irr,
                 count(*) AS line_count
            FROM public.ledger_entries
           WHERE transaction_id = v_header.reverses_transaction_id
           GROUP BY account_code, entry_type, amount_irr
        ) original
          ON original.account_code = mirrored.account_code
         AND original.entry_type = mirrored.entry_type
         AND original.amount_irr = mirrored.amount_irr
       WHERE mirrored.line_count IS NULL
          OR original.line_count IS NULL
          OR mirrored.line_count <> original.line_count
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'a reversal must mirror the original transaction';
    END IF;

    RETURN NULL;
  END IF;

  SELECT * INTO v_snapshot
    FROM public.tld_ledger_escrow_snapshot(v_header.escrow_id);

  IF v_snapshot IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'ledger transaction has no escrow snapshot';
  END IF;

  IF v_header.purpose = 'funding' THEN
    IF v_snapshot.funded_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'funding entries must match the escrow gross';
    END IF;

    SELECT count(*) INTO v_count
      FROM public.ledger_entries
     WHERE transaction_id = NEW.transaction_id;

    IF v_count <> 2
       OR v_debit <> v_snapshot.gross_amount_irr
       OR EXISTS (
         SELECT 1
           FROM public.ledger_entries e
          WHERE e.transaction_id = NEW.transaction_id
            AND NOT (
                 (e.entry_type = 'debit'
                  AND e.account_code = 'escrow_cash'
                  AND e.amount_irr = v_snapshot.gross_amount_irr)
              OR (e.entry_type = 'credit'
                  AND e.account_code = 'shipper_escrow_liability'
                  AND e.amount_irr = v_snapshot.gross_amount_irr)
            )
       ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'funding entries must match the escrow gross';
    END IF;

    RETURN NULL;
  END IF;

  -- purpose = 'release'
  SELECT coalesce(sum(amount_irr) FILTER (
           WHERE entry_type = 'debit' AND account_code = 'shipper_escrow_liability'), 0),
         coalesce(sum(amount_irr) FILTER (
           WHERE entry_type = 'credit' AND account_code = 'driver_payable'), 0),
         coalesce(sum(amount_irr) FILTER (
           WHERE entry_type = 'credit' AND account_code = 'platform_fee_revenue'), 0),
         coalesce(sum(amount_irr) FILTER (
           WHERE entry_type = 'credit' AND account_code = 'tax_payable'), 0),
         coalesce(sum(amount_irr) FILTER (
           WHERE NOT (
                (entry_type = 'debit' AND account_code = 'shipper_escrow_liability')
             OR (entry_type = 'credit'
                 AND account_code IN ('driver_payable', 'platform_fee_revenue', 'tax_payable'))
           )), 0)
    INTO v_shipper, v_driver, v_fee, v_tax, v_other
    FROM public.ledger_entries
   WHERE transaction_id = NEW.transaction_id;

  IF v_snapshot.released_at IS NULL
     OR v_snapshot.escrow_status <> 'released'
     OR v_shipper <> v_snapshot.gross_amount_irr
     OR v_driver <> v_snapshot.net_driver_amount_irr
     OR v_fee <> v_snapshot.platform_fee_irr
     OR v_tax <> v_snapshot.tax_on_fee_irr
     OR v_other <> 0 THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'release entries must match the escrow snapshot';
  END IF;

  RETURN NULL;
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 12I. Deferred non-empty header trigger                                    */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_ledger_assert_header_nonempty()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.ledger_entries WHERE transaction_id = NEW.id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = 'a ledger transaction must have at least one entry';
  END IF;

  RETURN NULL;
END;
$function$;

/* ------------------------------------------------------------------------- */
/* 12J. Triggers                                                             */
/* ------------------------------------------------------------------------- */

DROP TRIGGER IF EXISTS tld_ledger_transactions_guard_write ON public.ledger_transactions;
CREATE TRIGGER tld_ledger_transactions_guard_write
  BEFORE INSERT ON public.ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_guard_write();

DROP TRIGGER IF EXISTS tld_ledger_transactions_assert_transaction ON public.ledger_transactions;
CREATE TRIGGER tld_ledger_transactions_assert_transaction
  BEFORE INSERT ON public.ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_assert_transaction();

DROP TRIGGER IF EXISTS tld_ledger_transactions_append_only ON public.ledger_transactions;
CREATE TRIGGER tld_ledger_transactions_append_only
  BEFORE UPDATE OR DELETE ON public.ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_guard_append_only();

DROP TRIGGER IF EXISTS tld_ledger_transactions_no_truncate ON public.ledger_transactions;
CREATE TRIGGER tld_ledger_transactions_no_truncate
  BEFORE TRUNCATE ON public.ledger_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION public.tld_ledger_guard_truncate();

DROP TRIGGER IF EXISTS tld_ledger_transactions_header_nonempty ON public.ledger_transactions;
CREATE CONSTRAINT TRIGGER tld_ledger_transactions_header_nonempty
  AFTER INSERT ON public.ledger_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_assert_header_nonempty();

DROP TRIGGER IF EXISTS tld_ledger_entries_guard_write ON public.ledger_entries;
CREATE TRIGGER tld_ledger_entries_guard_write
  BEFORE INSERT ON public.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_guard_write();

DROP TRIGGER IF EXISTS tld_ledger_entries_append_only ON public.ledger_entries;
CREATE TRIGGER tld_ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_guard_append_only();

DROP TRIGGER IF EXISTS tld_ledger_entries_no_truncate ON public.ledger_entries;
CREATE TRIGGER tld_ledger_entries_no_truncate
  BEFORE TRUNCATE ON public.ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.tld_ledger_guard_truncate();

DROP TRIGGER IF EXISTS tld_ledger_entries_assert_balanced ON public.ledger_entries;
CREATE CONSTRAINT TRIGGER tld_ledger_entries_assert_balanced
  AFTER INSERT ON public.ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.tld_ledger_assert_balanced();

/* ------------------------------------------------------------------------- */
/* 12K. RLS, SELECT only, staff-restricted                                   */
/* ------------------------------------------------------------------------- */

-- All ledger writes arrive through the owner/service-role path, and there is deliberately
-- no INSERT policy. Forcing RLS would subject the application role (which has neither
-- superuser nor BYPASSRLS) to the policy set and make every legitimate backend posting
-- fail, while giving nothing against a superuser or a BYPASSRLS role.
ALTER TABLE public.ledger_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ledger_transactions'
      AND policyname = 'ledger_tx_select_finance'
  ) THEN
    CREATE POLICY ledger_tx_select_finance ON public.ledger_transactions
      FOR SELECT
      USING (
        public.tld_current_user_role() IN ('super_admin', 'finance_admin')
        AND public.tld_current_user_role_status() = 'active'
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'ledger_entries'
      AND policyname = 'ledger_entries_select_finance'
  ) THEN
    CREATE POLICY ledger_entries_select_finance ON public.ledger_entries
      FOR SELECT
      USING (
        public.tld_current_user_role() IN ('super_admin', 'finance_admin')
        AND public.tld_current_user_role_status() = 'active'
      );
  END IF;
END $guard$;

/* ------------------------------------------------------------------------- */
/* 12L. Privileges                                                           */
/* ------------------------------------------------------------------------- */

GRANT SELECT ON public.ledger_transactions, public.ledger_entries TO authenticated;

REVOKE EXECUTE ON FUNCTION public.tld_ledger_escrow_snapshot(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_guard_append_only() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_guard_truncate() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_guard_write() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_assert_transaction() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_assert_balanced() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tld_ledger_assert_header_nonempty() FROM PUBLIC;
