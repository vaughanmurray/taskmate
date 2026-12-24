-- TaskMate launch: every change to quotes, bookings, tiers and money goes through these functions.
-- Each one checks who is calling before it does anything.

-- ================================================================ public information
create function private.worker_card(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Public details only: no phone, ABN, email or earnings.
  select jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'suburb', p.suburb, 'state', p.state, 'bio', p.bio,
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

create function public.list_workers(p_search text default '', p_area text default '') returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(card order by (card->>'professional')::boolean desc, (card->>'tier_rank')::int desc,
    (card->>'rating')::numeric desc nulls last, card->>'name'), '[]')
  from (
    select private.worker_card(p.id) as card from public.profiles p
    where p.role in ('worker','both') and p.suspended_at is null
      and p.bio is not null and cardinality(p.skills) > 0
      and (coalesce(p_area, '') = '' or concat_ws(' ', p.suburb, array_to_string(p.service_areas, ' ')) ilike '%' || p_area || '%')
      and (coalesce(p_search, '') = '' or concat_ws(' ', p.display_name, p.headline, p.bio, array_to_string(p.skills, ' ')) ilike '%' || p_search || '%')
    limit 200) x
$$;

create function public.worker_profile(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select private.worker_card(p.id) || jsonb_build_object('reviews', coalesce((
    select jsonb_agg(jsonb_build_object('rating', r.rating, 'comment', r.comment, 'date', r.created_at) order by r.created_at desc)
    from (select * from public.reviews where reviewee_id = p.id order by created_at desc limit 20) r), '[]'))
  from public.profiles p where p.id = p_worker and p.role in ('worker','both') and p.suspended_at is null
$$;

create function public.browse_jobs(p_search text default '', p_area text default '', p_category text default '') returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Visitors see a summary. The full description needs an account.
  select coalesce(jsonb_agg(j order by j->>'created_at' desc), '[]') from (
    select jsonb_build_object('id', j.id, 'title', j.title, 'category', j.category, 'suburb', j.suburb, 'state', j.state,
      'budget_cents', j.budget_cents, 'budget_flexible', j.budget_flexible, 'preferred_date', j.preferred_date,
      'created_at', j.created_at,
      'description', case when auth.uid() is not null then j.description end,
      'mine', coalesce(j.customer_id = auth.uid(), false),
      'quoted', exists (select 1 from public.quotes q where q.job_id = j.id and q.worker_id = auth.uid() and q.status = 'pending'),
      'quote_count', (select count(*) from public.quotes q where q.job_id = j.id and q.status = 'pending')) as j
    from public.jobs j join public.profiles p on p.id = j.customer_id and p.suspended_at is null
    where j.status = 'open'
      and (coalesce(p_category, '') = '' or j.category = p_category)
      and (coalesce(p_area, '') = '' or j.suburb ilike '%' || p_area || '%')
      and (coalesce(p_search, '') = '' or concat_ws(' ', j.title, j.category, j.suburb,
        case when auth.uid() is not null then j.description end) ilike '%' || p_search || '%')
    order by j.created_at desc limit 100) x
$$;

-- ================================================================ quotes
create function public.submit_quote(p_job uuid, p_amount_cents integer, p_message text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); j public.jobs; v_id uuid;
begin
  if not exists (select 1 from public.profiles where id = uid and role in ('worker','both')) then
    raise exception 'Only worker accounts can send quotes.';
  end if;
  select * into j from public.jobs where id = p_job for share;
  if not found or j.status <> 'open' then raise exception 'This job is no longer open.'; end if;
  if j.customer_id = uid then raise exception 'You cannot quote on your own job.'; end if;
  if p_amount_cents is null or p_amount_cents < 500 or p_amount_cents > 10000000 then
    raise exception 'Enter a quote between $5 and $100,000.';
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

create function public.withdraw_quote(p_quote uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  update public.quotes set status = 'withdrawn' where id = p_quote and worker_id = uid and status = 'pending';
  if not found then raise exception 'This quote can no longer be withdrawn.'; end if;
end $$;

create function public.job_quotes(p_job uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  if not exists (select 1 from public.jobs where id = p_job and customer_id = uid) then
    raise exception 'Only the customer who posted this job can see its quotes.';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', q.id, 'amount_cents', q.amount_cents, 'message', q.message,
      'status', q.status, 'created_at', q.created_at, 'worker', private.worker_card(q.worker_id))
      order by private.is_professional(q.worker_id) desc, q.amount_cents), '[]')
    from public.quotes q join public.profiles p on p.id = q.worker_id
    where q.job_id = p_job and q.status <> 'withdrawn' and p.suspended_at is null);
