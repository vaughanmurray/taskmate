-- A full membership refund now ends the benefits at once. Before this, the three extra days
-- allowed for a late renewal also applied to a refunded plan. No data is changed.
create or replace function public.svc_record_refund(p_intent text, p_refunded integer) returns text
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid; m public.membership_payments;
begin
  perform private.require_service();
  update public.payments set refunded_cents = least(p_refunded, amount_cents), updated_at = now(),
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
