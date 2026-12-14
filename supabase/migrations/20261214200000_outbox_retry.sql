-- Migration #31 — outbox retry actually retries.
--
-- #30 wrote `tld_outbox_mark_failed` as `status = 'failed'` with
-- `available_at = now() + 5 minutes`, but `tld_outbox_claim` only ever reads
-- `status = 'pending'`. A failed dispatch was therefore parked forever: the
-- backoff timestamp was dead weight and a transient error (SMS provider blip)
-- lost the notification without any retry.
--
-- The two states now mean what their names say:
--   pending — will be claimed again, no earlier than available_at
--   failed  — attempts are exhausted; nothing claims it again
--
-- The attempt counter already lives in `attempts` (incremented by claim), so
-- the decision needs no new column. MAX_OUTBOX_ATTEMPTS = 5: five claims, and
-- the fifth failure is final.

CREATE OR REPLACE FUNCTION public.tld_outbox_mark_failed(p_id uuid, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_attempts integer;
BEGIN
  SELECT attempts INTO v_attempts
  FROM public.notification_outbox
  WHERE id = p_id AND status = 'processing'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'outbox row is not in processing state', DETAIL = p_id::text;
  END IF;

  UPDATE public.notification_outbox
  SET status = CASE WHEN v_attempts >= 5 THEN 'failed' ELSE 'pending' END,
      last_error = left(p_error, 2000),
      available_at = now() + interval '5 minutes',
      claimed_at = CASE WHEN v_attempts >= 5 THEN claimed_at ELSE NULL END
  WHERE id = p_id;
END;
$function$;

COMMENT ON FUNCTION public.tld_outbox_mark_failed(uuid, text) IS
  'returns the row to pending with a five minute backoff until five attempts are spent, then parks it as failed';

REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) TO authenticated;
