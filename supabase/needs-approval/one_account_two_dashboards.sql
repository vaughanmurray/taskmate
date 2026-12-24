-- FOR APPROVAL. This file has NOT been run. It sits outside supabase/migrations so nothing runs it automatically.
--
-- What it does: adds the privacy rules for accounts that can both hire and work.
-- What it does not do: it changes, deletes and moves no accounts, jobs, bookings, reviews, payments or memberships.
--   Full names stay stored as they are, for administrators, payments and identity checks.
-- When to run it: just before the one-account website is published. On the older website, workers cannot open
--   other people's job pages once rule 5 is on.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.

begin;

-- ---------------------------------------------------------------- 1. Other people see "Vaughan M.", never the full name
create function private.public_name(p_full text) returns text
language sql immutable set search_path = '' as $$
  -- "Murray, Vaughan" is turned around first, so a surname is never mistaken for a first name.
  select case
    when p_full is null or p_full ~ '@' or w[1] is null or lower(p_full) = 'taskmate member' then 'TaskMate member'
    when cardinality(w) = 1 then w[1]
    else w[1] || ' ' || upper(left(w[cardinality(w)], 1)) || '.' end
  from (select string_to_array(btrim(regexp_replace(
    case when p_full like '%,%' then split_part(p_full, ',', 2) || ' ' || split_part(p_full, ',', 1) else p_full end,
    '[\s\u00a0._]+', ' ', 'g')), ' ') as w) x
$$;
revoke execute on function private.public_name(text) from public, anon, authenticated;

-- Worker profiles, search results and quotes. Only the name line is different.
create or replace function private.worker_card(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Public details only: no full name, phone, ABN, email or earnings.
  select jsonb_build_object(
    'id', p.id, 'name', private.public_name(p.display_name), 'suburb', p.suburb, 'state', p.state, 'bio', p.bio,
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

-- Searching for a surname no longer finds anyone, so a hidden surname cannot be guessed.
create or replace function public.list_workers(p_search text default '', p_area text default '') returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(card order by (card->>'professional')::boolean desc, (card->>'tier_rank')::int desc,
    (card->>'rating')::numeric desc nulls last, card->>'name'), '[]')
  from (
    select private.worker_card(p.id) as card from public.profiles p
    where p.role in ('worker','both') and p.suspended_at is null
      and p.bio is not null and cardinality(p.skills) > 0
      and (coalesce(p_area, '') = '' or concat_ws(' ', p.suburb, array_to_string(p.service_areas, ' ')) ilike '%' || p_area || '%')
      and (coalesce(p_search, '') = '' or concat_ws(' ', private.public_name(p.display_name), p.headline, p.bio, array_to_string(p.skills, ' ')) ilike '%' || p_search || '%')
    limit 200) x
$$;

-- Bookings. Phone numbers are still shared only between the two people, once the worker accepts.
create or replace function public.my_bookings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'job_id', b.job_id, 'title', j.title, 'suburb', j.suburb, 'description', j.description,
      'role', case when b.worker_id = uid then 'worker' else 'customer' end,
      'stage', b.stage, 'amount_cents', b.agreed_amount_cents, 'date', b.booking_date, 'created_at', b.created_at,
      'completed_at', b.completed_at, 'cancelled_by', b.cancelled_by, 'cancel_reason', b.cancel_reason,
      'worker_id', b.worker_id, 'other_name', private.public_name(o.display_name),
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

-- ---------------------------------------------------------------- 2. Customers have no public profile
-- A profile can be opened only once its owner has filled in their services and description, or quoted on your job.
create or replace function public.worker_profile(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select private.worker_card(p.id) || jsonb_build_object('reviews', coalesce((
    select jsonb_agg(jsonb_build_object('rating', r.rating, 'comment', r.comment, 'date', r.created_at) order by r.created_at desc)
    from (select * from public.reviews where reviewee_id = p.id order by created_at desc limit 20) r), '[]'))
  from public.profiles p where p.id = p_worker and p.role in ('worker','both') and p.suspended_at is null
    -- Listed in Find workers, or your own profile, or a worker who quoted on your job.
    and ((p.bio is not null and cardinality(p.skills) > 0)
      or p.id = auth.uid()
      or exists (select 1 from public.quotes q join public.jobs j on j.id = q.job_id
        where q.worker_id = p.id and j.customer_id = auth.uid()))
$$;

-- ---------------------------------------------------------------- 3. Posting a job needs customer access
-- An extra condition on top of the existing rules. It can only narrow what is allowed.
create policy "Posting a job needs customer access" on public.jobs as restrictive for insert to authenticated
  with check (exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.role in ('customer','both')));

-- ---------------------------------------------------------------- 4. No phone numbers or email addresses in job posts
-- Checked only when someone posts a job or edits its text. Existing jobs are not touched.
create function private.keep_contact_details_out() returns trigger
language plpgsql set search_path = '' as $$
begin
  if concat_ws(' | ', new.title, new.description, new.suburb) ~*
    '[^\s@]+@[^\s@]+\.[a-z]{2,}|(\+?61|\m0)[\s().-]*[2-478]([\s().-]*[0-9]){8}' then
    raise exception 'Please remove phone numbers and email addresses from the job. Your phone number is shared with the worker once they accept your booking.';
  end if;
  return new;
end $$;
revoke execute on function private.keep_contact_details_out() from public, anon, authenticated;
create trigger keep_contact_details_out before insert or update of title, description, suburb on public.jobs
  for each row execute function private.keep_contact_details_out();

-- ---------------------------------------------------------------- 5. Workers see the job, not who posted it
-- Who may open a job: its customer, any active member while it is open, and workers who quoted on it.
create function private.can_see_job(p_job text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.jobs j join public.profiles c on c.id = j.customer_id
    where j.id::text = p_job and (j.customer_id = auth.uid()
      or (j.status = 'open' and c.suspended_at is null and private.is_active(auth.uid()))
      or private.is_job_worker(j.id)))
$$;
revoke execute on function private.can_see_job(text) from public, anon;
grant execute on function private.can_see_job(text) to authenticated;

-- The job page reads this. It has everything needed to quote and nothing about the customer.
create function public.job_details(p_job uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select jsonb_build_object('id', j.id, 'title', j.title, 'description', j.description, 'category', j.category,
      'suburb', j.suburb, 'state', j.state, 'budget_cents', j.budget_cents, 'budget_flexible', j.budget_flexible,
      'preferred_date', j.preferred_date, 'status', j.status, 'created_at', j.created_at, 'mine', j.customer_id = uid)
    from public.jobs j where j.id = p_job and private.can_see_job(j.id::text));
end $$;
revoke execute on function public.job_details(uuid) from public, anon;
grant execute on function public.job_details(uuid) to authenticated;

-- The jobs table also holds the customer's account number, so only the customer reads it directly.
create policy "Direct job reads are own jobs only" on public.jobs as restrictive for select to authenticated
  using (customer_id = (select auth.uid()));

-- Job photos keep working for everyone who may open the job.
create policy "Job photos are visible to people who can open the job" on storage.objects for select to authenticated
  using (bucket_id = 'job-photos' and private.can_see_job((storage.foldername(name))[1]));

commit;
