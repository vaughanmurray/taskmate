-- UPDATE 6, ready to run. Supabase > SQL Editor > New query > paste all of this file > Run.
-- It holds 6_pay_first.sql and 6_check_before_commit.sql exactly as reviewed, and checks their fingerprints itself.
-- First it compares every important record and the whole structure with the backup of 1 January 2027, 15:30 UTC.
-- Any difference, or any error, cancels everything and nothing is changed. It does not contain update 7, and it leaves live payments closed.
do $run$
declare t text := $file$-- FOR APPROVAL. This is the last update for launch. The published website already needs it.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
--
-- UPDATE 6: customers pay when they accept a quote, and the worker is paid when the job is confirmed done.
--
-- What it does:
--   1. Customers pay the whole amount when they accept a quote. The worker's share is sent only after the job is confirmed done,
--      or a reported problem is settled, and every other condition in private.payout_block is met.
--   2. Refunds that are owed after a cancellation are written down, so they are sent even if someone closes their browser.
--   3. A lock on live payments that administrators can close and open again in Admin > Settings.
--      It stays closed after this update, and nothing opens it by itself: not this update, and not any version of the website.
--      Only an administrator can open it, by typing APPROVE LIVE PAYMENTS in Admin > Settings, and only if Stripe passes every check.
--   4. Administrators can hold a payout, confirm a job for a customer who stopped answering, change the booking fees and see reports.
--   5. A permanent history of every payment: who did what, and what Stripe confirmed. Nobody can edit it, and only administrators can read it.
--      The database also refuses to release a worker's share before the job is confirmed done, whatever the website asks.
-- It builds on update 5: the same booking fees in platform_settings and the same Customer Plus records.
-- What stays the same: prices, commission rates, tier rules, and every account, job, booking, review and payment already here.
--   The one payment already made is marked as sent to its worker, because it was.
--   6. Removes five old access rules that are exact duplicates of others, or that newer checked functions replaced.
-- No account, job, booking, payment or other record is deleted, and no table, column or function is removed.
-- From the moment it runs, nobody can book without paying first, even from a page that was left open.
-- How to undo it: run undo/6_pay_first_undo.sql. It refuses once someone has used the new features.

begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('private.booking_fee_for(uuid,integer)') is null or to_regprocedure('private.file_count(text,text)') is null then
    raise exception 'WRONG PROJECT, or an earlier update is missing. Open project ytlycbkgzlckbsxqkkus. Nothing was changed.';
  end if;
  if to_regprocedure('private.payout_block(uuid)') is not null then
    raise exception 'ALREADY DONE. This update is live, so there is nothing left to run. Nothing was changed.';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'profiles'
      and policyname in ('Users can create own profile', 'Users can update own profile', 'Users can view own profile')) <> 3 then
    raise exception 'Stopped: a profile rule that must stay is missing. Nothing was changed.';
  end if;
end $$;

-- Changes one part of an existing function and stops everything if that part is not exactly as reviewed.
create or replace function pg_temp.patch(p_fn regprocedure, p_old text, p_new text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_old, ''))) <> length(p_old) then
    raise exception 'Stopped. Nothing was changed. % is not the version that was reviewed.', p_fn;
  end if;
  execute replace(d, p_old, p_new);
end $$;

-- ================================================================ settings
alter table public.platform_settings
  -- Empty means no real card may be charged and no real money may be sent to a worker.
  add column live_approved_at timestamptz,
  add column live_approved_by uuid references auth.users(id),
  -- When pay-first took over, which is now. Nobody can book the old way any more, from a page that was left open.
  -- The website published on 31 December 2026 opens live payments by itself, but only while this is empty. So it must never be empty.
  add column pay_first_at timestamptz not null default now();
-- Already on in the live database. A database rebuilt from these files needs it too.
update public.platform_settings set fixed_booking_fees = true where fixed_booking_fees is null;

create function private.payments_open() returns boolean
language sql stable security definer set search_path = '' as $$
  select not stripe_livemode or live_approved_at is not null from public.platform_settings
$$;

-- ================================================================ bookings and payments
alter table public.bookings
  -- What the customer would have paid without Customer Plus.
  add column booking_fee_waived_cents integer not null default 0 check (booking_fee_waived_cents >= 0),
  -- The quote was chosen but not paid for. The stage is still "pending", and the worker cannot accept until this is false.
  add column awaiting_payment boolean not null default false;
