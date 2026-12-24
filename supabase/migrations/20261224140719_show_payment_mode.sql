-- Lets the website say clearly when payments are in test mode. It reveals nothing else.
create function public.payments_are_live() returns boolean
language sql stable security definer set search_path = '' as $$
  select stripe_livemode from public.platform_settings
$$;
