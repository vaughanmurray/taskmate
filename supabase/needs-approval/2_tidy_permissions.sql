-- FOR APPROVAL. This file has NOT been run. It sits outside supabase/migrations so nothing runs it automatically.
--
-- What it does: removes permissions the website does not use. It deletes no accounts, jobs, payments, tables or records.
--   1. Members can no longer read some private details straight from the database, going around the website:
--      why the other person cancelled a booking, and how much TaskMate keeps from a payment.
--   2. Visitors and members lose leftover permissions from the first version of TaskMate.
--   3. Removes access rules that are exact duplicates, or that newer checked functions replaced.
--   4. Internal helper functions can only be used by the access rules that need them.
-- If you do not run it: the website still works, and people still cannot open each other's records.
-- Before running it: make a backup. See docs/database.md.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
-- How to undo it: run undo/2_tidy_permissions_undo.sql.
--
-- An earlier draft of this file would have stopped administrators opening worker documents. That is corrected here.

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

commit;
