-- The tables TaskMate started with. They were made by hand in the Supabase dashboard before any migration existed, so
-- no migration creates them and the database could not be rebuilt from this repository without this file.
-- Reconstructed on 28 December 2026 from the live database and its 24 December backup. It holds no records.
-- The live database ALREADY HAS all of this. Only run it on a new, empty Supabase project. See docs/database.md.
-- It is outside supabase/migrations on purpose, so nothing can run it on the live database automatically.

create type public.account_role as enum ('customer','worker','both');
create type public.job_status as enum ('open','assigned','in_progress','completed','cancelled','disputed');

create table public.profiles (
  id uuid not null,
  display_name text not null,
  phone text,
  suburb text,
  state text default 'QLD'::text,
  role account_role default 'both'::account_role not null,
  bio text,
  skills text[] default '{}'::text[] not null,
  created_at timestamp with time zone default now() not null
);
create table public.jobs (
  id uuid default gen_random_uuid() not null,
  customer_id uuid default auth.uid() not null,
  title text not null,
  description text not null,
  category text not null,
  suburb text not null,
  state text default 'QLD'::text not null,
  budget_cents integer not null,
  preferred_date date,
  status job_status default 'open'::job_status not null,
  created_at timestamp with time zone default now() not null
);
create table public.quotes (
  id uuid default gen_random_uuid() not null,
  job_id uuid not null,
  worker_id uuid not null,
  amount_cents integer not null,
  message text not null,
  status text default 'pending'::text not null,
  created_at timestamp with time zone default now() not null
);
create table public.bookings (
  id uuid default gen_random_uuid() not null,
  job_id uuid not null,
  customer_id uuid not null,
  worker_id uuid not null,
  booking_date date not null,
  start_time time without time zone,
  end_time time without time zone,
  agreed_amount_cents integer not null,
  status text default 'pending'::text not null,
  created_at timestamp with time zone default now() not null
);
create table public.reviews (
  id uuid default gen_random_uuid() not null,
  job_id uuid not null,
  reviewer_id uuid not null,
  reviewee_id uuid not null,
  rating integer not null,
  comment text,
  created_at timestamp with time zone default now() not null
);
create table public.messages (
  id uuid default gen_random_uuid() not null,
  job_id uuid,
  booking_id uuid,
  sender_id uuid not null,
  receiver_id uuid not null,
  message_text text not null,
  is_read boolean default false not null,
  created_at timestamp with time zone default now() not null
);
create table public.payments (
  id uuid default gen_random_uuid() not null,
  booking_id uuid not null,
  customer_id uuid not null,
  worker_id uuid not null,
  amount_cents integer not null,
  commission_rate_bps integer not null,
  commission_cents integer not null,
  worker_payout_cents integer not null,
  stripe_fee_cents integer default 0,
  platform_net_cents integer,
  currency text default 'aud'::text not null,
  status text default 'pending'::text not null,
  stripe_checkout_session_id text,
  stripe_payment_intent_id text,
  created_at timestamp with time zone default now(),
  updated_at timestamp with time zone default now()
);
create table public."Memberships" (
  iuser_idd uuid default gen_random_uuid() not null,
  cmembership_typereated_at text not null,
  status text,
  price_cents numeric,
  commission_rate bigint,
  free_earnings_limit_cents bigint,
  earnings_used_cents text,
  stripe_customer_id text,
  current_period_startstripe_subscription_id timestamp with time zone,
  current_period_end timestamp with time zone,
  created_at timestamp with time zone
);
create table public.memberships (
  id uuid,
  membership_type text,
  user_id uuid,
  membership_name text,
  status text default 'inactive'::text,
  start_date timestamp with time zone,
  end_date timestamp with time zone,
  stripe_customer_id text,
  stripe_subscription_id text
);
create table public.stripe_events (
  id text not null,
  event_type text not null,
  processed boolean default false,
  created_at timestamp with time zone default now()
);
create table public.stripe_accounts (
  worker_id uuid not null,
  stripe_account_id text not null,
  charges_enabled boolean default false,
  payouts_enabled boolean default false,
  details_submitted boolean default false,
  created_at timestamp with time zone default now(),
  updated_at timestamp with time zone default now()
);
create table public.membership_plans (
  id bigint,
  name text,
  price_cents integer,
  billing_period text,
  commission_rate numeric,
  active boolean
);
create table public.membership_payments (
  id uuid default gen_random_uuid() not null,
  user_id uuid not null,
  amount_cents integer not null,
  currency text default 'aud'::text,
  status text default 'pending'::text,
  stripe_invoice_id text,
  stripe_subscription_id text,
  stripe_fee_cents integer default 0,
  created_at timestamp with time zone default now()
);
create table public.worker_availability (
  id uuid default gen_random_uuid() not null,
  worker_id uuid not null,
  available_date date not null,
  start_time time without time zone not null,
  end_time time without time zone not null,
  is_available boolean default true not null,
  created_at timestamp with time zone default now() not null
);

