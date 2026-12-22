-- ============================================================
-- 0017: OTP attempt counter + admin_settings
-- ============================================================
-- 1) otp_codes.attempts: a 6-digit code dies after 5 wrong guesses. The Edge
--    Function's in-memory limiters are per IP and reset with every isolate, so
--    they alone cannot stop a distributed guess at the admin reset code.
-- 2) admin_settings already exists in production but no migration created it, so
--    a rebuilt project could not store a changed admin password.
-- Additive and idempotent: no existing row is changed.
--
-- ROLLBACK:
--   alter table public.otp_codes drop column if exists attempts;

alter table public.otp_codes
  add column if not exists attempts integer not null default 0;

create table if not exists public.admin_settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);

alter table public.admin_settings enable row level security;
revoke all on public.admin_settings from anon, authenticated;
grant all on public.admin_settings to service_role;