end $$;

create function public.my_quotes() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', q.id, 'amount_cents', q.amount_cents, 'message', q.message,
      'status', q.status, 'created_at', q.created_at, 'job_id', j.id, 'job_title', j.title, 'suburb', j.suburb,
      'job_status', j.status) order by q.created_at desc), '[]')
    from public.quotes q join public.jobs j on j.id = q.job_id where q.worker_id = uid);
end $$;

create function public.accept_quote(p_quote uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); q public.quotes; j public.jobs; v_id uuid;
begin
  select * into q from public.quotes where id = p_quote;
  select * into j from public.jobs where id = q.job_id and customer_id = uid for update;
  if not found then raise exception 'Quote not found.'; end if;
  if j.status <> 'open' then raise exception 'This job already has a booking.'; end if;
  select * into q from public.quotes where id = p_quote for update;
  if q.status <> 'pending' then raise exception 'This quote is no longer available.'; end if;
  if not private.is_active(q.worker_id) then raise exception 'This worker is not available.'; end if;
  insert into public.bookings (job_id, customer_id, worker_id, quote_id, agreed_amount_cents, booking_date)
    values (j.id, uid, q.worker_id, q.id, q.amount_cents, greatest(coalesce(j.preferred_date, current_date), current_date))
    returning id into v_id;
  update public.quotes set status = 'accepted' where id = q.id;
  update public.jobs set status = 'assigned', updated_at = now() where id = j.id;
  return v_id;
end $$;

