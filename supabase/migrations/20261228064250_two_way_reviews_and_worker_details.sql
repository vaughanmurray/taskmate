-- Two-way reviews tied to completed bookings, fuller worker profiles, and no promotion of outside businesses.
-- Nothing is deleted. Existing reviews, bookings, payments, commission and accounts are not changed, except that each
-- existing review is linked to the booking it was written for.
-- The website that was published before this change keeps working with it.
-- It builds on 20261227152657_messages_and_moderation, which is on the live database.

-- ================================================================ reviews
alter table public.reviews
  add column booking_id uuid references public.bookings(id),
  -- Which side of the booking wrote it. 'customer' means it is about the worker.
  add column reviewer_role text check (reviewer_role in ('customer','worker')),
  -- Hidden reviews are kept. Administrators can show them again.
  add column status text not null default 'visible' check (status in ('visible','hidden')),
  add column hidden_at timestamptz;

update public.reviews r set booking_id = b.id,
    reviewer_role = case when r.reviewer_id = b.worker_id then 'worker' else 'customer' end
  from public.bookings b
  where b.job_id = r.job_id and r.reviewer_id in (b.customer_id, b.worker_id) and r.reviewee_id in (b.customer_id, b.worker_id)
    and b.stage <> 'cancelled';

-- If any existing review could not be linked, this stops and nothing above is kept.
alter table public.reviews
  alter column booking_id set not null,
  alter column reviewer_role set not null,
  add constraint reviews_not_self check (reviewer_id <> reviewee_id),
  add constraint reviews_one_per_person unique (booking_id, reviewer_id),
  add constraint reviews_one_per_side unique (booking_id, reviewer_role),
  -- This allowed only one review for each job, so the worker could never review the customer.
  drop constraint reviews_job_id_key;
create index reviews_job_idx on public.reviews (job_id);

