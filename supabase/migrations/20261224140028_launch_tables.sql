-- TaskMate launch: tables, rules and permissions.
-- Additive only: nothing existing is dropped, revoked, renamed or rewritten.
-- Where an earlier rule was too open, a restrictive rule is added on top of it.

-- This schema is not exposed through the API.
create schema if not exists private;
grant usage on schema private to anon, authenticated, service_role;

-- ---------------------------------------------------------------- settings and tiers
create table public.platform_settings (
  id boolean primary key default true check (id),
  gst_enabled boolean not null default false,
  gst_rate_bps integer not null default 1000 check (gst_rate_bps between 0 and 3000),
  professional_commission_bps integer not null default 1400 check (professional_commission_bps between 0 and 10000),
  earnings_window_days integer not null default 30 check (earnings_window_days > 0),
  completion_window_days integer not null default 90 check (completion_window_days > 0),
  grace_days integer not null default 30 check (grace_days >= 0),
  overdue_days integer not null default 14 check (overdue_days > 0),
  -- Only records from this Stripe mode count, so test payments never mix with live ones.
  stripe_livemode boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.platform_settings default values;

create table public.achievement_tiers (
  rank smallint primary key,
  code text not null unique,
  name text not null,
  min_earnings_cents integer not null check (min_earnings_cents >= 0),
  min_completion_bps integer not null check (min_completion_bps between 0 and 10000),
  commission_bps integer not null check (commission_bps between 0 and 10000)
);
insert into public.achievement_tiers values
  (1, 'bronze',   'Bronze',        0,    0, 1800),
  (2, 'silver',   'Silver',   100000, 8500, 1600),
  (3, 'gold',     'Gold',     300000, 9200, 1400),
  (4, 'platinum', 'Platinum', 600000, 9700, 1190);

-- ---------------------------------------------------------------- administrators
create table public.admin_users (
  user_id uuid primary key references auth.users(id),
  created_at timestamptz not null default now()
);
create table public.admin_audit_log (
  id bigint generated always as identity primary key,
  admin_id uuid not null references auth.users(id),
  action text not null,
  target_id text,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- profiles
alter table public.profiles
  add column headline text check (char_length(headline) <= 120),
  add column business_name text check (char_length(business_name) <= 120),
  add column abn text check (abn ~ '^[0-9]{11}$'),
  add column website text check (char_length(website) <= 200 and website ~* '^https?://'),
  add column service_areas text[] not null default '{}' check (cardinality(service_areas) <= 20),
  add column avatar_path text check (avatar_path like id::text || '/%'),
  add column portfolio_paths text[] not null default '{}' check (cardinality(portfolio_paths) <= 12),
  add column suspended_at timestamptz,
  add column updated_at timestamptz not null default now();
alter table public.profiles
  add constraint profiles_lengths check (
    char_length(display_name) between 1 and 120 and char_length(phone) <= 30
    and char_length(suburb) <= 100 and char_length(bio) <= 2000 and cardinality(skills) <= 20);

-- ---------------------------------------------------------------- jobs, quotes, bookings
alter table public.jobs alter column customer_id set default auth.uid();
alter table public.jobs
  add column budget_flexible boolean not null default false,
  add column cancelled_at timestamptz,
  add column updated_at timestamptz not null default now();
create index jobs_customer_idx on public.jobs (customer_id, created_at desc);
create index jobs_status_idx on public.jobs (status, created_at desc);
create index quotes_worker_idx on public.quotes (worker_id, created_at desc);
create index reviews_reviewee_idx on public.reviews (reviewee_id);
create index reviews_reviewer_idx on public.reviews (reviewer_id);

-- The existing status column only allows four values, so the detailed step lives in stage
-- and status is kept in line with it by a trigger.
alter table public.bookings
  add column stage text not null default 'pending' check
    (stage in ('pending','confirmed','in_progress','awaiting_confirmation','completed','disputed','cancelled')),
  add column quote_id uuid references public.quotes(id),
  add column accepted_at timestamptz,
  add column started_at timestamptz,
  add column marked_done_at timestamptz,
  add column completed_at timestamptz,
  add column cancelled_at timestamptz,
  add column cancelled_by text check (cancelled_by in ('customer','worker','admin')),
  add column cancel_reason text check (char_length(cancel_reason) <= 1000),
  -- How this booking counts towards the worker's completion rate.
  add column outcome text check (outcome in ('completed','worker_fault','excluded')),
  add column outcome_at timestamptz;
create function private.sync_booking_status() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.status := case new.stage when 'pending' then 'pending' when 'completed' then 'completed'
    when 'cancelled' then 'cancelled' else 'confirmed' end;
  return new;
end $$;
create trigger sync_booking_status before insert or update on public.bookings
  for each row execute function private.sync_booking_status();
create unique index bookings_one_active_per_job on public.bookings (job_id) where stage <> 'cancelled';
create index bookings_customer_idx on public.bookings (customer_id, created_at desc);
create index bookings_worker_idx on public.bookings (worker_id, stage);
create index bookings_quote_idx on public.bookings (quote_id);

create table public.disputes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id),
  opened_by uuid not null references public.profiles(id),
  reason text not null check (char_length(reason) between 10 and 2000),
  status text not null default 'open' check (status in ('open','resolved')),
  resolution text check (resolution in ('completed','worker_fault','excluded')),
  resolution_note text,
  resolved_by uuid references auth.users(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index disputes_one_open_per_booking on public.disputes (booking_id) where status = 'open';
create index disputes_opened_by_idx on public.disputes (opened_by);

-- ---------------------------------------------------------------- job payments and commission
alter table public.payments
  add column job_id uuid references public.jobs(id),
  add column gst_rate_bps integer not null default 0,
  add column gst_cents integer not null default 0 check (gst_cents >= 0),
  add column tier_rank smallint references public.achievement_tiers(rank),
  add column professional boolean not null default false,
  add column refund_status text not null default 'none' check (refund_status in ('none','partial','refunded')),
  add column refunded_cents integer not null default 0 check (refunded_cents >= 0),
  add column is_fraudulent boolean not null default false,
  add column charge_disputed boolean not null default false,
  add column livemode boolean not null default false,
  add column stripe_charge_id text unique,
  add column failure_reason text,
  add column failed_at timestamptz,
  add column paid_at timestamptz,
  add column transaction_date timestamptz not null default now(),
  add constraint payments_customer_id_fkey foreign key (customer_id) references public.profiles(id),
  add constraint payments_worker_id_fkey foreign key (worker_id) references public.profiles(id),
  add constraint payments_booking_id_key unique (booking_id),
  add constraint payments_status_check check (status in ('pending','paid','cancelled')),
  add constraint payments_amounts_check check (
    amount_cents > 0 and commission_cents >= 0 and worker_payout_cents >= 0
    and worker_payout_cents = amount_cents - commission_cents - gst_cents);
create index payments_job_idx on public.payments (job_id);
create index payments_worker_paid_idx on public.payments (worker_id, paid_at) where status = 'paid';

-- ---------------------------------------------------------------- tiers
create table public.worker_tiers (
  worker_id uuid primary key references public.profiles(id),
  tier_rank smallint not null default 1 references public.achievement_tiers(rank),
  tier_since timestamptz not null default now(),
  grace_started_at timestamptz,
  grace_ends_at timestamptz,
  earnings_cents bigint not null default 0,
  completed_count integer not null default 0,
  eligible_count integer not null default 0,
  completion_bps integer,
  last_reviewed_at timestamptz
);
create table public.tier_history (
  id bigint generated always as identity primary key,
  worker_id uuid not null references public.profiles(id),
  event text not null check (event in ('started','upgraded','grace_started','grace_cleared','downgraded')),
  from_rank smallint references public.achievement_tiers(rank),
  to_rank smallint not null references public.achievement_tiers(rank),
  earnings_cents bigint not null,
  completion_bps integer,
  created_at timestamptz not null default now()
);
create index tier_history_worker_idx on public.tier_history (worker_id, created_at desc);

-- ---------------------------------------------------------------- Professional membership
create table public.stripe_customers (
  user_id uuid primary key references auth.users(id),
  stripe_customer_id text not null unique,
  livemode boolean not null default false,
  created_at timestamptz not null default now()
);
create table public.professional_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  stripe_subscription_id text not null unique,
  stripe_customer_id text not null,
  plan_interval text not null check (plan_interval in ('month','year')),
  status text not null,
  current_period_start timestamptz,
  current_period_end timestamptz,
  -- Only moved forward by a verified invoice.paid event. Benefits depend on this.
  paid_until timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  ended_at timestamptz,
  livemode boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index professional_subscriptions_user_idx on public.professional_subscriptions (user_id);

alter table public.membership_payments
  add column stripe_payment_intent_id text,
  add column plan_interval text check (plan_interval in ('month','year')),
  add column period_start timestamptz,
  add column period_end timestamptz,
  add column paid_at timestamptz,
  add column refunded_cents integer not null default 0 check (refunded_cents >= 0),
  add column failure_reason text,
  add column invoice_url text,
  add column is_renewal boolean not null default false,
  add column livemode boolean not null default false;
create index membership_payments_intent_idx on public.membership_payments (stripe_payment_intent_id);

alter table public.stripe_accounts add column livemode boolean not null default false;
alter table public.stripe_events add column livemode boolean, add column error text;

comment on table public.membership_plans is 'Unused, kept for reference. TaskMate Professional - Gold is the only paid membership.';
comment on table public.memberships is 'Unused. Replaced by professional_subscriptions.';
comment on table public."Memberships" is 'Unused. Replaced by professional_subscriptions.';

-- ---------------------------------------------------------------- helpers used by the rules
create function private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.admin_users where user_id = auth.uid())
$$;

create function private.is_active(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = p_user and suspended_at is null)
$$;

create function private.is_job_worker(p_job uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.quotes where job_id = p_job and worker_id = auth.uid())
$$;

create function private.require_user() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Please log in first.'; end if;
  if not private.is_active(auth.uid()) then
    raise exception 'This account is suspended. Please contact TaskMate support.';
  end if;
  return auth.uid();
end $$;

create function private.require_admin() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_admin() then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  return auth.uid();
end $$;

create function private.is_professional(p_worker uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  -- Three extra days cover the gap while Stripe collects a renewal. A cancelled plan gets none.
  select exists (
    select 1 from public.professional_subscriptions s, public.platform_settings c
    where s.user_id = p_worker and s.livemode = c.stripe_livemode
      and s.status in ('active','past_due')
      and s.paid_until + case when s.cancel_at_period_end then interval '0' else interval '3 days' end > now())
$$;

create function private.commission_bps(p_worker uuid) returns integer
language sql stable security definer set search_path = '' as $$
  -- The lowest applicable rate wins. Rates are never added together.
  select least(t.commission_bps,
    case when private.is_professional(p_worker) then c.professional_commission_bps else t.commission_bps end)
  from public.platform_settings c, public.achievement_tiers t
  where t.rank = coalesce((select tier_rank from public.worker_tiers where worker_id = p_worker), 1)
$$;

create function private.worker_stats(p_worker uuid,
  out earnings_cents bigint, out completed_count integer, out eligible_count integer, out completion_bps integer)
language plpgsql stable security definer set search_path = '' as $$
declare c public.platform_settings;
begin
  select * into c from public.platform_settings;

  select coalesce(sum(p.amount_cents - p.refunded_cents), 0) into earnings_cents
  from public.payments p join public.bookings b on b.id = p.booking_id
  where p.worker_id = p_worker and p.status = 'paid' and b.stage = 'completed'
    and not p.is_fraudulent and not p.charge_disputed and p.refund_status <> 'refunded'
    and p.livemode = c.stripe_livemode
    and p.paid_at > now() - make_interval(days => c.earnings_window_days);

  select count(*) filter (where b.outcome = 'completed'),
         count(*) filter (where b.outcome in ('completed','worker_fault')
           -- Accepted work left unfinished long after the agreed date counts as not completed.
           or (b.outcome is null and b.stage in ('confirmed','in_progress')
               and b.booking_date < current_date - c.overdue_days))
    into completed_count, eligible_count
  from public.bookings b
  where b.worker_id = p_worker
    and coalesce(b.outcome_at, now()) > now() - make_interval(days => c.completion_window_days)
    and not exists (select 1 from public.payments p where p.booking_id = b.id and p.is_fraudulent);

  completion_bps := case when eligible_count > 0 then floor(completed_count * 10000.0 / eligible_count) end;
end $$;

create function private.review_worker(p_worker uuid, p_skip_grace boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
declare s record; w public.worker_tiers; q smallint; v_grace integer;
begin
  insert into public.worker_tiers (worker_id) values (p_worker) on conflict do nothing;
  if found then
    insert into public.tier_history (worker_id, event, to_rank, earnings_cents) values (p_worker, 'started', 1, 0);
  end if;
  select * into w from public.worker_tiers where worker_id = p_worker for update;
  select * into s from private.worker_stats(p_worker);
  select grace_days into v_grace from public.platform_settings;
  -- Both the earnings and the completion requirement must be met.
  select max(rank) into q from public.achievement_tiers
    where rank = 1 or (s.earnings_cents >= min_earnings_cents and coalesce(s.completion_bps, 0) >= min_completion_bps);

  if q > w.tier_rank then
    insert into public.tier_history (worker_id, event, from_rank, to_rank, earnings_cents, completion_bps)
      values (p_worker, 'upgraded', w.tier_rank, q, s.earnings_cents, s.completion_bps);
    w.tier_rank := q; w.tier_since := now(); w.grace_started_at := null; w.grace_ends_at := null;
  elsif q = w.tier_rank then
    if w.grace_ends_at is not null then
      insert into public.tier_history (worker_id, event, from_rank, to_rank, earnings_cents, completion_bps)
        values (p_worker, 'grace_cleared', w.tier_rank, w.tier_rank, s.earnings_cents, s.completion_bps);
    end if;
    w.grace_started_at := null; w.grace_ends_at := null;
  elsif p_skip_grace or now() >= w.grace_ends_at then
    insert into public.tier_history (worker_id, event, from_rank, to_rank, earnings_cents, completion_bps)
      values (p_worker, 'downgraded', w.tier_rank, q, s.earnings_cents, s.completion_bps);
    w.tier_rank := q; w.tier_since := now(); w.grace_started_at := null; w.grace_ends_at := null;
  elsif w.grace_ends_at is null then
    w.grace_started_at := now(); w.grace_ends_at := now() + make_interval(days => v_grace);
    insert into public.tier_history (worker_id, event, from_rank, to_rank, earnings_cents, completion_bps)
      values (p_worker, 'grace_started', w.tier_rank, q, s.earnings_cents, s.completion_bps);
  end if;

  update public.worker_tiers set tier_rank = w.tier_rank, tier_since = w.tier_since,
    grace_started_at = w.grace_started_at, grace_ends_at = w.grace_ends_at,
    earnings_cents = s.earnings_cents, completed_count = s.completed_count,
    eligible_count = s.eligible_count, completion_bps = s.completion_bps, last_reviewed_at = now()
  where worker_id = p_worker;
end $$;

create function private.create_payment(p_booking uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare b public.bookings; c public.platform_settings; v_rate integer; v_comm integer; v_gst_rate integer; v_gst integer;
begin
  select * into b from public.bookings where id = p_booking;
  select * into c from public.platform_settings;
  v_rate := private.commission_bps(b.worker_id);
  v_comm := round(b.agreed_amount_cents * v_rate / 10000.0);
  v_gst_rate := case when c.gst_enabled then c.gst_rate_bps else 0 end;
  -- Commission percentages exclude GST, so GST is worked out on top of the commission.
  v_gst := round(v_comm * v_gst_rate / 10000.0);
  insert into public.payments (booking_id, job_id, customer_id, worker_id, amount_cents, commission_rate_bps,
    commission_cents, gst_rate_bps, gst_cents, worker_payout_cents, tier_rank, professional, livemode)
  values (b.id, b.job_id, b.customer_id, b.worker_id, b.agreed_amount_cents, v_rate, v_comm, v_gst_rate, v_gst,
    b.agreed_amount_cents - v_comm - v_gst,
    coalesce((select tier_rank from public.worker_tiers where worker_id = b.worker_id), 1),
    private.is_professional(b.worker_id), c.stripe_livemode)
  on conflict (booking_id) do nothing;
end $$;

-- ---------------------------------------------------------------- row level security
alter table public.platform_settings enable row level security;
alter table public.achievement_tiers enable row level security;
alter table public.admin_users enable row level security;
alter table public.admin_audit_log enable row level security;
alter table public.disputes enable row level security;
alter table public.worker_tiers enable row level security;
alter table public.tier_history enable row level security;
alter table public.stripe_customers enable row level security;
alter table public.professional_subscriptions enable row level security;

-- Profiles hold phone numbers. An earlier rule lets every member read every profile, so this
-- restrictive rule limits direct reads to your own. Public details come from checked functions.
create policy "Direct profile reads are own profile only" on public.profiles as restrictive for select to authenticated
  using (id = (select auth.uid()));

create policy "Workers view jobs they quoted on" on public.jobs for select to authenticated
  using (private.is_job_worker(id));
create policy "New jobs start open from active accounts" on public.jobs as restrictive for insert to authenticated
  with check (customer_id = (select auth.uid()) and status = 'open' and private.is_active((select auth.uid())));
create policy "Only open jobs can be edited" on public.jobs as restrictive for update to authenticated
  using (customer_id = (select auth.uid()) and status = 'open')
  with check (customer_id = (select auth.uid()) and status = 'open');

-- Quotes and bookings get no direct write permission. They only change through checked functions.

-- A payment row shows the worker's commission and payout, so only the worker reads it directly.
create policy "Payment details are private to the worker" on public.payments as restrictive for select to authenticated
  using (worker_id = (select auth.uid()));

create policy "Anyone can read tiers" on public.achievement_tiers for select to anon, authenticated using (true);
create policy "Workers view their own tier" on public.worker_tiers for select to authenticated using (worker_id = (select auth.uid()));
create policy "Workers view their own tier history" on public.tier_history for select to authenticated using (worker_id = (select auth.uid()));
create policy "Members view their own subscription" on public.professional_subscriptions for select to authenticated using (user_id = (select auth.uid()));
create policy "Booking parties view disputes" on public.disputes for select to authenticated
  using (exists (select 1 from public.bookings b where b.id = booking_id and (select auth.uid()) in (b.customer_id, b.worker_id)));

grant select on public.achievement_tiers to anon, authenticated;
grant select on public.profiles, public.jobs, public.quotes, public.bookings, public.reviews, public.payments,
  public.worker_tiers, public.tier_history, public.professional_subscriptions, public.membership_payments,
  public.disputes, public.stripe_accounts to authenticated;
grant insert (id, display_name, role) on public.profiles to authenticated;
grant update (display_name, phone, suburb, state, role, bio, skills, headline, business_name, abn, website,
  service_areas, avatar_path, portfolio_paths, updated_at) on public.profiles to authenticated;
grant insert (title, description, category, suburb, state, budget_cents, budget_flexible, preferred_date) on public.jobs to authenticated;
grant update (title, description, category, suburb, state, budget_cents, budget_flexible, preferred_date, updated_at) on public.jobs to authenticated;
grant insert (job_id, reviewer_id, reviewee_id, rating, comment) on public.reviews to authenticated;
grant select, insert, update on all tables in schema public to service_role;
grant execute on all functions in schema private to service_role;

-- The access rules above call these two helpers.
grant execute on function private.is_job_worker(uuid), private.is_active(uuid) to authenticated;

-- ---------------------------------------------------------------- photos
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('job-photos', 'job-photos', false, 5242880, array['image/jpeg','image/png','image/webp']),
  ('worker-media', 'worker-media', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

-- Job photos follow the job: whoever may see the job may see its photos.
create policy "Job photos follow job access" on storage.objects for select to authenticated
  using (bucket_id = 'job-photos' and exists (select 1 from public.jobs j where j.id::text = (storage.foldername(name))[1]));
create policy "Customers add photos to their open jobs" on storage.objects for insert to authenticated
  with check (bucket_id = 'job-photos' and exists (select 1 from public.jobs j
    where j.id::text = (storage.foldername(name))[1] and j.customer_id = (select auth.uid()) and j.status = 'open'));
create policy "Members view their own media" on storage.objects for select to authenticated
  using (bucket_id = 'worker-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Members add their own media" on storage.objects for insert to authenticated
  with check (bucket_id = 'worker-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
