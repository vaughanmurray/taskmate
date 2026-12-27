-- TaskMate booking fee, minimum job price, and a full record of money sent to workers.
-- Additive: no existing record is changed or removed. The website that was live before this keeps working with it.

-- ---------------------------------------------------------------- settings
alter table public.platform_settings
  -- The booking fee is for using TaskMate. It depends only on the job price, never on how the customer pays.
  add column booking_fee_bps integer not null default 300 check (booking_fee_bps between 0 and 2000),
  add column booking_fee_min_cents integer not null default 200 check (booking_fee_min_cents between 0 and 5000),
  -- Below about $12, one job can cost TaskMate more to run than it brings in.
  add column min_job_cents integer not null default 2000 check (min_job_cents between 500 and 10000);

create function private.booking_fee(p_amount integer) returns integer
language sql stable security definer set search_path = '' as $$
  select greatest(booking_fee_min_cents, round(p_amount * booking_fee_bps / 10000.0)::integer) from public.platform_settings
$$;
revoke execute on function private.booking_fee(integer) from public, anon, authenticated;

-- Shown to visitors so the website never has its own copy of the numbers.
create function public.pricing() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('booking_fee_bps', booking_fee_bps, 'booking_fee_min_cents', booking_fee_min_cents,
    'min_job_cents', min_job_cents) from public.platform_settings
$$;

-- ---------------------------------------------------------------- bookings and payments
-- Fixed when the customer accepts the quote. Bookings made before today keep no fee.
alter table public.bookings add column booking_fee_cents integer not null default 0 check (booking_fee_cents >= 0);

alter table public.payments
  add column booking_fee_cents integer not null default 0 check (booking_fee_cents >= 0),
  -- Included in the booking fee, not added to it.
  add column booking_fee_gst_cents integer not null default 0 check (booking_fee_gst_cents >= 0),
  -- refunded_cents stays the refunded part of the job price. This is the refunded part of the booking fee.
  add column booking_fee_refunded_cents integer not null default 0 check (booking_fee_refunded_cents >= 0),
  add column stripe_transfer_id text unique,
  -- What the worker has been sent, less anything taken back.
  add column worker_sent_cents integer not null default 0,
  add column receipt_url text,
  add column dispute_status text,
  add column dispute_fee_cents integer not null default 0,
  -- Something an administrator should look at.
  add column attention text,
  -- How many times moving money to or from the worker has failed.
  add column failed_moves integer not null default 0;

-- ---------------------------------------------------------------- record of money to workers
create table public.worker_payouts (
  id text primary key,
  worker_id uuid not null references public.profiles(id),
  stripe_account_id text not null,
  amount_cents integer not null,
  status text not null,
  arrival_date timestamptz,
  failure_reason text,
  livemode boolean not null,
  matched boolean not null default false,
  created_at timestamptz not null,
  updated_at timestamptz not null default now()
);
create index worker_payouts_worker_idx on public.worker_payouts (worker_id, created_at desc);

create table public.worker_transfers (
  id text primary key,
  payment_id uuid not null references public.payments(id),
  worker_id uuid not null references public.profiles(id),
  kind text not null check (kind in ('sent','taken_back')),
  amount_cents integer not null check (amount_cents > 0),
  stripe_transfer_id text not null,
  destination_payment text,
  payout_id text references public.worker_payouts(id),
  livemode boolean not null,
  created_at timestamptz not null
);
create index worker_transfers_payment_idx on public.worker_transfers (payment_id);
create index worker_transfers_worker_idx on public.worker_transfers (worker_id, created_at desc);
create index worker_transfers_payout_idx on public.worker_transfers (payout_id);
create index worker_transfers_destination_idx on public.worker_transfers (destination_payment);

