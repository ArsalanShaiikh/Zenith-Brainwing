-- Access list in /admin (2026-12-12)
--
-- Lets the signed-in /admin user manage otp_gate.allowed_emails from the
-- dashboard (src/admin/AccessList.jsx) instead of the Supabase Table Editor:
--   otp_gate_admin_list()               emails + when each last entered
--   otp_gate_admin_add(email, label)    add (or relabel) an email
--   otp_gate_admin_remove(email)        remove it and end its access now
--
-- Who may call them: signed-in Supabase Auth users (role `authenticated`),
-- the same people who can already read enquiries and analytics. Visitors
-- never get an Auth login (the email gate gives them a pass, not a session),
-- so in this project `authenticated` means the admin login. Anonymous Auth
-- users are refused as well. Keep "Allow new users to sign up" OFF in
-- Authentication settings, as for the rest of /admin.
--
-- The otp_gate tables stay closed to the website API; these functions are
-- the only way in, and each checks the caller first.
-- Additive. Run once in Dashboard > SQL Editor, after
-- 20261212120000_email_allowlist.sql.

begin;

-- Refuse anyone without a real (non-anonymous) Auth login.
create or replace function otp_gate.assert_admin()
returns void
language plpgsql
set search_path = ''
as $$
begin
  if auth.uid() is null or coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.otp_gate_admin_list()
returns table (
  email            text,
  label            text,
  added_at         timestamptz,
  last_entered_at  timestamptz,
  last_seen_at     timestamptz,
  active_devices   integer
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform otp_gate.assert_admin();
  return query
    select a.email,
           a.label,
           a.created_at,
           max(p.created_at),
           max(p.last_seen_at),
           (count(p.id) filter (where p.expires_at > now()))::integer
      from otp_gate.allowed_emails a
      left join otp_gate.passes p on p.email = a.email
     group by a.email, a.label, a.created_at
     order by a.created_at desc;
end;
$$;

create or replace function public.otp_gate_admin_add(p_email text, p_label text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_label text := left(nullif(btrim(coalesce(p_label, '')), ''), 120);
begin
  perform otp_gate.assert_admin();

  if char_length(v_email) > 254
     or v_email !~ '^[^\s@<>"'']+@[^\s@<>"'']+\.[^\s@<>"'']{2,}$' then
    raise exception 'invalid email' using errcode = '22023';
  end if;

  insert into otp_gate.allowed_emails as a (email, label)
  values (v_email, v_label)
  on conflict (email) do update set label = coalesce(excluded.label, a.label);
end;
$$;

-- Removing also deletes the email's passes, so access ends at once.
create or replace function public.otp_gate_admin_remove(p_email text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  perform otp_gate.assert_admin();
  delete from otp_gate.allowed_emails where email = v_email;
  delete from otp_gate.passes where email = v_email;
end;
$$;

revoke all on function otp_gate.assert_admin() from public, anon, authenticated;
revoke all on function otp_gate.normalize_allowed_email() from public, anon, authenticated;

revoke all on function public.otp_gate_admin_list() from public, anon;
revoke all on function public.otp_gate_admin_add(text, text) from public, anon;
revoke all on function public.otp_gate_admin_remove(text) from public, anon;

grant execute on function public.otp_gate_admin_list() to authenticated;
grant execute on function public.otp_gate_admin_add(text, text) to authenticated;
grant execute on function public.otp_gate_admin_remove(text) to authenticated;

commit;

notify pgrst, 'reload schema';
