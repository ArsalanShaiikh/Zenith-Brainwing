-- Email allowlist entry (2026-12-12) — "Option A"
--
-- Replaces the emailed code with a list of approved emails. A visitor types
-- their email on the start screen; if it is on otp_gate.allowed_emails, the
-- enter-email Edge Function gives that device a 7-day pass straight away.
-- No email is sent, so Resend is no longer needed.
--
-- Known limit: the site cannot prove the person typing an email owns it.
-- Anyone who knows an approved address can enter. Rate limits stop blind
-- guessing, and every entry is recorded in otp_gate.passes.
--
-- Managing the list (Dashboard > Table Editor > schema "otp_gate" >
-- allowed_emails, or SQL Editor):
--   insert into otp_gate.allowed_emails (email, label) values ('client@example.com', 'Client name');
--   delete from otp_gate.allowed_emails where email = 'client@example.com';
-- Removing an email ends that person's access on their next page load —
-- no need to touch otp_gate.passes as well. Emails are lowercased and
-- trimmed automatically, so "Client@Example.com " is stored correctly.
--
-- Additive: one new table, one new function, the rate-limit kinds widened,
-- and otp_gate_check_pass now also requires the email to still be listed.
-- Nothing outside the otp_gate schema / otp_gate_* functions is touched.
-- Run once, in Dashboard > SQL Editor, after 20261211120000_otp_gate.sql.

begin;

create table otp_gate.allowed_emails (
  email       text primary key check (char_length(email) between 3 and 254),
  label       text check (label is null or char_length(label) <= 120),
  created_at  timestamptz not null default now()
);

-- Lowercase + trim on the way in, so whatever is typed in the Table Editor
-- matches what the function looks up.
create or replace function otp_gate.normalize_allowed_email()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.email := lower(btrim(new.email));
  return new;
end;
$$;

create trigger allowed_emails_normalize
  before insert or update of email on otp_gate.allowed_emails
  for each row execute function otp_gate.normalize_allowed_email();

alter table otp_gate.allowed_emails enable row level security;
revoke all on table otp_gate.allowed_emails from public, anon, authenticated;
grant select, insert, update, delete on table otp_gate.allowed_emails to service_role;

-- The new entry endpoint gets its own rate-limit counters.
alter table otp_gate.rate_events drop constraint rate_events_kind_check;
alter table otp_gate.rate_events
  add constraint rate_events_kind_check check (kind in ('request', 'verify', 'enter'));

-- ---------------------------------------------------------------------------
-- Listed email → create a pass and return its expiry. Not listed → NULL.
-- Also sweeps day-old rate events and expired passes.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_enter(p_email text, p_pass_hash text, p_pass_ttl_seconds integer)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  v_expires timestamptz;
begin
  delete from otp_gate.rate_events where created_at < now() - interval '1 day';
  delete from otp_gate.passes where expires_at < now() - interval '1 day';

  if not exists (select 1 from otp_gate.allowed_emails where email = lower(btrim(p_email))) then
    return null;
  end if;

  v_expires := now() + make_interval(secs => p_pass_ttl_seconds);
  insert into otp_gate.passes (token_hash, email, expires_at)
  values (p_pass_hash, lower(btrim(p_email)), v_expires);
  return v_expires;
end;
$$;

-- A pass now only counts while its email is still on the list, so removing
-- someone from allowed_emails locks them out on their next visit.
create or replace function public.otp_gate_check_pass(p_pass_hash text)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  v_expires timestamptz;
begin
  update otp_gate.passes p
     set last_seen_at = now()
   where p.token_hash = p_pass_hash
     and p.expires_at > now()
     and exists (select 1 from otp_gate.allowed_emails a where a.email = p.email)
  returning p.expires_at into v_expires;
  return v_expires;
end;
$$;

revoke all on function public.otp_gate_enter(text, text, integer) from public, anon, authenticated;
revoke all on function public.otp_gate_check_pass(text) from public, anon, authenticated;
grant execute on function public.otp_gate_enter(text, text, integer) to service_role;
grant execute on function public.otp_gate_check_pass(text) to service_role;

-- Your own email first, so you can get in (edit, then uncomment):
-- insert into otp_gate.allowed_emails (email, label) values ('you@example.com', 'Owner');

commit;

notify pgrst, 'reload schema';



