-- Self-hosted OTP state. NOT a Supabase migration: Supabase Auth keeps this
-- in its own schema; on a plain PostgreSQL the OTP service keeps it here.
--
-- The OTP is never stored in clear: only a SHA-256 of the code (salted with the
-- challenge id) and the phone are kept, one live challenge per phone, with an
-- attempt counter and an expiry. The service deletes a row on success.

CREATE TABLE IF NOT EXISTS auth.otp_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL,
  code_sha256 text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One live challenge per number: a new request replaces the old one.
CREATE UNIQUE INDEX IF NOT EXISTS otp_challenges_phone_uniq ON auth.otp_challenges (phone);

CREATE INDEX IF NOT EXISTS otp_challenges_expiry_idx ON auth.otp_challenges (expires_at);

COMMENT ON TABLE auth.otp_challenges IS
  'Live OTP challenges: the code is stored only as a salted SHA-256, at most one per phone, with an attempt counter and expiry.';

-- Only the OTP service (running as the database owner) touches this table.
REVOKE ALL ON TABLE auth.otp_challenges FROM PUBLIC;
