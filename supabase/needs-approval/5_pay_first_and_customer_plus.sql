-- FOR APPROVAL. This file has NOT been run. It sits outside supabase/migrations so nothing runs it automatically.
--
-- What it does:
--   1. Fixed booking fees in seven price brackets, which administrators can change. They replace "3%, minimum $2" for new bookings only.
--   2. TaskMate Customer Plus: $80 a year, no booking fees. It uses the same tables as the worker Gold membership, marked with "product".
--   3. Customers pay the whole amount when they accept a quote. The worker's share is sent only after the job is confirmed done,
--      or a reported problem is settled, and every other condition in private.payout_block is met.
--   4. Refunds that are owed after a cancellation are written down, so they are sent even if someone closes their browser.
--   5. Live payments stay OFF until an administrator approves them in Admin > Settings. This is a new lock on top of the old ones.
-- What stays the same: commission rates, tier rules, Gold prices and benefits, and every account, booking, review and payment already here.
--   The one payment already made is marked as sent to its worker, because it was.
-- Needs files 1 to 4 first. Run it at the same time as the matching website is published: the older website cannot take payments with it.
-- Before running it: make a backup. See docs/database.md.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
-- How to undo it: run undo/5_pay_first_and_customer_plus_undo.sql. It refuses once someone has used the new features.

begin;
set local lock_timeout = '5s';

do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tier_history' and column_name = 'protected')
    or not exists (select 1 from pg_policies where schemaname = 'storage' and policyname = 'File limits') then
    raise exception 'Stopped. Nothing was changed. Run files 1 to 4 first.';
  end if;
end $$;

-- Changes one part of an existing function and stops everything if that part is not exactly as reviewed.
create function pg_temp.patch(p_fn regprocedure, p_old text, p_new text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_old, ''))) <> length(p_old) then
    raise exception 'Stopped. Nothing was changed. % is not the version that was reviewed.', p_fn;
  end if;
  execute replace(d, p_old, p_new);
end $$;

-- ================================================================ settings and booking fees
alter table public.platform_settings
  -- Empty means no real card may be charged and no real money may be sent to a worker.
  add column live_approved_at timestamptz,
  add column live_approved_by uuid references auth.users(id);
comment on column public.platform_settings.booking_fee_bps is 'Not used since the fixed fees in booking_fee_brackets.';

create table public.booking_fee_brackets (
  -- The fee applies to job prices from this amount up to the next bracket.
  min_cents integer primary key check (min_cents >= 0),
  fee_cents integer not null check (fee_cents between 0 and 20000),
  updated_at timestamptz not null default now()
);
insert into public.booking_fee_brackets (min_cents, fee_cents) values
  (0, 796), (5000, 1196), (10000, 1596), (15000, 2396), (20000, 3196), (25000, 3996), (30000, 4796);
alter table public.booking_fee_brackets enable row level security;
revoke all on public.booking_fee_brackets from anon, authenticated;
grant select, insert, update, delete on public.booking_fee_brackets to service_role;

create or replace function private.booking_fee(p_amount integer) returns integer
language sql stable security definer set search_path = '' as $$
  select fee_cents from public.booking_fee_brackets where min_cents <= p_amount order by min_cents desc limit 1
$$;

create function private.payments_open() returns boolean
language sql stable security definer set search_path = '' as $$
  select not stripe_livemode or live_approved_at is not null from public.platform_settings
$$;

-- ================================================================ Customer Plus, next to the worker Gold membership
alter table public.professional_subscriptions
  add column product text not null default 'worker_gold' check (product in ('worker_gold','customer_plus')),
  add constraint customer_plus_is_yearly check (product <> 'customer_plus' or plan_interval = 'year');
alter table public.membership_payments
  add column product text not null default 'worker_gold' check (product in ('worker_gold','customer_plus'));
create index professional_subscriptions_product_idx on public.professional_subscriptions (user_id, product);

-- Customer Plus must never give a worker the Gold rate.
select pg_temp.patch('private.is_professional(uuid)', 's.user_id = p_worker', 's.user_id = p_worker and s.product = ''worker_gold''');

