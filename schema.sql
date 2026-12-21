-- TaskMate initial Supabase schema draft.
-- Review and test in a non-production Supabase project before use.
create extension if not exists pgcrypto;
create type public.account_role as enum ('customer','worker','both');
create type public.job_status as enum ('open','assigned','in_progress','completed','cancelled','disputed');
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  phone text,
  suburb text,
  state text default 'QLD',
  role public.account_role not null default 'both',
  bio text,
  skills text[] not null default '{}',
  created_at timestamptz not null default now()
);
create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.profiles(id),
  title text not null check (char_length(title) between 5 and 120),
  description text not null check (char_length(description) between 10 and 3000),
  category text not null,
  suburb text not null,
  state text not null default 'QLD',
  budget_cents integer not null check (budget_cents > 0),
  preferred_date date,
  status public.job_status not null default 'open',
  created_at timestamptz not null default now()
);
create table public.quotes (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs(id) on delete cascade,
  worker_id uuid not null references public.profiles(id),
  amount_cents integer not null check (amount_cents > 0),
  message text not null check (char_length(message) between 5 and 1500),
  status text not null default 'pending' check (status in ('pending','accepted','declined','withdrawn')),
  created_at timestamptz not null default now(),
  unique(job_id, worker_id)
);
create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null unique references public.jobs(id),
  reviewer_id uuid not null references public.profiles(id),
  reviewee_id uuid not null references public.profiles(id),
  rating integer not null check (rating between 1 and 5),
  comment text check (char_length(comment) <= 1000),
  created_at timestamptz not null default now()
);
-- Enable RLS before exposing tables through the Supabase API.
alter table public.profiles enable row level security;
alter table public.jobs enable row level security;
alter table public.quotes enable row level security;
alter table public.reviews enable row level security;
-- Basic profile policies. Add carefully reviewed job/quote/review policies
-- before deploying a public client. Never expose the service-role key.
create policy "Profiles are readable by authenticated users" on public.profiles
  for select to authenticated using (true);
create policy "Users create own profile" on public.profiles
  for insert to authenticated with check (auth.uid() = id);
create policy "Users update own profile" on public.profiles
  for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);
