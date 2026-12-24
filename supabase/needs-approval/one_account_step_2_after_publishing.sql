-- STEP 2 OF 2. FOR APPROVAL. This file has NOT been run, and nothing runs it automatically.
--
-- Run this AFTER the one-account website is published and working. If it is run earlier, workers on the
--   current website cannot open other people's jobs.
-- What it does: stops members reading other people's rows in the jobs table, which hold the customer's account number.
--   The new website uses job_details instead, which leaves that number out.
-- What it does not do: it changes no records and removes no existing permission or access rule.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
-- How to undo it: drop policy "Direct job reads are own jobs only" on public.jobs;

begin;
set local lock_timeout = '5s';

do $check$
begin
  if to_regprocedure('public.job_details(uuid)') is null
    or (select count(*) from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname in
      ('Job photos are visible to people who can open the job', 'Job photos never go beyond people who can open the job')) <> 2 then
    raise exception 'Stopped. Nothing was changed. Run step 1 first.';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'jobs' and policyname = 'Direct job reads are own jobs only') then
    raise exception 'Stopped. Nothing was changed. Step 2 has already been run.';
  end if;
end $check$;

-- Restrictive: it applies on top of every existing rule, including the two that let members read open and quoted jobs.
create policy "Direct job reads are own jobs only" on public.jobs as restrictive for select to authenticated
  using (customer_id = (select auth.uid()));

commit;
