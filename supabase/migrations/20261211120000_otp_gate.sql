-- OTP entry gate (2026-12-11)
--
-- The site's start screen now asks for an email, and a 6-digit code goes to
-- the OWNER (never to the visitor) through the request-code Edge Function.
-- The visitor gets the code from the owner; verify-code checks it and hands
-- back a 7-day "gate pass"; check-pass confirms the pass on each visit.
--
-- Additive only. Everything lives in a new `otp_gate` schema that the website
-- API (PostgREST) does not expose, plus five new public functions that only
-- the service role (the Edge Functions) may execute. No existing table, grant,
-- policy, user or the /admin login is touched. Visitors stay `anon` to the
-- database, exactly as before.
--
-- Stored data:
--  * codes        HMAC-SHA256 hash of each code (never the code), 10-minute
--                 expiry, single use, locked after 5 wrong tries.
--  * passes       HMAC-SHA256 hash of each pass token (never the token).
--                 Deleting a row logs that device out on its next visit:
--                   delete from otp_gate.passes;               -- everyone
--                   delete from otp_gate.passes where email = '...';
--  * rate_events  one row per request/verify, keyed by an HMAC of the email
--                 or IP (neither stored in the clear), for the rate limits.
-- Rows older than a day are swept whenever a new code is stored.
--
-- Run once, in Dashboard > SQL Editor. Then supabase/tests/otp_gate_test.sql
-- checks it (that script rolls itself back and leaves nothing behind).

begin;

create schema if not exists otp_gate;
revoke all on schema otp_gate from public, anon, authenticated;
grant usage on schema otp_gate to service_role;

create table otp_gate.codes (
  id           bigint generated always as identity primary key,
  email        text not null check (char_length(email) between 3 and 254),
  code_hash    text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts     integer not null default 0,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  -- Set when the code is used, and also when a newer code for the same email
  -- replaces it, so only the newest code can ever be used.
  consumed_at  timestamptz
);
create index codes_open_by_email on otp_gate.codes (email, created_at desc) where consumed_at is null;
create index codes_by_created on otp_gate.codes (created_at);

create table otp_gate.passes (
  id            bigint generated always as identity primary key,
  token_hash    text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  email         text not null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  last_seen_at  timestamptz
);
create index passes_by_expiry on otp_gate.passes (expires_at);
create index passes_by_email on otp_gate.passes (email);

create table otp_gate.rate_events (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('request', 'verify')),
  scope       text not null check (scope in ('email', 'ip', 'global')),
  key         text not null,
  created_at  timestamptz not null default now()
);
create index rate_events_lookup on otp_gate.rate_events (kind, scope, key, created_at desc);
create index rate_events_by_created on otp_gate.rate_events (created_at);

-- Belt and braces: RLS on with no policies, so even a stray grant shows nothing.
alter table otp_gate.codes enable row level security;
alter table otp_gate.passes enable row level security;
alter table otp_gate.rate_events enable row level security;

revoke all on all tables in schema otp_gate from public, anon, authenticated;
revoke all on all sequences in schema otp_gate from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema otp_gate to service_role;
grant usage on all sequences in schema otp_gate to service_role;

