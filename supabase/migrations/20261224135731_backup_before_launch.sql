create schema if not exists backup_20261224;
revoke all on schema backup_20261224 from public, anon, authenticated;

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('create table if not exists backup_20261224.%I as table public.%I', t, t);
    execute format('alter table backup_20261224.%I enable row level security', t);
  end loop;
end $$;
