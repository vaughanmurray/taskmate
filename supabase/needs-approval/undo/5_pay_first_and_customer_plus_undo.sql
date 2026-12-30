-- Undoes 5_pay_first_and_customer_plus.sql. Publish the earlier website at the same time.
-- It refuses once anyone has used the new features, because their payments and memberships could not be kept safe without them.
begin;
set local lock_timeout = '5s';
do $$ begin
  if exists (select 1 from public.professional_subscriptions where product = 'customer_plus')
    or exists (select 1 from public.bookings where stage = 'awaiting_payment')
    or exists (select 1 from public.payments where refund_due is not null or payout_hold is not null or (status = 'paid' and stripe_transfer_id is null))
    or exists (select 1 from public.payments p join public.bookings b on b.id = p.booking_id where b.stage not in ('completed','disputed','cancelled')) then
    raise exception 'Stopped. Nothing was changed. The new payments or Customer Plus have already been used.';
  end if;
end $$;

drop function admin_confirm_done(uuid,text);
drop function admin_hold_payout(uuid,boolean,text);
drop function admin_reconciliation(date,date);
drop function admin_set_booking_fees(jsonb,text);
drop function customer_plus();
drop function private.cancel_unpaid(uuid,text);
drop function private.customer_fee(uuid,integer);
drop function private.is_customer_plus(uuid);
drop function private.owe_refund(uuid,text);
drop function private.payments_open();
drop function private.payout_block(uuid);
drop function svc_approve_live(uuid,boolean,text);
drop function svc_booking_total(uuid,boolean);
drop function svc_cancel_unpaid(uuid);
drop function svc_money_due(boolean);
drop function svc_release_payment(uuid);
drop function svc_sync_subscription(uuid,text,text,text,text,timestamp with time zone,timestamp with time zone,boolean,timestamp with time zone,timestamp with time zone,boolean,text);
drop function svc_unpaid_bookings(boolean);

-- The functions exactly as they were before.
CREATE OR REPLACE FUNCTION public.admin_list(p_kind text, p_search text DEFAULT ''::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.admin_money()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    'needs_attention', (select count(*) from public.payments where livemode = v_live
      -- A refund the bank refused leaves a reason on a job that is still paid. Someone has to send it again.
      and (attention is not null or (status = 'paid' and failure_reason is not null)))) into r
  from sums, costs;
  return r;
end $function$;

