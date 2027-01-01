-- Undoes 7_job_posting_limit.sql. No record is changed.
begin;
set local lock_timeout = '5s';
drop trigger limit_new_jobs on public.jobs;
drop function private.limit_new_jobs();
commit;