create index bookings_awaiting_payment_idx on public.bookings (created_at) where awaiting_payment;

alter table public.payments
  -- When the worker's share became theirs. Empty means TaskMate must not send it yet.
  add column released_at timestamptz,
  -- Why an administrator is keeping the worker's share back. Only administrators see it.
  add column payout_hold text check (char_length(payout_hold) between 3 and 500),
  -- What still has to go back to the customer: the job price, or that and the booking fee.
  add column refund_due text check (refund_due in ('job','all')),
  add constraint payments_release_needs_payment check (released_at is null or status = 'paid');
create index payments_to_settle_idx on public.payments (livemode) where status = 'paid' and (released_at is null or refund_due is not null);
-- Until now every worker was sent their share in the same step as the payment. Only a payment with a Stripe transfer counts as released.
update public.payments set released_at = coalesce(paid_at, now()) where status = 'paid' and stripe_transfer_id is not null;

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
-- The older website books with book_quote, which asks for payment at the end.
create function public.choose_quote(p_quote uuid, p_total_cents integer) returns uuid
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
  v_fee := private.booking_fee_for(uid, q.amount_cents);
  if p_total_cents is not null and p_total_cents <> q.amount_cents + v_fee then
    raise exception 'The total has changed. Refresh the page to see the new price.';
  end if;
  insert into public.bookings (job_id, customer_id, worker_id, quote_id, agreed_amount_cents, booking_fee_cents, booking_fee_waived_cents, booking_date, stage, awaiting_payment)
    values (j.id, uid, q.worker_id, q.id, q.amount_cents, v_fee, v_full - v_fee, greatest(coalesce(j.preferred_date, current_date), current_date), 'pending', true)
    returning id into v_id;
  update public.quotes set status = 'accepted' where id = q.id;
  update public.jobs set status = 'assigned', updated_at = now() where id = j.id;
  perform private.create_payment(v_id);
  return v_id;
end $$;