create function private.is_customer_plus(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  -- Stripe takes a few hours to collect a renewal, so an active membership has two extra days. An overdue or cancelled one has none.
  select exists (
    select 1 from public.professional_subscriptions s, public.platform_settings c
    where s.user_id = p_user and s.product = 'customer_plus' and s.livemode = c.stripe_livemode and s.status in ('active','past_due')
      and s.paid_until + case when s.status = 'active' and not s.cancel_at_period_end then interval '2 days' else interval '0' end > now())
$$;

create function private.customer_fee(p_user uuid, p_amount integer) returns integer
language sql stable security definer set search_path = '' as $$
  select case when private.is_customer_plus(p_user) then 0 else private.booking_fee(p_amount) end
$$;

select pg_temp.patch('public.svc_membership_invoice(text,text,boolean,integer,text,timestamptz,timestamptz,boolean,text,text)',
  'is_renewal, failure_reason, invoice_url, livemode)', 'is_renewal, failure_reason, invoice_url, livemode, product)');
select pg_temp.patch('public.svc_membership_invoice(text,text,boolean,integer,text,timestamptz,timestamptz,boolean,text,text)',
  'p_renewal, p_failure, p_url, s.livemode)', 'p_renewal, p_failure, p_url, s.livemode, s.product)');

-- The same function with one more detail. Calls that leave it out still mean the worker Gold membership.
do $$
declare f constant regprocedure := 'public.svc_sync_subscription(uuid,text,text,text,text,timestamptz,timestamptz,boolean,timestamptz,timestamptz,boolean)';
  d text := pg_get_functiondef(f); n text;
begin
  n := replace(replace(replace(d, 'p_livemode boolean)', 'p_livemode boolean, p_product text DEFAULT ''worker_gold''::text)'),
    'canceled_at, ended_at, livemode)', 'canceled_at, ended_at, livemode, product)'),
    'p_canceled, p_ended, p_livemode)', 'p_canceled, p_ended, p_livemode, p_product)');
  if length(n) - length(d) <> length(', p_product text DEFAULT ''worker_gold''::text') + length(', product') + length(', p_product') then
    raise exception 'Stopped. Nothing was changed. svc_sync_subscription is not the version that was reviewed.';
  end if;
  execute 'drop function ' || f;
  execute n;
end $$;

-- ================================================================ bookings and payments
alter table public.bookings
  -- What the customer would have paid without Customer Plus.
  add column booking_fee_waived_cents integer not null default 0 check (booking_fee_waived_cents >= 0),
  drop constraint bookings_stage_check,
  add constraint bookings_stage_check check
    (stage in ('awaiting_payment','pending','confirmed','in_progress','awaiting_confirmation','completed','disputed','cancelled'));

alter table public.payments
  -- When the worker's share became theirs. Empty means TaskMate must not send it yet.
  add column released_at timestamptz,
  -- Why an administrator is keeping the worker's share back. Only administrators see it.
  add column payout_hold text check (char_length(payout_hold) between 3 and 500),
  -- What still has to go back to the customer: the job price, or that and the booking fee.
  add column refund_due text check (refund_due in ('job','all')),
  add constraint payments_release_needs_payment check (released_at is null or status = 'paid');
create index payments_to_settle_idx on public.payments (livemode) where status = 'paid' and (released_at is null or refund_due is not null);
-- Until now every worker was sent their share in the same step as the payment.
update public.payments set released_at = coalesce(paid_at, now()) where status = 'paid';

select pg_temp.patch('private.sync_booking_status()', 'when ''pending'' then ''pending''', 'when ''awaiting_payment'' then ''pending'' when ''pending'' then ''pending''');
select pg_temp.patch('private.chat_closed(uuid,uuid)', 'and stage = ''pending'')', 'and stage in (''awaiting_payment'',''pending''))');
-- Customers now pay before the work, so a job counts from when it was both paid and confirmed done.
select pg_temp.patch('private.worker_stats(uuid)', 'and p.paid_at > now()', 'and greatest(p.paid_at, b.completed_at) > now()');
-- A worker whose quote was chosen but never paid for can still change it.
select pg_temp.patch('public.submit_quote(uuid,integer,text)', 'where job_id = p_job and worker_id = uid)', 'where job_id = p_job and worker_id = uid and cancel_reason is distinct from ''Not paid'')');

-- Works out the commission when the customer pays, so the worker can see it, and again when the job is confirmed done, which fixes it.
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
  insert into public.payments as p (booking_id, job_id, customer_id, worker_id, amount_cents, commission_rate_bps,
    commission_cents, gst_rate_bps, gst_cents, worker_payout_cents, tier_rank, professional, livemode,
    booking_fee_cents, booking_fee_gst_cents)
  values (b.id, b.job_id, b.customer_id, b.worker_id, b.agreed_amount_cents, v_rate, v_comm, v_gst_rate, v_gst,
    b.agreed_amount_cents - v_comm - v_gst,
    coalesce((select tier_rank from public.worker_tiers where worker_id = b.worker_id), 1),
    private.is_professional(b.worker_id), c.stripe_livemode,
    -- The customer agreed to the fee as a final price, so any GST is already inside it.
    b.booking_fee_cents, round(b.booking_fee_cents * v_gst_rate / (10000.0 + v_gst_rate)))
  on conflict (booking_id) do update set commission_rate_bps = excluded.commission_rate_bps, commission_cents = excluded.commission_cents,
    gst_rate_bps = excluded.gst_rate_bps, gst_cents = excluded.gst_cents, worker_payout_cents = excluded.worker_payout_cents,
    tier_rank = excluded.tier_rank, professional = excluded.professional, updated_at = now(),
    platform_net_cents = case when p.status = 'paid' then excluded.commission_cents + p.booking_fee_cents - p.booking_fee_gst_cents - coalesce(p.stripe_fee_cents, 0) end
    -- Never after the worker has been sent anything.
    where p.released_at is null and p.worker_sent_cents = 0 and p.status in ('pending','paid');
end $$;

-- p_total_cents is the total the customer was shown. If the quote, fee or membership changed in the meantime, nothing is booked.
create or replace function public.book_quote(p_quote uuid, p_total_cents integer) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); q public.quotes; j public.jobs; v_id uuid; v_full integer; v_fee integer;
begin
  select * into q from public.quotes where id = p_quote;
  select * into j from public.jobs where id = q.job_id and customer_id = uid for update;
  if not found then raise exception 'Quote not found.'; end if;
  if j.status <> 'open' then raise exception 'This job already has a booking.'; end if;
  select * into q from public.quotes where id = p_quote for update;
  if q.status <> 'pending' then raise exception 'This quote is no longer available.'; end if;
  if not private.is_active(q.worker_id) then raise exception 'This worker is not available.'; end if;
  if not private.payments_open() then
    raise exception 'Online payments are not open yet, so this quote cannot be booked today. Your job and quotes are saved and you have not been charged.';
  end if;
  if not exists (select 1 from public.stripe_accounts a, public.platform_settings c
    where a.worker_id = q.worker_id and a.payouts_enabled and a.livemode = c.stripe_livemode) then
    raise exception 'This worker has not finished setting up how they get paid, so they cannot be booked yet.';
  end if;
  v_full := private.booking_fee(q.amount_cents);
  v_fee := private.customer_fee(uid, q.amount_cents);
  if p_total_cents is not null and p_total_cents <> q.amount_cents + v_fee then
    raise exception 'The total has changed. Refresh the page to see the new price.';
  end if;
  insert into public.bookings (job_id, customer_id, worker_id, quote_id, agreed_amount_cents, booking_fee_cents, booking_fee_waived_cents, booking_date, stage)
    values (j.id, uid, q.worker_id, q.id, q.amount_cents, v_fee, v_full - v_fee, greatest(coalesce(j.preferred_date, current_date), current_date), 'awaiting_payment')
    returning id into v_id;
  update public.quotes set status = 'accepted' where id = q.id;
  update public.jobs set status = 'assigned', updated_at = now() where id = j.id;
  perform private.create_payment(v_id);
  return v_id;
