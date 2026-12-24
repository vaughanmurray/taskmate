-- STEP 1 OF 2. ALREADY RUN on the live database on 24 December 2026. Kept as a record. Do not run it again.
--
-- Run this BEFORE publishing the one-account website. The current website keeps working with it.
--   Never publish first: without this file, the older profile function shows full names, not "Vaughan M.".
-- Order, in one sitting: this file, publish, step 2 straight away.
-- What it does: adds the privacy rules for accounts that can both hire and work.
-- What it does not do: it changes, deletes and moves no accounts, jobs, bookings, reviews, payments or memberships,
--   and it removes no existing permission or access rule. Full names stay stored for administrators and payments.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
-- How to undo it: one_account_undo.sql.

begin;
set local lock_timeout = '5s';
set local search_path = public;

-- ---------------------------------------------------------------- 0. Stop unless the database is the one that was reviewed
do $check$
declare v_problems text;
begin
  select string_agg('- ' || problem, E'\n' order by problem) into v_problems from (
    select 'already exists: function ' || p.proname as problem from pg_proc p
      where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
        and p.proname in ('public_name', 'keep_private_details_out', 'can_see_job', 'job_details')
    union all
    select 'already exists: trigger on ' || tgrelid::regclass::text from pg_trigger where tgname = 'keep_private_details_out'
    union all
    select 'different from the reviewed version: function ' || e.name
      from (values
      ('private.worker_card', '1402e401a0dfbeaa64fcd7cb5c7a349c'),
      ('public.list_workers', 'f8b81407c73ca3fb86ea78d3830e747e'),
      ('public.worker_profile', '1c6824ca62a8550be6bf2dad20cfb906'),
      ('public.my_bookings', 'fa44f0fbd9e44c7cef165a7cf5447231'),
      ('private.require_user', '1a1f89608da09014eefe4ab3f7f6689d'),
      ('private.is_active', '8dab3fbae1ed681d87a0f23ec9db244f')
      ) e(name, print)
      where (select count(*) from pg_proc p where p.pronamespace::regnamespace::text || '.' || p.proname = e.name) <> 1
        or not exists (select 1 from pg_proc p where p.pronamespace::regnamespace::text || '.' || p.proname = e.name
          and md5(p.prosrc) = e.print and p.prosecdef)
    union all
    -- An extra, missing or edited rule on these three tables means the privacy review has to be repeated.
    select 'different from the reviewed version: rule "' || coalesce(e.name, l.policyname) || '" on ' || coalesce(e.tab, l.tab)
      from (values
      ('public.jobs', 'Customers can create their own jobs', '02e248ae61ad2884730c6fa52748632b'),
      ('public.jobs', 'New jobs start open from active accounts', 'ba7dab2cbd70dd78d137e70d2801e7e7'),
      ('public.jobs', 'Authenticated users can view open jobs', '5cebf6957d9e7361333b54a4a8557a14'),
      ('public.jobs', 'Workers view jobs they quoted on', 'c4d1e590f0c2ddff43eab8f044557659'),
      ('public.jobs', 'Customers can update their own jobs', 'db13bbbd706aa08f997620280dfe6363'),
      ('public.jobs', 'Only open jobs can be edited', '26f2691eb9964cd0a7709e3a3b7d16e5'),
      ('public.profiles', 'Users can create own profile', '811141c691b0b9d59d18e012a1aa17e3'),
      ('public.profiles', 'Users create own profile', '811141c691b0b9d59d18e012a1aa17e3'),
      ('public.profiles', 'Direct profile reads are own profile only', '22b7a1bf13d39c4d46c75cf3bf238fd7'),
      ('public.profiles', 'Profiles are readable by authenticated users', '50d046ee1a42195cf040087a870012b5'),
      ('public.profiles', 'Users can view own profile', '0535c4b2184e34ac386148925e2c2a95'),
      ('public.profiles', 'Users can update own profile', '3ac8608ae32b08e10dd79e2fa168a53b'),
      ('public.profiles', 'Users update own profile', '3ac8608ae32b08e10dd79e2fa168a53b'),
      ('storage.objects', 'Customers add photos to their open jobs', '1cc4bff5dfc5540cf646446340cb9f01'),
      ('storage.objects', 'Members add their own media', '6de958f45f574ff58125365b75ac6420'),
      ('storage.objects', 'Job photos follow job access', 'b9d9af3900deba49827fd15295cd583e'),
      ('storage.objects', 'Members view their own media', '28109e33cb61f0948a7ea88664cd95e6')
      ) e(tab, name, print)
      full join (select schemaname || '.' || tablename as tab, policyname::text,
          md5(concat_ws('|', permissive, cmd, roles::text, qual, with_check)) as print from pg_policies
        where schemaname || '.' || tablename in ('public.jobs', 'public.profiles', 'storage.objects')) l
        on l.tab = e.tab and l.policyname = e.name and l.print = e.print
      where e.name is null or l.policyname is null
    union all
    select 'row level security is off: ' || c.oid::regclass::text from pg_class c
      where c.oid in ('public.jobs'::regclass, 'public.profiles'::regclass, 'storage.objects'::regclass) and not c.relrowsecurity
    union all
    select 'the job-photos folder is missing or public' where not exists (
      select 1 from storage.buckets where id = 'job-photos' and not public)
  ) x;
  if v_problems is not null then
    raise exception E'Stopped. Nothing was changed. This database is not the one that was reviewed:\n%', v_problems;
  end if;
