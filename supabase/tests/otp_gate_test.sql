-- Tests for the entry gate: migrations/20261211120000_otp_gate.sql,
-- 20261212120000_email_allowlist.sql and 20261212130000_access_list_admin.sql.
--
-- Run in Dashboard > SQL Editor AFTER all three migrations. Everything happens in
-- one transaction that is rolled back at the end, so no test data is left
-- behind. Success: the last result reads "OTP gate: all tests passed".
-- Failure: the run stops with "FAIL: ..." naming the check that broke.

begin;

-- 1. Visitors (anon) and logged-in users cannot see or call anything. -------
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    execute format('set local role %I', r);

    begin
      perform 1 from otp_gate.codes limit 1;
      raise exception 'FAIL: % can read otp_gate.codes', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform 1 from otp_gate.passes limit 1;
      raise exception 'FAIL: % can read otp_gate.passes', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform public.otp_gate_verify('a@b.co', repeat('a', 64), repeat('b', 64), 5, 60);
      raise exception 'FAIL: % can call otp_gate_verify', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform public.otp_gate_store_code('a@b.co', repeat('a', 64), 600);
      raise exception 'FAIL: % can call otp_gate_store_code', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform public.otp_gate_check_pass(repeat('b', 64));
      raise exception 'FAIL: % can call otp_gate_check_pass', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform 1 from otp_gate.allowed_emails limit 1;
      raise exception 'FAIL: % can read otp_gate.allowed_emails', r;
    exception when insufficient_privilege then null;
    end;

    begin
      perform public.otp_gate_enter('a@b.co', repeat('b', 64), 60);
      raise exception 'FAIL: % can call otp_gate_enter', r;
    exception when insufficient_privilege then null;
    end;

    reset role;
  end loop;
end $$;

-- 2. The code rules, run as the Edge Functions run (service role). ---------
set local role service_role;

-- Passes only count while their email is listed, so list the test emails.
insert into otp_gate.allowed_emails (email)
values ('one@test.co'), ('two@test.co'), ('three@test.co'), ('four@test.co'), ('five@test.co');

do $$
declare
  good  text := repeat('a', 64);
  wrong text := repeat('f', 64);
  v     timestamptz;
  i     integer;
begin
  -- Right code works once, and only once.
  perform public.otp_gate_store_code('one@test.co', good, 600);
  v := public.otp_gate_verify('one@test.co', good, repeat('1', 64), 5, 604800);
  if v is null then raise exception 'FAIL: correct code was rejected'; end if;
  if v < now() + interval '6 days 23 hours' or v > now() + interval '7 days 1 minute' then
    raise exception 'FAIL: pass expiry is not 7 days (%)', v;
  end if;
  if public.otp_gate_verify('one@test.co', good, repeat('2', 64), 5, 604800) is not null then
    raise exception 'FAIL: a code worked twice';
  end if;

  -- 5 wrong tries lock the code, even against the right one afterwards.
  perform public.otp_gate_store_code('two@test.co', good, 600);
  for i in 1..5 loop
    if public.otp_gate_verify('two@test.co', wrong, repeat('3', 64), 5, 604800) is not null then
      raise exception 'FAIL: wrong code accepted';
    end if;
  end loop;
  if public.otp_gate_verify('two@test.co', good, repeat('3', 64), 5, 604800) is not null then
    raise exception 'FAIL: code still worked after 5 wrong tries';
  end if;

  -- 4 wrong tries do not lock it.
  perform public.otp_gate_store_code('three@test.co', good, 600);
  for i in 1..4 loop
    perform public.otp_gate_verify('three@test.co', wrong, repeat('4', 64), 5, 604800);
  end loop;
  if public.otp_gate_verify('three@test.co', good, repeat('4', 64), 5, 604800) is null then
    raise exception 'FAIL: code locked after only 4 wrong tries';
  end if;

  -- An expired code fails.
  perform public.otp_gate_store_code('four@test.co', good, 600);
  update otp_gate.codes set expires_at = now() - interval '1 second'
   where email = 'four@test.co' and consumed_at is null;
  if public.otp_gate_verify('four@test.co', good, repeat('5', 64), 5, 604800) is not null then
    raise exception 'FAIL: expired code accepted';
  end if;

  -- A newer code replaces the older one.
  perform public.otp_gate_store_code('five@test.co', good, 600);
  perform public.otp_gate_store_code('five@test.co', repeat('c', 64), 600);
  if public.otp_gate_verify('five@test.co', good, repeat('6', 64), 5, 604800) is not null then
    raise exception 'FAIL: replaced code still worked';
  end if;
  if public.otp_gate_verify('five@test.co', repeat('c', 64), repeat('6', 64), 5, 604800) is null then
    raise exception 'FAIL: newest code was rejected';
  end if;

  -- A code for one email does not open another.
  perform public.otp_gate_store_code('six@test.co', good, 600);
  if public.otp_gate_verify('seven@test.co', good, repeat('7', 64), 5, 604800) is not null then
    raise exception 'FAIL: code worked for a different email';
  end if;
