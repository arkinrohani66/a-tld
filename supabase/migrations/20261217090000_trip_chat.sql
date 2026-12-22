-- Migration #34: the live chat between a trip's shipper and driver.
-- Requires Migrations #1-#33.
--
-- Scope, and nothing beyond it:
--   34A. public.trip_messages — append-only chat rows for one trip.
--   34B. RLS: only the trip's two parties read and write; staff read.
--   34C. tld_trip_messages_guard_write() — the sender is the caller, the body
--        is bounded, and UPDATE/DELETE are refused for clients.
--
-- Chat is scoped to a trip on purpose: a load alone has no counterpart yet,
-- and a trip is the unit both parties can prove membership of.

DO $guard$
BEGIN
  IF to_regclass('public.trips') IS NULL THEN
    RAISE EXCEPTION 'Migration #34 requires Migration #10 (public.trips)';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 34A. trip_messages                                                         */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.trip_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id    uuid NOT NULL REFERENCES public.trips (id) ON DELETE CASCADE,
  sender_id  uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.trip_messages IS
  'Append-only chat between the shipper and the driver of one trip. Read order is (created_at, id); a client never edits or deletes a message.';

CREATE INDEX IF NOT EXISTS trip_messages_trip_created_idx
  ON public.trip_messages (trip_id, created_at, id);

ALTER TABLE public.trip_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.trip_messages FROM PUBLIC;

/* ------------------------------------------------------------------------- */
/* 34B. the write guard                                                       */
/* ------------------------------------------------------------------------- */

CREATE OR REPLACE FUNCTION public.tld_trip_messages_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_driver uuid;
  v_shipper uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip messages are append-only';
  END IF;

  SELECT t.driver_id, l.shipper_id INTO v_driver, v_shipper
    FROM public.trips t JOIN public.loads l ON l.id = t.load_id
   WHERE t.id = NEW.trip_id;

  IF NEW.sender_id <> auth.uid() OR (v_driver IS DISTINCT FROM auth.uid() AND v_shipper IS DISTINCT FROM auth.uid()) THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'only the trip parties may send a message';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_trip_messages_guard_write() IS
  'BEFORE INSERT guard for public.trip_messages: the sender is the caller and the caller is the trip driver or the load shipper. UPDATE and DELETE are refused for clients; the service-role path is exempt.';

REVOKE EXECUTE ON FUNCTION public.tld_trip_messages_guard_write() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_trip_messages_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.trip_messages
  FOR EACH ROW EXECUTE FUNCTION public.tld_trip_messages_guard_write();

/* ------------------------------------------------------------------------- */
/* 34C. RLS: the two parties, plus staff reads                                 */
/* ------------------------------------------------------------------------- */

DROP POLICY IF EXISTS trip_messages_select_parties ON public.trip_messages;
CREATE POLICY trip_messages_select_parties
  ON public.trip_messages
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.trips t JOIN public.loads l ON l.id = t.load_id
       WHERE t.id = trip_messages.trip_id
         AND (t.driver_id = auth.uid() OR l.shipper_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS trip_messages_insert_parties ON public.trip_messages;
CREATE POLICY trip_messages_insert_parties
  ON public.trip_messages
  FOR INSERT
  WITH CHECK (sender_id = auth.uid());

DROP POLICY IF EXISTS trip_messages_select_staff ON public.trip_messages;
CREATE POLICY trip_messages_select_staff
  ON public.trip_messages
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

GRANT SELECT, INSERT ON public.trip_messages TO authenticated;