alter table public."Memberships" add constraint "Memberships_pkey" PRIMARY KEY (iuser_idd);
alter table public.bookings add constraint bookings_pkey PRIMARY KEY (id);
alter table public.jobs add constraint jobs_pkey PRIMARY KEY (id);
alter table public.membership_payments add constraint membership_payments_pkey PRIMARY KEY (id);
alter table public.messages add constraint messages_pkey PRIMARY KEY (id);
alter table public.payments add constraint payments_pkey PRIMARY KEY (id);
alter table public.profiles add constraint profiles_pkey PRIMARY KEY (id);
alter table public.quotes add constraint quotes_pkey PRIMARY KEY (id);
alter table public.reviews add constraint reviews_pkey PRIMARY KEY (id);
alter table public.stripe_accounts add constraint stripe_accounts_pkey PRIMARY KEY (worker_id);
alter table public.stripe_events add constraint stripe_events_pkey PRIMARY KEY (id);
alter table public.worker_availability add constraint worker_availability_pkey PRIMARY KEY (id);
alter table public.membership_payments add constraint membership_payments_stripe_invoice_id_key UNIQUE (stripe_invoice_id);
alter table public.payments add constraint payments_stripe_checkout_session_id_key UNIQUE (stripe_checkout_session_id);
alter table public.payments add constraint payments_stripe_payment_intent_id_key UNIQUE (stripe_payment_intent_id);
alter table public.quotes add constraint quotes_job_id_worker_id_key UNIQUE (job_id, worker_id);
alter table public.reviews add constraint reviews_job_id_key UNIQUE (job_id);
alter table public.stripe_accounts add constraint stripe_accounts_stripe_account_id_key UNIQUE (stripe_account_id);
alter table public.worker_availability add constraint worker_availability_worker_id_available_date_start_time_end_key UNIQUE (worker_id, available_date, start_time, end_time);
alter table public.bookings add constraint bookings_agreed_amount_cents_check CHECK ((agreed_amount_cents > 0));
alter table public.bookings add constraint bookings_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'completed'::text, 'cancelled'::text])));
alter table public.jobs add constraint jobs_budget_cents_check CHECK ((budget_cents > 0));
alter table public.jobs add constraint jobs_description_check CHECK (((char_length(description) >= 10) AND (char_length(description) <= 3000)));
alter table public.jobs add constraint jobs_title_check CHECK (((char_length(title) >= 5) AND (char_length(title) <= 120)));
alter table public.messages add constraint messages_different_users CHECK ((sender_id <> receiver_id));
alter table public.messages add constraint messages_nonempty CHECK (((char_length(message_text) >= 1) AND (char_length(message_text) <= 5000)));
alter table public.quotes add constraint quotes_amount_cents_check CHECK ((amount_cents > 0));
alter table public.quotes add constraint quotes_message_check CHECK (((char_length(message) >= 5) AND (char_length(message) <= 1500)));
alter table public.quotes add constraint quotes_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'declined'::text, 'withdrawn'::text])));
alter table public.reviews add constraint reviews_comment_check CHECK ((char_length(comment) <= 1000));
alter table public.reviews add constraint reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5)));
alter table public.worker_availability add constraint worker_availability_check CHECK ((end_time > start_time));
alter table public.bookings add constraint bookings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES profiles(id);
alter table public.bookings add constraint bookings_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);
alter table public.bookings add constraint bookings_worker_id_fkey FOREIGN KEY (worker_id) REFERENCES profiles(id);
alter table public.jobs add constraint jobs_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES profiles(id);
alter table public.membership_payments add constraint membership_payments_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);
alter table public.memberships add constraint memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);
alter table public.messages add constraint messages_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE;
alter table public.messages add constraint messages_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE;
alter table public.messages add constraint messages_receiver_id_fkey FOREIGN KEY (receiver_id) REFERENCES profiles(id);
alter table public.messages add constraint messages_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES profiles(id);
alter table public.payments add constraint payments_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES bookings(id);
alter table public.profiles add constraint profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
alter table public.quotes add constraint quotes_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE;
alter table public.quotes add constraint quotes_worker_id_fkey FOREIGN KEY (worker_id) REFERENCES profiles(id);
alter table public.reviews add constraint reviews_job_id_fkey FOREIGN KEY (job_id) REFERENCES jobs(id);
alter table public.reviews add constraint reviews_reviewee_id_fkey FOREIGN KEY (reviewee_id) REFERENCES profiles(id);
alter table public.reviews add constraint reviews_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES profiles(id);
alter table public.stripe_accounts add constraint stripe_accounts_worker_id_fkey FOREIGN KEY (worker_id) REFERENCES auth.users(id);
alter table public.worker_availability add constraint worker_availability_worker_id_fkey FOREIGN KEY (worker_id) REFERENCES profiles(id) ON DELETE CASCADE;