end $$;

-- 3. Passes: valid, then revoked (server-side logout), then expired. -------
do $$
begin
  if public.otp_gate_check_pass(repeat('1', 64)) is null then
    raise exception 'FAIL: fresh pass not accepted';
  end if;
  perform public.otp_gate_revoke_pass(repeat('1', 64));
  if public.otp_gate_check_pass(repeat('1', 64)) is not null then
    raise exception 'FAIL: revoked pass still accepted';
  end if;

  update otp_gate.passes set expires_at = now() - interval '1 second'
   where token_hash = repeat('4', 64);
  if public.otp_gate_check_pass(repeat('4', 64)) is not null then
    raise exception 'FAIL: expired pass accepted';
  end if;

  if public.otp_gate_check_pass(repeat('9', 64)) is not null then
    raise exception 'FAIL: unknown pass accepted';
  end if;
end $$;

-- 4. Rate limits: per email, per IP and global each block on their own. ----
do $$
declare
  rules jsonb := '[{"scope":"email","key":"t-email","limit":2,"window":900},
                   {"scope":"ip","key":"t-ip","limit":3,"window":3600},
                   {"scope":"global","key":"t-all","limit":4,"window":3600}]';
  other_email jsonb := '[{"scope":"email","key":"t-email-2","limit":2,"window":900},
                         {"scope":"ip","key":"t-ip","limit":3,"window":3600},
                         {"scope":"global","key":"t-all","limit":4,"window":3600}]';
  other_ip jsonb := '[{"scope":"email","key":"t-email-3","limit":2,"window":900},
                      {"scope":"ip","key":"t-ip-2","limit":3,"window":3600},
                      {"scope":"global","key":"t-all","limit":4,"window":3600}]';
  got text;
begin
  if public.otp_gate_rate_check('request', rules) <> 'ok' then raise exception 'FAIL: 1st request blocked'; end if;
  if public.otp_gate_rate_check('request', rules) <> 'ok' then raise exception 'FAIL: 2nd request blocked'; end if;
  got := public.otp_gate_rate_check('request', rules);
  if got <> 'email' then raise exception 'FAIL: per-email limit not applied (got %)', got; end if;

  -- New email, same IP: 3rd hit on the IP is allowed, 4th is not.
  if public.otp_gate_rate_check('request', other_email) <> 'ok' then raise exception 'FAIL: other email blocked early'; end if;
  got := public.otp_gate_rate_check('request', other_email);
  if got <> 'ip' then raise exception 'FAIL: per-IP limit not applied (got %)', got; end if;

  -- New email and IP: global allows its 4th, then blocks.
  if public.otp_gate_rate_check('request', other_ip) <> 'ok' then raise exception 'FAIL: other IP blocked early'; end if;
  got := public.otp_gate_rate_check('request', other_ip);
  if got <> 'global' then raise exception 'FAIL: global limit not applied (got %)', got; end if;

  -- Request, verify and enter are counted separately.
  if public.otp_gate_rate_check('verify', rules) <> 'ok' then raise exception 'FAIL: verify shares request counter'; end if;
  if public.otp_gate_rate_check('enter', rules) <> 'ok' then raise exception 'FAIL: enter shares request counter'; end if;
end $$;

-- 5. Email allowlist (Option A). -------------------------------------------
do $$
declare
  v timestamptz;
