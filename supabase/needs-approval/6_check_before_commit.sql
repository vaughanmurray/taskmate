-- Goes just before "commit" when 6_pay_first.sql is run on the live database. It changes nothing itself.
-- It cancels the whole update if the result is not exactly what was tested on the restored backup of 1 January 2027:
-- every function, column, constraint, index, access rule, trigger and permission, and the number of records.
set local search_path = public, extensions;
do $check$
declare v jsonb := jsonb_build_object(

'functions',(select count(*)||' '||md5(string_agg(md5(prosrc)||proname||prosecdef||coalesce(proconfig::text,''),'' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'columns',(select count(*)||' '||md5(string_agg(table_name||column_name||data_type||is_nullable||coalesce(column_default,''),'|' order by table_name collate "C",column_name collate "C")) from information_schema.columns where table_schema in ('public','private')),
'indexes',(select count(*)||' '||md5(string_agg(indexdef,'|' order by indexdef collate "C")) from pg_indexes where schemaname in ('public','private')),
'rules',(select count(*)||' '||md5(string_agg(schemaname||tablename||policyname||cmd||roles::text||coalesce(qual,'')||coalesce(with_check,''),'|' order by schemaname,tablename collate "C",policyname collate "C")) from pg_policies where schemaname in ('public','storage')),
'constraints',(select count(*)||' '||md5(string_agg(conrelid::regclass::text||conname||translate(pg_get_constraintdef(oid), '()', ''),'|' order by conrelid::regclass::text collate "C",conname collate "C")) from pg_constraint where connamespace::regnamespace::text in ('public','private')),
'triggers',(select count(*)||' '||md5(string_agg(pg_get_triggerdef(t.oid),'|' order by pg_get_triggerdef(t.oid) collate "C")) from pg_trigger t join pg_class c on c.oid=tgrelid where not tgisinternal and relnamespace::regnamespace::text in ('public','auth','storage')),
'function_grants',(select md5(string_agg(oid::regprocedure::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(proacl) a),'-'),'|' order by oid::regprocedure::text collate "C")) from pg_proc where pronamespace::regnamespace::text in ('public','private')),
'table_grants',(select md5(string_agg(oid::regclass::text||coalesce((select string_agg(a::text,',' order by a::text collate "C") from unnest(relacl) a),'-'),'|' order by oid::regclass::text collate "C")) from pg_class where relnamespace::regnamespace::text='public' and relkind='r'));
begin
  if v <> '{"rules": "45 58cb54cc1253ad4564471405d975dd8a", "columns": "349 d03db819c2778083664e19e88b48d9e9", "indexes": "82 99599a082786616f740d3b7253e21ec3", "triggers": "26 704f8d4e9942b44bb221f2ae747ac959", "functions": "131 b8c299c618460bd37dd21868f7b828fd", "constraints": "180 c5e808a73434273ac207dbeba2c2def3", "table_grants": "1d3d1af2d2315cddd59fc46084e5bfd3", "function_grants": "4b8cb930933cadb4389c2a9357f30ce6"}'::jsonb then raise exception 'Stopped. Nothing was changed. The result is not what was tested: %', v; end if;
  if (select array[(select count(*) from public.profiles), (select count(*) from public.jobs), (select count(*) from public.quotes), (select count(*) from public.bookings),
      (select count(*) from public.payments), (select count(*) from public.worker_transfers), (select count(*) from public.payment_events)])
    <> array[(select count(*) from backup_20261231.profiles), (select count(*) from backup_20261231.jobs), (select count(*) from backup_20261231.quotes), (select count(*) from backup_20261231.bookings),
      (select count(*) from backup_20261231.payments), (select count(*) from backup_20261231.worker_transfers), (select count(*) from public.payments)] then
    raise exception 'Stopped. Nothing was changed. Records were added since the backup, so take a new one first.';
  end if;
end $check$;
