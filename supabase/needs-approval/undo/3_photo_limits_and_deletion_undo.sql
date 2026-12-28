-- Undoes 3_photo_limits_and_deletion.sql. No photos, documents or records are changed.
begin;
drop policy "Members delete their own media" on storage.objects;
drop policy "File limits" on storage.objects;
drop function private.file_count(text, text);
commit;