end $$;

-- The customer never paid, so the job and the worker's quote go back to how they were.
create function private.cancel_unpaid(p_booking uuid, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare b public.bookings;
begin
  update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = p_by, cancel_reason = 'Not paid', outcome = 'excluded', outcome_at = now()
    where id = p_booking and stage = 'awaiting_payment' returning * into b;
  if not found then return false; end if;
  update public.payments set status = 'cancelled', updated_at = now() where booking_id = b.id and status = 'pending';
  update public.quotes set status = 'pending' where id = b.quote_id;
  update public.jobs set status = 'open', updated_at = now() where id = b.job_id;
  return true;
end $$;

-- Writes down what goes back to the customer. The server sends it, straight away or within the hour.
create function private.owe_refund(p_booking uuid, p_what text) returns void
language sql security definer set search_path = '' as $$
  update public.payments set refund_due = p_what, updated_at = now()
    where booking_id = p_booking and status = 'paid' and (released_at is null or worker_sent_cents = 0)
      and refunded_cents + booking_fee_refunded_cents < amount_cents + case when p_what = 'all' then booking_fee_cents else 0 end;
  update public.payments set status = 'cancelled', updated_at = now() where booking_id = p_booking and status = 'pending';
$$;

create or replace function public.respond_to_booking(p_booking uuid, p_accept boolean, p_date date default null) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); b public.bookings; v_date date;
begin
  select * into b from public.bookings where id = p_booking and worker_id = uid for update;
  if not found or b.stage <> 'pending' then raise exception 'This job is no longer waiting for your answer.'; end if;
  if p_accept then
    v_date := coalesce(p_date, b.booking_date);
    -- The customer has already paid, and Stripe does not let TaskMate keep the money waiting for more than 90 days.
    if v_date < current_date or v_date > current_date + 60 then raise exception 'Choose a date in the next 60 days.'; end if;
    update public.bookings set stage = 'confirmed', accepted_at = now(), booking_date = v_date where id = b.id;
    update public.quotes set status = 'declined' where job_id = b.job_id and status = 'pending';
  else
    update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = 'worker',
      cancel_reason = 'Declined before accepting', outcome = 'excluded', outcome_at = now() where id = b.id;
    update public.quotes set status = 'withdrawn' where id = b.quote_id;
    perform private.owe_refund(b.id, 'all');
    perform private.reopen_job(b.job_id);
  end if;
end $$;

create or replace function public.cancel_booking(p_booking uuid, p_reason_code text, p_note text default '') returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); b public.bookings; v_by text; v_outcome text; v_reopen boolean; v_paid boolean;
begin
  select * into b from public.bookings where id = p_booking and uid in (customer_id, worker_id) for update;
  if found and b.stage = 'awaiting_payment' and uid = b.customer_id then
    perform private.cancel_unpaid(b.id, 'customer');
    return;
  end if;
  if b.id is null or b.stage not in ('pending','confirmed','in_progress') then
    raise exception 'This booking can no longer be cancelled. Report a problem instead.';
  end if;
  v_by := case when uid = b.worker_id then 'worker' else 'customer' end;
  v_paid := exists (select 1 from public.payments where booking_id = b.id and status = 'paid');
  if v_paid and v_by = 'customer' and b.stage = 'in_progress' then
    -- The worker may be owed for part of the work, so a person has to decide.
    raise exception 'Work has started, so this cannot be cancelled here. Choose “Report a problem” and TaskMate will work out a fair refund.';
  end if;
  -- Only work the worker accepted and then did not do counts against them.
  if b.stage = 'pending' then v_outcome := 'excluded'; v_reopen := true;
  elsif v_by = 'worker' or p_reason_code = 'worker_unavailable' then v_outcome := 'worker_fault'; v_reopen := true;
  else v_outcome := 'excluded'; v_reopen := false; end if;
  update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = v_by,
    cancel_reason = left(concat_ws(': ', p_reason_code, nullif(btrim(p_note), '')), 1000),
    outcome = v_outcome, outcome_at = now() where id = b.id;
  update public.quotes set status = case when v_by = 'worker' then 'withdrawn' else 'declined' end where id = b.quote_id;
  -- The booking fee is kept only when a worker had accepted and the customer then changed their mind.
  perform private.owe_refund(b.id, case when v_reopen then 'all' else 'job' end);
  if v_reopen then perform private.reopen_job(b.job_id);
  else update public.jobs set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = b.job_id; end if;
  perform private.review_worker(b.worker_id);
