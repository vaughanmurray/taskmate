-- LIVE since 30 December 2026 (Brisbane time). Kept exactly as it was run, apart from this line. Notes below were written before that.
--
-- What it does:
--   1. Records in a worker's tier history when a paid Gold membership kept them at 14% after they lost a tier.
--   2. Checks a worker's tier just before the commission on a job is fixed, so a grace period that has ended always counts.
-- What stays the same: every rate, requirement and price. private.commission_bps already gives a paid member 14%, or 11.9% on Platinum.
--   No account, booking, review, payment, membership or Stripe record is changed.
-- If you do not run it: rates are still right, except that a job confirmed, or a dispute resolved as completed,
--   between the end of a grace period and the next daily review (2 am Brisbane) keeps the old tier's rate. The website works with or without it.
-- Before running it: make a backup. See docs/database.md.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed. It does not need files 1 to 3.
-- How to undo it: run undo/4_gold_membership_protection_undo.sql.

begin;
set local lock_timeout = '5s';

-- Stop if any of these functions is not the version this was written for.
do $check$ begin
  if (select md5(prosrc) from pg_proc where oid = 'private.review_worker(uuid,boolean)'::regprocedure) <> '1471fe4b5de00f9bfd28dfe7bc753846'
    or (select md5(prosrc) from pg_proc where oid = 'public.confirm_booking_done(uuid)'::regprocedure) <> '44b0fdd80d68396400c722f6d859953e'
    or (select md5(prosrc) from pg_proc where oid = 'public.admin_resolve_dispute(uuid,text,text)'::regprocedure) <> '10bff645570050e38be68069e8623b76' then
    raise exception 'Stopped. Nothing was changed. The tier rules on this database are not the version that was reviewed.';
  end if;
end $check$;

-- True when a paid membership kept the worker's commission below the rate of the tier they moved to.
alter table public.tier_history add column protected boolean not null default false;

create or replace function private.review_worker(p_worker uuid, p_skip_grace boolean default false) returns void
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
    -- The free tier always follows the results. A paid membership protects the rate, not the tier, so it is only noted here.
    insert into public.tier_history (worker_id, event, from_rank, to_rank, earnings_cents, completion_bps, protected)
      values (p_worker, 'downgraded', w.tier_rank, q, s.earnings_cents, s.completion_bps, private.is_professional(p_worker)
        and (select t.commission_bps > c.professional_commission_bps from public.achievement_tiers t, public.platform_settings c where t.rank = q));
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

create or replace function public.confirm_booking_done(p_booking uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); b public.bookings;
begin
  update public.bookings set stage = 'completed', completed_at = now(), outcome = 'completed', outcome_at = now()
    where id = p_booking and customer_id = uid and stage = 'awaiting_confirmation' returning * into b;
  if not found then raise exception 'The worker has not marked this job as done yet.'; end if;
  update public.jobs set status = 'completed', updated_at = now() where id = b.job_id;
  -- Reviewed first, so a grace period that has just ended counts for this job. The daily review could be hours away.
  perform private.review_worker(b.worker_id);
  perform private.create_payment(b.id);
end $$;

create or replace function public.admin_resolve_dispute(p_dispute uuid, p_resolution text, p_note text) returns void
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
end $$;

commit;
