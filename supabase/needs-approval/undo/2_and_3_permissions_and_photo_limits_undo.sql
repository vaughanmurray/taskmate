-- Undoes permissions_and_photo_limits. Undo 6 first if it is live. Puts back the permissions as they were on 28 December 2026. No photos, documents or records are changed.
begin;

revoke select (id, customer_id, worker_id) on public.bookings from authenticated;
grant maintain on public."Memberships", public.achievement_tiers, public.bookings, public.disputes, public.jobs, public.membership_payments, public.membership_plans, public.memberships, public.payments, public.professional_subscriptions, public.profiles, public.quotes, public.reviews, public.stripe_accounts, public.tier_history, public.worker_availability, public.worker_tiers to anon, authenticated;
grant select on public."Memberships", public.disputes, public.membership_payments, public.membership_plans, public.memberships, public.payments, public.professional_subscriptions, public.stripe_accounts, public.tier_history, public.worker_tiers to anon, authenticated;
grant select on public.bookings to authenticated;
grant usage, select on sequence public.admin_audit_log_id_seq, public.moderation_actions_id_seq, public.tier_history_id_seq to anon, authenticated;

grant execute on function private.commission_bps(uuid), private.create_payment(uuid), private.is_active(uuid), private.is_admin(), private.is_job_worker(uuid), private.is_professional(uuid), private.log_admin(text,text,jsonb), private.reopen_job(uuid), private.require_admin(), private.require_service(), private.require_user(), private.review_worker(uuid,boolean), private.sync_booking_status(), private.worker_card(uuid), private.worker_stats(uuid) to public, anon, authenticated;

drop policy "Members delete their own media" on storage.objects;
drop policy "File limits" on storage.objects;
drop function private.file_count(text, text);
commit;