end $$;

-- If the job did not go ahead, money that is still with TaskMate goes back.
select pg_temp.patch('public.admin_resolve_dispute(uuid,text,text)',
  'update public.payments set status = ''cancelled'', updated_at = now() where booking_id = b.id and status = ''pending'';',
  'perform private.owe_refund(b.id, case when p_resolution = ''worker_fault'' then ''all'' else ''job'' end);');

-- ================================================================ when a worker's share may be sent
-- Why the worker's share of this payment cannot be sent yet. Empty when every condition is met.
create function private.payout_block(p_payment uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p.status <> 'paid' then 'Waiting for the customer to pay'
    when p.refund_due is not null then 'A refund is on its way to the customer'
    when p.refund_status = 'refunded' then 'Refunded to the customer'
    when b.stage = 'disputed' or exists (select 1 from public.disputes d where d.booking_id = b.id and d.status = 'open') then 'A reported problem is being reviewed'
    when b.stage = 'cancelled' then 'The booking was cancelled'
    when b.stage = 'pending' then 'Waiting for the worker to accept'
    when b.stage <> 'completed' then 'Waiting for the customer to confirm the job is done'
    when p.charge_disputed then 'The customer’s bank is disputing the payment'
    when p.is_fraudulent then 'Flagged as fraud'
    when p.payout_hold is not null then 'On hold by TaskMate'
    when not exists (select 1 from public.stripe_accounts a where a.worker_id = p.worker_id and a.payouts_enabled and a.livemode = p.livemode)
      then 'The worker has to finish their payout setup'
    -- Worked out again from the start. Any difference stops the payment.
    when p.amount_cents <> b.agreed_amount_cents or p.commission_cents <> round(p.amount_cents * p.commission_rate_bps / 10000.0)
      or p.gst_cents <> round(p.commission_cents * p.gst_rate_bps / 10000.0)
      or p.worker_payout_cents <> p.amount_cents - p.commission_cents - p.gst_cents or p.stripe_charge_id is null then 'The amounts do not add up'
    when p.livemode <> c.stripe_livemode then 'Paid in the other payment mode'
    when not private.payments_open() then 'Live payments have not been approved'
  end
  from public.payments p join public.bookings b on b.id = p.booking_id cross join public.platform_settings c where p.id = p_payment
$$;

-- The one place a worker's share is released. Two calls at once wait for each other, and it is only ever released once.
create function public.svc_release_payment(p_payment uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.payments; v_block text;
begin
  perform private.require_service();
  perform 1 from public.bookings where id = (select booking_id from public.payments where id = p_payment) for update;
  select * into p from public.payments where id = p_payment for update;
  if not found then return 'Payment not found'; end if;
  if p.released_at is not null then return null; end if;
  v_block := private.payout_block(p.id);
  if v_block is null then update public.payments set released_at = now(), updated_at = now() where id = p.id; end if;
  return v_block;
end $$;

-- Payments with something to do: a refund to send, or a share that is ready to go to the worker.
create function public.svc_money_due(p_livemode boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_service();
  return (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'booking', x.booking_id)), '[]') from (
    select p.id, p.booking_id from public.payments p
    where p.status = 'paid' and p.livemode = p_livemode and (p.refund_due is not null or (p.released_at is null and private.payout_block(p.id) is null))
    order by p.refund_due is null, p.updated_at limit 50) x);
end $$;

-- Membership is checked again here, right before the customer is sent to Stripe. p_save changes the booking to match.
create function public.svc_booking_total(p_payment uuid, p_save boolean) returns integer
language plpgsql security definer set search_path = '' as $$
declare p public.payments; b public.bookings; v_fee integer; v_full integer;
begin
  perform private.require_service();
  select * into p from public.payments where id = p_payment for update;
  select * into b from public.bookings where id = p.booking_id;
  -- Only before the first payment. A fee that was already agreed for finished work stays as it was.
  if p.status <> 'pending' or b.stage <> 'awaiting_payment' then return p.amount_cents + p.booking_fee_cents; end if;
  v_full := private.booking_fee(p.amount_cents);
  v_fee := private.customer_fee(p.customer_id, p.amount_cents);
  if p_save and v_fee <> p.booking_fee_cents then
    update public.bookings set booking_fee_cents = v_fee, booking_fee_waived_cents = v_full - v_fee where id = b.id;
    update public.payments set booking_fee_cents = v_fee, booking_fee_gst_cents = round(v_fee * gst_rate_bps / (10000.0 + gst_rate_bps)), updated_at = now() where id = p.id;
  end if;
  return p.amount_cents + v_fee;
end $$;