begin
  -- Typed with capitals and spaces in the Table Editor: stored normalised.
  insert into otp_gate.allowed_emails (email, label) values ('  Client@Example.COM ', 'Test client');
  if not exists (select 1 from otp_gate.allowed_emails where email = 'client@example.com') then
    raise exception 'FAIL: allowlist email was not lowercased/trimmed';
  end if;

  -- Listed email gets a 7-day pass, whatever its case.
  v := public.otp_gate_enter('CLIENT@example.com', repeat('d', 64), 604800);
  if v is null then raise exception 'FAIL: listed email was refused'; end if;
  if v < now() + interval '6 days 23 hours' or v > now() + interval '7 days 1 minute' then
    raise exception 'FAIL: allowlist pass expiry is not 7 days (%)', v;
  end if;
  if public.otp_gate_check_pass(repeat('d', 64)) is null then
    raise exception 'FAIL: allowlist pass not accepted';
  end if;

  -- Unlisted email gets nothing, and no pass row is created.
  if public.otp_gate_enter('stranger@example.com', repeat('e', 64), 604800) is not null then
    raise exception 'FAIL: unlisted email was let in';
  end if;
  if exists (select 1 from otp_gate.passes where token_hash = repeat('e', 64)) then
    raise exception 'FAIL: unlisted email left a pass behind';
  end if;

  -- Removing the email from the list ends access, without touching passes.
  delete from otp_gate.allowed_emails where email = 'client@example.com';
  if public.otp_gate_check_pass(repeat('d', 64)) is not null then
    raise exception 'FAIL: pass still accepted after email was removed from the list';
  end if;

  -- Old code-based passes for unlisted emails are refused too.
  if public.otp_gate_check_pass(repeat('6', 64)) is null then
    raise exception 'FAIL: listed five@test.co pass should still work';
  end if;
  delete from otp_gate.allowed_emails where email = 'five@test.co';
  if public.otp_gate_check_pass(repeat('6', 64)) is not null then
    raise exception 'FAIL: pass for an unlisted email still accepted';
  end if;
end $$;

reset role;

-- 6. Access list in /admin: signed-in admin only. ---------------------------
do $$
declare
  n integer;
begin
  -- Visitors (anon) cannot call the admin functions at all.
  set local role anon;
  begin
    perform * from public.otp_gate_admin_list();
    raise exception 'FAIL: anon can list the access list';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.otp_gate_admin_add('x@y.co', null);
    raise exception 'FAIL: anon can add to the access list';
  exception when insufficient_privilege then null;
  end;
  reset role;

  -- The authenticated role with no actual login (no user id) is refused.
  set local role authenticated;
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform * from public.otp_gate_admin_list();
    raise exception 'FAIL: access list readable without a login';
  exception when insufficient_privilege then null;
  end;

  -- An anonymous Auth user is refused.
  perform set_config('request.jwt.claims',
    '{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated","is_anonymous":true}', true);
  begin
    perform public.otp_gate_admin_add('x@y.co', null);
    raise exception 'FAIL: anonymous Auth user can add to the access list';
  exception when insufficient_privilege then null;
  end;

  -- The signed-in admin can add (normalised), relabel, list and remove.
  perform set_config('request.jwt.claims',
    '{"sub":"00000000-0000-0000-0000-000000000002","role":"authenticated","email":"admin@test.co"}', true);

  perform public.otp_gate_admin_add('  New@Client.COM ', 'New client');
  select count(*) into n from public.otp_gate_admin_list() l where l.email = 'new@client.com' and l.label = 'New client';
  if n <> 1 then raise exception 'FAIL: admin add did not store the normalised email'; end if;

  perform public.otp_gate_admin_add('new@client.com', null);
  select count(*) into n from public.otp_gate_admin_list() l where l.email = 'new@client.com' and l.label = 'New client';
  if n <> 1 then raise exception 'FAIL: re-adding without a label wiped the label'; end if;

  begin
    perform public.otp_gate_admin_add('not-an-email', null);
    raise exception 'FAIL: admin add accepted an invalid email';
  exception when invalid_parameter_value then null;
  end;

  reset role;

  -- Entry shows up in the list; removing ends it immediately.
  set local role service_role;
  if public.otp_gate_enter('new@client.com', repeat('8', 64), 604800) is null then
    raise exception 'FAIL: newly added email was refused at the gate';
  end if;
  reset role;

  set local role authenticated;
  select count(*) into n from public.otp_gate_admin_list() l
   where l.email = 'new@client.com' and l.last_entered_at is not null and l.active_devices = 1;
  if n <> 1 then raise exception 'FAIL: list does not show the entry'; end if;

  perform public.otp_gate_admin_remove('NEW@client.com');
  select count(*) into n from public.otp_gate_admin_list() l where l.email = 'new@client.com';
  if n <> 0 then raise exception 'FAIL: admin remove left the email on the list'; end if;
  reset role;

  if exists (select 1 from otp_gate.passes where token_hash = repeat('8', 64)) then
    raise exception 'FAIL: admin remove left the pass behind';
  end if;
end $$;

select 'OTP gate: all tests passed' as result;

rollback;
