-- UNDO for one_account_step_1 and one_account_step_2. Only needed if something goes wrong.
--
-- What it does: removes the rules and functions those two files added, and puts back the four original functions.
-- What it does not do: it changes and deletes no accounts, jobs, bookings, reviews, payments or memberships.
-- After running it, full names are visible to other members again.
-- When not to run it: if worker_card, list_workers, worker_profile or my_bookings have been updated since step 1.
--   This file puts back the versions from before step 1, so it would overwrite those later updates.

begin;
set local lock_timeout = '5s';

drop policy if exists "Direct job reads are own jobs only" on public.jobs;
drop policy if exists "Posting a job needs customer access" on public.jobs;
drop policy if exists "Job photos are visible to people who can open the job" on storage.objects;
drop policy if exists "Job photos never go beyond people who can open the job" on storage.objects;
drop policy if exists "Visitors never see job photos" on storage.objects;
drop trigger if exists keep_private_details_out on public.jobs;
drop trigger if exists keep_private_details_out on public.profiles;
drop trigger if exists keep_private_details_out on public.quotes;
drop trigger if exists keep_private_details_out on public.reviews;

create or replace function private.worker_card(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Public details only: no phone, ABN, email or earnings.
  select jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'suburb', p.suburb, 'state', p.state, 'bio', p.bio,
    'skills', p.skills, 'service_areas', p.service_areas, 'headline', p.headline, 'avatar_path', p.avatar_path,
    'professional', pro.v,
    'business_name', case when pro.v then p.business_name end,
    'website', case when pro.v then p.website end,
    'portfolio_paths', case when pro.v then p.portfolio_paths else p.portfolio_paths[1:4] end,
    'tier', t.name, 'tier_rank', t.rank,
    'rating', (select round(avg(r.rating), 1) from public.reviews r where r.reviewee_id = p.id),
    'review_count', (select count(*) from public.reviews r where r.reviewee_id = p.id),
    'completed_jobs', (select count(*) from public.bookings b where b.worker_id = p.id and b.outcome = 'completed'))
  from public.profiles p
  cross join lateral (select private.is_professional(p.id) as v) pro
  left join public.worker_tiers wt on wt.worker_id = p.id
  join public.achievement_tiers t on t.rank = coalesce(wt.tier_rank, 1)
  where p.id = p_worker
$$;

create or replace function public.list_workers(p_search text default '', p_area text default '') returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(card order by (card->>'professional')::boolean desc, (card->>'tier_rank')::int desc,
    (card->>'rating')::numeric desc nulls last, card->>'name'), '[]')
  from (
    select private.worker_card(p.id) as card from public.profiles p
    where p.role in ('worker','both') and p.suspended_at is null
      and p.bio is not null and cardinality(p.skills) > 0
      and (coalesce(p_area, '') = '' or concat_ws(' ', p.suburb, array_to_string(p.service_areas, ' ')) ilike '%' || p_area || '%')
      and (coalesce(p_search, '') = '' or concat_ws(' ', p.display_name, p.headline, p.bio, array_to_string(p.skills, ' ')) ilike '%' || p_search || '%')
    limit 200) x
$$;

create or replace function public.worker_profile(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select private.worker_card(p.id) || jsonb_build_object('reviews', coalesce((
    select jsonb_agg(jsonb_build_object('rating', r.rating, 'comment', r.comment, 'date', r.created_at) order by r.created_at desc)
    from (select * from public.reviews where reviewee_id = p.id order by created_at desc limit 20) r), '[]'))
  from public.profiles p where p.id = p_worker and p.role in ('worker','both') and p.suspended_at is null
$$;

create or replace function public.my_bookings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'job_id', b.job_id, 'title', j.title, 'suburb', j.suburb, 'description', j.description,
      'role', case when b.worker_id = uid then 'worker' else 'customer' end,
      'stage', b.stage, 'amount_cents', b.agreed_amount_cents, 'date', b.booking_date, 'created_at', b.created_at,
      'completed_at', b.completed_at, 'cancelled_by', b.cancelled_by, 'cancel_reason', b.cancel_reason,
      'worker_id', b.worker_id, 'other_name', o.display_name,
      -- Phone numbers are shared only once the worker has accepted.
      'other_phone', case when b.stage not in ('pending','cancelled') then o.phone end,
      'reviewed', exists (select 1 from public.reviews r where r.job_id = b.job_id),
      'worker_can_be_paid', exists (select 1 from public.stripe_accounts a, public.platform_settings c
        where a.worker_id = b.worker_id and a.payouts_enabled and a.livemode = c.stripe_livemode),
      'payment', case when p.id is not null then jsonb_build_object('status', p.status, 'paid_at', p.paid_at,
          'refund_status', p.refund_status, 'refunded_cents', p.refunded_cents, 'failure_reason', p.failure_reason)
        || case when b.worker_id = uid then jsonb_build_object('commission_rate_bps', p.commission_rate_bps,
          'commission_cents', p.commission_cents, 'gst_cents', p.gst_cents, 'net_cents', p.worker_payout_cents) else '{}' end end
      ) order by b.created_at desc), '[]')
    from public.bookings b join public.jobs j on j.id = b.job_id
    join public.profiles o on o.id = case when b.worker_id = uid then b.customer_id else b.worker_id end
    left join public.payments p on p.booking_id = b.id
    where uid in (b.customer_id, b.worker_id));
end $$;

drop function if exists public.job_details(uuid);
drop function if exists private.can_see_job(text);
drop function if exists private.keep_private_details_out();
drop function if exists private.public_name(text);

commit;
notify pgrst, 'reload schema';