-- ---------------------------------------------------------------------------
-- Rate limit. p_rules is a JSON array of {scope, key, limit, window} (window
-- in seconds). Returns 'ok' and records one event per rule, or returns the
-- first scope that is over its limit and records nothing.
-- Advisory locks (taken in a fixed order) make concurrent calls on the same
-- keys queue up, so a burst cannot slip past the count.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_rate_check(p_kind text, p_rules jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  r jsonb;
  n integer;
begin
  for r in
    select value from jsonb_array_elements(p_rules)
    order by value->>'scope', value->>'key'
  loop
    perform pg_advisory_xact_lock(
      hashtextextended('otp_gate|' || p_kind || '|' || (r->>'scope') || '|' || (r->>'key'), 0)
    );
  end loop;

  for r in select value from jsonb_array_elements(p_rules) loop
    select count(*) into n
      from otp_gate.rate_events e
     where e.kind = p_kind
       and e.scope = r->>'scope'
       and e.key = r->>'key'
       and e.created_at > now() - make_interval(secs => (r->>'window')::integer);
    if n >= (r->>'limit')::integer then
      return r->>'scope';
    end if;
  end loop;

  insert into otp_gate.rate_events (kind, scope, key)
  select p_kind, value->>'scope', value->>'key'
    from jsonb_array_elements(p_rules);

  return 'ok';
end;
$$;

-- ---------------------------------------------------------------------------
-- Store a new code for an email. Any older unused code for that email stops
-- working. Also sweeps day-old rows from all three tables.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_store_code(p_email text, p_code_hash text, p_ttl_seconds integer)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update otp_gate.codes
     set consumed_at = now()
   where email = p_email and consumed_at is null;

  insert into otp_gate.codes (email, code_hash, expires_at)
  values (p_email, p_code_hash, now() + make_interval(secs => p_ttl_seconds));

  delete from otp_gate.codes where created_at < now() - interval '1 day';
  delete from otp_gate.rate_events where created_at < now() - interval '1 day';
  delete from otp_gate.passes where expires_at < now() - interval '1 day';
end;
$$;

-- ---------------------------------------------------------------------------
-- Check a code and, if right, use it up and create a pass, in one locked
-- step: two guesses arriving together are counted one after the other.
-- Returns the pass expiry on success, NULL on any failure (no code, expired,
-- locked, wrong). The caller never learns which, so neither does a visitor.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_verify(
  p_email text,
  p_code_hash text,
  p_pass_hash text,
  p_max_attempts integer,
  p_pass_ttl_seconds integer
)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  c otp_gate.codes%rowtype;
  v_expires timestamptz;
begin
  select * into c
    from otp_gate.codes
   where email = p_email and consumed_at is null
   order by created_at desc
   limit 1
   for update;

  if not found then
    return null;
  end if;

  if c.expires_at <= now() or c.attempts >= p_max_attempts then
    return null;
  end if;

  if c.code_hash <> p_code_hash then
    update otp_gate.codes set attempts = attempts + 1 where id = c.id;
    return null;
  end if;

  update otp_gate.codes set consumed_at = now() where id = c.id;

  v_expires := now() + make_interval(secs => p_pass_ttl_seconds);
  insert into otp_gate.passes (token_hash, email, expires_at)
  values (p_pass_hash, p_email, v_expires);

  return v_expires;
end;
$$;

-- Pass still valid? Returns its expiry, or NULL if unknown, expired or revoked.
create or replace function public.otp_gate_check_pass(p_pass_hash text)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  v_expires timestamptz;
begin
  update otp_gate.passes
     set last_seen_at = now()
   where token_hash = p_pass_hash and expires_at > now()
  returning expires_at into v_expires;
  return v_expires;
end;
$$;

-- Log a pass out (server side). Harmless if it no longer exists.
create or replace function public.otp_gate_revoke_pass(p_pass_hash text)
returns void
language sql
set search_path = ''
as $$
  delete from otp_gate.passes where token_hash = p_pass_hash;
$$;

-- Only the Edge Functions (service role) may call these. Supabase grants
-- EXECUTE on new public functions to anon/authenticated by default, so this
-- has to be explicit.
revoke all on function public.otp_gate_rate_check(text, jsonb) from public, anon, authenticated;
revoke all on function public.otp_gate_store_code(text, text, integer) from public, anon, authenticated;
revoke all on function public.otp_gate_verify(text, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.otp_gate_check_pass(text) from public, anon, authenticated;
revoke all on function public.otp_gate_revoke_pass(text) from public, anon, authenticated;

grant execute on function public.otp_gate_rate_check(text, jsonb) to service_role;
grant execute on function public.otp_gate_store_code(text, text, integer) to service_role;
grant execute on function public.otp_gate_verify(text, text, text, integer, integer) to service_role;
grant execute on function public.otp_gate_check_pass(text) to service_role;
grant execute on function public.otp_gate_revoke_pass(text) to service_role;

commit;

-- Let the API see the new functions straight away.
notify pgrst, 'reload schema';