-- Why this person cannot review this booking. Empty when they can.
create function private.review_problem(p_booking uuid, p_reviewer uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare b public.bookings; v_status text; v_fraud boolean;
begin
  select * into b from public.bookings where id = p_booking;
  if not found or p_reviewer is null or p_reviewer not in (b.customer_id, b.worker_id) then
    return 'Only the customer and the worker on a booking can review it.';
  end if;
  if b.customer_id = b.worker_id then return 'You cannot review your own account.'; end if;
  if b.stage <> 'completed' then return 'You can leave a review once the job is completed.'; end if;
  select status, is_fraudulent into v_status, v_fraud from public.payments where booking_id = b.id;
  -- Two accounts could otherwise confirm made-up jobs just to give each other stars.
  if v_status is distinct from 'paid' then return 'You can leave a review once the job has been paid for through TaskMate.'; end if;
  if v_fraud then return 'Reviews are closed for this booking.'; end if;
  if exists (select 1 from public.reviews where booking_id = b.id and reviewer_id = p_reviewer) then
    return 'You have already reviewed this booking.';
  end if;
  return null;
end $$;

-- Checks every new review, whichever way it arrives, and fills in the booking and the person it is about.
create function private.check_review() returns trigger
language plpgsql security definer set search_path = '' as $$
declare b public.bookings; v_problem text; v_other uuid;
begin
  if tg_op = 'UPDATE' then
    if (new.id, new.booking_id, new.job_id, new.reviewer_id, new.reviewee_id, new.reviewer_role, new.created_at)
      is distinct from (old.id, old.booking_id, old.job_id, old.reviewer_id, old.reviewee_id, old.reviewer_role, old.created_at) then
      raise exception 'A review always stays with its booking.';
    end if;
    return new;
  end if;
  if auth.uid() is not null and new.reviewer_id is distinct from private.require_user() then
    raise exception 'You can only write your own reviews.';
  end if;
  if new.booking_id is null then
    -- The website published before this change sends only the job.
    select id into new.booking_id from public.bookings where job_id = new.job_id and stage <> 'cancelled';
  end if;
  v_problem := private.review_problem(new.booking_id, new.reviewer_id);
  if v_problem is not null then raise exception '%', v_problem; end if;
  select * into b from public.bookings where id = new.booking_id;
  v_other := case when new.reviewer_id = b.worker_id then b.customer_id else b.worker_id end;
  if new.reviewee_id <> v_other or new.job_id <> b.job_id then raise exception 'This review does not match the booking.'; end if;
  new.reviewee_id := v_other;
  new.job_id := b.job_id;
  new.reviewer_role := case when new.reviewer_id = b.worker_id then 'worker' else 'customer' end;
  new.status := 'visible'; new.hidden_at := null;
  return new;
end $$;
create trigger check_review before insert or update on public.reviews for each row execute function private.check_review();

-- A hidden review can still be read by the person who wrote it, but not by the person it is about.
alter policy "Users can view reviews involving them" on public.reviews
  using (reviewer_id = (select auth.uid()) or (reviewee_id = (select auth.uid()) and status = 'visible'));

create function public.leave_review(p_booking uuid, p_rating integer, p_comment text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_text text := nullif(btrim(coalesce(p_comment, '')), '');
begin
  if p_rating is null or p_rating not between 1 and 5 then raise exception 'Choose 1 to 5 stars.'; end if;
  if char_length(v_text) > 1000 then raise exception 'Keep your review to 1,000 characters.'; end if;
  insert into public.reviews (booking_id, job_id, reviewer_id, reviewee_id, rating, comment)
    select b.id, b.job_id, uid, case when b.worker_id = uid then b.customer_id else b.worker_id end, p_rating, v_text
    from public.bookings b where b.id = p_booking and uid in (b.customer_id, b.worker_id);
  if not found then raise exception 'Only the customer and the worker on a booking can review it.'; end if;
exception when unique_violation then raise exception 'You have already reviewed this booking.';
end $$;

-- ================================================================ reports about reviews
create table public.review_reports (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id),
  reporter_id uuid not null references public.profiles(id),
  reason text not null check (reason in ('abusive','fraudulent','inappropriate','private_details')),
  details text check (char_length(details) <= 1000),
  status text not null default 'open' check (status in ('open','upheld','dismissed')),
  resolved_by uuid references public.profiles(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (review_id, reporter_id)
);
create index review_reports_open_idx on public.review_reports (created_at desc) where status = 'open';
create index review_reports_reporter_idx on public.review_reports (reporter_id, created_at desc);
alter table public.review_reports enable row level security;
revoke all on public.review_reports from anon, authenticated;

-- Customers are not listed publicly. Only they, and workers they have booked, can open their reviews.
create function private.can_see_customer(p_customer uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(auth.uid() = p_customer, false) or exists (select 1 from public.bookings
    where customer_id = p_customer and worker_id = auth.uid() and stage <> 'cancelled')
$$;

create function public.report_review(p_review uuid, p_reason text, p_details text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); r public.reviews; v_text text := nullif(btrim(coalesce(p_details, '')), '');
begin
  select * into r from public.reviews where id = p_review and status = 'visible';
  if not found or (r.reviewer_role = 'worker' and not private.can_see_customer(r.reviewee_id)) then
    raise exception 'This review is not available.';
  end if;
  if r.reviewer_id = uid then raise exception 'You wrote this review.'; end if;
  if p_reason is null or p_reason not in ('abusive','fraudulent','inappropriate','private_details') then raise exception 'Choose what is wrong with the review.'; end if;
  if char_length(v_text) > 1000 then raise exception 'Keep the details to 1,000 characters.'; end if;
  if (select count(*) from public.review_reports where reporter_id = uid and created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You have sent several reports today. Please email TaskMate support if there is more.';
  end if;
  insert into public.review_reports (review_id, reporter_id, reason, details) values (r.id, uid, p_reason, v_text);
exception when unique_violation then raise exception 'You have already reported this review.';
end $$;

create function public.admin_reviews(p_view text default 'reported', p_search text default '') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s text := '%' || coalesce(p_search, '') || '%';
begin
  perform private.require_admin();
  if p_view is null or p_view not in ('reported','hidden','all') then raise exception 'Unknown list.'; end if;
  return (select coalesce(jsonb_agg(x order by x.created_at desc), '[]') from (
    select r.id, r.booking_id, r.rating, r.comment, r.reviewer_role, r.status, r.hidden_at, r.created_at, j.title,
      a.display_name as reviewer, o.display_name as reviewee, b.stage, b.completed_at, b.agreed_amount_cents,
      (select coalesce(jsonb_agg(jsonb_build_object('reason', t.reason, 'details', t.details, 'status', t.status, 'date', t.created_at,
        'by', p.display_name) order by t.created_at desc), '[]')
        from public.review_reports t join public.profiles p on p.id = t.reporter_id where t.review_id = r.id) as reports,
      (select coalesce(jsonb_agg(jsonb_build_object('action', l.action, 'note', l.details->>'note', 'date', l.created_at) order by l.id desc), '[]')
        from public.admin_audit_log l where l.target_id = r.id::text and l.action in ('hide_review','restore_review','keep_review')) as decisions
    from public.reviews r join public.bookings b on b.id = r.booking_id join public.jobs j on j.id = r.job_id
    join public.profiles a on a.id = r.reviewer_id join public.profiles o on o.id = r.reviewee_id
    where case p_view when 'reported' then exists (select 1 from public.review_reports t where t.review_id = r.id and t.status = 'open')
        when 'hidden' then r.status = 'hidden' else true end
      and concat_ws(' ', a.display_name, o.display_name, j.title, r.comment, r.booking_id) ilike s
    order by r.created_at desc limit 200) x);
end $$;

create function public.admin_moderate_review(p_review uuid, p_action text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare a uuid := private.require_admin(); r public.reviews; v_note text := btrim(coalesce(p_note, ''));
begin
  if char_length(v_note) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  if p_action is null or p_action not in ('hide','restore','keep') then raise exception 'Choose what to do.'; end if;
  select * into r from public.reviews where id = p_review for update;
  if not found then raise exception 'This review was not found.'; end if;
  if p_action = 'hide' then update public.reviews set status = 'hidden', hidden_at = now() where id = r.id;
  elsif p_action = 'restore' then update public.reviews set status = 'visible', hidden_at = null where id = r.id;
  end if;
  update public.review_reports set status = case when p_action = 'hide' then 'upheld' else 'dismissed' end, resolved_by = a, resolved_at = now()
    where review_id = r.id and status = 'open';
  perform private.log_admin(p_action || '_review', r.id::text, jsonb_build_object('note', v_note, 'booking', r.booking_id));
end $$;

-- ================================================================ worker experience and credentials
alter table public.profiles add column experience text check (char_length(experience) <= 2000);
grant update (experience) on public.profiles to authenticated;
create or replace trigger keep_private_details_out before insert or update of display_name, headline, bio, business_name, skills, service_areas, suburb, avatar_path, portfolio_paths, experience on public.profiles
  for each row execute function private.keep_private_details_out('id', 'headline', 'bio', 'business_name', 'skills', 'service_areas', 'suburb', 'experience');

create table public.worker_credentials (
  id uuid primary key default gen_random_uuid(),
  worker_id uuid not null references public.profiles(id),
  kind text not null check (kind in ('qualification','licence','certificate','insurance')),
  title text not null check (char_length(title) between 3 and 120),
  issuer text check (char_length(issuer) <= 120),
  -- Private: licence or policy number, and the document. Only the worker and administrators can see them.
  reference text check (char_length(reference) <= 60),
  document_path text unique,
  expires_on date,
  -- 'seen' means an administrator has looked at the document. It is not a check with whoever issued it.
  status text not null default 'added' check (status in ('added','seen','declined')),
  review_note text check (char_length(review_note) <= 500),
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (document_path like worker_id::text || '/%')
);
create index worker_credentials_worker_idx on public.worker_credentials (worker_id);
create trigger keep_private_details_out before insert or update of title, issuer on public.worker_credentials
  for each row execute function private.keep_private_details_out('worker_id', 'title', 'issuer');
alter table public.worker_credentials enable row level security;
revoke all on public.worker_credentials from anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('worker-documents', 'worker-documents', false, 5242880, array['image/jpeg','image/png','image/webp','application/pdf']);

create function private.document_in_use(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.worker_credentials where document_path = p_path)
$$;
create policy "Workers add their own documents" on storage.objects for insert to authenticated
  with check (bucket_id = 'worker-documents' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Only the worker and administrators open documents" on storage.objects for select to authenticated
  using (bucket_id = 'worker-documents' and ((storage.foldername(name))[1] = (select auth.uid())::text or (select private.is_admin())));
-- A document cannot be swapped for another one after an administrator has seen it.
create policy "Workers delete documents they no longer use" on storage.objects for delete to authenticated
  using (bucket_id = 'worker-documents' and (storage.foldername(name))[1] = (select auth.uid())::text and not private.document_in_use(name));

create function public.my_credentials() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'title', c.title, 'issuer', c.issuer, 'reference', c.reference,
      'document_path', c.document_path, 'expires_on', c.expires_on, 'expired', coalesce(c.expires_on < (now() at time zone 'Australia/Brisbane')::date, false),
      'status', c.status, 'review_note', c.review_note) order by c.kind, c.created_at), '[]')
    from public.worker_credentials c where c.worker_id = uid);
end $$;

-- Adds or changes one credential. Any change means the document has to be looked at again. Returns the document it replaced.
create function public.save_credential(p_id uuid, p_kind text, p_title text, p_issuer text, p_reference text, p_expires date, p_document text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); c public.worker_credentials; v_title text := btrim(coalesce(p_title, ''));
begin
  if not exists (select 1 from public.profiles where id = uid and role in ('worker','both')) then raise exception 'Only worker accounts can add these details.'; end if;
  if p_kind is null or p_kind not in ('qualification','licence','certificate','insurance') then raise exception 'Choose what kind of detail this is.'; end if;
  if char_length(v_title) not between 3 and 120 then raise exception 'Give it a name of 3 to 120 characters.'; end if;
  if char_length(btrim(p_issuer)) > 120 or char_length(btrim(p_reference)) > 60 then raise exception 'One of the details is too long.'; end if;
  if p_document is not null and (p_document !~ ('^' || uid || '/[0-9a-f-]{36}\.(jpg|pdf)$')
    or not exists (select 1 from storage.objects where bucket_id = 'worker-documents' and name = p_document)) then
    raise exception 'That document could not be added. Please upload it again.';
  end if;
  if p_id is null then
    -- Locks the profile so two requests at once cannot go past the limit.
    perform 1 from public.profiles where id = uid for update;
    if (select count(*) from public.worker_credentials where worker_id = uid) >= 20 then raise exception 'You can add up to 20 of these.'; end if;
    insert into public.worker_credentials (worker_id, kind, title, issuer, reference, expires_on, document_path)
      values (uid, p_kind, v_title, nullif(btrim(p_issuer), ''), nullif(btrim(p_reference), ''), p_expires, p_document);
    return null;
  end if;
  select * into c from public.worker_credentials where id = p_id and worker_id = uid for update;
  if not found then raise exception 'We could not find that detail on your profile.'; end if;
  update public.worker_credentials set kind = p_kind, title = v_title, issuer = nullif(btrim(p_issuer), ''), reference = nullif(btrim(p_reference), ''),
    expires_on = p_expires, document_path = coalesce(p_document, document_path), status = 'added', review_note = null, reviewed_by = null,
    reviewed_at = null, updated_at = now() where id = c.id;
  return case when p_document is not null then c.document_path end;
end $$;

create function public.remove_credential(p_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare uid uuid := private.require_user(); v_path text;
begin
  delete from public.worker_credentials where id = p_id and worker_id = uid returning document_path into v_path;
  if not found then raise exception 'We could not find that detail on your profile.'; end if;
  return v_path;
end $$;

create function public.admin_credentials(p_view text default 'waiting', p_search text default '') returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s text := '%' || coalesce(p_search, '') || '%';
begin
  perform private.require_admin();
  if p_view is null or p_view not in ('waiting','all') then raise exception 'Unknown list.'; end if;
  return (select coalesce(jsonb_agg(x order by x.updated_at desc), '[]') from (
    select c.id, p.display_name as worker, c.kind, c.title, c.issuer, c.reference, c.document_path, c.expires_on, c.status, c.review_note,
      c.reviewed_at, c.updated_at, r.display_name as reviewed_by
    from public.worker_credentials c join public.profiles p on p.id = c.worker_id left join public.profiles r on r.id = c.reviewed_by
    where (p_view = 'all' or (c.status = 'added' and c.document_path is not null)) and concat_ws(' ', p.display_name, c.title, c.issuer) ilike s
    order by c.updated_at desc limit 200) x);
end $$;

-- p_document is the file the administrator opened, so a newer one is never approved by mistake.
create function public.admin_check_credential(p_id uuid, p_seen boolean, p_document text, p_note text) returns void
language plpgsql security definer set search_path = '' as $$
declare a uuid := private.require_admin(); c public.worker_credentials; v_note text := btrim(coalesce(p_note, ''));
begin
  if p_seen is null then raise exception 'Choose what to do.'; end if;
  if char_length(v_note) not between 3 and 500 then raise exception 'Write a short note for the record.'; end if;
  select * into c from public.worker_credentials where id = p_id for update;
  if not found then raise exception 'This was not found. The worker may have removed it.'; end if;
  if c.document_path is null or c.document_path is distinct from p_document then raise exception 'The worker has changed this document. Please open it again.'; end if;
  update public.worker_credentials set status = case when p_seen then 'seen' else 'declined' end,
    review_note = case when p_seen then null else v_note end, reviewed_by = a, reviewed_at = now() where id = c.id;
  perform private.log_admin(case when p_seen then 'credential_document_seen' else 'credential_document_declined' end, c.id::text,
    jsonb_build_object('note', v_note, 'worker', c.worker_id));
end $$;

-- ================================================================ what profiles show
-- The average and number of visible reviews written about someone by the other side.
create function private.stars(p_user uuid, p_from text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('rating', round(avg(rating), 1), 'review_count', count(*))
  from public.reviews where reviewee_id = p_user and reviewer_role = p_from and status = 'visible'
$$;

-- Written reviews. The person who wrote one is never named.
create function private.review_list(p_user uuid, p_from text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'rating', r.rating, 'comment', r.comment, 'date', r.created_at, 'category', j.category,
      'mine', coalesce(r.reviewer_id = auth.uid(), false),
      'reported', exists (select 1 from public.review_reports t where t.review_id = r.id and t.reporter_id = auth.uid())) order by r.created_at desc), '[]')
  from (select * from public.reviews where reviewee_id = p_user and reviewer_role = p_from and status = 'visible' order by created_at desc limit 50) r
  join public.jobs j on j.id = r.job_id
$$;

create or replace function private.worker_card(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  -- Public details only: no full name, business name, website, phone, ABN, email, earnings, licence numbers or documents.
  select jsonb_build_object(
    'id', p.id, 'name', private.public_name(p.display_name), 'suburb', p.suburb, 'state', p.state, 'bio', p.bio,
    'skills', p.skills, 'service_areas', p.service_areas, 'headline', p.headline, 'avatar_path', p.avatar_path,
    'experience', p.experience,
    -- Expired and declined details are left out.
    'credentials', (select coalesce(jsonb_agg(jsonb_build_object('kind', c.kind, 'title', c.title, 'issuer', c.issuer, 'expires_on', c.expires_on,
        'seen', c.status = 'seen') order by array_position(array['licence','insurance','qualification','certificate'], c.kind), c.created_at), '[]')
      from public.worker_credentials c where c.worker_id = p.id and c.status <> 'declined'
        and (c.expires_on is null or c.expires_on >= (now() at time zone 'Australia/Brisbane')::date)),
    'professional', pro.v,
    'portfolio_paths', case when pro.v then p.portfolio_paths else p.portfolio_paths[1:4] end,
    'tier', t.name, 'tier_rank', t.rank,
    'completed_jobs', (select count(*) from public.bookings b where b.worker_id = p.id and b.outcome = 'completed'))
    || private.stars(p.id, 'customer')
  from public.profiles p
  cross join lateral (select private.is_professional(p.id) as v) pro
  left join public.worker_tiers wt on wt.worker_id = p.id
  join public.achievement_tiers t on t.rank = coalesce(wt.tier_rank, 1)
  where p.id = p_worker
$$;

create or replace function public.worker_profile(p_worker uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select private.worker_card(p.id) || jsonb_build_object('reviews', private.review_list(p.id, 'customer'),
    -- The kind of job, when and how it was rated. Never who it was for, where, or the price.
    'history', (select coalesce(jsonb_agg(jsonb_build_object('category', h.category, 'date', h.completed_at, 'rating', h.rating) order by h.completed_at desc), '[]')
      from (select j.category, b.completed_at, (select r.rating from public.reviews r where r.booking_id = b.id and r.reviewer_role = 'customer' and r.status = 'visible') as rating
        from public.bookings b join public.jobs j on j.id = b.job_id
        where b.worker_id = p.id and b.outcome = 'completed' order by b.completed_at desc limit 20) h))
  from public.profiles p where p.id = p_worker and p.role in ('worker','both') and p.suspended_at is null
    -- Listed in Find workers, or your own profile, or a worker who quoted on your job.
    and ((p.bio is not null and cardinality(p.skills) > 0)
      or p.id = auth.uid()
      or exists (select 1 from public.quotes q join public.jobs j on j.id = q.job_id
        where q.worker_id = p.id and j.customer_id = auth.uid()))
$$;

create function public.customer_profile(p_customer uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'name', private.public_name(p.display_name), 'member_since', p.created_at,
      'completed_jobs', (select count(*) from public.bookings b where b.customer_id = p.id and b.outcome = 'completed'),
      'reviews', private.review_list(p.id, 'worker')) || private.stars(p.id, 'worker')
  from public.profiles p where p.id = p_customer and p.suspended_at is null and private.can_see_customer(p.id)
$$;

create or replace function public.job_details(p_job uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := private.require_user();
begin
  return (select jsonb_build_object('id', j.id, 'title', j.title, 'description', j.description, 'category', j.category,
      'suburb', j.suburb, 'state', j.state, 'budget_cents', j.budget_cents, 'budget_flexible', j.budget_flexible,
      'preferred_date', j.preferred_date, 'status', j.status, 'created_at', j.created_at, 'mine', j.customer_id = uid,
      -- Stars only. Who posted the job stays private until a booking is made.
      'customer', private.stars(j.customer_id, 'worker'))
    from public.jobs j where j.id = p_job and private.can_see_job(j.id::text));
end $$;

create or replace function public.my_bookings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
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
end $$;

-- ================================================================ who can call what
revoke execute on function private.review_problem(uuid, uuid), private.check_review(), private.can_see_customer(uuid), private.stars(uuid, text),
  private.review_list(uuid, text), private.document_in_use(text) from public, anon, authenticated;
grant execute on function private.document_in_use(text) to authenticated;
revoke execute on function public.leave_review(uuid, integer, text), public.report_review(uuid, text, text), public.customer_profile(uuid),
  public.my_credentials(), public.save_credential(uuid, text, text, text, text, date, text), public.remove_credential(uuid),
  public.admin_reviews(text, text), public.admin_moderate_review(uuid, text, text), public.admin_credentials(text, text),
  public.admin_check_credential(uuid, boolean, text, text) from public, anon;
grant execute on function public.leave_review(uuid, integer, text), public.report_review(uuid, text, text), public.customer_profile(uuid),
  public.my_credentials(), public.save_credential(uuid, text, text, text, text, date, text), public.remove_credential(uuid),
  public.admin_reviews(text, text), public.admin_moderate_review(uuid, text, text), public.admin_credentials(text, text),
  public.admin_check_credential(uuid, boolean, text, text) to authenticated;
