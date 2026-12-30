-- LIVE since 30 December 2026. This is updates 2 and 3 together, without the five old rules update 2 also removed.
-- Those are at the end of needs-approval/6_pay_first.sql.
--
-- What it does: removes permissions the website does not use, and limits uploads. It deletes no accounts, jobs, payments, photos, rules or records.
--   1. Members can no longer read some private details straight from the database, going around the website:
--      why the other person cancelled a booking, and how much TaskMate keeps from a payment.
--   2. Visitors and members lose leftover permissions from the first version of TaskMate.
--   3. Internal helper functions can only be used by the access rules that need them.
--   4. Members can delete their own profile and portfolio photos. Until now a removed photo stopped showing, but its file stayed.
--   5. One account can store at most 6 photos per job, 30 profile photos and 40 private documents.
-- How to undo it: run needs-approval/undo/2_and_3_permissions_and_photo_limits_undo.sql.

begin;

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

-- 3. These cannot be reached from the web, so this is a second lock. Signed-in members keep the five the access rules use.
revoke execute on all functions in schema private from public, anon, authenticated;
grant execute on function private.is_admin(), private.is_active(uuid), private.is_job_worker(uuid), private.can_see_job(text),
  private.document_in_use(text) to authenticated;


-- 4 and 5. Photos.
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
