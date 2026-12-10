-- Migration #1: core extensions, enum types and base helper functions.
--
-- Source of truth: @tld/contracts (packages/contracts/src/enums.ts).
-- Every enum below mirrors one TypeScript enum one-to-one: same labels, same
-- declaration order, same count (21 types / 96 labels). TldErrorCode is an
-- application/API error enum and is deliberately NOT persisted as a type.
--
-- Scope of this migration: extensions, enum types, three base helpers and
-- their comments only. No tables, no RLS, no policies, no seed data, no
-- product validators, no money columns or domains.
--
-- Forward-only: there is no down migration.
-- Tested only against local in-process PGlite/WASM, never against the
-- remote Supabase project.

-- ---------------------------------------------------------------------------
-- 1. Extensions
-- ---------------------------------------------------------------------------

-- gen_random_uuid() for future primary keys.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- case-insensitive text for future email columns.
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- 2. Enum types (21)
--
-- PostgreSQL has no CREATE TYPE IF NOT EXISTS, so every creation is guarded by
-- a catalog check inside a DO block. Re-applying this file is a no-op for the
-- enums and never reorders or duplicates labels.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'user_role'
  ) THEN
    CREATE TYPE public.user_role AS ENUM (
      'driver',
      'individual_shipper',
      'company_shipper',
      'super_admin',
      'ops_admin',
      'finance_admin',
      'dispute_arbitrator'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'user_role_status'
  ) THEN
    CREATE TYPE public.user_role_status AS ENUM (
      'active',
      'suspended',
      'revoked'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'kyc_status'
  ) THEN
    CREATE TYPE public.kyc_status AS ENUM (
      'pending',
      'under_review',
      'approved',
      'rejected',
      'expired'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'plate_type'
  ) THEN
    CREATE TYPE public.plate_type AS ENUM (
      'public',
      'private',
      'other'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'vehicle_type'
  ) THEN
    CREATE TYPE public.vehicle_type AS ENUM (
      'tractor_unit',
      'truck_10w',
      'truck_6w',
      'truck_single_axle',
      'truck_double_axle',
      'trailer',
      'semi_trailer'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'vehicle_status'
  ) THEN
    CREATE TYPE public.vehicle_status AS ENUM (
      'pending_docs',
      'under_review',
      'approved',
      'suspended',
      'retired'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'load_status'
  ) THEN
    CREATE TYPE public.load_status AS ENUM (
      'draft',
      'posted',
      'offer_accepted',
      'in_progress',
      'delivered',
      'disputed',
      'cancelled'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'offer_status'
  ) THEN
    CREATE TYPE public.offer_status AS ENUM (
      'pending',
      'accepted',
      'rejected',
      'withdrawn',
      'expired'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'trip_status'
  ) THEN
    CREATE TYPE public.trip_status AS ENUM (
      'scheduled',
      'en_route',
      'arrived',
      'completed',
      'cancelled',
      'disputed'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'escrow_status'
  ) THEN
    CREATE TYPE public.escrow_status AS ENUM (
      'pending',
      'funded',
      'locked_for_trip',
      'released',
      'refunded',
      'disputed'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'dispute_status'
  ) THEN
    CREATE TYPE public.dispute_status AS ENUM (
      'open',
      'under_review',
      'resolved_for_shipper',
      'resolved_for_driver',
      'resolved_split',
      'withdrawn'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'notification_channel'
  ) THEN
    CREATE TYPE public.notification_channel AS ENUM (
      'sms',
      'push',
      'in_app'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'notification_status'
  ) THEN
    CREATE TYPE public.notification_status AS ENUM (
      'pending',
      'sent',
      'delivered',
      'failed'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'outbox_status'
  ) THEN
    CREATE TYPE public.outbox_status AS ENUM (
      'pending',
      'processed',
      'failed',
      'dead_letter'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'ledger_entry_type'
  ) THEN
    CREATE TYPE public.ledger_entry_type AS ENUM (
      'debit',
      'credit'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'ledger_account_code'
  ) THEN
    CREATE TYPE public.ledger_account_code AS ENUM (
      'escrow_cash',
      'shipper_escrow_liability',
      'driver_payable',
      'platform_fee_revenue',
      'tax_payable',
      'refund_payable'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'currency'
  ) THEN
    CREATE TYPE public.currency AS ENUM (
      'irr'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'language'
  ) THEN
    CREATE TYPE public.language AS ENUM (
      'fa',
      'tr',
      'en'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'integrations_mode'
  ) THEN
    CREATE TYPE public.integrations_mode AS ENUM (
      'sandbox',
      'live'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'plate_background_color'
  ) THEN
    CREATE TYPE public.plate_background_color AS ENUM (
      'white',
      'yellow',
      'red',
      'blue',
      'green',
      'other'
    );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typname = 'commercial_freight_ineligibility_reason'
  ) THEN
    CREATE TYPE public.commercial_freight_ineligibility_reason AS ENUM (
      'invalid_plate_format',
      'not_public_plate',
      'not_yellow_plate',
      'invalid_public_freight_letter',
      'vehicle_documents_not_verified'
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Enum comments: contracts stays the source of truth
-- ---------------------------------------------------------------------------

COMMENT ON TYPE public.user_role IS 'Mirrors @tld/contracts UserRole. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.user_role_status IS 'Mirrors @tld/contracts UserRoleStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.kyc_status IS 'Mirrors @tld/contracts KycStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.plate_type IS 'Mirrors @tld/contracts PlateType. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.vehicle_type IS 'Mirrors @tld/contracts VehicleType. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.vehicle_status IS 'Mirrors @tld/contracts VehicleStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.load_status IS 'Mirrors @tld/contracts LoadStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.offer_status IS 'Mirrors @tld/contracts OfferStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.trip_status IS 'Mirrors @tld/contracts TripStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.escrow_status IS 'Mirrors @tld/contracts EscrowStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.dispute_status IS 'Mirrors @tld/contracts DisputeStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.notification_channel IS 'Mirrors @tld/contracts NotificationChannel. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.notification_status IS 'Mirrors @tld/contracts NotificationStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.outbox_status IS 'Mirrors @tld/contracts OutboxStatus. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.ledger_entry_type IS 'Mirrors @tld/contracts LedgerEntryType. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.ledger_account_code IS 'Mirrors @tld/contracts LedgerAccountCode. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.currency IS 'Mirrors @tld/contracts Currency. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.language IS 'Mirrors @tld/contracts Language. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.integrations_mode IS 'Mirrors @tld/contracts IntegrationsMode. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.plate_background_color IS 'Mirrors @tld/contracts PlateBackgroundColor. Source of truth: packages/contracts/src/enums.ts.';
COMMENT ON TYPE public.commercial_freight_ineligibility_reason IS 'Mirrors @tld/contracts CommercialFreightIneligibilityReason. Source of truth: packages/contracts/src/enums.ts.';

-- ---------------------------------------------------------------------------
-- 4. Base helper functions (3)
--
-- CREATE OR REPLACE keeps re-application safe. Both boolean helpers are STRICT,
-- so NULL input returns NULL rather than true/false.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tld_is_canonical_bigint_text(value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT value ~ '^(0|[1-9][0-9]*)$';
$$;

CREATE OR REPLACE FUNCTION public.tld_is_within_bigint(value numeric)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT value = trunc(value)
     AND value >= 0
     AND value <= 9223372036854775807;
$$;

CREATE OR REPLACE FUNCTION public.tld_updated_at_touch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.tld_is_canonical_bigint_text(text) IS
  'Mirrors moneyFromJSON in @tld/contracts: true only for canonical non-negative integer text matching ^(0|[1-9][0-9]*)$. Source of truth: packages/contracts/src/finance/money.ts. STRICT: NULL is not validated and returns NULL; callers must add NOT NULL separately if required.';

COMMENT ON FUNCTION public.tld_is_within_bigint(numeric) IS
  'Mirrors MAX_PG_BIGINT and the non-negative Money rule in @tld/contracts: true only for integral numeric values in 0..9223372036854775807. Source of truth: packages/contracts/src/finance/money.ts. STRICT: NULL is not validated and returns NULL; callers must add NOT NULL separately if required.';

COMMENT ON FUNCTION public.tld_updated_at_touch() IS
  'Reusable updated_at trigger: sets NEW.updated_at = now() and returns NEW. Intended for future tables; references no column other than updated_at. Source of truth: @tld/contracts conventions (packages/contracts).';