alter table public.worker_payouts enable row level security;
alter table public.worker_transfers enable row level security;
revoke all on public.worker_payouts, public.worker_transfers from anon, authenticated;
grant select on public.worker_payouts, public.worker_transfers to authenticated;
grant select, insert, update on public.worker_payouts, public.worker_transfers to service_role;
create policy "Workers view their own payouts" on public.worker_payouts for select to authenticated
  using (worker_id = (select auth.uid()));
create policy "Workers view their own transfers" on public.worker_transfers for select to authenticated
  using (worker_id = (select auth.uid()));

-- ---------------------------------------------------------------- quotes and bookings
create or replace function public.submit_quote(p_job uuid, p_amount_cents integer, p_message text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); j public.jobs; v_id uuid; v_min integer;
begin
  if not exists (select 1 from public.profiles where id = uid and role in ('worker','both')) then
    raise exception 'Only worker accounts can send quotes.';
  end if;
  select * into j from public.jobs where id = p_job for share;
  if not found or j.status <> 'open' then raise exception 'This job is no longer open.'; end if;
  if j.customer_id = uid then raise exception 'You cannot quote on your own job.'; end if;
  select min_job_cents into v_min from public.platform_settings;
  if p_amount_cents is null or p_amount_cents < v_min or p_amount_cents > 10000000 then
    raise exception 'Enter a quote between $% and $100,000.', v_min / 100;
  end if;
  if char_length(btrim(coalesce(p_message, ''))) not between 5 and 1500 then
    raise exception 'Write a message of 5 to 1,500 characters.';
  end if;
  if exists (select 1 from public.bookings where job_id = p_job and worker_id = uid) then
    raise exception 'You were already booked for this job, so you cannot quote on it again.';
  end if;
  insert into public.quotes (job_id, worker_id, amount_cents, message) values (p_job, uid, p_amount_cents, btrim(p_message))
  on conflict (job_id, worker_id) do update set amount_cents = excluded.amount_cents, message = excluded.message, status = 'pending'
    where quotes.status in ('pending','withdrawn')
  returning id into v_id;
  if v_id is null then raise exception 'Your earlier quote on this job was declined.'; end if;
  return v_id;
end $$;

create or replace function public.job_quotes(p_job uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  if not exists (select 1 from public.jobs where id = p_job and customer_id = uid) then
    raise exception 'Only the customer who posted this job can see its quotes.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', q.id, 'amount_cents', q.amount_cents,
      'booking_fee_cents', private.booking_fee(q.amount_cents), 'message', q.message,
      'status', q.status, 'created_at', q.created_at, 'worker', private.worker_card(q.worker_id))
      order by private.is_professional(q.worker_id) desc, q.amount_cents), '[]')
    from public.quotes q join public.profiles p on p.id = q.worker_id
    where q.job_id = p_job and q.status <> 'withdrawn' and p.suspended_at is null);
end $$;

-- p_total_cents is the total the customer was shown. If the quote changed in the meantime, nothing is booked.
create function public.book_quote(p_quote uuid, p_total_cents integer) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); q public.quotes; j public.jobs; v_id uuid; v_fee integer;
begin
  select * into q from public.quotes where id = p_quote;
  select * into j from public.jobs where id = q.job_id and customer_id = uid for update;
  if not found then raise exception 'Quote not found.'; end if;
  if j.status <> 'open' then raise exception 'This job already has a booking.'; end if;
  select * into q from public.quotes where id = p_quote for update;
  if q.status <> 'pending' then raise exception 'This quote is no longer available.'; end if;
  if not private.is_active(q.worker_id) then raise exception 'This worker is not available.'; end if;
  v_fee := private.booking_fee(q.amount_cents);
  if p_total_cents is not null and p_total_cents <> q.amount_cents + v_fee then
    raise exception 'This quote has changed. Refresh the page to see the new price.';
  end if;
  insert into public.bookings (job_id, customer_id, worker_id, quote_id, agreed_amount_cents, booking_fee_cents, booking_date)
    values (j.id, uid, q.worker_id, q.id, q.amount_cents, v_fee, greatest(coalesce(j.preferred_date, current_date), current_date))
    returning id into v_id;
  update public.quotes set status = 'accepted' where id = q.id;
  update public.jobs set status = 'assigned', updated_at = now() where id = j.id;
  return v_id;
