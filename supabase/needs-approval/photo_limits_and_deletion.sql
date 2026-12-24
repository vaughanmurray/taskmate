-- FOR APPROVAL. This file has NOT been run. It sits outside supabase/migrations so nothing runs it automatically.
--
-- What it does:
--   1. Lets members delete their own profile and portfolio photos. Until this is run, a photo removed from a profile
--      no longer shows, but its file stays in storage and still opens for anyone who kept its exact address.
--   2. Limits how many photos one account can store: 6 per job and 30 per worker. The website already stops at 6 and 12,
--      but only in the browser, so someone could get around it and fill the storage.
-- What it does not do: it deletes no photos, changes no records and removes no existing rule.
-- If you do not run it: the website still works.
-- How to run it: Supabase > SQL Editor > paste everything > Run. If any line fails, nothing is changed.
-- How to undo it:
--   drop policy "Members delete their own media" on storage.objects;
--   drop policy "Photo limits" on storage.objects;
--   drop function private.photo_count(text, text);

begin;

create policy "Members delete their own media" on storage.objects for delete to authenticated
  using (bucket_id = 'worker-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

create function private.photo_count(p_bucket text, p_folder text) returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from storage.objects where bucket_id = p_bucket and name like p_folder || '/%'
$$;
revoke execute on function private.photo_count(text, text) from public, anon;
grant execute on function private.photo_count(text, text) to authenticated;

-- Restrictive: it applies on top of the existing upload rules, which still decide whose folder is whose.
create policy "Photo limits" on storage.objects as restrictive for insert to authenticated
  with check (case bucket_id
    when 'job-photos' then private.photo_count(bucket_id, (storage.foldername(name))[1]) < 6
    when 'worker-media' then private.photo_count(bucket_id, (storage.foldername(name))[1]) < 30
    else true end);

commit;
