-- The parts of Supabase that TaskMate's SQL relies on, so the database can be built on a plain local Postgres.
-- For tests only. A real Supabase project already has all of this, so never run it there.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon; create role authenticated; create role service_role bypassrls;
    create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
  end if;
end $$;
-- Supabase refuses any UPDATE or DELETE without a WHERE that comes from the website, also inside a function. So the tests must too.
alter role authenticator set session_preload_libraries = 'safeupdate';
create schema auth; create schema storage; create schema extensions;
create extension pgcrypto schema extensions;
grant usage on schema public, auth, storage, extensions to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant usage, select on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique, email_confirmed_at timestamptz default now(),
  raw_user_meta_data jsonb default '{}', created_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claims', true)::jsonb->>'sub', '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claims', true)::jsonb->>'role' $$;
create table storage.buckets (id text primary key, name text, public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, metadata jsonb, created_at timestamptz default now());
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
alter table storage.objects enable row level security;
grant all on storage.objects to anon, authenticated, service_role; grant select on storage.buckets to anon, authenticated, service_role;