create function public.svc_unpaid_bookings(p_livemode boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_service();
  return (select coalesce(jsonb_agg(jsonb_build_object('booking', b.id, 'session', p.stripe_checkout_session_id)), '[]')
    from public.bookings b join public.payments p on p.booking_id = b.id
    where b.stage = 'awaiting_payment' and p.status = 'pending' and p.livemode = p_livemode and b.created_at < now() - interval '24 hours');
end $$;
create function public.svc_cancel_unpaid(p_booking uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  return private.cancel_unpaid(p_booking, 'admin');
end $$;

-- The payment is recorded first. Only then is the worker asked to accept.
select pg_temp.patch('public.svc_record_job_payment(uuid,text,text,integer,integer,text,text,boolean)',
  '  perform private.review_worker(p.worker_id);',
  '  -- Payments from the earlier website sent the worker their share in the same step.
  if p_transfer is not null then update public.payments set released_at = now() where id = p.id; end if;
  update public.bookings set stage = ''pending'' where id = p.booking_id and stage = ''awaiting_payment'';
  -- Cancelled in the same moment it was paid. Nothing can be kept for a booking that does not exist.
  if not found and v_stage = ''cancelled'' then perform private.owe_refund(p.booking_id, ''all''); end if;
  perform private.review_worker(p.worker_id);');

create function public.svc_approve_live(p_admin uuid, p_on boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  if not exists (select 1 from public.admin_users where user_id = p_admin) then raise exception 'Administrator access required.'; end if;
  update public.platform_settings set live_approved_at = case when p_on then now() end, live_approved_by = case when p_on then p_admin end, updated_at = now();
  insert into public.admin_audit_log (admin_id, action, details)
    values (p_admin, case when p_on then 'approve_live_payments' else 'pause_live_payments' end, jsonb_build_object('note', p_note));
end $$;

-- ================================================================ what members see
create or replace function public.pricing() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('booking_fee_bps', booking_fee_bps, 'booking_fee_min_cents', booking_fee_min_cents, 'min_job_cents', min_job_cents,
    'fees', (select jsonb_agg(jsonb_build_object('min_cents', min_cents, 'fee_cents', fee_cents) order by min_cents) from public.booking_fee_brackets),
    'payments_open', private.payments_open()) from public.platform_settings
$$;

select pg_temp.patch('public.job_quotes(uuid)', '''booking_fee_cents'', private.booking_fee(q.amount_cents)',
  '''booking_fee_cents'', private.customer_fee(uid, q.amount_cents), ''standard_fee_cents'', private.booking_fee(q.amount_cents),
      ''can_book'', exists (select 1 from public.stripe_accounts a, public.platform_settings c
        where a.worker_id = q.worker_id and a.payouts_enabled and a.livemode = c.stripe_livemode)');

select pg_temp.patch('public.my_bookings()', 'b.stage not in (''pending'',''cancelled'') then o.phone', 'b.stage not in (''awaiting_payment'',''pending'',''cancelled'') then o.phone');
select pg_temp.patch('public.my_bookings()', '''failure_reason'', p.failure_reason)', '''failure_reason'', case when p.status = ''pending'' then p.failure_reason end,
          ''released'', p.released_at is not null, ''refund_due'', p.refund_due)');
select pg_temp.patch('public.my_bookings()', '''card_dispute'', p.charge_disputed,', '''card_dispute'', p.charge_disputed,
          ''payout_block'', case when p.released_at is null then replace(private.payout_block(p.id), ''Flagged as fraud'', ''On hold by TaskMate'') end,');
select pg_temp.patch('public.my_bookings()', '''booking_fee_cents'', b.booking_fee_cents,', '''booking_fee_cents'', b.booking_fee_cents, ''waived_cents'', b.booking_fee_waived_cents,');
-- A choice that was never paid for is not part of the worker's history.
select pg_temp.patch('public.my_bookings()', 'where uid in (b.customer_id, b.worker_id));', 'where b.customer_id = uid or (b.worker_id = uid and b.cancel_reason is distinct from ''Not paid''));');

select pg_temp.patch('public.worker_dashboard()', '''paid_cents'', coalesce(sum(p.amount_cents - p.refunded_cents) filter (where p.status = ''paid''), 0)',
  '''paid_cents'', coalesce(sum(p.amount_cents - p.refunded_cents) filter (where p.released_at is not null), 0),
        -- Paid by customers and waiting until the job is confirmed done.
        ''held_cents'', coalesce(sum(p.worker_payout_cents - round(p.worker_payout_cents::numeric * p.refunded_cents / p.amount_cents))
          filter (where p.status = ''paid'' and p.released_at is null and p.refund_due is null), 0)');
select pg_temp.patch('public.worker_dashboard()', '(p.commission_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.status = ''paid'')',
  '(p.commission_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.released_at is not null)');
select pg_temp.patch('public.worker_dashboard()', '(p.gst_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.status = ''paid'')',
  '(p.gst_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.released_at is not null)');
select pg_temp.patch('public.worker_dashboard()', 'where s.user_id = uid and', 'where s.user_id = uid and s.product = ''worker_gold'' and');
select pg_temp.patch('public.worker_dashboard()', 'where m.user_id = uid and', 'where m.user_id = uid and m.product = ''worker_gold'' and');

create function public.customer_plus() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_live boolean;
begin
  select stripe_livemode into v_live from public.platform_settings;
  return jsonb_build_object('active', private.is_customer_plus(uid),
    'subscription', (select jsonb_build_object('status', s.status, 'paid_until', s.paid_until, 'current_period_end', s.current_period_end,
        'cancel_at_period_end', s.cancel_at_period_end, 'started', s.created_at)
      from public.professional_subscriptions s where s.user_id = uid and s.product = 'customer_plus' and s.livemode = v_live order by s.created_at desc limit 1),
    'saved_cents', (select coalesce(sum(b.booking_fee_waived_cents), 0) from public.bookings b join public.payments p on p.booking_id = b.id
      where b.customer_id = uid and p.status = 'paid' and p.refund_status <> 'refunded' and p.livemode = v_live),
    'payments', (select coalesce(jsonb_agg(jsonb_build_object('date', coalesce(m.paid_at, m.created_at), 'status', m.status, 'amount_cents', m.amount_cents,
        'refunded_cents', m.refunded_cents, 'period_end', m.period_end, 'failure_reason', m.failure_reason, 'invoice_url', m.invoice_url) order by m.created_at desc), '[]')
      from public.membership_payments m where m.user_id = uid and m.product = 'customer_plus' and m.livemode = v_live));
end $$;

-- ================================================================ administrators
create function public.admin_set_booking_fees(p_fees jsonb, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_old jsonb;
begin
  perform private.require_admin();
  if char_length(btrim(coalesce(p_note, ''))) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  if jsonb_typeof(p_fees) is distinct from 'array' or jsonb_array_length(p_fees) not between 1 and 20 then raise exception 'Enter 1 to 20 price brackets.'; end if;
  if exists (select 1 from jsonb_to_recordset(p_fees) x(min_cents integer, fee_cents integer)
    where min_cents is null or min_cents not between 0 and 10000000 or fee_cents is null or fee_cents not between 0 and 20000) then
    raise exception 'Each bracket needs a starting price, and a fee from $0 to $200.';
  end if;
  if (select min(min_cents) from jsonb_to_recordset(p_fees) x(min_cents integer)) <> 0 then raise exception 'The first bracket must start at $0, so every job has a fee.'; end if;
  if (select count(distinct min_cents) from jsonb_to_recordset(p_fees) x(min_cents integer)) <> jsonb_array_length(p_fees) then raise exception 'Two brackets start at the same price.'; end if;
  lock table public.booking_fee_brackets in exclusive mode;
  select jsonb_agg(jsonb_build_object('min_cents', min_cents, 'fee_cents', fee_cents) order by min_cents) into v_old from public.booking_fee_brackets;
  delete from public.booking_fee_brackets where true;
  insert into public.booking_fee_brackets (min_cents, fee_cents) select min_cents, fee_cents from jsonb_to_recordset(p_fees) x(min_cents integer, fee_cents integer);
  perform private.log_admin('change_booking_fees', null, jsonb_build_object('note', btrim(p_note), 'before', v_old, 'after', p_fees));
end $$;

create function public.admin_hold_payout(p_payment uuid, p_hold boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_note text := btrim(coalesce(p_note, ''));
begin
  perform private.require_admin();
  if char_length(v_note) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  update public.payments set payout_hold = case when p_hold then v_note end, updated_at = now()
    where id = p_payment and released_at is null and (payout_hold is null) = p_hold;
  if not found then raise exception 'This cannot be changed. The worker’s share may already have been sent. Refresh the page to see.'; end if;
  perform private.log_admin(case when p_hold then 'hold_payout' else 'lift_payout_hold' end, p_payment::text, jsonb_build_object('note', v_note));
end $$;

-- For customers who stop answering. It never applies while a problem is reported, because the stage is then "disputed".
create function public.admin_confirm_done(p_booking uuid, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare b public.bookings; v_note text := btrim(coalesce(p_note, ''));
begin
  perform private.require_admin();
  if char_length(v_note) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  update public.bookings set stage = 'completed', completed_at = now(), outcome = 'completed', outcome_at = now()
    where id = p_booking and stage = 'awaiting_confirmation' and marked_done_at < now() - interval '7 days' returning * into b;
  if not found then raise exception 'This needs a job the worker marked as done at least 7 days ago, with no problem reported.'; end if;
  update public.jobs set status = 'completed', updated_at = now() where id = b.job_id;
  perform private.review_worker(b.worker_id);
  perform private.create_payment(b.id);
  perform private.log_admin('confirm_job_done', b.id::text, jsonb_build_object('note', v_note));
end $$;

-- Commission is only earned once the job is done. Before that it could still be refunded.
select pg_temp.patch('public.admin_overview()', '(commission_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where status = ''paid''', '(commission_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where released_at is not null');
select pg_temp.patch('public.admin_overview()', '(gst_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where status = ''paid''', '(gst_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where released_at is not null');
select pg_temp.patch('public.admin_overview()', '''open_jobs'',', '''plus_members'', (select count(distinct user_id) from public.professional_subscriptions where private.is_customer_plus(user_id)),
    ''plus_revenue_cents'', (select coalesce(sum(amount_cents - refunded_cents), 0) from public.membership_payments
      where paid_at is not null and status <> ''disputed'' and product = ''customer_plus'' and livemode = c.stripe_livemode),
    ''fees'', (select jsonb_agg(jsonb_build_object(''min_cents'', min_cents, ''fee_cents'', fee_cents) order by min_cents) from public.booking_fee_brackets),
    ''open_jobs'',');
select pg_temp.patch('public.admin_money()', 'filter (where not charge_disputed), 0) as commission,', 'filter (where not charge_disputed and released_at is not null), 0) as commission,
      -- Paid by customers for work that is not finished. It is not TaskMate''s to spend.
      coalesce(sum(amount_cents - refunded_cents) filter (where released_at is null), 0) as held,');
select pg_temp.patch('public.admin_money()', '''owed_back_cents'', owed_back,', '''owed_back_cents'', owed_back, ''held_cents'', held,');
select pg_temp.patch('public.admin_money()', '(attention is not null or', '(attention is not null or refund_due is not null
        or (status = ''paid'' and released_at is null and refund_status <> ''refunded'' and paid_at < now() - interval ''75 days'') or');

select pg_temp.patch('public.admin_list(text,text)', 'm.id, m.user_id, p.display_name, u.email, m.plan_interval,', 'm.id, m.user_id, p.display_name, u.email, m.product, m.plan_interval,');
select pg_temp.patch('public.admin_list(text,text)', 'private.is_professional(m.user_id) as benefits_active', 'case m.product when ''customer_plus'' then private.is_customer_plus(m.user_id) else private.is_professional(m.user_id) end as benefits_active');
select pg_temp.patch('public.admin_list(text,text)', 'm.id, p.display_name, m.amount_cents, m.plan_interval,', 'm.id, p.display_name, m.product, m.stripe_fee_cents, m.amount_cents, m.plan_interval,');
select pg_temp.patch('public.admin_list(text,text)', 'b.agreed_amount_cents, b.stage, b.outcome,', 'b.agreed_amount_cents, b.booking_fee_cents, b.booking_fee_waived_cents, b.marked_done_at, b.stage, b.outcome,');
select pg_temp.patch('public.admin_list(text,text)', 'cu.display_name as customer, wo.display_name as worker, b.agreed_amount_cents,
        case when', 'cu.display_name as customer, wo.display_name as worker, b.agreed_amount_cents, b.booking_fee_cents,
        case when');
select pg_temp.patch('public.admin_list(text,text)', 'pay.status as payment_status', 'pay.status as payment_status, coalesce(pay.worker_sent_cents, 0) as worker_sent_cents, coalesce(pay.refunded_cents, 0) as refunded_cents');
select pg_temp.patch('public.admin_list(text,text)', 'p.dispute_fee_cents, p.attention,', 'p.dispute_fee_cents, p.attention, p.released_at, p.refund_due, p.platform_net_cents,');
select pg_temp.patch('public.admin_list(text,text)', '  elsif p_kind = ''log'' then', '  elsif p_kind = ''jobs'' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select j.id, j.title, j.category, j.suburb, j.budget_cents, j.status, j.preferred_date, j.created_at, cu.display_name as customer,
        (select count(*) from public.quotes q where q.job_id = j.id) as quotes
      from public.jobs j join public.profiles cu on cu.id = j.customer_id
      where concat_ws('' '', j.title, j.category, j.suburb, cu.display_name) ilike s order by j.created_at desc limit 200) x;
  elsif p_kind = ''waiting_payouts'' then
    -- Every payment whose worker has not been sent their share, and what it is waiting for.
    select jsonb_agg(x order by x.paid_at) into r from (
      select p.id, p.booking_id, j.title, cu.display_name as customer, wo.display_name as worker, b.stage, b.marked_done_at, p.paid_at, p.amount_cents, p.refunded_cents,
        p.commission_rate_bps, p.commission_cents, p.gst_cents, p.worker_payout_cents - round(p.worker_payout_cents::numeric * p.refunded_cents / p.amount_cents) as owed_cents,
        p.payout_hold, p.refund_due, p.attention, p.livemode, private.payout_block(p.id) as waiting_for
      from public.payments p join public.bookings b on b.id = p.booking_id join public.jobs j on j.id = p.job_id
      join public.profiles cu on cu.id = p.customer_id join public.profiles wo on wo.id = p.worker_id
      where p.status = ''paid'' and (p.released_at is null or p.worker_sent_cents = 0) and p.refund_status <> ''refunded''
        and concat_ws('' '', j.title, cu.display_name, wo.display_name) ilike s order by p.paid_at limit 200) x;
  elsif p_kind = ''transfers'' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select t.id, t.kind, t.amount_cents, t.stripe_transfer_id, t.payout_id, t.livemode, t.created_at, j.title, wo.display_name as worker
      from public.worker_transfers t join public.payments p on p.id = t.payment_id join public.jobs j on j.id = p.job_id
      join public.profiles wo on wo.id = t.worker_id
      where concat_ws('' '', j.title, wo.display_name, t.id) ilike s order by t.created_at desc limit 200) x;
  elsif p_kind = ''log'' then');

-- Every dollar for a period, and anything that does not match. Dates are Brisbane dates.
create function public.admin_reconciliation(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_live boolean; r jsonb; v_start timestamptz := p_from::timestamp at time zone 'Australia/Brisbane'; v_end timestamptz := (p_to + 1)::timestamp at time zone 'Australia/Brisbane';
begin
  perform private.require_admin();
  if p_from is null or p_to is null or p_from > p_to then raise exception 'Choose a start date and a later end date.'; end if;
  select stripe_livemode into v_live from public.platform_settings;
  with p as (
    select x.*, x.worker_payout_cents - round(x.worker_payout_cents::numeric * x.refunded_cents / x.amount_cents) as share,
      coalesce(x.dispute_status in ('needs_response','under_review','lost'), false) as with_bank
    from public.payments x where x.status = 'paid' and x.livemode = v_live and x.paid_at >= v_start and x.paid_at < v_end
  ), jobs as (
    select count(*) as payments, coalesce(sum(amount_cents), 0) as job_cents, coalesce(sum(booking_fee_cents), 0) as fee_cents,
      coalesce(sum(refunded_cents), 0) as job_refunded, coalesce(sum(booking_fee_refunded_cents), 0) as fee_refunded,
      coalesce(sum(round(commission_cents * (1 - refunded_cents::numeric / amount_cents))) filter (where released_at is not null and not with_bank), 0) as commission,
      coalesce(sum(round(gst_cents * (1 - refunded_cents::numeric / amount_cents))) filter (where released_at is not null and not with_bank), 0) as gst,
      coalesce(sum(worker_sent_cents), 0) as sent, coalesce(sum(share) filter (where released_at is not null and not with_bank), 0) as earned,
      coalesce(sum(amount_cents - refunded_cents) filter (where released_at is null and not with_bank), 0) as held,
      coalesce(sum(amount_cents + booking_fee_cents - refunded_cents - booking_fee_refunded_cents) filter (where with_bank), 0) as with_bank,
      coalesce(sum(stripe_fee_cents), 0) as stripe_fees, coalesce(sum(dispute_fee_cents), 0) as dispute_fees,
      coalesce(sum(booking_fee_cents - booking_fee_refunded_cents) filter (where not with_bank), 0) as fees_kept
    from p
  ), members as (
    select coalesce(sum(amount_cents) filter (where product = 'worker_gold'), 0) as gold, coalesce(sum(amount_cents) filter (where product = 'customer_plus'), 0) as plus,
      coalesce(sum(case when status = 'disputed' then amount_cents else refunded_cents end), 0) as refunded, coalesce(sum(stripe_fee_cents), 0) as stripe_fees
    from public.membership_payments where paid_at >= v_start and paid_at < v_end and livemode = v_live
  ), problems as (
    select p.id, j.title, p.paid_at, concat_ws('; ',
      case when p.commission_cents <> round(p.amount_cents * p.commission_rate_bps / 10000.0) then 'commission does not match the rate' end,
      case when p.released_at is not null and p.worker_sent_cents <> case when p.with_bank then 0 else p.share end
        then format('worker has $%s but should have $%s', round(p.worker_sent_cents / 100.0, 2), round(case when p.with_bank then 0 else p.share end / 100.0, 2)) end,
      case when p.released_at is null and p.worker_sent_cents <> 0 then 'worker was sent money before release' end,
      case when p.worker_sent_cents <> (select coalesce(sum(case t.kind when 'sent' then t.amount_cents else -t.amount_cents end), 0) from public.worker_transfers t where t.payment_id = p.id)
        then 'transfer records do not add up' end,
      case when p.refund_due is not null then 'refund still to be sent' end,
      case when p.released_at is null and p.refund_status <> 'refunded' and p.paid_at < now() - interval '75 days' then 'held for more than 75 days. Stripe allows 90' end,
      case when p.released_at is not null and p.commission_cents + p.booking_fee_cents - p.booking_fee_gst_cents < p.stripe_fee_cents then 'cost more in Stripe fees than it earned' end) as what
    from p join public.jobs j on j.id = p.job_id
  )
  select jsonb_build_object('livemode', v_live, 'payments', payments, 'customers_paid_cents', job_cents + fee_cents, 'job_cents', job_cents, 'booking_fee_cents', fee_cents,
    'job_refunded_cents', job_refunded, 'booking_fee_refunded_cents', fee_refunded, 'commission_cents', commission, 'gst_cents', gst, 'worker_earned_cents', earned, 'worker_sent_cents', sent,
    'held_cents', held, 'with_bank_cents', with_bank, 'stripe_fee_cents', jobs.stripe_fees, 'dispute_fee_cents', dispute_fees, 'fees_kept_cents', fees_kept,
    'gold_cents', gold, 'plus_cents', plus, 'membership_refunded_cents', refunded, 'membership_stripe_fee_cents', members.stripe_fees,
    'platform_cents', commission + fees_kept + gold + plus - refunded - jobs.stripe_fees - dispute_fees - members.stripe_fees,
    -- Zero when every dollar customers paid for jobs is accounted for.
    'difference_cents', job_cents + fee_cents - job_refunded - fee_refunded - commission - gst - earned - held - with_bank - fees_kept,
    'problems', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'paid_at', paid_at, 'what', what) order by paid_at), '[]') from problems where what <> ''))
  into r from jobs, members;
  return r;
end $$;

-- ================================================================ permissions
do $$
declare f regprocedure;
begin
  for f in select oid::regprocedure from pg_proc where pronamespace = 'private'::regnamespace and proname in
    ('payments_open','is_customer_plus','customer_fee','cancel_unpaid','owe_refund','payout_block') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname in
    ('svc_sync_subscription','svc_release_payment','svc_money_due','svc_booking_total','svc_unpaid_bookings','svc_cancel_unpaid','svc_approve_live') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname in
    ('customer_plus','admin_set_booking_fees','admin_hold_payout','admin_confirm_done','admin_reconciliation') loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;
drop function pg_temp.patch(regprocedure, text, text);

notify pgrst, 'reload schema';
commit;
