-- Migration #35: automatic matching at publish. Requires Migrations #1-#34.
--
-- When a load becomes `posted`, the platform notifies every driver whose
-- approved, matching-enabled vehicle can actually carry it. This is the
-- "تخصیص خودکار" step: the shipper never picks a driver by hand for the first
-- contact; the matching rule of #13/#14 decides who hears about the load.
--
-- Scope:
--   35A. tld_load_dispatch(uuid) — SECURITY DEFINER: for one posted load,
--        enqueue one outbox notification per eligible driver, idempotently.
--   35B. tld_loads_dispatch_on_publish() + trigger: the dispatch runs in the
--        same transaction as the publish, so load and notification commit or
--        roll back together (the outbox pattern).
--
-- The match itself is never re-implemented here: each candidate pair is
-- checked with public.tld_offer_matching_violation(load, vehicle, trailer).

DO $guard$
BEGIN
  IF to_regprocedure('public.tld_offer_matching_violation(uuid, uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'Migration #35 requires Migration #14 (tld_offer_matching_violation)';
  END IF;
  IF to_regprocedure('public.tld_outbox_enqueue(text, uuid, jsonb, text)') IS NULL THEN
    RAISE EXCEPTION 'Migration #35 requires Migration #30 (tld_outbox_enqueue)';
  END IF;
END;
$guard$;

-- ------------------------------------------------------------------------- --
-- 35A. the dispatch
-- ------------------------------------------------------------------------- --

CREATE OR REPLACE FUNCTION public.tld_load_dispatch(p_load_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_load   public.loads;
  v_pair   record;
  v_count  integer := 0;
BEGIN
  SELECT * INTO v_load FROM public.loads WHERE id = p_load_id;
  IF NOT FOUND OR v_load.load_status <> 'posted' THEN
    RETURN 0;
  END IF;

  -- One notification per driver, not per vehicle: the candidate set is the
  -- matching-enabled approved vehicles, deduplicated by their owner.
  FOR v_pair IN
    SELECT DISTINCT ON (v.owner_id) v.owner_id, v.id AS vehicle_id
      FROM public.vehicles v
     WHERE v.vehicle_status = 'approved'
       AND v.freight_matching_enabled
       AND public.tld_offer_matching_violation(p_load_id, v.id, NULL) IS NULL
     ORDER BY v.owner_id, v.id
  LOOP
    PERFORM public.tld_outbox_enqueue(
      'load_match',
      v_pair.owner_id,
      jsonb_build_object(
        'body', 'بار جدیدی مناسب ناوگان شما منتشر شد.',
        'kind', 'load_match',
        'loadId', p_load_id
      ),
      'load_match:' || p_load_id || ':' || v_pair.owner_id
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.tld_load_dispatch(uuid) IS
  'Enqueues one load_match notification per driver with an eligible vehicle for a posted load. Idempotent by the outbox key load_match:<load>:<driver>. Returns the number of drivers notified.';

REVOKE EXECUTE ON FUNCTION public.tld_load_dispatch(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_load_dispatch(uuid) TO authenticated;

-- ------------------------------------------------------------------------- --
-- 35B. the trigger: dispatch in the publish transaction
-- ------------------------------------------------------------------------- --

CREATE OR REPLACE FUNCTION public.tld_loads_dispatch_on_publish()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NEW.load_status = 'posted' AND OLD.load_status IS DISTINCT FROM 'posted' THEN
    PERFORM public.tld_load_dispatch(NEW.id);
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_loads_dispatch_on_publish() IS
  'AFTER UPDATE trigger body: dispatches a load once, on the transition into posted, in the same transaction.';

REVOKE EXECUTE ON FUNCTION public.tld_loads_dispatch_on_publish() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_loads_dispatch_on_publish ON public.loads;
CREATE TRIGGER tld_loads_dispatch_on_publish
  AFTER UPDATE OF load_status ON public.loads
  FOR EACH ROW EXECUTE FUNCTION public.tld_loads_dispatch_on_publish();
