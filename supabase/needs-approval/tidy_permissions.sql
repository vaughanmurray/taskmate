-- FOR APPROVAL. This file has NOT been run. It sits outside supabase/migrations so nothing runs it automatically.
--
-- What it does: tidies permissions left over from the original project. It deletes no accounts, jobs, payments or tables.
-- Why it needs your approval: it removes permissions and access rules, which is a one-way change unless you put them back.
-- If you do not run it: the site still works. Row level security already blocks these actions. This adds a second lock.
-- When to run it: only after both one_account steps. Step 1 stops if this has already changed the rules it checks.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.

begin;

-- Safety check: stop if the rules that must stay are missing.
do $$ begin
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'profiles'
      and policyname in ('Users can create own profile', 'Users can update own profile', 'Users can view own profile')) <> 3 then
    raise exception 'Stopped: a profile rule that must stay is missing. Nothing was changed.';
  end if;
end $$;

-- 1. Visitors and members lose permissions the site never uses (delete, truncate, and direct writes to money and admin tables).
revoke all on public."Memberships", public.memberships, public.membership_plans, public.admin_users, public.admin_audit_log,
  public.platform_settings, public.stripe_customers, public.stripe_events, public.achievement_tiers, public.disputes,
  public.membership_payments, public.payments, public.professional_subscriptions, public.stripe_accounts,
  public.tier_history, public.worker_tiers from anon, authenticated;
revoke delete, truncate, references, trigger on public.bookings, public.jobs, public.messages, public.profiles,
  public.quotes, public.reviews, public.worker_availability from anon, authenticated;

-- 2. Give back only what is needed: reading your own records (row level security still decides which rows).
grant select on public.achievement_tiers to anon, authenticated;
grant select on public.disputes, public.membership_payments, public.payments, public.professional_subscriptions,
  public.stripe_accounts, public.tier_history, public.worker_tiers to authenticated;

-- 3. Remove access rules that are exact duplicates, or that newer checked functions replaced.
drop policy if exists "Users create own profile" on public.profiles;
drop policy if exists "Users update own profile" on public.profiles;
drop policy if exists "Profiles are readable by authenticated users" on public.profiles;
drop policy if exists "Workers can submit their own quotes" on public.quotes;
drop policy if exists "Customers can request bookings" on public.bookings;

-- 4. Internal helper functions can only be run by the server. They are not reachable from the web, so this is a second lock.
--    The two helpers that the access rules use stay available to signed-in members.
revoke execute on function private.review_worker(uuid, boolean), private.create_payment(uuid), private.reopen_job(uuid),
  private.log_admin(text, text, jsonb), private.worker_stats(uuid), private.commission_bps(uuid), private.is_professional(uuid),
  private.worker_card(uuid), private.is_admin(), private.require_admin(), private.require_user(), private.require_service(),
  private.is_active(uuid), private.is_job_worker(uuid) from public, anon, authenticated;
grant execute on function private.is_active(uuid), private.is_job_worker(uuid) to authenticated;

-- 5. Mark the four old paid plans as not for sale. The rows stay for reference.
update public.membership_plans set active = false where active;

commit;
