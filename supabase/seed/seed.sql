-- Development/staging seed only. Never applied to production.
--
-- Idempotent: INSERT ... ON CONFLICT DO NOTHING, so running it twice changes
-- nothing. It seeds only the platform configuration singleton; no user, load
-- or vehicle is ever seeded (a seed carries no real personal data).
--
-- The defaults mirror @tld/contracts: 5% platform fee, 0% VAT on the fee, and
-- carrier_share_bps = 0 (reserved: no ledger account exists for a carrier split).

INSERT INTO public.platform_config (id, platform_fee_bps, tax_bps, carrier_share_bps)
VALUES (true, 500, 0, 0)
ON CONFLICT (id) DO NOTHING;
