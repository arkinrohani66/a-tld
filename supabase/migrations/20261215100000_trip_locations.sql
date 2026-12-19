-- Migration #32: live trip location sharing. Requires Migrations #1-#31.
--
-- Scope, and nothing beyond it:
--   32A. public.trip_locations — one row per position report, append-only for
--        clients; the latest row per trip is what a map shows.
--   32B. RLS: the trip's driver writes and reads their own reports, the load's
--        shipper reads the trip's reports, staff read what their role covers.
--        A shipper never writes; a driver never reads another trip.
--   32C. tld_trip_location_latest(uuid) — SECURITY DEFINER, one row per trip
--        (the one a map poll reads), same visibility as the table's SELECT.
--
-- The position is recorded as reported by the device. It is not verified
-- against a route and is not a legal proof of the driver's whereabouts.

DO $guard$
BEGIN
  IF to_regclass('public.trips') IS NULL THEN
    RAISE EXCEPTION 'Migration #32 requires Migration #10 (public.trips)';
  END IF;
END;
$guard$;

/* ------------------------------------------------------------------------- */
/* 32A. trip_locations                                                        */
/* ------------------------------------------------------------------------- */

CREATE TABLE IF NOT EXISTS public.trip_locations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id     uuid NOT NULL REFERENCES public.trips (id) ON DELETE CASCADE,
  driver_id   uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  latitude    double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude   double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m  real CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
  heading_deg real CHECK (heading_deg IS NULL OR (heading_deg >= 0 AND heading_deg < 360)),
  speed_mps   real CHECK (speed_mps IS NULL OR speed_mps >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.trip_locations IS
  'Append-only position reports for a trip. One row per report; the latest row per trip is what a map shows. The position is device-reported and not verified against a route.';

COMMENT ON COLUMN public.trip_locations.recorded_at IS
  'The device timestamp of the fix. A client may send it late; ordering reads recorded_at DESC, id DESC so equal timestamps stay stable.';

-- The map poll reads the newest row per trip; the shipper view reads a trip's
-- recent history.
CREATE INDEX IF NOT EXISTS trip_locations_trip_recorded_idx
  ON public.trip_locations (trip_id, recorded_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS trip_locations_driver_idx
  ON public.trip_locations (driver_id);

ALTER TABLE public.trip_locations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.trip_locations FROM PUBLIC;

/**
 * The write guard: only the trip's own driver, on a trip that is actually
 * under way (en_route or arrived), may append a report, and the row must carry
 * that driver and trip. The service-role path (auth.uid() IS NULL) is exempt,
 * like every other guard in this schema.
 */
CREATE OR REPLACE FUNCTION public.tld_trip_locations_guard_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_status public.trip_status;
  v_driver uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'trip locations are append-only';
  END IF;

  SELECT t.trip_status, t.driver_id INTO v_status, v_driver
    FROM public.trips t WHERE t.id = NEW.trip_id;

  IF v_driver IS NULL OR v_driver <> auth.uid() OR NEW.driver_id <> auth.uid() THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'only the trip driver may report a location';
  END IF;

  IF v_status NOT IN ('en_route', 'arrived') THEN
    RAISE EXCEPTION USING ERRCODE = '42501',
      MESSAGE = 'a location is reported only while the trip is under way';
  END IF;

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.tld_trip_locations_guard_write() IS
  'BEFORE INSERT guard for public.trip_locations: the trip driver only, and only while the trip is en_route or arrived. UPDATE and DELETE are refused for clients; the service-role path is exempt.';

REVOKE EXECUTE ON FUNCTION public.tld_trip_locations_guard_write() FROM PUBLIC;

CREATE OR REPLACE TRIGGER tld_trip_locations_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.trip_locations
  FOR EACH ROW EXECUTE FUNCTION public.tld_trip_locations_guard_write();

/* ------------------------------------------------------------------------- */
/* 32B. RLS                                                                   */
/* ------------------------------------------------------------------------- */

-- The driver reads and writes their own trip's reports.
DROP POLICY IF EXISTS trip_locations_select_driver_own ON public.trip_locations;
CREATE POLICY trip_locations_select_driver_own
  ON public.trip_locations
  FOR SELECT
  USING (driver_id = auth.uid());

DROP POLICY IF EXISTS trip_locations_insert_driver_own ON public.trip_locations;
CREATE POLICY trip_locations_insert_driver_own
  ON public.trip_locations
  FOR INSERT
  WITH CHECK (driver_id = auth.uid());

-- The shipper of the load reads the trip's reports (a map poll).
DROP POLICY IF EXISTS trip_locations_select_shipper_load ON public.trip_locations;
CREATE POLICY trip_locations_select_shipper_load
  ON public.trip_locations
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.trips t
       WHERE t.id = trip_locations.trip_id
         AND public.tld_user_owns_load(t.load_id)
    )
  );

-- Staff read what their role covers.
DROP POLICY IF EXISTS trip_locations_select_staff ON public.trip_locations;
CREATE POLICY trip_locations_select_staff
  ON public.trip_locations
  FOR SELECT
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin', 'finance_admin', 'dispute_arbitrator')
    AND public.tld_current_user_role_status() = 'active'
  );

GRANT SELECT, INSERT ON public.trip_locations TO authenticated;

/* ------------------------------------------------------------------------- */
/* 32C. the one-row map poll                                                  */
/* ------------------------------------------------------------------------- */

-- Deliberately SECURITY INVOKER (the default): the helper must run with the
-- caller's privileges so the table's RLS decides what they see. A definer
-- helper would bypass RLS and show every location to every authenticated user.
CREATE OR REPLACE FUNCTION public.tld_trip_location_latest(p_trip_id uuid)
RETURNS TABLE (
  latitude    double precision,
  longitude   double precision,
  accuracy_m  real,
  heading_deg real,
  speed_mps   real,
  recorded_at timestamptz
)
LANGUAGE sql
STABLE
SET search_path = public
AS $function$
  SELECT l.latitude, l.longitude, l.accuracy_m, l.heading_deg, l.speed_mps, l.recorded_at
    FROM public.trip_locations l
   WHERE l.trip_id = p_trip_id
   ORDER BY l.recorded_at DESC, l.id DESC
   LIMIT 1
$function$;

COMMENT ON FUNCTION public.tld_trip_location_latest(uuid) IS
  'The newest location report of one trip, for a map poll. SECURITY INVOKER on purpose: the table RLS decides what the caller sees (the trip driver, the load shipper, or staff).';

REVOKE EXECUTE ON FUNCTION public.tld_trip_location_latest(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tld_trip_location_latest(uuid) TO authenticated;
