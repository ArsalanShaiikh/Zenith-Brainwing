-- Access requests: Accept / Decline (2026-12-14)
--
-- Emails on otp_gate.allowed_emails still go straight in for 7 days. Any
-- other email now becomes a REQUEST:
--   1. enter-email records it and emails the owner (OWNER_EMAIL) a link to
--      /admin/decide; the request also shows in the /admin Access List.
--   2. Owner accepts (from the link or /admin): decide-request creates a
--      6-digit code (hashed here, shown once to the owner), valid 30 minutes.
--      Owner declines: no code exists, nothing to share.
--   3. Owner gives the code to the visitor; verify-code checks it and gives
--      the device a 2-hour pass (source 'request').
--
-- Codes: HMAC-SHA256 hash only, single use, locked after 5 wrong tries.
-- Decision links: 256-bit random token, hash only, valid 24 hours.
-- A request is "pending" until decided; a new request for the same email
-- within 30 minutes, or while an accepted code is still unused and valid,
-- does not email the owner again. An email declined in the last 24 hours
-- cannot request again until then. Requests are kept 7 days, then swept.
--
-- Additive: one new table, a `source` column on passes (existing rows
-- become 'list'), and otp_gate functions. Nothing outside otp_gate / the
-- otp_gate_* functions is touched. Run once in Dashboard > SQL Editor,
-- after 20261212130000_access_list_admin.sql.

begin;

create table otp_gate.access_requests (
  id                   uuid primary key default gen_random_uuid(),
  email                text not null check (char_length(email) between 3 and 254),
  status               text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  decision_token_hash  text not null unique check (decision_token_hash ~ '^[0-9a-f]{64}$'),
  created_at           timestamptz not null default now(),
  decided_at           timestamptz,
  code_hash            text check (code_hash is null or code_hash ~ '^[0-9a-f]{64}$'),
  code_expires_at      timestamptz,
  attempts             integer not null default 0,
  consumed_at          timestamptz
);
create index access_requests_by_email on otp_gate.access_requests (email, created_at desc);
create index access_requests_by_created on otp_gate.access_requests (created_at);

alter table otp_gate.access_requests enable row level security;
revoke all on table otp_gate.access_requests from public, anon, authenticated;
grant select, insert, update, delete on table otp_gate.access_requests to service_role;

-- Where a pass came from: 'list' (allowed email, 7 days) or 'request'
-- (accepted request, 2 hours). List passes need the email to still be on
-- the list; request passes stand on their own until they expire.
alter table otp_gate.passes
  add column source text not null default 'list' check (source in ('list', 'request'));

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
     and (p.source = 'request'
          or exists (select 1 from otp_gate.allowed_emails a where a.email = p.email))
  returning p.expires_at into v_expires;
  return v_expires;
end;
$$;

