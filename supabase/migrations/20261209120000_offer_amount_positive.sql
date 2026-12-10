-- Migration #19: offers.amount_irr must be strictly positive.
--
-- #8 shipped offers_amount_nonnegative (amount_irr >= 0), so a zero-rial offer
-- could be stored: the database accepted what the API's validator also let
-- through (/^[0-9]+$/ with no lower bound). A bid of zero is not a price, so the
-- invariant belongs in the database, where every writer has to obey it.
--
-- This migration adds a stricter named CHECK and leaves offers_amount_nonnegative
-- in place: removing it would change #8's frozen surface and break the suites that
-- assert its definition (08_migration_08_offers, 12_migration_12_ledger). When two
-- CHECKs conflict the stricter one wins.
--
-- It is re-appliable and never rewrites data. If the table already holds a
-- non-positive amount, the migration stops with a named error instead of deleting
-- or editing a bid; that row needs a product decision, not a silent repair.

DO $$
DECLARE
  v_offenders bigint;
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'offers'
       AND c.conname = 'offers_amount_strictly_positive'
  ) THEN
    RETURN;
  END IF;

  SELECT count(*) INTO v_offenders
    FROM public.offers
   WHERE amount_irr <= 0;

  IF v_offenders > 0 THEN
    RAISE EXCEPTION
      'migration 19 cannot require offers.amount_irr > 0: % offer row(s) hold a non-positive amount',
      v_offenders
      USING ERRCODE = '23514',
            HINT = 'Resolve those rows (product decision) and rerun the migration; it never edits or deletes an offer.';
  END IF;

  ALTER TABLE public.offers
    ADD CONSTRAINT offers_amount_strictly_positive CHECK (amount_irr > 0);

  -- ADD CONSTRAINT validates by default; the explicit VALIDATE keeps the intent
  -- readable and is a no-op once the constraint is valid.
  ALTER TABLE public.offers
    VALIDATE CONSTRAINT offers_amount_strictly_positive;
END;
$$;

COMMENT ON CONSTRAINT offers_amount_strictly_positive ON public.offers IS
  'Every offer must carry a strictly positive amount in rials. Migration #19.';