create function public.cancel_job(p_job uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  update public.jobs set status = 'cancelled', cancelled_at = now(), updated_at = now()
    where id = p_job and customer_id = uid and status = 'open';
  if not found then raise exception 'Only an open job can be cancelled here.'; end if;
  update public.quotes set status = 'declined' where job_id = p_job and status = 'pending';
end $$;

-- ================================================================ bookings
create function private.reopen_job(p_job uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.jobs set status = 'open', updated_at = now() where id = p_job;
  update public.quotes q set status = 'pending' where q.job_id = p_job and q.status = 'declined'
    and not exists (select 1 from public.bookings b where b.quote_id = q.id);
end $$;

create function public.respond_to_booking(p_booking uuid, p_accept boolean, p_date date default null) returns void
language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.start_booking(p_booking uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_job uuid;
begin
  update public.bookings set stage = 'in_progress', started_at = now()
    where id = p_booking and worker_id = uid and stage = 'confirmed' returning job_id into v_job;
  if not found then raise exception 'This job cannot be started.'; end if;
  update public.jobs set status = 'in_progress', updated_at = now() where id = v_job;
end $$;

create function public.mark_booking_done(p_booking uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  update public.bookings set stage = 'awaiting_confirmation', marked_done_at = now()
    where id = p_booking and worker_id = uid and stage = 'in_progress';
  if not found then raise exception 'Start the job before marking it as done.'; end if;
end $$;

create function public.confirm_booking_done(p_booking uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); b public.bookings;
begin
  update public.bookings set stage = 'completed', completed_at = now(), outcome = 'completed', outcome_at = now()
    where id = p_booking and customer_id = uid and stage = 'awaiting_confirmation' returning * into b;
  if not found then raise exception 'The worker has not marked this job as done yet.'; end if;
  update public.jobs set status = 'completed', updated_at = now() where id = b.job_id;
  perform private.create_payment(b.id);
  perform private.review_worker(b.worker_id);
end $$;

create function public.cancel_booking(p_booking uuid, p_reason_code text, p_note text default '') returns void
language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.open_dispute(p_booking uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); b public.bookings;
begin
  select * into b from public.bookings where id = p_booking and uid in (customer_id, worker_id) for update;
  if not found or b.stage not in ('confirmed','in_progress','awaiting_confirmation','completed')
     or (b.stage = 'completed' and b.completed_at < now() - interval '60 days') then
    raise exception 'A problem cannot be reported for this booking.';
  end if;
  if char_length(btrim(coalesce(p_reason, ''))) not between 10 and 2000 then
    raise exception 'Describe the problem in 10 to 2,000 characters.';
  end if;
  insert into public.disputes (booking_id, opened_by, reason) values (b.id, uid, btrim(p_reason));
  -- While a dispute is open the job counts neither for nor against the worker.
  update public.bookings set stage = 'disputed', outcome = null, outcome_at = null where id = b.id;
  update public.jobs set status = 'disputed', updated_at = now() where id = b.job_id;
  perform private.review_worker(b.worker_id);
end $$;

create function public.my_bookings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'job_id', b.job_id, 'title', j.title, 'suburb', j.suburb, 'description', j.description,
      'role', case when b.worker_id = uid then 'worker' else 'customer' end,
      'stage', b.stage, 'amount_cents', b.agreed_amount_cents, 'date', b.booking_date, 'created_at', b.created_at,
      'completed_at', b.completed_at, 'cancelled_by', b.cancelled_by, 'cancel_reason', b.cancel_reason,
      'worker_id', b.worker_id, 'other_name', o.display_name,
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

-- ================================================================ worker dashboard
create function public.worker_dashboard() returns jsonb
language plpgsql security definer set search_path = '' as $$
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
end $$;

-- ================================================================ administrators
create function public.am_i_admin() returns boolean
language sql stable security definer set search_path = '' as $$ select private.is_admin() $$;

create function private.log_admin(p_action text, p_target text, p_details jsonb) returns void
language sql security definer set search_path = '' as $$
  insert into public.admin_audit_log (admin_id, action, target_id, details) values (auth.uid(), p_action, p_target, p_details)
$$;

create function public.admin_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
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
end $$;

create function public.admin_list(p_kind text, p_search text default '') returns jsonb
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
      where p.role in ('worker','both') and p.display_name ilike s order by 4 desc limit 200) x;
  elsif p_kind = 'payments' then
    select jsonb_agg(x order by x.transaction_date desc) into r from (
      select p.id, p.booking_id, p.job_id, j.title, p.customer_id, cu.display_name as customer, p.worker_id, wo.display_name as worker,
        p.amount_cents, p.commission_rate_bps, p.commission_cents, p.gst_cents, p.worker_payout_cents, p.stripe_fee_cents,
        p.status, p.refund_status, p.refunded_cents, p.is_fraudulent, p.charge_disputed, p.failure_reason, p.livemode,
        p.transaction_date, p.paid_at, p.stripe_payment_intent_id
      from public.payments p join public.jobs j on j.id = p.job_id join public.profiles cu on cu.id = p.customer_id
      join public.profiles wo on wo.id = p.worker_id
      where concat_ws(' ', j.title, cu.display_name, wo.display_name, p.stripe_payment_intent_id) ilike s
      order by p.transaction_date desc limit 200) x;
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

create function public.admin_set_suspended(p_user uuid, p_suspended boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_user = private.require_admin() then raise exception 'You cannot suspend your own account.'; end if;
  update public.profiles set suspended_at = case when p_suspended then now() end where id = p_user;
  perform private.log_admin(case when p_suspended then 'suspend_account' else 'restore_account' end, p_user::text, jsonb_build_object('note', p_note));
end $$;

create function public.admin_resolve_dispute(p_dispute uuid, p_resolution text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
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
    perform private.create_payment(b.id);
  else
    update public.bookings set stage = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', cancel_reason = 'Dispute resolved',
      outcome = p_resolution, outcome_at = now() where id = d.booking_id returning * into b;
    update public.jobs set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = b.job_id;
    update public.payments set status = 'cancelled', updated_at = now() where booking_id = b.id and status = 'pending';
  end if;
  perform private.review_worker(b.worker_id);
  perform private.log_admin('resolve_dispute', p_dispute::text, jsonb_build_object('resolution', p_resolution, 'note', p_note));
end $$;

create function public.admin_set_cancellation_outcome(p_booking uuid, p_outcome text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid;
begin
  perform private.require_admin();
  if p_outcome not in ('worker_fault','excluded') then raise exception 'Choose a valid outcome.'; end if;
  update public.bookings set outcome = p_outcome where id = p_booking and stage = 'cancelled' returning worker_id into v_worker;
  if not found then raise exception 'Only cancelled bookings can be changed.'; end if;
  perform private.review_worker(v_worker);
  perform private.log_admin('set_cancellation_outcome', p_booking::text, jsonb_build_object('outcome', p_outcome, 'note', p_note));
end $$;

create function public.admin_flag_payment(p_payment uuid, p_fraud boolean, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid;
begin
  perform private.require_admin();
  update public.payments set is_fraudulent = p_fraud, updated_at = now() where id = p_payment returning worker_id into v_worker;
  if not found then raise exception 'Payment not found.'; end if;
  -- A tier reached through fraud gets no grace period.
  perform private.review_worker(v_worker, p_fraud);
  perform private.log_admin(case when p_fraud then 'flag_fraud' else 'clear_fraud' end, p_payment::text, jsonb_build_object('note', p_note));
end $$;

create function public.admin_update_gst(p_enabled boolean, p_rate_bps integer) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_admin();
  update public.platform_settings set gst_enabled = p_enabled, gst_rate_bps = p_rate_bps, updated_at = now() where id;
  perform private.log_admin('update_gst', null, jsonb_build_object('enabled', p_enabled, 'rate_bps', p_rate_bps));
end $$;

-- ================================================================ server only (Stripe webhooks and the daily review)
create function private.require_service() returns void
language plpgsql stable set search_path = '' as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Not allowed.' using errcode = '42501';
  end if;
end $$;

create function public.svc_claim_event(p_id text, p_type text, p_livemode boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  insert into public.stripe_events (id, event_type, livemode) values (p_id, p_type, p_livemode) on conflict (id) do nothing;
  return (select not coalesce(processed, false) from public.stripe_events where id = p_id);
end $$;

create function public.svc_finish_event(p_id text, p_error text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  update public.stripe_events set processed = (p_error is null), error = p_error where id = p_id;
end $$;

create function public.svc_mark_job_paid(p_payment uuid, p_intent text, p_charge text, p_amount integer, p_fee integer, p_livemode boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare p public.payments;
begin
  perform private.require_service();
  select * into p from public.payments where id = p_payment for update;
  if not found then return 'unknown'; end if;
  if p.status = 'paid' then return case when p.stripe_payment_intent_id = p_intent then 'already' else 'duplicate' end; end if;
  if p.amount_cents <> p_amount then return 'amount_mismatch'; end if;
  update public.payments set status = 'paid', paid_at = now(), transaction_date = now(), updated_at = now(), stripe_payment_intent_id = p_intent,
    stripe_charge_id = p_charge, stripe_fee_cents = p_fee, platform_net_cents = commission_cents - coalesce(p_fee, 0),
    livemode = p_livemode, failure_reason = null, failed_at = null where id = p.id;
  perform private.review_worker(p.worker_id);
  return 'paid';
end $$;

create function public.svc_job_payment_failed(p_payment uuid, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  update public.payments set failure_reason = left(p_reason, 300), failed_at = now(), updated_at = now() where id = p_payment and status = 'pending';
end $$;

create function public.svc_record_refund(p_intent text, p_refunded integer) returns text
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
  -- A fully refunded period is no longer a paid period.
  if m.refunded_cents >= m.amount_cents then
    update public.professional_subscriptions set paid_until = least(paid_until, now()), updated_at = now()
      where stripe_subscription_id = m.stripe_subscription_id and paid_until = m.period_end;
  end if;
  return 'membership';
end $$;

create function public.svc_charge_dispute(p_intent text, p_open boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_worker uuid;
begin
  perform private.require_service();
  update public.payments set charge_disputed = p_open, updated_at = now() where stripe_payment_intent_id = p_intent returning worker_id into v_worker;
  if found then perform private.review_worker(v_worker); end if;
end $$;

create function public.svc_sync_subscription(p_user uuid, p_subscription text, p_customer text, p_interval text, p_status text,
  p_start timestamptz, p_end timestamptz, p_cancel_at_end boolean, p_canceled timestamptz, p_ended timestamptz, p_livemode boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_service();
  insert into public.professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status,
    current_period_start, current_period_end, cancel_at_period_end, canceled_at, ended_at, livemode)
  values (p_user, p_subscription, p_customer, p_interval, p_status, p_start, p_end, p_cancel_at_end, p_canceled, p_ended, p_livemode)
  on conflict (stripe_subscription_id) do update set plan_interval = excluded.plan_interval, status = excluded.status,
    current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
    cancel_at_period_end = excluded.cancel_at_period_end, canceled_at = excluded.canceled_at, ended_at = excluded.ended_at, updated_at = now();
end $$;

create function public.svc_membership_invoice(p_subscription text, p_invoice text, p_paid boolean, p_amount integer, p_intent text,
  p_start timestamptz, p_end timestamptz, p_renewal boolean, p_failure text, p_url text) returns void
language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.svc_review_all_workers() returns integer
language plpgsql security definer set search_path = '' as $$
declare v uuid; n integer := 0;
begin
  perform private.require_service();
  for v in select id from public.profiles where role in ('worker','both') order by id loop
    perform private.review_worker(v); n := n + 1;
  end loop;
  return n;
end $$;
