-- Undoes 1_payment_safety.sql. Puts back the five functions exactly as they were on 28 December 2026. No records are changed.
begin;

CREATE OR REPLACE FUNCTION public.svc_membership_invoice(p_subscription text, p_invoice text, p_paid boolean, p_amount integer, p_intent text, p_start timestamp with time zone, p_end timestamp with time zone, p_renewal boolean, p_failure text, p_url text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare s public.professional_subscriptions;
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
  if p_paid then
    update public.professional_subscriptions set paid_until = greatest(coalesce(paid_until, p_end), p_end), updated_at = now() where id = s.id;
  end if;
end $function$
;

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
    cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at, ended_at = excluded.ended_at, updated_at = now();
end $function$
;

CREATE OR REPLACE FUNCTION public.svc_record_refund(p_intent text, p_refunded integer)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$
;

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
    'needs_attention', (select count(*) from public.payments where attention is not null and livemode = v_live)) into r
  from sums, costs;
  return r;
end $function$
;

CREATE OR REPLACE FUNCTION private.is_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (select 1 from public.admin_users where user_id = auth.uid())
$function$
;

commit;