end $$;
revoke execute on function public.book_quote(uuid, integer) from public, anon;
grant execute on function public.book_quote(uuid, integer) to authenticated, service_role;

-- The earlier website version still calls this. It books the same way, so the fee cannot be skipped.
create or replace function public.accept_quote(p_quote uuid) returns uuid
language sql security definer set search_path = '' as $$ select public.book_quote(p_quote, null) $$;

create or replace function private.create_payment(p_booking uuid) returns void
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
    commission_cents, gst_rate_bps, gst_cents, worker_payout_cents, tier_rank, professional, livemode,
    booking_fee_cents, booking_fee_gst_cents)
  values (b.id, b.job_id, b.customer_id, b.worker_id, b.agreed_amount_cents, v_rate, v_comm, v_gst_rate, v_gst,
    b.agreed_amount_cents - v_comm - v_gst,
    coalesce((select tier_rank from public.worker_tiers where worker_id = b.worker_id), 1),
    private.is_professional(b.worker_id), c.stripe_livemode,
    -- The customer agreed to the fee as a final price, so any GST is already inside it.
    b.booking_fee_cents, round(b.booking_fee_cents * v_gst_rate / (10000.0 + v_gst_rate)))
  on conflict (booking_id) do nothing;
end $$;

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
          'commission_cents', p.commission_cents, 'gst_cents', p.gst_cents, 'net_cents', p.worker_payout_cents,
          'sent_cents', p.worker_sent_cents, 'transfer_id', p.stripe_transfer_id, 'card_dispute', p.charge_disputed,
          'payout', (select jsonb_build_object('id', o2.id, 'status', o2.status, 'arrival_date', o2.arrival_date)
            from public.worker_transfers t join public.worker_payouts o2 on o2.id = t.payout_id
            where t.payment_id = p.id and t.kind = 'sent' order by t.created_at desc limit 1))
        else jsonb_build_object('receipt_url', p.receipt_url, 'reference', p.stripe_payment_intent_id,
          'booking_fee_refunded_cents', p.booking_fee_refunded_cents) end end)
      -- The booking fee is between TaskMate and the customer.
      || case when b.worker_id = uid then '{}' else jsonb_build_object('booking_fee_cents', b.booking_fee_cents,
        'total_cents', b.agreed_amount_cents + b.booking_fee_cents) end
      order by b.created_at desc), '[]')
    from public.bookings b join public.jobs j on j.id = b.job_id
    join public.profiles o on o.id = case when b.worker_id = uid then b.customer_id else b.worker_id end
    left join public.payments p on p.booking_id = b.id
    where uid in (b.customer_id, b.worker_id));
end $$;