CREATE OR REPLACE FUNCTION public.admin_overview()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c public.platform_settings;
begin
  perform private.require_admin();
  select * into c from public.platform_settings;
  return jsonb_build_object(
    'settings', to_jsonb(c),
    'customers', (select count(*) from public.profiles where role in ('customer','both')),
    'workers', (select count(*) from public.profiles where role in ('worker','both')),
    'active_workers', (select count(distinct w) from (
      select worker_id w from public.quotes where created_at > now() - interval '30 days'
      union all select worker_id from public.bookings where created_at > now() - interval '30 days') a),
    'professional_members', (select count(distinct user_id) from public.professional_subscriptions where private.is_professional(user_id)),
    'membership_revenue_cents', (select coalesce(sum(amount_cents - refunded_cents), 0) from public.membership_payments
      where paid_at is not null and livemode = c.stripe_livemode),
    'commission_revenue_cents', (select coalesce(sum(round(commission_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where status = 'paid' and livemode = c.stripe_livemode),
    'commission_gst_cents', (select coalesce(sum(round(gst_cents * (1 - refunded_cents::numeric / amount_cents))), 0)
      from public.payments where status = 'paid' and livemode = c.stripe_livemode),
    'open_jobs', (select count(*) from public.jobs where status = 'open'),
    'completed_jobs', (select count(*) from public.jobs where status = 'completed'),
    'cancelled_jobs', (select count(*) from public.jobs where status = 'cancelled'),
    'open_disputes', (select count(*) from public.disputes where status = 'open'),
    'refund_count', (select count(*) from public.payments where refunded_cents > 0 and livemode = c.stripe_livemode)
      + (select count(*) from public.membership_payments where refunded_cents > 0 and livemode = c.stripe_livemode),
    'refund_cents', (select coalesce(sum(refunded_cents), 0) from public.payments where livemode = c.stripe_livemode)
      + (select coalesce(sum(refunded_cents), 0) from public.membership_payments where livemode = c.stripe_livemode),
    'failed_payments', (select count(*) from public.payments where failed_at is not null and status = 'pending' and livemode = c.stripe_livemode)
      + (select count(*) from public.membership_payments where status = 'failed' and livemode = c.stripe_livemode),
    'renewals_due_30d', (select count(*) from public.professional_subscriptions where status = 'active' and not cancel_at_period_end
      and livemode = c.stripe_livemode and current_period_end between now() and now() + interval '30 days'),
    'renewals_paid_30d', (select count(*) from public.membership_payments where is_renewal and paid_at > now() - interval '30 days' and livemode = c.stripe_livemode),
    'membership_cancellations', (select count(*) from public.professional_subscriptions
      where (cancel_at_period_end or status = 'canceled') and livemode = c.stripe_livemode),
    'tiers', (select jsonb_agg(jsonb_build_object('name', t.name, 'commission_bps', t.commission_bps, 'workers',
      (select count(*) from public.profiles p left join public.worker_tiers wt on wt.worker_id = p.id
        where p.role in ('worker','both') and coalesce(wt.tier_rank, 1) = t.rank)) order by t.rank) from public.achievement_tiers t));
end $function$;

CREATE OR REPLACE FUNCTION public.admin_resolve_dispute(p_dispute uuid, p_resolution text, p_note text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a uuid := private.require_admin(); d public.disputes; b public.bookings;
begin
  if p_resolution not in ('completed','worker_fault','excluded') then raise exception 'Choose how the dispute ends.'; end if;
  update public.disputes set status = 'resolved', resolution = p_resolution, resolution_note = p_note, resolved_by = a, resolved_at = now()
    where id = p_dispute and status = 'open' returning * into d;
  if not found then raise exception 'This dispute is already resolved.'; end if;
  if p_resolution = 'completed' then
    update public.bookings set stage = 'completed', completed_at = coalesce(completed_at, now()), outcome = 'completed', outcome_at = now()
      where id = d.booking_id returning * into b;
    update public.jobs set status = 'completed', updated_at = now() where id = b.job_id;
    -- Reviewed first here too, because the grace period can end while the dispute is open.
    perform private.review_worker(b.worker_id);
    perform private.create_payment(b.id);
  else
    update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', cancel_reason = 'Dispute resolved',
      outcome = p_resolution, outcome_at = now() where id = d.booking_id returning * into b;
    update public.jobs set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = b.job_id;
    update public.payments set status = 'cancelled', updated_at = now() where booking_id = b.id and status = 'pending';
    perform private.review_worker(b.worker_id);
  end if;
  perform private.log_admin('resolve_dispute', p_dispute::text, jsonb_build_object('resolution', p_resolution, 'note', p_note));
end $function$;

CREATE OR REPLACE FUNCTION public.book_quote(p_quote uuid, p_total_cents integer)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.cancel_booking(p_booking uuid, p_reason_code text, p_note text DEFAULT ''::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare uid uuid := private.require_user(); b public.bookings; v_by text; v_outcome text; v_reopen boolean;
begin
  select * into b from public.bookings where id = p_booking and uid in (customer_id, worker_id) for update;
  if not found or b.stage not in ('pending','confirmed','in_progress') then
    raise exception 'This booking can no longer be cancelled. Report a problem instead.';
  end if;
  v_by := case when uid = b.worker_id then 'worker' else 'customer' end;
  -- Only work the worker accepted and then did not do counts against them.
  if b.stage = 'pending' then v_outcome := 'excluded'; v_reopen := true;
  elsif v_by = 'worker' or p_reason_code = 'worker_unavailable' then v_outcome := 'worker_fault'; v_reopen := true;
  else v_outcome := 'excluded'; v_reopen := false; end if;
  update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = v_by,
    cancel_reason = left(concat_ws(': ', p_reason_code, nullif(btrim(p_note), '')), 1000),
    outcome = v_outcome, outcome_at = now() where id = b.id;
  update public.quotes set status = case when v_by = 'worker' then 'withdrawn' else 'declined' end where id = b.quote_id;
  if v_reopen then perform private.reopen_job(b.job_id);
  else update public.jobs set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = b.job_id; end if;
  perform private.review_worker(b.worker_id);
end $function$;

CREATE OR REPLACE FUNCTION public.job_quotes(p_job uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.my_bookings()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'job_id', b.job_id, 'title', j.title, 'suburb', j.suburb, 'description', j.description,
      'role', case when b.worker_id = uid then 'worker' else 'customer' end,
      'stage', b.stage, 'amount_cents', b.agreed_amount_cents, 'date', b.booking_date, 'created_at', b.created_at,
      'completed_at', b.completed_at, 'cancelled_by', b.cancelled_by,
      'cancel_reason', case when b.cancelled_by = case when b.worker_id = uid then 'worker' else 'customer' end then b.cancel_reason end,
      'worker_id', b.worker_id, 'customer_id', b.customer_id, 'other_name', private.public_name(o.display_name),
      'other_stars', private.stars(o.id, case when b.worker_id = uid then 'worker' else 'customer' end),
      -- Phone numbers are shared only once the worker has accepted.
      'other_phone', case when b.stage not in ('pending','cancelled') then o.phone end,
      -- Whether the person asking has reviewed it. The other person's review does not count.
      'reviewed', exists (select 1 from public.reviews r where r.booking_id = b.id and r.reviewer_id = uid),
      'can_review', private.review_problem(b.id, uid) is null,
      'my_review', (select jsonb_build_object('rating', r.rating, 'comment', r.comment, 'date', r.created_at, 'hidden', r.status = 'hidden')
        from public.reviews r where r.booking_id = b.id and r.reviewer_id = uid),
      'their_review', (select jsonb_build_object('id', r.id, 'rating', r.rating, 'comment', r.comment, 'date', r.created_at,
          'reported', exists (select 1 from public.review_reports t where t.review_id = r.id and t.reporter_id = uid))
        from public.reviews r where r.booking_id = b.id and r.reviewee_id = uid and r.status = 'visible'),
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
end $function$;

CREATE OR REPLACE FUNCTION public.pricing()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object('booking_fee_bps', booking_fee_bps, 'booking_fee_min_cents', booking_fee_min_cents,
    'min_job_cents', min_job_cents) from public.platform_settings
$function$;

CREATE OR REPLACE FUNCTION private.booking_fee(p_amount integer)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select greatest(booking_fee_min_cents, round(p_amount * booking_fee_bps / 10000.0)::integer) from public.platform_settings
$function$;

CREATE OR REPLACE FUNCTION private.chat_closed(p_job uuid, p_worker uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case
    when j.id is null then 'This conversation is not available.'
    when not private.is_active(j.customer_id) or not private.is_active(p_worker) then 'This member is not available at the moment.'
    when private.is_assigned(p_job, p_worker) then null
    when exists (select 1 from public.bookings where job_id = p_job and worker_id = p_worker and stage = 'pending') then null
    when j.status = 'open' then null
    when j.status = 'cancelled' then 'This job was cancelled, so this conversation is closed.'
    else 'This job was given to another worker, so this conversation is closed.' end
  from (select 1) one left join public.jobs j on j.id = p_job
$function$;

CREATE OR REPLACE FUNCTION private.create_payment(p_booking uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION private.is_professional(p_worker uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Three extra days cover the gap while Stripe collects a renewal. A cancelled plan gets none.
  select exists (
    select 1 from public.professional_subscriptions s, public.platform_settings c
    where s.user_id = p_worker and s.livemode = c.stripe_livemode
      and s.status in ('active','past_due')
      and s.paid_until + case when s.cancel_at_period_end then interval '0' else interval '3 days' end > now())
$function$;

CREATE OR REPLACE FUNCTION private.sync_booking_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  new.status := case new.stage when 'pending' then 'pending' when 'completed' then 'completed'
    when 'cancelled' then 'cancelled' else 'confirmed' end;
  return new;
end $function$;

CREATE OR REPLACE FUNCTION private.worker_stats(p_worker uuid, OUT earnings_cents bigint, OUT completed_count integer, OUT eligible_count integer, OUT completion_bps integer)
 RETURNS record
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.respond_to_booking(p_booking uuid, p_accept boolean, p_date date DEFAULT NULL::date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare uid uuid := private.require_user(); b public.bookings; v_date date;
begin
  select * into b from public.bookings where id = p_booking and worker_id = uid for update;
  if not found or b.stage <> 'pending' then raise exception 'This job is no longer waiting for your answer.'; end if;
  if p_accept then
    v_date := coalesce(p_date, b.booking_date);
    -- The date limit stops a far-off date being used to hide unfinished work.
    if v_date < current_date or v_date > current_date + 180 then raise exception 'Choose a date in the next 180 days.'; end if;
    update public.bookings set stage = 'confirmed', accepted_at = now(), booking_date = v_date where id = b.id;
    update public.quotes set status = 'declined' where job_id = b.job_id and status = 'pending';
  else
    update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = 'worker',
      cancel_reason = 'Declined before accepting', outcome = 'excluded', outcome_at = now() where id = b.id;
    update public.quotes set status = 'withdrawn' where id = b.quote_id;
    perform private.reopen_job(b.job_id);
  end if;
end $function$;

CREATE OR REPLACE FUNCTION public.submit_quote(p_job uuid, p_amount_cents integer, p_message text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.svc_membership_invoice(p_subscription text, p_invoice text, p_paid boolean, p_amount integer, p_intent text, p_start timestamp with time zone, p_end timestamp with time zone, p_renewal boolean, p_failure text, p_url text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare s public.professional_subscriptions; m public.membership_payments;
begin
  perform private.require_service();
  select * into s from public.professional_subscriptions where stripe_subscription_id = p_subscription for update;
  if not found then raise exception 'Subscription % is not recorded yet.', p_subscription; end if;
  insert into public.membership_payments (user_id, stripe_invoice_id, stripe_subscription_id, stripe_payment_intent_id, amount_cents, currency,
    status, plan_interval, period_start, period_end, paid_at, is_renewal, failure_reason, invoice_url, livemode)
  values (s.user_id, p_invoice, p_subscription, p_intent, p_amount, 'aud', case when p_paid then 'paid' else 'failed' end, s.plan_interval,
    p_start, p_end, case when p_paid then now() end, p_renewal, p_failure, p_url, s.livemode)
  on conflict (stripe_invoice_id) do update set status = excluded.status, amount_cents = excluded.amount_cents,
    stripe_payment_intent_id = coalesce(excluded.stripe_payment_intent_id, membership_payments.stripe_payment_intent_id),
    paid_at = excluded.paid_at, failure_reason = excluded.failure_reason, invoice_url = excluded.invoice_url
    where membership_payments.paid_at is null;
  select * into m from public.membership_payments where stripe_invoice_id = p_invoice;
  -- "refunded" and "disputed" mean the money has gone back, so that time is no longer paid for.
  if p_paid and m.status = 'paid' then
    update public.professional_subscriptions set paid_until = greatest(coalesce(paid_until, p_end), p_end), updated_at = now() where id = s.id;
  end if;
end $function$;

CREATE OR REPLACE FUNCTION public.svc_record_job_payment(p_payment uuid, p_intent text, p_charge text, p_amount integer, p_fee integer, p_transfer text, p_receipt text, p_livemode boolean)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;

CREATE OR REPLACE FUNCTION public.svc_sync_subscription(p_user uuid, p_subscription text, p_customer text, p_interval text, p_status text, p_start timestamp with time zone, p_end timestamp with time zone, p_cancel_at_end boolean, p_canceled timestamp with time zone, p_ended timestamp with time zone, p_livemode boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.require_service();
  insert into public.professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status,
    current_period_start, current_period_end, cancel_at_period_end, canceled_at, ended_at, livemode)
  values (p_user, p_subscription, p_customer, p_interval, p_status, p_start, p_end, p_cancel_at_end, p_canceled, p_ended, p_livemode)
  on conflict (stripe_subscription_id) do update set plan_interval = excluded.plan_interval, status = excluded.status,
    current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at, ended_at = excluded.ended_at, updated_at = now()
    -- Stripe never reopens a membership that has ended, so anything else is an old message.
    where professional_subscriptions.status <> 'canceled' or excluded.status = 'canceled';
end $function$;

CREATE OR REPLACE FUNCTION public.worker_dashboard()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare uid uuid := private.require_user(); w public.worker_tiers; c public.platform_settings;
begin
  if not exists (select 1 from public.profiles where id = uid and role in ('worker','both')) then
    raise exception 'The worker dashboard is for worker accounts.';
  end if;
  select * into c from public.platform_settings;
  select * into w from public.worker_tiers where worker_id = uid;
  if w.last_reviewed_at is null or w.last_reviewed_at < now() - interval '1 minute' then
    perform private.review_worker(uid);
    select * into w from public.worker_tiers where worker_id = uid;
  end if;
  return jsonb_build_object(
    'commission_bps', private.commission_bps(uid), 'professional', private.is_professional(uid),
    'gst_enabled', c.gst_enabled, 'gst_rate_bps', c.gst_rate_bps,
    'completion_window_days', c.completion_window_days, 'overdue_days', c.overdue_days,
    'tier', to_jsonb(w), 'tiers', (select jsonb_agg(to_jsonb(t) order by t.rank) from public.achievement_tiers t),
    'history', (select coalesce(jsonb_agg(to_jsonb(h) order by h.id desc), '[]') from
      (select * from public.tier_history where worker_id = uid order by id desc limit 20) h),
    'totals', (select jsonb_build_object(
        'paid_cents', coalesce(sum(p.amount_cents - p.refunded_cents) filter (where p.status = 'paid'), 0),
        'commission_cents', coalesce(sum(round(p.commission_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.status = 'paid'), 0),
        'gst_cents', coalesce(sum(round(p.gst_cents * (1 - p.refunded_cents::numeric / p.amount_cents))) filter (where p.status = 'paid'), 0),
        'waiting_cents', coalesce(sum(p.worker_payout_cents) filter (where p.status = 'pending'), 0))
      from public.payments p where p.worker_id = uid and p.livemode = c.stripe_livemode),
    'subscription', (select to_jsonb(s) - 'stripe_customer_id' from public.professional_subscriptions s
      where s.user_id = uid and s.livemode = c.stripe_livemode order by s.created_at desc limit 1),
    'membership_payments', (select coalesce(jsonb_agg(to_jsonb(m) - 'stripe_payment_intent_id' - 'stripe_fee_cents' order by m.created_at desc), '[]')
      from public.membership_payments m where m.user_id = uid and m.livemode = c.stripe_livemode));
end $function$;

revoke execute on function public.svc_sync_subscription(uuid,text,text,text,text,timestamptz,timestamptz,boolean,timestamptz,timestamptz,boolean) from public, anon, authenticated;
grant execute on function public.svc_sync_subscription(uuid,text,text,text,text,timestamptz,timestamptz,boolean,timestamptz,timestamptz,boolean) to service_role;

alter table public.payments drop constraint payments_release_needs_payment, drop column released_at, drop column payout_hold, drop column refund_due;
alter table public.bookings drop column booking_fee_waived_cents, drop constraint bookings_stage_check,
  add constraint bookings_stage_check CHECK ((stage = ANY (ARRAY['pending'::text, 'confirmed'::text, 'in_progress'::text, 'awaiting_confirmation'::text, 'completed'::text, 'disputed'::text, 'cancelled'::text])));
alter table public.membership_payments drop column product;
alter table public.professional_subscriptions drop constraint customer_plus_is_yearly, drop column product;
drop table public.booking_fee_brackets;
alter table public.platform_settings drop column live_approved_at, drop column live_approved_by;
comment on column public.platform_settings.booking_fee_bps is null;

notify pgrst, 'reload schema';
commit;
