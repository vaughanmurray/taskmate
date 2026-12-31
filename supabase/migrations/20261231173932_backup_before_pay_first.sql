-- A copy of every table, taken just before pay_first. Nobody can reach it from the website.
create schema if not exists backup_20261231;
revoke all on schema backup_20261231 from public, anon, authenticated;

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('create table if not exists backup_20261231.%I as table public.%I', t, t);
    execute format('alter table backup_20261231.%I enable row level security', t);
    execute format('revoke all on backup_20261231.%I from public, anon, authenticated', t);
  end loop;
end $$;
