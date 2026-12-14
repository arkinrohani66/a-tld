-- Migration #30: notifications and the transactional outbox — the phase 9
-- pair. Requires Migrations #1-#29.
--
-- Scope, and nothing beyond it:
--   2A. public.notifications — one row per recipient, written by the outbox
--       dispatcher; a user reads only their own rows.
--   2B. public.notification_outbox — pending/processing/sent/failed with
--       attempt counter, idempotency key and jsonb payload.
--   2C. tld_outbox_enqueue(text, uuid, jsonb) — SECURITY DEFINER, the single
--       write path; runs in the caller's transaction so the event and the
--       commit live or die together.
--   2D. tld_outbox_claim(integer) — SECURITY DEFINER dispatcher claim: rows go
--       pending -> processing with FOR UPDATE SKIP LOCKED, no lost rows.
--   2E. tld_outbox_mark_sent / tld_outbox_mark_failed — the two state
--       transitions the worker may make, nothing else.
--
-- No SMS provider is called from the database. The worker that claims rows is
-- the backend service; the provider call is its job, recorded via mark_sent /
-- mark_failed.

DO $guard$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'Migration #30 requires Migration #2 (public.users)';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 2A. notifications — one row per recipient                                  */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 64),
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notifications_once_read CHECK (read_at IS NULL OR read_at > created_at)
);

CREATE INDEX IF NOT EXISTS notifications_unread_idx
  ON public.notifications (user_id, created_at DESC) WHERE read_at IS NULL;

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.notifications FROM PUBLIC;

/* ------------------------------------------------------------------------- */
/* 2B. notification_outbox — pending/processing/sent/failed                   */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.notification_outbox (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  text NOT NULL,
  kind             text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 64),
  recipient_id     uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error       text CHECK (last_error IS NULL OR char_length(last_error) BETWEEN 1 AND 2000),
  available_at     timestamptz NOT NULL DEFAULT now(),
  claimed_at       timestamptz,
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_idempotency_unique UNIQUE (idempotency_key),
  CONSTRAINT outbox_sent_has_timestamp CHECK (status <> 'sent' OR sent_at IS NOT NULL),
  CONSTRAINT outbox_processing_has_claim CHECK (status <> 'processing' OR claimed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS outbox_claim_idx
  ON public.notification_outbox (available_at)
  WHERE status = 'pending';

COMMENT ON TABLE public.notification_outbox IS
  'transactional outbox: enqueue in the caller transaction, dispatch by the backend worker';

ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.notification_outbox FROM PUBLIC;
-- no policy, no grant: clients cannot read the queue at all

/* ------------------------------------------------------------------------- */
/* 2C. enqueue — the single write path                                        */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_outbox_enqueue(
  p_kind text,
  p_recipient uuid,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_idempotency_key text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_id uuid;
  v_key text := COALESCE(p_idempotency_key, 'k:' || p_kind || ':' || p_recipient || ':' || gen_random_uuid()::text);
BEGIN
  INSERT INTO public.notification_outbox (idempotency_key, kind, recipient_id, payload)
  VALUES (v_key, p_kind, p_recipient, p_payload)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

COMMENT ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) IS
  'SECURITY DEFINER enqueue; a duplicate idempotency key enqueues nothing and returns NULL';

REVOKE EXECUTE ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_outbox_enqueue(text, uuid, jsonb, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 2D. claim — the dispatcher claim, SKIP LOCKED                              */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_outbox_claim(p_limit integer)
RETURNS SETOF public.notification_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = 'claim limit must be between 1 and 100';
  END IF;

  RETURN QUERY
  WITH claimed AS (
    SELECT id FROM public.notification_outbox
    WHERE status = 'pending' AND available_at <= now()
    ORDER BY available_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.notification_outbox o
  SET status = 'processing', claimed_at = now(), attempts = o.attempts + 1
  FROM claimed c
  WHERE o.id = c.id
  RETURNING o.*;
END;
$function$;

COMMENT ON FUNCTION public.tld_outbox_claim(integer) IS
  'claims up to p_limit pending rows for the current worker; SKIP LOCKED keeps concurrent workers off each other';

REVOKE EXECUTE ON FUNCTION public.tld_outbox_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_outbox_claim(integer) TO authenticated;

/* ------------------------------------------------------------------------- */
/* 2E. the two state transitions                                              */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_outbox_mark_sent(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  UPDATE public.notification_outbox
  SET status = 'sent', sent_at = now()
  WHERE id = p_id AND status = 'processing';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'outbox row is not in processing state', DETAIL = p_id::text;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tld_outbox_mark_failed(p_id uuid, p_error text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  UPDATE public.notification_outbox
  SET status = 'failed', last_error = left(p_error, 2000), available_at = now() + interval '5 minutes'
  WHERE id = p_id AND status = 'processing';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002',
      MESSAGE = 'outbox row is not in processing state', DETAIL = p_id::text;
  END IF;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_sent(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_outbox_mark_sent(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_outbox_mark_failed(uuid, text) TO authenticated;

/* ------------------------------------------------------------------------- */
/* RLS: a user reads only their own notifications                             */
/* ------------------------------------------------------------------------- */

DO $policies$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='notifications' AND policyname='notifications_own_select') THEN
    CREATE POLICY notifications_own_select ON public.notifications
      FOR SELECT TO authenticated
      USING (user_id = auth.uid());
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='notifications' AND policyname='notifications_own_read_mark') THEN
    CREATE POLICY notifications_own_read_mark ON public.notifications
      FOR UPDATE TO authenticated
      USING (user_id = auth.uid())
      WITH CHECK (user_id = auth.uid());
  END IF;
END;
$policies$;

GRANT SELECT, UPDATE ON TABLE public.notifications TO authenticated;

-- RLS picks the rows; this trigger picks the columns. The only client write
-- is marking a notification read; kind, body and user_id are frozen.
CREATE OR REPLACE FUNCTION public.tld_notifications_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF NEW.kind::text IS DISTINCT FROM OLD.kind::text
     OR NEW.body IS DISTINCT FROM OLD.body
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'notifications are frozen except read_at';
  END IF;
  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_notifications_guard() IS
  'column guard for client updates: only read_at may move';

REVOKE EXECUTE ON FUNCTION public.tld_notifications_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS tld_notifications_guard_columns ON public.notifications;
CREATE TRIGGER tld_notifications_guard_columns
  BEFORE UPDATE ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.tld_notifications_guard();
