-- UPDATE 5: fixed booking fees and Customer Plus. Written on 30 December 2026 from the prices the owner approved that day.
-- LIVE since 30 December 2026 (Brisbane time).
-- This is NOT the original update 5 from taskmate-updates-2-to-5.sql, which never reached this repository. Do not run both.
--
-- What it does:
--   1. Adds the fixed booking fees: $7.96, $11.96, $15.96, $23.96, $31.96, $39.96 and $47.96, depending on the job price.
--      They are saved but NOT switched on by this file. Until then every fee stays at 3%, minimum $2.
--      The new website switches them on within an hour of being published (check-payments), so the pages and the fee always match.
--   2. Adds Customer Plus ($80 a year). While it is paid for, new bookings by that customer have no booking fee.
--   3. Keeps the two memberships apart: Customer Plus never gives a worker the Gold rate or badge, and Gold never removes a booking fee.
-- What stays the same: commission rates, tiers, Gold, GST, payouts, and the fee on every booking already made.
-- No account, booking, payment or Stripe record is changed. It works with the website that is live today and with the new one.
-- It needs updates 1 and 4. It does not need 2 or 3, and they can be run before or after it.
-- How to go back to 3%: run supabase/needs-approval/undo/5_fixed_booking_fees_and_customer_plus_undo.sql.

begin;
set local lock_timeout = '5s';

-- Stop if any of these functions is not the version this was written for. This also stops it running twice.
do $check$ begin
  if (select md5(prosrc) from pg_proc where oid = 'private.booking_fee(integer)'::regprocedure) <> 'cfb9941f42ab1c070d539918b54e17a6'
    or (select md5(prosrc) from pg_proc where oid = 'public.pricing()'::regprocedure) <> 'dd4d31b4263e1297be428f6e4a16d2e2'
    or (select md5(prosrc) from pg_proc where oid = 'private.is_professional(uuid)'::regprocedure) <> '0020579a83d3b2c83da9349e37535b3e'
    or (select md5(prosrc) from pg_proc where oid = 'public.job_quotes(uuid)'::regprocedure) <> '52a92e36fb5f88ab80e6c21b5b3e27bb'
    or (select md5(prosrc) from pg_proc where oid = 'public.book_quote(uuid,integer)'::regprocedure) <> 'd8e0bb25b3b8ddba30e47cc1876c0261'
    or (select md5(prosrc) from pg_proc where oid = 'public.worker_dashboard()'::regprocedure) <> '95a292d4dd360aed1042f6f22ec6b759'
    or (select md5(prosrc) from pg_proc where oid = 'public.admin_overview()'::regprocedure) <> '8bf04d7edf9a367b0555122dc3ac9fb1'
    or (select md5(prosrc) from pg_proc where oid = 'public.admin_list(text,text)'::regprocedure) <> 'ebc1b605c2fb1e8cad263c7983d08a64' then
    raise exception 'Stopped. Nothing was changed. This database is not the version that was tested.';
  end if;
end $check$;

-- 1. Booking fees. Empty means not switched on yet, false means switched off on purpose.
alter table public.platform_settings
  add column fixed_booking_fees boolean,
  add column booking_fees jsonb not null default '[{"min_cents":0,"fee_cents":796},{"min_cents":5000,"fee_cents":1196},{"min_cents":10000,"fee_cents":1596},{"min_cents":15000,"fee_cents":2396},{"min_cents":20000,"fee_cents":3196},{"min_cents":25000,"fee_cents":3996},{"min_cents":30000,"fee_cents":4796}]';

-- 2. Which membership a Stripe subscription is for. Everything before today is worker Gold.
alter table public.professional_subscriptions add column product text not null default 'worker_gold' check (product in ('worker_gold', 'customer_plus'));

CREATE OR REPLACE FUNCTION private.booking_fee(p_amount integer)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select case when c.fixed_booking_fees then
      (select (f->>'fee_cents')::integer from jsonb_array_elements(c.booking_fees) f
        where (f->>'min_cents')::integer <= p_amount order by (f->>'min_cents')::integer desc limit 1)
    else greatest(c.booking_fee_min_cents, round(p_amount * c.booking_fee_bps / 10000.0)::integer) end
  from public.platform_settings c
$function$;

