-- Undoes 2_tidy_permissions.sql. Puts back the permissions and rules exactly as they were on 28 December 2026. No records are changed.
begin;

revoke select (id, customer_id, worker_id) on public.bookings from authenticated;
grant maintain on public."Memberships", public.achievement_tiers, public.bookings, public.disputes, public.jobs, public.membership_payments, public.membership_plans, public.memberships, public.payments, public.professional_subscriptions, public.profiles, public.quotes, public.reviews, public.stripe_accounts, public.tier_history, public.worker_availability, public.worker_tiers to anon, authenticated;
grant select on public."Memberships", public.disputes, public.membership_payments, public.membership_plans, public.memberships, public.payments, public.professional_subscriptions, public.stripe_accounts, public.tier_history, public.worker_tiers to anon, authenticated;
grant select on public.bookings to authenticated;
grant usage, select on sequence public.admin_audit_log_id_seq, public.moderation_actions_id_seq, public.tier_history_id_seq to anon, authenticated;

create policy "Users create own profile" on public.profiles as PERMISSIVE for INSERT to authenticated  with check ((auth.uid() = id));
create policy "Users update own profile" on public.profiles as PERMISSIVE for UPDATE to authenticated using ((auth.uid() = id)) with check ((auth.uid() = id));
create policy "Profiles are readable by authenticated users" on public.profiles as PERMISSIVE for SELECT to authenticated using (true) ;
create policy "Workers can submit their own quotes" on public.quotes as PERMISSIVE for INSERT to authenticated  with check ((worker_id = auth.uid()));
create policy "Customers can request bookings" on public.bookings as PERMISSIVE for INSERT to authenticated  with check (((auth.uid() = customer_id) AND (customer_id <> worker_id) AND (EXISTS ( SELECT 1
   FROM jobs
  WHERE ((jobs.id = bookings.job_id) AND (jobs.customer_id = auth.uid()))))));

grant execute on function private.commission_bps(uuid), private.create_payment(uuid), private.is_active(uuid), private.is_admin(), private.is_job_worker(uuid), private.is_professional(uuid), private.log_admin(text,text,jsonb), private.reopen_job(uuid), private.require_admin(), private.require_service(), private.require_user(), private.review_worker(uuid,boolean), private.sync_booking_status(), private.worker_card(uuid), private.worker_stats(uuid) to public, anon, authenticated;

commit;
