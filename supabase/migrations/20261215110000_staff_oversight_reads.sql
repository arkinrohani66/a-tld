-- Migration #33: staff read access for the admin panel's notification feed.
-- Requires Migrations #1-#32.
--
-- Scope, and nothing beyond it:
--   33A. notifications gets a staff SELECT policy. A recipient's own policy
--        (Migration #30) is unchanged; staff now also see every row, which is
--        what an operations screen needs.
--
-- Deliberately NOT touched:
--   - audit_log keeps Migration #29's policy exactly (role check, no status),
--     because #29 pins that a suspended admin still reads history.
--   - notification_outbox stays backend-only, because #30 pins that clients
--     have no grant and no policy on the queue. The worker is the only reader.
--
-- No write is granted to any staff role.

DO $guard$
BEGIN
  IF to_regclass('public.notifications') IS NULL THEN
    RAISE EXCEPTION 'Migration #33 requires Migration #30 (public.notifications)';
  END IF;
END;
$guard$;

-- ------------------------------------------------------------------------- --
-- 33A. notifications: staff read every row
-- ------------------------------------------------------------------------- --

DROP POLICY IF EXISTS notifications_staff_select ON public.notifications;
CREATE POLICY notifications_staff_select ON public.notifications
  FOR SELECT TO authenticated
  USING (
    public.tld_current_user_role() IN ('super_admin', 'ops_admin')
    AND public.tld_current_user_role_status() = 'active'
  );