create function private.has_plus(p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  -- The same allowance as Gold: three extra days while Stripe collects a renewal, none once it is cancelled.
  select exists (
    select 1 from public.professional_subscriptions s, public.platform_settings c
    where s.user_id = p_user and s.product = 'customer_plus' and s.livemode = c.stripe_livemode
      and s.status in ('active','past_due')
      and s.paid_until + case when s.cancel_at_period_end then interval '0' else interval '3 days' end > now())
$$;

/* What this customer pays for a new booking. */
create function private.booking_fee_for(p_customer uuid, p_amount integer) returns integer
language sql stable security definer set search_path = '' as $$
  select case when private.has_plus(p_customer) then 0 else private.booking_fee(p_amount) end
$$;
revoke execute on function private.has_plus(uuid), private.booking_fee_for(uuid, integer) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.pricing()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object('booking_fee_bps', booking_fee_bps, 'booking_fee_min_cents', booking_fee_min_cents,
    'min_job_cents', min_job_cents,
    -- Empty until the fixed fees are switched on.
    'fees', case when fixed_booking_fees then booking_fees end) from public.platform_settings
$function$;

CREATE OR REPLACE FUNCTION private.is_professional(p_worker uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- Three extra days cover the gap while Stripe collects a renewal. A cancelled plan gets none.
  select exists (
    select 1 from public.professional_subscriptions s, public.platform_settings c
    where s.user_id = p_worker and s.product = 'worker_gold' and s.livemode = c.stripe_livemode
      and s.status in ('active','past_due')
      and s.paid_until + case when s.cancel_at_period_end then interval '0' else interval '3 days' end > now())
$function$;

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
      'booking_fee_cents', private.booking_fee_for(uid, q.amount_cents), 'message', q.message,
      'status', q.status, 'created_at', q.created_at, 'worker', private.worker_card(q.worker_id))
      order by private.is_professional(q.worker_id) desc, q.amount_cents), '[]')
    from public.quotes q join public.profiles p on p.id = q.worker_id
    where q.job_id = p_job and q.status <> 'withdrawn' and p.suspended_at is null);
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
  v_fee := private.booking_fee_for(uid, q.amount_cents);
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
      where s.user_id = uid and s.product = 'worker_gold' and s.livemode = c.stripe_livemode order by s.created_at desc limit 1),
    'membership_payments', (select coalesce(jsonb_agg(to_jsonb(m) - 'stripe_payment_intent_id' - 'stripe_fee_cents' order by m.created_at desc), '[]')
      from public.membership_payments m where m.user_id = uid and m.livemode = c.stripe_livemode
        and not exists (select 1 from public.professional_subscriptions x where x.stripe_subscription_id = m.stripe_subscription_id and x.product = 'customer_plus')));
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
    'plus_members', (select count(distinct user_id) from public.professional_subscriptions where private.has_plus(user_id)),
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
      select m.id, m.user_id, p.display_name, u.email, m.product, m.plan_interval, m.status, m.paid_until, m.current_period_end,
        m.cancel_at_period_end, m.canceled_at, m.livemode, m.created_at, m.stripe_subscription_id,
        case when m.product = 'customer_plus' then private.has_plus(m.user_id) else private.is_professional(m.user_id) end as benefits_active
      from public.professional_subscriptions m join public.profiles p on p.id = m.user_id join auth.users u on u.id = m.user_id
      where p.display_name ilike s or u.email ilike s order by m.created_at desc limit 200) x;
  elsif p_kind = 'membership_payments' then
    select jsonb_agg(x order by x.created_at desc) into r from (
      select m.id, p.display_name, m.amount_cents, m.plan_interval,
        coalesce((select x.product from public.professional_subscriptions x where x.stripe_subscription_id = m.stripe_subscription_id), 'worker_gold') as product, m.status, m.paid_at, m.refunded_cents, m.failure_reason,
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

/* The signed-in customer's own Customer Plus membership and what they have paid for it. */
create function public.customer_plus() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_live boolean;
begin
  select stripe_livemode into v_live from public.platform_settings;
  return jsonb_build_object('active', private.has_plus(uid),
    'subscription', (select to_jsonb(s) - 'stripe_customer_id' from public.professional_subscriptions s
      where s.user_id = uid and s.product = 'customer_plus' and s.livemode = v_live order by s.created_at desc limit 1),
    'payments', (select coalesce(jsonb_agg(to_jsonb(m) - 'stripe_payment_intent_id' - 'stripe_fee_cents' order by m.created_at desc), '[]')
      from public.membership_payments m join public.professional_subscriptions s on s.stripe_subscription_id = m.stripe_subscription_id
      where m.user_id = uid and s.product = 'customer_plus' and m.livemode = v_live));
end $$;

/* The same as svc_sync_subscription, for Customer Plus. Both steps happen together, so it is never counted as Gold. */
create function public.svc_sync_plus(p_user uuid, p_subscription text, p_customer text, p_interval text, p_status text,
  p_start timestamptz, p_end timestamptz, p_cancel_at_end boolean, p_canceled timestamptz, p_ended timestamptz, p_livemode boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  perform public.svc_sync_subscription(p_user, p_subscription, p_customer, p_interval, p_status, p_start, p_end, p_cancel_at_end, p_canceled, p_ended, p_livemode);
  update public.professional_subscriptions set product = 'customer_plus' where stripe_subscription_id = p_subscription and product <> 'customer_plus';
end $$;

/* Called by the new website. Does nothing once the fixed fees have been switched on, or off on purpose. */
create function public.svc_use_fixed_fees() returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  update public.platform_settings set fixed_booking_fees = true, updated_at = now() where fixed_booking_fees is null;
  return found;
end $$;

revoke execute on function public.customer_plus(), public.svc_use_fixed_fees(),
  public.svc_sync_plus(uuid, text, text, text, text, timestamptz, timestamptz, boolean, timestamptz, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.customer_plus() to authenticated;
grant execute on function public.svc_use_fixed_fees(),
  public.svc_sync_plus(uuid, text, text, text, text, timestamptz, timestamptz, boolean, timestamptz, timestamptz, boolean) to service_role;

commit;