CREATE INDEX idx_membership_payments_user ON public.membership_payments USING btree (user_id);
CREATE INDEX idx_payments_booking ON public.payments USING btree (booking_id);
CREATE INDEX idx_payments_customer ON public.payments USING btree (customer_id);
CREATE INDEX idx_payments_worker ON public.payments USING btree (worker_id);

alter table public.profiles enable row level security;
alter table public.jobs enable row level security;
alter table public.quotes enable row level security;
alter table public.bookings enable row level security;
alter table public.reviews enable row level security;
alter table public.messages enable row level security;
alter table public.payments enable row level security;
alter table public."Memberships" enable row level security;
alter table public.memberships enable row level security;
alter table public.stripe_events enable row level security;
alter table public.stripe_accounts enable row level security;
alter table public.membership_plans enable row level security;
alter table public.membership_payments enable row level security;
alter table public.worker_availability enable row level security;

create policy "Booking parties can view bookings" on public.bookings for SELECT to authenticated using (((auth.uid() = customer_id) OR (auth.uid() = worker_id))) ;
create policy "Customers can request bookings" on public.bookings for INSERT to authenticated  with check (((auth.uid() = customer_id) AND (customer_id <> worker_id) AND (EXISTS ( SELECT 1 FROM jobs WHERE ((jobs.id = bookings.job_id) AND (jobs.customer_id = auth.uid()))))));
create policy "Authenticated users can view open jobs" on public.jobs for SELECT to authenticated using (((status = 'open'::job_status) OR (customer_id = auth.uid()))) ;
create policy "Customers can create their own jobs" on public.jobs for INSERT to authenticated  with check ((customer_id = auth.uid()));
create policy "Customers can update their own jobs" on public.jobs for UPDATE to authenticated using ((customer_id = auth.uid())) with check ((customer_id = auth.uid()));
create policy "Members can view own membership payments" on public.membership_payments for SELECT to authenticated using ((( SELECT auth.uid() AS uid) = user_id)) ;
create policy "Enable users to view their own data only" on public.memberships for SELECT to authenticated using ((( SELECT auth.uid() AS uid) = user_id)) ;
create policy "Participants can read their messages" on public.messages for SELECT to authenticated using (((sender_id = auth.uid()) OR (receiver_id = auth.uid()))) ;
create policy "Users can send messages" on public.messages for INSERT to authenticated  with check (((sender_id = auth.uid()) AND (sender_id <> receiver_id) AND ((EXISTS ( SELECT 1 FROM jobs WHERE ((jobs.id = messages.job_id) AND (jobs.customer_id = auth.uid())))) OR (EXISTS ( SELECT 1 FROM bookings WHERE ((bookings.id = messages.booking_id) AND ((bookings.customer_id = auth.uid()) OR (bookings.worker_id = auth.uid()))))))));
create policy "TaskMate payment owners can view payments" on public.payments for SELECT to authenticated using (((( SELECT auth.uid() AS uid) = customer_id) OR (( SELECT auth.uid() AS uid) = worker_id))) ;
create policy "Profiles are readable by authenticated users" on public.profiles for SELECT to authenticated using (true) ;
create policy "Users can create own profile" on public.profiles for INSERT to authenticated  with check ((auth.uid() = id));
create policy "Users can update own profile" on public.profiles for UPDATE to authenticated using ((auth.uid() = id)) with check ((auth.uid() = id));
create policy "Users can view own profile" on public.profiles for SELECT to authenticated using ((auth.uid() = id)) ;
create policy "Users create own profile" on public.profiles for INSERT to authenticated  with check ((auth.uid() = id));
create policy "Users update own profile" on public.profiles for UPDATE to authenticated using ((auth.uid() = id)) with check ((auth.uid() = id));
create policy "Customers and workers can view relevant quotes" on public.quotes for SELECT to authenticated using (((worker_id = auth.uid()) OR (EXISTS ( SELECT 1 FROM jobs WHERE ((jobs.id = quotes.job_id) AND (jobs.customer_id = auth.uid())))))) ;
create policy "Workers can submit their own quotes" on public.quotes for INSERT to authenticated  with check ((worker_id = auth.uid()));
create policy "Customers can review completed jobs" on public.reviews for INSERT to authenticated  with check (((reviewer_id = auth.uid()) AND (reviewer_id <> reviewee_id) AND (EXISTS ( SELECT 1 FROM jobs WHERE ((jobs.id = reviews.job_id) AND (jobs.customer_id = auth.uid()) AND (jobs.status = 'completed'::job_status)))) AND (EXISTS ( SELECT 1 FROM quotes WHERE ((quotes.job_id = reviews.job_id) AND (quotes.worker_id = reviews.reviewee_id) AND (quotes.status = 'accepted'::text))))));
create policy "Users can view reviews involving them" on public.reviews for SELECT to authenticated using ((reviewer_id = auth.uid()) or (reviewee_id = auth.uid())) ;
create policy "Workers can view own Stripe account" on public.stripe_accounts for SELECT to authenticated using ((( SELECT auth.uid() AS uid) = worker_id)) ;
create policy "Anyone authenticated can view availability" on public.worker_availability for SELECT to authenticated using (true) ;
create policy "Workers manage their own availability" on public.worker_availability for INSERT to authenticated  with check ((auth.uid() = worker_id));
create policy "Workers update their own availability" on public.worker_availability for UPDATE to authenticated using ((auth.uid() = worker_id)) with check ((auth.uid() = worker_id));

-- Default permissions that were taken away by hand.
revoke delete on public.messages, public.bookings, public.jobs, public.quotes, public.worker_availability, public.reviews, public.profiles from service_role;
revoke insert, select, update on public.bookings, public.jobs, public.quotes, public.worker_availability, public.reviews, public.profiles from anon;
revoke insert, update on public.bookings, public.jobs, public.quotes, public.reviews, public.profiles from authenticated;
revoke insert, select, update on public.worker_availability from authenticated;