select pg_temp.patch('public.book_quote(uuid,integer)', 'begin
  select * into q', 'begin
  if (select pay_first_at from public.platform_settings) is not null then raise exception ''TaskMate has been updated. Refresh the page, then accept the quote.''; end if;
  select * into q');

-- The customer never paid, so the job and the worker's quote go back to how they were.
create function private.cancel_unpaid(p_booking uuid, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare b public.bookings;
begin
  update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = p_by, cancel_reason = 'Not paid', outcome = 'excluded', outcome_at = now(), awaiting_payment = false
    where id = p_booking and stage = 'pending' and awaiting_payment returning * into b;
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
  if not found or b.stage <> 'pending' or b.awaiting_payment then raise exception 'This job is no longer waiting for your answer.'; end if;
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
  if found and b.awaiting_payment and uid = b.customer_id then
    perform private.cancel_unpaid(b.id, 'customer');
    return;
  end if;
  if b.id is null or b.awaiting_payment or b.stage not in ('pending','confirmed','in_progress') then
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
  if p.status <> 'pending' or not b.awaiting_payment then return p.amount_cents + p.booking_fee_cents; end if;
  v_full := private.booking_fee(p.amount_cents);
  v_fee := private.booking_fee_for(p.customer_id, p.amount_cents);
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
    where b.awaiting_payment and p.status = 'pending' and p.livemode = p_livemode and b.created_at < now() - interval '24 hours');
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
  update public.bookings set awaiting_payment = false where id = p.booking_id and awaiting_payment;
  -- Cancelled in the same moment it was paid. Nothing can be kept for a booking that does not exist.
  if not found and v_stage = ''cancelled'' then perform private.owe_refund(p.booking_id, ''all''); end if;
  perform private.review_worker(p.worker_id);');

create function public.svc_approve_live(p_admin uuid, p_on boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  if not exists (select 1 from public.admin_users where user_id = p_admin) then raise exception 'Administrator access required.'; end if;
  update public.platform_settings set live_approved_at = case when p_on then now() end, live_approved_by = case when p_on then p_admin end,
    updated_at = now() where id;
  insert into public.admin_audit_log (admin_id, action, details)
    values (p_admin, case when p_on then 'approve_live_payments' else 'pause_live_payments' end, jsonb_build_object('note', p_note));
end $$;

-- ================================================================ what members see
select pg_temp.patch('public.pricing()', '''fees'', case', '''payments_open'', private.payments_open(), ''fees'', case');

select pg_temp.patch('public.job_quotes(uuid)', '''booking_fee_cents'', private.booking_fee_for(uid, q.amount_cents)',
  '''booking_fee_cents'', private.booking_fee_for(uid, q.amount_cents), ''standard_fee_cents'', private.booking_fee(q.amount_cents),
      ''can_book'', exists (select 1 from public.stripe_accounts a, public.platform_settings c
        where a.worker_id = q.worker_id and a.payouts_enabled and a.livemode = c.stripe_livemode)');

select pg_temp.patch('public.my_bookings()', '''stage'', b.stage,', '''stage'', case when b.awaiting_payment then ''awaiting_payment'' else b.stage end,');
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
select pg_temp.patch('public.customer_plus()', '''active'', private.has_plus(uid),', '''active'', private.has_plus(uid),
    ''saved_cents'', (select coalesce(sum(b.booking_fee_waived_cents), 0) from public.bookings b join public.payments p on p.booking_id = b.id
      where b.customer_id = uid and p.status = ''paid'' and p.refund_status <> ''refunded'' and p.livemode = v_live),');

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
  select booking_fees into v_old from public.platform_settings for update;
  update public.platform_settings set updated_at = now(), booking_fees = (select jsonb_agg(jsonb_build_object('min_cents', min_cents, 'fee_cents', fee_cents) order by min_cents)
    from jsonb_to_recordset(p_fees) x(min_cents integer, fee_cents integer)) where id;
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
select pg_temp.patch('public.admin_overview()', '''open_jobs'',', '''plus_revenue_cents'', (select coalesce(sum(m.amount_cents - m.refunded_cents), 0) from public.membership_payments m
      join public.professional_subscriptions s on s.stripe_subscription_id = m.stripe_subscription_id
      where m.paid_at is not null and m.status <> ''disputed'' and s.product = ''customer_plus'' and m.livemode = c.stripe_livemode),
    ''fees'', c.booking_fees,
    ''open_jobs'',');
select pg_temp.patch('public.admin_money()', 'filter (where not charge_disputed), 0) as commission,', 'filter (where not charge_disputed and released_at is not null), 0) as commission,
      -- Paid by customers for work that is not finished. It is not TaskMate''s to spend.
      coalesce(sum(amount_cents - refunded_cents) filter (where released_at is null), 0) as held,');
select pg_temp.patch('public.admin_money()', '''owed_back_cents'', owed_back,', '''owed_back_cents'', owed_back, ''held_cents'', held,');
select pg_temp.patch('public.admin_money()', '(attention is not null or', '(attention is not null or refund_due is not null
        or (status = ''paid'' and released_at is null and refund_status <> ''refunded'' and paid_at < now() - interval ''75 days'') or');

select pg_temp.patch('public.admin_list(text,text)', 'm.id, p.display_name, m.amount_cents, m.plan_interval,', 'm.id, p.display_name, m.stripe_fee_cents, m.amount_cents, m.plan_interval,');
select pg_temp.patch('public.admin_list(text,text)', 'b.agreed_amount_cents, b.stage, b.outcome,', 'b.agreed_amount_cents, b.booking_fee_cents, b.booking_fee_waived_cents, b.marked_done_at, case when b.awaiting_payment then ''awaiting_payment'' else b.stage end as stage, b.outcome,');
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
    from (select m.*, coalesce((select s.product from public.professional_subscriptions s where s.stripe_subscription_id = m.stripe_subscription_id), 'worker_gold') as product
      from public.membership_payments m where m.paid_at >= v_start and m.paid_at < v_end and m.livemode = v_live) m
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

-- ================================================================ payment history and last line of defence
-- Every step of every payment, written by the database itself, so no part of the website can move money without a line here.
-- Lines are only ever added. "actor_id" is the person who was signed in. It is empty for Stripe's messages and the hourly check.
create table public.payment_events (
  id bigint generated always as identity primary key,
  payment_id uuid not null references public.payments(id),
  event text not null,
  actor_id uuid,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index payment_events_payment_idx on public.payment_events (payment_id, id);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from public, anon, authenticated, service_role;
grant select on public.payment_events to service_role;

create function private.keep_payment_events() returns trigger language plpgsql set search_path = '' as $$
begin raise exception 'The payment history cannot be changed.'; end $$;
create trigger keep_payment_events before update or delete on public.payment_events for each row execute function private.keep_payment_events();

create function private.note_payment(p_payment uuid, p_event text, p_details jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.payment_events (payment_id, event, actor_id, details) values (p_payment, p_event, auth.uid(), jsonb_strip_nulls(p_details))
$$;

-- Whatever the server asks for, a share is never released before the job is confirmed done, and a release or a payment is never undone.
create function private.guard_payment() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status = 'paid' and new.status <> 'paid' then raise exception 'A payment that was received stays recorded as paid.'; end if;
  if new.released_at is distinct from old.released_at then
    if old.released_at is not null then raise exception 'This payment was already released.'; end if;
    -- The earlier website sent the worker their share in the same step as the payment, so there it is only being written down.
    if new.stripe_transfer_id is null and (new.payout_hold is not null or new.refund_due is not null
      or not exists (select 1 from public.bookings where id = new.booking_id and stage = 'completed')) then
      raise exception 'The worker’s share cannot be released before the job is confirmed done.';
    end if;
  end if;
  return new;
end $$;
create trigger guard_payment before update on public.payments for each row execute function private.guard_payment();

create function private.track_payment() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_back integer;
begin
  if tg_op = 'INSERT' then
    perform private.note_payment(new.id, 'payment_requested', jsonb_build_object('job_cents', new.amount_cents, 'booking_fee_cents', new.booking_fee_cents));
    return null;
  end if;
  if new.booking_fee_cents <> old.booking_fee_cents then
    perform private.note_payment(new.id, 'booking_fee_changed', jsonb_build_object('from_cents', old.booking_fee_cents, 'to_cents', new.booking_fee_cents));
  end if;
  if new.stripe_checkout_session_id is distinct from old.stripe_checkout_session_id then
    perform private.note_payment(new.id, 'checkout_opened', jsonb_build_object('checkout', new.stripe_checkout_session_id));
  end if;
  if new.failed_at is not null and new.failed_at is distinct from old.failed_at then
    perform private.note_payment(new.id, 'payment_failed', jsonb_build_object('reason', new.failure_reason));
  end if;
  if new.status = 'paid' and old.status <> 'paid' then
    perform private.note_payment(new.id, 'customer_paid', jsonb_build_object('paid_cents', new.amount_cents + new.booking_fee_cents, 'job_cents', new.amount_cents,
      'booking_fee_cents', new.booking_fee_cents, 'commission_bps', new.commission_rate_bps, 'commission_cents', new.commission_cents, 'gst_cents', new.gst_cents,
      'worker_share_cents', new.worker_payout_cents, 'payment', new.stripe_payment_intent_id, 'charge', new.stripe_charge_id));
  elsif new.status <> old.status then
    perform private.note_payment(new.id, 'payment_' || new.status, '{}');
  elsif new.status = 'paid' and (new.commission_cents, new.gst_cents, new.worker_payout_cents) is distinct from (old.commission_cents, old.gst_cents, old.worker_payout_cents) then
    perform private.note_payment(new.id, 'commission_changed', jsonb_build_object('commission_bps', new.commission_rate_bps, 'commission_cents', new.commission_cents,
      'gst_cents', new.gst_cents, 'worker_share_cents', new.worker_payout_cents));
  end if;
  if new.payout_hold is distinct from old.payout_hold then
    perform private.note_payment(new.id, case when new.payout_hold is null then 'hold_lifted' else 'put_on_hold' end, jsonb_build_object('note', new.payout_hold));
  end if;
  if new.released_at is not null and old.released_at is null then
    perform private.note_payment(new.id, 'released', jsonb_build_object('worker_share_cents', new.worker_payout_cents));
  end if;
  if new.refund_due is not null and new.refund_due is distinct from old.refund_due then
    perform private.note_payment(new.id, 'refund_owed', jsonb_build_object('what', new.refund_due));
  end if;
  v_back := new.refunded_cents + new.booking_fee_refunded_cents - old.refunded_cents - old.booking_fee_refunded_cents;
  if v_back <> 0 then
    perform private.note_payment(new.id, case when v_back > 0 then 'refunded' else 'refund_failed' end, jsonb_build_object('cents', abs(v_back),
      'total_refunded_cents', new.refunded_cents + new.booking_fee_refunded_cents));
  end if;
  if new.dispute_status is distinct from old.dispute_status then
    perform private.note_payment(new.id, 'bank_dispute', jsonb_build_object('status', new.dispute_status));
  end if;
  if new.is_fraudulent <> old.is_fraudulent then
    perform private.note_payment(new.id, case when new.is_fraudulent then 'flagged_as_fraud' else 'fraud_flag_cleared' end, '{}');
  end if;
  if new.attention is not null and new.attention is distinct from old.attention then
    perform private.note_payment(new.id, 'needs_attention', jsonb_build_object('what', new.attention));
  end if;
  return null;
end $$;
create trigger track_payment after insert or update on public.payments for each row execute function private.track_payment();

-- These rows are only written from Stripe's own list of transfers, so a line here means Stripe really moved the money.
create function private.track_transfer() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.note_payment(new.payment_id, case new.kind when 'sent' then 'sent_to_worker' else 'taken_back_from_worker' end,
    jsonb_build_object('cents', new.amount_cents, 'transfer', new.stripe_transfer_id));
  return null;
end $$;
create trigger track_transfer after insert on public.worker_transfers for each row execute function private.track_transfer();

create function private.track_booking() returns trigger language plpgsql security definer set search_path = '' as $$
declare p public.payments;
begin
  select * into p from public.payments where booking_id = new.id;
  if not found then return null; end if;
  perform private.note_payment(p.id, case
      when new.stage = 'confirmed' then 'worker_accepted'
      when new.stage = 'in_progress' then 'work_started'
      when new.stage = 'awaiting_confirmation' then 'worker_marked_done'
      when new.stage = 'disputed' then 'problem_reported'
      when old.stage = 'disputed' then 'problem_settled'
      when new.stage = 'completed' and auth.uid() = new.customer_id then 'customer_authorised_release'
      when new.stage = 'completed' then 'administrator_confirmed_done'
      else 'booking_' || new.stage end,
    case when new.stage = 'cancelled' then jsonb_build_object('by', new.cancelled_by, 'reason', new.cancel_reason)
      when new.stage = 'completed' then jsonb_build_object('job_cents', p.amount_cents) else '{}' end);
  return null;
end $$;
create trigger track_booking after update of stage on public.bookings for each row when (new.stage is distinct from old.stage) execute function private.track_booking();

-- Payments from before today start with what is known about them now.
insert into public.payment_events (payment_id, event, details)
  select id, 'history_started', jsonb_strip_nulls(jsonb_build_object('status', status, 'job_cents', amount_cents, 'booking_fee_cents', booking_fee_cents, 'commission_cents', commission_cents,
    'worker_sent_cents', worker_sent_cents, 'refunded_cents', refunded_cents + booking_fee_refunded_cents, 'payment', stripe_payment_intent_id)) from public.payments;

create function public.admin_payment_history(p_payment uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require_admin();
  return (select coalesce(jsonb_agg(jsonb_build_object('at', e.created_at, 'event', e.event, 'details', e.details, 'by', case
      when e.actor_id is null then 'TaskMate and Stripe, automatically'
      when e.actor_id = p.customer_id then n.display_name || ' (customer)' when e.actor_id = p.worker_id then n.display_name || ' (worker)'
      else coalesce(n.display_name, 'Unknown') || ' (administrator)' end) order by e.id), '[]')
    from public.payment_events e join public.payments p on p.id = e.payment_id left join public.profiles n on n.id = e.actor_id where e.payment_id = p_payment);
end $$;

-- ================================================================ permissions
do $$
declare f regprocedure;
begin
  for f in select oid::regprocedure from pg_proc where pronamespace = 'private'::regnamespace and proname in
    ('payments_open','cancel_unpaid','owe_refund','payout_block','keep_payment_events','note_payment','guard_payment','track_payment','track_transfer','track_booking') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname in
    ('svc_release_payment','svc_money_due','svc_booking_total','svc_unpaid_bookings','svc_cancel_unpaid','svc_approve_live') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname in
    ('choose_quote','admin_set_booking_fees','admin_hold_payout','admin_confirm_done','admin_reconciliation','admin_payment_history') loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

-- ================================================================ old access rules
-- Other rules and permissions already stop what these would allow.
drop policy if exists "Users create own profile" on public.profiles;
drop policy if exists "Users update own profile" on public.profiles;
drop policy if exists "Profiles are readable by authenticated users" on public.profiles;
drop policy if exists "Workers can submit their own quotes" on public.quotes;
drop policy if exists "Customers can request bookings" on public.bookings;

notify pgrst, 'reload schema';
commit;

select 'DONE. The update is live. You can publish the website now.' as result;
$file$;
  c text := $chk$-- Goes just before "commit" when 6_pay_first.sql is run on the live database. It changes nothing itself.
-- It cancels the whole update if the result is not exactly what was tested on the restored backup of 1 January 2027:
-- every function, column, constraint, index, access rule, trigger and permission, and the number of records.
set local search_path = public, extensions;
do $check$
declare v jsonb := jsonb_build_object(

'functions',(select count(*)||' '||md5(string_agg(md5(prosrc)||proname||prosecdef||coalesce(proconfig::text,''),'' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'columns',(select count(*)||' '||md5(string_agg(table_name||column_name||data_type||is_nullable||coalesce(column_default,''),'|' order by table_name collate "C",column_name collate "C")) from information_schema.columns where table_schema in ('public','private')),
'indexes',(select count(*)||' '||md5(string_agg(indexdef,'|' order by indexdef collate "C")) from pg_indexes where schemaname in ('public','private')),
'rules',(select count(*)||' '||md5(string_agg(schemaname||tablename||policyname||cmd||roles::text||coalesce(qual,'')||coalesce(with_check,''),'|' order by schemaname,tablename collate "C",policyname collate "C")) from pg_policies where schemaname in ('public','storage')),
'constraints',(select count(*)||' '||md5(string_agg(conrelid::regclass::text||conname||translate(pg_get_constraintdef(oid), '()', ''),'|' order by conrelid::regclass::text collate "C",conname collate "C")) from pg_constraint where connamespace::regnamespace::text in ('public','private')),
'triggers',(select count(*)||' '||md5(string_agg(pg_get_triggerdef(t.oid),'|' order by pg_get_triggerdef(t.oid) collate "C")) from pg_trigger t join pg_class c on c.oid=tgrelid where not tgisinternal and relnamespace::regnamespace::text in ('public','auth','storage')),
'function_grants',(select md5(string_agg(oid::regprocedure::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(proacl) a),'-'),'|' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'table_grants',(select md5(string_agg(oid::regclass::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(relacl) a),'-'),'|' order by oid::regclass::text collate "C")) from pg_class where relnamespace::regnamespace::text='public' and relkind='r'));
begin
  if v <> '{"rules": "45 58cb54cc1253ad4564471405d975dd8a", "columns": "349 d03db819c2778083664e19e88b48d9e9", "indexes": "82 99599a082786616f740d3b7253e21ec3", "triggers": "26 704f8d4e9942b44bb221f2ae747ac959", "functions": "131 b8c299c618460bd37dd21868f7b828fd", "constraints": "180 c5e808a73434273ac207dbeba2c2def3", "table_grants": "1d3d1af2d2315cddd59fc46084e5bfd3", "function_grants": "4b8cb930933cadb4389c2a9357f30ce6"}'::jsonb then raise exception 'Stopped. Nothing was changed. The result is not what was tested: %', v; end if;
  if (select array[(select count(*) from public.profiles), (select count(*) from public.jobs), (select count(*) from public.quotes), (select count(*) from public.bookings),
      (select count(*) from public.payments), (select count(*) from public.worker_transfers), (select count(*) from public.payment_events)])
    <> array[(select count(*) from backup_20261231.profiles), (select count(*) from backup_20261231.jobs), (select count(*) from backup_20261231.quotes), (select count(*) from backup_20261231.bookings),
      (select count(*) from backup_20261231.payments), (select count(*) from backup_20261231.worker_transfers), (select count(*) from public.payments)] then
    raise exception 'Stopped. Nothing was changed. Records were added since the backup, so take a new one first.';
  end if;
end $check$;
$chk$;
  p text := current_setting('search_path');
begin
  if encode(sha256(convert_to(t, 'UTF8')), 'hex') <> 'd54bdd98a4fb5db80b77d8a4e7543506c050babe3e80a20880d7266901ca6ed7' or encode(sha256(convert_to(c, 'UTF8')), 'hex') <> 'a18dce904fc79baddc37bf6274b8b21709c9a071be1bfdc5209194061fa3071f' then raise exception 'This is not the approved file. Nothing was changed.'; end if;
  -- The full comparison with the backup of 1 January 2027, 15:30 UTC. It only reads.
  perform set_config('search_path', 'public, extensions', true), set_config('timezone', 'UTC', true);
  if md5((jsonb_build_object(

'functions',(select count(*)||' '||md5(string_agg(md5(prosrc)||proname||prosecdef||coalesce(proconfig::text,''),'' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'columns',(select count(*)||' '||md5(string_agg(table_name||column_name||data_type||is_nullable||coalesce(column_default,''),'|' order by table_name collate "C",column_name collate "C")) from information_schema.columns where table_schema in ('public','private')),
'indexes',(select count(*)||' '||md5(string_agg(indexdef,'|' order by indexdef collate "C")) from pg_indexes where schemaname in ('public','private')),
'rules',(select count(*)||' '||md5(string_agg(schemaname||tablename||policyname||cmd||roles::text||coalesce(qual,'')||coalesce(with_check,''),'|' order by schemaname,tablename collate "C",policyname collate "C")) from pg_policies where schemaname in ('public','storage')),
'constraints',(select count(*)||' '||md5(string_agg(conrelid::regclass::text||conname||translate(pg_get_constraintdef(oid), '()', ''),'|' order by conrelid::regclass::text collate "C",conname collate "C")) from pg_constraint where connamespace::regnamespace::text in ('public','private')),
'triggers',(select count(*)||' '||md5(string_agg(pg_get_triggerdef(t.oid),'|' order by pg_get_triggerdef(t.oid) collate "C")) from pg_trigger t join pg_class c on c.oid=tgrelid where not tgisinternal and relnamespace::regnamespace::text in ('public','auth','storage')),
'function_grants',(select md5(string_agg(oid::regprocedure::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(proacl) a),'-'),'|' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'table_grants',(select md5(string_agg(oid::regclass::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(relacl) a),'-'),'|' order by oid::regclass::text collate "C")) from pg_class where relnamespace::regnamespace::text='public' and relkind='r')))::text) <> '3d7baf5b3da81e4a249b6e89c60be657' then raise exception 'The structure is not the same as in the backup. Nothing was changed.'; end if;
  if md5((select string_agg(n||' '||(xpath('/row/v/text()', query_to_xml(format($f$select count(*)||':'||coalesce(md5(string_agg(md5((to_jsonb(x) - 'recovery_token')::text), '' order by md5((to_jsonb(x) - 'recovery_token')::text) collate "C")),'-') as v from %s x$f$, n), false, true, '')))[1]::text, E'\n' order by o) from unnest(string_to_array('public.profiles public.jobs public.quotes public.bookings public.payments public.worker_transfers public.reviews public.membership_plans public.professional_subscriptions public.membership_payments public.disputes public.messages public.stripe_customers public.stripe_events public.stripe_accounts public.tier_history public.worker_tiers public.admin_users public.admin_audit_log public.platform_settings auth.identities auth.users storage.objects', ' ')) with ordinality u(n,o))) <> '1c861d9e9ac1557e7a4bfb9f02c41468' then raise exception 'Records are not the same as in the backup. Nothing was changed.'; end if;
  perform set_config('search_path', p, true);
  t := replace(t, E'\nbegin;\nset local', E'\nset local'); t := replace(t, E'\ncommit;\n', E'\n' || c);
  execute t;
end $run$;
select 'DONE. Update 6 is live. Live payments are still closed.' as result;