-- ---------------------------------------------------------------- Stripe results (server only)
-- Replaces svc_mark_job_paid, which stays until the earlier website version is no longer live.
create function public.svc_record_job_payment(p_payment uuid, p_intent text, p_charge text, p_amount integer, p_fee integer,
  p_transfer text, p_receipt text, p_livemode boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.payments; v_stage text;
begin
  perform private.require_service();
  select * into p from public.payments where id = p_payment for update;
  if not found then return 'unknown'; end if;
  if p.status = 'paid' then return case when p.stripe_payment_intent_id = p_intent then 'already' else 'duplicate' end; end if;
  if p.amount_cents + p.booking_fee_cents <> p_amount then return 'amount_mismatch'; end if;
  select stage into v_stage from public.bookings where id = p.booking_id;
  -- A problem was reported while the checkout was open. The worker is not paid until it is settled.
  if v_stage = 'disputed' then return 'on_hold'; end if;
  update public.payments set status = 'paid', paid_at = now(), transaction_date = now(), updated_at = now(),
    stripe_payment_intent_id = p_intent, stripe_charge_id = p_charge, stripe_fee_cents = p_fee,
    platform_net_cents = commission_cents + booking_fee_cents - booking_fee_gst_cents - coalesce(p_fee, 0),
    stripe_transfer_id = p_transfer, worker_sent_cents = case when p_transfer is null then 0 else worker_payout_cents end,
    receipt_url = p_receipt, livemode = p_livemode, failure_reason = null, failed_at = null where id = p.id;
  perform private.review_worker(p.worker_id);
  return 'paid';
end $$;

-- p_refunded is everything refunded so far. It counts towards the job price first, then the booking fee.
create or replace function public.svc_record_refund(p_intent text, p_refunded integer) returns text
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid; m public.membership_payments;
begin
  perform private.require_service();
  update public.payments set refunded_cents = least(p_refunded, amount_cents), updated_at = now(),
    booking_fee_refunded_cents = least(greatest(p_refunded - amount_cents, 0), booking_fee_cents),
    refund_status = case when p_refunded >= amount_cents then 'refunded' when p_refunded > 0 then 'partial' else 'none' end
    where stripe_payment_intent_id = p_intent returning worker_id into v_worker;
  if found then perform private.review_worker(v_worker); return 'job'; end if;
  update public.membership_payments set refunded_cents = least(p_refunded, amount_cents),
    status = case when p_refunded >= amount_cents then 'refunded' else status end
    where stripe_payment_intent_id = p_intent returning * into m;
  if not found then return 'unknown'; end if;
  -- A fully refunded period is no longer paid. Going back three days also skips the late-renewal allowance.
  if m.refunded_cents >= m.amount_cents then
    update public.professional_subscriptions set paid_until = least(paid_until, now() - interval '3 days'), updated_at = now()
      where stripe_subscription_id = m.stripe_subscription_id and paid_until = m.period_end;
  end if;
  return 'membership';
end $$;

create function public.svc_record_dispute(p_intent text, p_open boolean, p_status text, p_fee integer) returns text
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid; m public.membership_payments;
begin
  perform private.require_service();
  update public.payments set charge_disputed = p_open, dispute_status = p_status, dispute_fee_cents = p_fee, updated_at = now()
    where stripe_payment_intent_id = p_intent returning worker_id into v_worker;
  if found then perform private.review_worker(v_worker); return 'job'; end if;
  -- A membership payment the bank has taken back is no longer a paid period.
  if p_status = 'lost' then
    update public.membership_payments set status = 'disputed' where stripe_payment_intent_id = p_intent returning * into m;
    if found then
      update public.professional_subscriptions set paid_until = least(paid_until, now() - interval '3 days'), updated_at = now()
        where stripe_subscription_id = m.stripe_subscription_id and paid_until = m.period_end;
      return 'membership';
    end if;
  end if;
  return 'unknown';
end $$;

revoke execute on function
  public.svc_record_job_payment(uuid, text, text, integer, integer, text, text, boolean),
  public.svc_record_dispute(text, boolean, text, integer) from public, anon, authenticated;
grant execute on function
  public.svc_record_job_payment(uuid, text, text, integer, integer, text, text, boolean),
  public.svc_record_dispute(text, boolean, text, integer) to service_role;

-- ---------------------------------------------------------------- what TaskMate keeps after its costs
create function public.admin_money() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_live boolean; r jsonb;
begin
  perform private.require_admin();
  select stripe_livemode into v_live from public.platform_settings;
  with paid as (
    select * from public.payments where status = 'paid' and livemode = v_live
  ), sums as (
    select
      coalesce(sum(round(commission_cents * (1 - refunded_cents::numeric / amount_cents))) filter (where not charge_disputed), 0) as commission,
      coalesce(sum(round((booking_fee_cents - booking_fee_refunded_cents)
        * (1 - booking_fee_gst_cents::numeric / nullif(booking_fee_cents, 0)))) filter (where not charge_disputed), 0) as booking_fees,
      coalesce(sum(stripe_fee_cents + dispute_fee_cents), 0) as stripe_fees,
      -- Money still with a worker that belongs to a refunded or disputed job.
      coalesce(sum(greatest(worker_sent_cents - case when charge_disputed then 0
        else worker_payout_cents - round(worker_payout_cents::numeric * refunded_cents / amount_cents) end, 0)), 0) as owed_back
    from paid
  ), costs as (
    -- Stripe Connect prices for Australia: 0.25% + 25c a payout, and $2 for each worker paid in a month. Stripe bills these monthly.
    select coalesce(sum(ceil(amount_cents * 0.0025) + 25), 0)
      + 200 * count(distinct (worker_id, date_trunc('month', created_at at time zone 'Australia/Brisbane'))) as payouts
    from public.worker_payouts where livemode = v_live and status <> 'failed' and status <> 'canceled'
  )
  select jsonb_build_object('commission_cents', commission, 'booking_fee_cents', booking_fees, 'stripe_fee_cents', stripe_fees,
    'payout_cost_cents', payouts, 'owed_back_cents', owed_back,
    'net_cents', commission + booking_fees - stripe_fees - payouts - owed_back,
    'needs_attention', (select count(*) from public.payments where attention is not null and livemode = v_live)) into r
  from sums, costs;
  return r;
end $$;
revoke execute on function public.admin_money() from public, anon;
grant execute on function public.admin_money() to authenticated, service_role;

-- Adds the booking fee, transfers and payouts to the administrator lists.
create or replace function public.admin_list(p_kind text, p_search text default '') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s text := '%' || coalesce(p_search, '') || '%'; r jsonb;
begin
  perform private.require_admin();
  if p_kind = 'accounts' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select p.id, p.display_name, u.email, p.role, p.phone, p.suburb, p.created_at, p.suspended_at,
        u.email_confirmed_at is not null as confirmed
      from public.profiles p join auth.users u on u.id = p.id
      where p.display_name ilike s or u.email ilike s order by p.created_at desc limit 200) x;
  elsif p_kind = 'workers' then
    select jsonb_agg(x order by x.earnings_cents desc) into r from (
      select p.id, p.display_name, t.name as tier, coalesce(w.earnings_cents, 0) as earnings_cents, w.completion_bps,
        coalesce(w.completed_count, 0) as completed_count, coalesce(w.eligible_count, 0) as eligible_count,
        w.grace_ends_at, private.commission_bps(p.id) as commission_bps, private.is_professional(p.id) as professional,
        coalesce(a.payouts_enabled, false) as payouts_enabled
      from public.profiles p left join public.worker_tiers w on w.worker_id = p.id
      join public.achievement_tiers t on t.rank = coalesce(w.tier_rank, 1)
      left join public.stripe_accounts a on a.worker_id = p.id
        and a.livemode = (select stripe_livemode from public.platform_settings)
      where p.role in ('worker','both') and p.display_name ilike s order by 4 desc limit 200) x;
  elsif p_kind = 'payments' then
    select jsonb_agg(x order by x.transaction_date desc) into r from (
      select p.id, p.booking_id, p.job_id, j.title, p.customer_id, cu.display_name as customer, p.worker_id, wo.display_name as worker,
        p.amount_cents, p.commission_rate_bps, p.commission_cents, p.gst_cents, p.worker_payout_cents, p.stripe_fee_cents,
        p.status, p.refund_status, p.refunded_cents, p.is_fraudulent, p.charge_disputed, p.failure_reason, p.livemode,
        p.transaction_date, p.paid_at, p.stripe_payment_intent_id, p.booking_fee_cents, p.booking_fee_refunded_cents, p.worker_sent_cents,
        p.stripe_transfer_id, p.dispute_status, p.dispute_fee_cents, p.attention,
        (select jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'amount_cents', t.amount_cents, 'date', t.created_at,
          'payout_id', t.payout_id) order by t.created_at) from public.worker_transfers t where t.payment_id = p.id) as transfers
      from public.payments p join public.jobs j on j.id = p.job_id join public.profiles cu on cu.id = p.customer_id
      join public.profiles wo on wo.id = p.worker_id
      where concat_ws(' ', j.title, cu.display_name, wo.display_name, p.stripe_payment_intent_id) ilike s
      order by p.transaction_date desc limit 200) x;
  elsif p_kind = 'payouts' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select o.id, p.display_name as worker, o.amount_cents, o.status, o.arrival_date, o.failure_reason, o.livemode, o.created_at,
        o.stripe_account_id, (select jsonb_agg(j.title order by t.created_at) from public.worker_transfers t
          join public.payments pay on pay.id = t.payment_id join public.jobs j on j.id = pay.job_id
          where t.payout_id = o.id and t.kind = 'sent') as jobs
      from public.worker_payouts o join public.profiles p on p.id = o.worker_id
      where concat_ws(' ', p.display_name, o.id) ilike s order by o.created_at desc limit 200) x;
  elsif p_kind = 'memberships' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select m.id, m.user_id, p.display_name, u.email, m.plan_interval, m.status, m.paid_until, m.current_period_end,
        m.cancel_at_period_end, m.canceled_at, m.livemode, m.created_at, m.stripe_subscription_id,
        private.is_professional(m.user_id) as benefits_active
      from public.professional_subscriptions m join public.profiles p on p.id = m.user_id join auth.users u on u.id = m.user_id
      where p.display_name ilike s or u.email ilike s order by m.created_at desc limit 200) x;
  elsif p_kind = 'membership_payments' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select m.id, p.display_name, m.amount_cents, m.plan_interval, m.status, m.paid_at, m.refunded_cents, m.failure_reason,
        m.is_renewal, m.period_end, m.livemode, m.created_at, m.stripe_invoice_id
      from public.membership_payments m join public.profiles p on p.id = m.user_id
      where p.display_name ilike s order by m.created_at desc limit 200) x;
  elsif p_kind = 'disputes' then
    select jsonb_agg(x order by x.status, x.created_at desc) into r from (
      select d.id, d.booking_id, d.reason, d.status, d.resolution, d.resolution_note, d.created_at, d.resolved_at, j.title,
        cu.display_name as customer, wo.display_name as worker, b.agreed_amount_cents,
        case when d.opened_by = b.worker_id then 'worker' else 'customer' end as opened_by, pay.status as payment_status
      from public.disputes d join public.bookings b on b.id = d.booking_id join public.jobs j on j.id = b.job_id
      join public.profiles cu on cu.id = b.customer_id join public.profiles wo on wo.id = b.worker_id
      left join public.payments pay on pay.booking_id = b.id
      where concat_ws(' ', j.title, cu.display_name, wo.display_name) ilike s order by d.created_at desc limit 200) x;
  elsif p_kind = 'bookings' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select b.id, j.title, cu.display_name as customer, wo.display_name as worker, b.agreed_amount_cents, b.stage, b.outcome,
        b.cancelled_by, b.cancel_reason, b.booking_date, b.created_at
      from public.bookings b join public.jobs j on j.id = b.job_id
      join public.profiles cu on cu.id = b.customer_id join public.profiles wo on wo.id = b.worker_id
      where concat_ws(' ', j.title, cu.display_name, wo.display_name) ilike s order by b.created_at desc limit 200) x;
  elsif p_kind = 'log' then
    select jsonb_agg(x order by x.id desc) into r from (
      select l.id, l.action, l.target_id, l.details, l.created_at, p.display_name as admin
      from public.admin_audit_log l left join public.profiles p on p.id = l.admin_id order by l.id desc limit 200) x;
  else raise exception 'Unknown list.'; end if;
  return coalesce(r, '[]');
end $$;
