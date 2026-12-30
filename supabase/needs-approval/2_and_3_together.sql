-- Updates 2 and 3 together, for Supabase > SQL Editor. If any line fails, nothing is changed.
begin;
do $$ begin
  if to_regnamespace('backup_20261229') is null then
    raise exception 'WRONG PROJECT. Open project ytlycbkgzlckbsxqkkus. Nothing was changed.';
  end if;
  if to_regprocedure('private.file_count(text,text)') is not null then
    raise exception 'ALREADY DONE. Updates 2 and 3 are live. Nothing was changed.';
  end if;
end $$;

-- UPDATE 2
-- Safety check: stop if the rules that must stay are missing.
do $$ begin
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'profiles'
      and policyname in ('Users can create own profile', 'Users can update own profile', 'Users can view own profile')) <> 3 then
    raise exception 'Stopped: a profile rule that must stay is missing. Nothing was changed.';
  end if;
end $$;

-- 1. The website reads these through functions that check who is asking and leave out what is private.
revoke all on public."Memberships", public.memberships, public.membership_plans, public.payments, public.membership_payments,
  public.stripe_accounts, public.disputes from anon, authenticated;
revoke select on public.bookings from authenticated;
-- The access rules for disputes and messages look these three up.
grant select (id, customer_id, worker_id) on public.bookings to authenticated;

-- 2. Leftovers. "Maintain" lets someone rebuild or lock a table. Nothing on the website needs it, or the number counters.
revoke maintain on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on public.professional_subscriptions, public.tier_history, public.worker_tiers from anon;

-- 3. Duplicate and replaced rules.
drop policy if exists "Users create own profile" on public.profiles;
drop policy if exists "Users update own profile" on public.profiles;
drop policy if exists "Profiles are readable by authenticated users" on public.profiles;
drop policy if exists "Workers can submit their own quotes" on public.quotes;
drop policy if exists "Customers can request bookings" on public.bookings;

-- 4. These cannot be reached from the web, so this is a second lock. Signed-in members keep the five the access rules use.
revoke execute on all functions in schema private from public, anon, authenticated;
grant execute on function private.is_admin(), private.is_active(uuid), private.is_job_worker(uuid), private.can_see_job(text),
  private.document_in_use(text) to authenticated;

-- UPDATE 3
create policy "Members delete their own media" on storage.objects for delete to authenticated
  using (bucket_id = 'worker-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

create function private.file_count(p_bucket text, p_folder text) returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from storage.objects where bucket_id = p_bucket and name like p_folder || '/%'
$$;
revoke execute on function private.file_count(text, text) from public, anon;
grant execute on function private.file_count(text, text) to authenticated;

-- Restrictive: it applies on top of the existing upload rules, which still decide whose folder is whose.
create policy "File limits" on storage.objects as restrictive for insert to authenticated
  with check (case bucket_id
    when 'job-photos' then private.file_count(bucket_id, (storage.foldername(name))[1]) < 6
    when 'worker-media' then private.file_count(bucket_id, (storage.foldername(name))[1]) < 30
    when 'worker-documents' then private.file_count(bucket_id, (storage.foldername(name))[1]) < 40
    else true end);

commit;
select 'UPDATES 2 AND 3 ARE LIVE' as result;