-- ---------------------------------------------------------------------------
-- Record a request. Returns:
--   'created'  new request stored; the caller emails the owner
--   'pending'  one is already waiting (or an accepted code is still unused)
--   'declined' declined in the last 24 hours
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_request_create(p_email text, p_decision_hash text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_email text := lower(btrim(p_email));
begin
  delete from otp_gate.access_requests where created_at < now() - interval '7 days';

  -- One at a time per email, so concurrent submits can't both email the owner.
  perform pg_advisory_xact_lock(hashtextextended('otp_gate|request|' || v_email, 0));

  if exists (
    select 1 from otp_gate.access_requests
     where email = v_email and status = 'declined' and decided_at > now() - interval '24 hours'
  ) then
    return 'declined';
  end if;

  if exists (
    select 1 from otp_gate.access_requests
     where email = v_email
       and (
         (status = 'pending' and created_at > now() - interval '30 minutes')
         or (status = 'accepted' and consumed_at is null and code_expires_at > now())
       )
  ) then
    return 'pending';
  end if;

  insert into otp_gate.access_requests (email, decision_token_hash)
  values (v_email, p_decision_hash);
  return 'created';
end;
$$;

-- ---------------------------------------------------------------------------
-- Look up or decide a request, found by its email-link token hash OR its id
-- (the caller checks who may use the id). p_action:
--   'view'    no change
--   'accept'  store p_code_hash, valid p_code_ttl_seconds (accepting again
--             replaces the code, e.g. if the owner lost it)
--   'decline' clear any code
-- Only requests from the last 24 hours can be decided. Returns one row, or
-- none if not found / too old.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_request_decide(
  p_token_hash text,
  p_id uuid,
  p_action text,
  p_code_hash text,
  p_code_ttl_seconds integer
)
returns table (id uuid, email text, status text, created_at timestamptz, decided_at timestamptz, code_expires_at timestamptz)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare
  r otp_gate.access_requests%rowtype;
begin
  select * into r
    from otp_gate.access_requests q
   where (p_token_hash is not null and q.decision_token_hash = p_token_hash)
      or (p_id is not null and q.id = p_id)
   limit 1
   for update;

  if not found or r.created_at < now() - interval '24 hours' then
    return;
  end if;

  if p_action = 'accept' then
    update otp_gate.access_requests q
       set status = 'accepted',
           decided_at = now(),
           code_hash = p_code_hash,
           code_expires_at = now() + make_interval(secs => p_code_ttl_seconds),
           attempts = 0,
           consumed_at = null
     where q.id = r.id
    returning * into r;
  elsif p_action = 'decline' then
    update otp_gate.access_requests q
       set status = 'declined',
           decided_at = now(),
           code_hash = null,
           code_expires_at = null
     where q.id = r.id
    returning * into r;
  elsif p_action <> 'view' then
    raise exception 'unknown action' using errcode = '22023';
  end if;

  return query select r.id, r.email, r.status, r.created_at, r.decided_at, r.code_expires_at;
end;
$$;

-- ---------------------------------------------------------------------------
-- Visitor enters the code. Right → code used up, 2-hour pass created, its
-- expiry returned. Anything else → NULL (wrong, expired, used, locked,
-- declined, no request). Locked step, like otp_gate_verify.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_request_verify(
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
  r otp_gate.access_requests%rowtype;
  v_email text := lower(btrim(p_email));
  v_expires timestamptz;
begin
  select * into r
    from otp_gate.access_requests
   where email = v_email
     and status = 'accepted'
     and consumed_at is null
     and code_hash is not null
   order by decided_at desc
   limit 1
   for update;

  if not found or r.code_expires_at <= now() or r.attempts >= p_max_attempts then
    return null;
  end if;

  if r.code_hash <> p_code_hash then
    update otp_gate.access_requests set attempts = attempts + 1 where id = r.id;
    return null;
  end if;

  update otp_gate.access_requests set consumed_at = now() where id = r.id;

  v_expires := now() + make_interval(secs => p_pass_ttl_seconds);
  insert into otp_gate.passes (token_hash, email, expires_at, source)
  values (p_pass_hash, v_email, v_expires, 'request');
  return v_expires;
end;
$$;

-- ---------------------------------------------------------------------------
-- /admin: recent requests (last 7 days), newest first. Signed-in admin only.
-- ---------------------------------------------------------------------------
create or replace function public.otp_gate_admin_requests()
returns table (
  id               uuid,
  email            text,
  status           text,
  created_at       timestamptz,
  decided_at       timestamptz,
  code_expires_at  timestamptz,
  code_used        boolean,
  decidable        boolean
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform otp_gate.assert_admin();
  return query
    select q.id, q.email, q.status, q.created_at, q.decided_at, q.code_expires_at,
           q.consumed_at is not null,
           q.created_at > now() - interval '24 hours'
      from otp_gate.access_requests q
     order by (q.status = 'pending') desc, q.created_at desc
     limit 100;
end;
$$;

revoke all on function public.otp_gate_request_create(text, text) from public, anon, authenticated;
revoke all on function public.otp_gate_request_decide(text, uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.otp_gate_request_verify(text, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.otp_gate_check_pass(text) from public, anon, authenticated;
revoke all on function public.otp_gate_admin_requests() from public, anon;

grant execute on function public.otp_gate_request_create(text, text) to service_role;
grant execute on function public.otp_gate_request_decide(text, uuid, text, text, integer) to service_role;
grant execute on function public.otp_gate_request_verify(text, text, text, integer, integer) to service_role;
grant execute on function public.otp_gate_check_pass(text) to service_role;
grant execute on function public.otp_gate_admin_requests() to authenticated;

commit;

notify pgrst, 'reload schema';