end $check$;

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

-- Bookings. Only the name line is different. Phone numbers are still shared only once the worker accepts.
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

-- ---------------------------------------------------------------- 4. Private details stay out of text that others read
-- Checked only when someone saves new text. Existing records are not touched.
create function private.keep_private_details_out() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb := to_jsonb(new);
  v_name text; v_text text; w text[];
begin
  -- The first argument is the column holding the writer's account. The others are the text columns to check.
  -- This runs before the access rules, so it only ever looks up the name of the person who is logged in.
  -- Otherwise someone could put another account's number here and use the answer to test guesses of that person's surname.
  v_name := case when tg_table_name = 'profiles' then r->>'display_name'
    else (select p.display_name from public.profiles p where p.id = (r->>tg_argv[0])::uuid and p.id = auth.uid()) end;
  w := string_to_array(btrim(lower(regexp_replace(v_name, '[^[:alnum:]]+', ' ', 'g'))), ' ');
  for i in 1 .. tg_nargs - 1 loop
    v_text := r->>tg_argv[i];
    if tg_table_name in ('jobs', 'reviews') and v_text ~*
      '[^\s@]+@[^\s@]+\.[a-z]{2,}|((\+|\m(00)?)61|\m0)[\s().-]*[2-478]([\s().-]*[0-9]){8}' then
      raise exception '%', case tg_table_name
        when 'jobs' then 'Please remove phone numbers and email addresses from the job. Your phone number is shared with the worker once they accept your booking.'
        else 'Please remove phone numbers and email addresses. Everyone can read reviews.' end;
    end if;
    v_text := ' ' || lower(regexp_replace(v_text, '[^[:alnum:]]+', ' ', 'g')) || ' ';
    if cardinality(w) > 1 and v_name <> 'TaskMate member'
      and (strpos(v_text, ' ' || array_to_string(w, ' ') || ' ') > 0
        or strpos(v_text, ' ' || w[1] || ' ' || w[cardinality(w)] || ' ') > 0
        or strpos(v_text, ' ' || w[cardinality(w)] || ' ' || w[1] || ' ') > 0) then
      raise exception 'Please take out your full name. Other people should see only your first name and the first letter of your surname.';
    end if;
  end loop;
  return new;
end $$;
revoke execute on function private.keep_private_details_out() from public, anon, authenticated;
create trigger keep_private_details_out before insert or update of title, description, category, suburb, state on public.jobs
  for each row execute function private.keep_private_details_out('customer_id', 'title', 'description', 'category', 'suburb', 'state');
create trigger keep_private_details_out before insert or update of display_name, headline, bio, business_name, skills, service_areas on public.profiles
  for each row execute function private.keep_private_details_out('id', 'headline', 'bio', 'business_name', 'skills', 'service_areas');
create trigger keep_private_details_out before insert or update of message on public.quotes
  for each row execute function private.keep_private_details_out('worker_id', 'message');
create trigger keep_private_details_out before insert or update of comment on public.reviews
  for each row execute function private.keep_private_details_out('reviewer_id', 'comment');

-- ---------------------------------------------------------------- 5. Workers see the job, not who posted it
-- Who may open a job: its customer, any active member while it is open, and active workers whose quote is waiting or accepted.
create function private.can_see_job(p_job text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.jobs j join public.profiles c on c.id = j.customer_id
    where j.id::text = p_job and (j.customer_id = auth.uid()
      or (private.is_active(auth.uid()) and ((j.status = 'open' and c.suspended_at is null)
        or exists (select 1 from public.quotes q where q.job_id = j.id and q.worker_id = auth.uid()
          and q.status in ('pending','accepted'))))))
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

-- ---------------------------------------------------------------- 6. Job photos follow the same test
create policy "Job photos are visible to people who can open the job" on storage.objects for select to authenticated
  using (bucket_id = 'job-photos' and private.can_see_job((storage.foldername(name))[1]));
-- Restrictive rules always apply, so no older, broader or future rule can open job photos to anyone else.
create policy "Job photos never go beyond people who can open the job" on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'job-photos' or private.can_see_job((storage.foldername(name))[1]));
create policy "Visitors never see job photos" on storage.objects as restrictive for select to anon
  using (bucket_id <> 'job-photos');

commit;
notify pgrst, 'reload schema';
