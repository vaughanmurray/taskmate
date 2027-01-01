-- FOR APPROVAL. Optional, and separate from update 6. It can be run before or after it.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
--
-- UPDATE 7: one account can post up to 10 jobs in 24 hours. Without this there is no limit, so one account could fill the public page.
-- It adds one function and one trigger. It does not change, move or delete any record.
-- How to undo it: run undo/7_job_posting_limit_undo.sql.

begin;
set local lock_timeout = '5s';

do $$ begin
  if to_regprocedure('private.require_user()') is null then
    raise exception 'WRONG PROJECT. Open project ytlycbkgzlckbsxqkkus. Nothing was changed.';
  end if;
  if to_regprocedure('private.limit_new_jobs()') is not null then
    raise exception 'ALREADY DONE. This update is live, so there is nothing left to run. Nothing was changed.';
  end if;
end $$;

create function private.limit_new_jobs() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- One at a time for each person, so sending many at once cannot get around the limit.
  perform pg_advisory_xact_lock(hashtextextended('new_job:' || new.customer_id, 0));
  if (select count(*) from public.jobs where customer_id = new.customer_id and created_at > now() - interval '24 hours') >= 10 then
    raise exception 'You can post up to 10 jobs a day. Please try again tomorrow, or contact TaskMate if you need more.';
  end if;
  return new;
end $$;
revoke execute on function private.limit_new_jobs() from public, anon, authenticated;
create trigger limit_new_jobs before insert on public.jobs for each row execute function private.limit_new_jobs();

commit;

select 'DONE. Each account can now post up to 10 jobs a day.' as result;
