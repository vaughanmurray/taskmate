# TaskMate

An Australian local job marketplace. Customers post jobs, workers quote, and the customer pays online once the work is confirmed.

## How it is built

| Part | Where |
|---|---|
| Website | `public/` (plain HTML, CSS and JavaScript, no build step) |
| Terms, privacy, refunds, contact | `public/terms.html`, `privacy.html`, `refunds.html`, `contact.html` |
| Admin dashboard | `public/admin.html` (only accounts listed in `admin_users` can use it) |
| Payments and memberships | `netlify/functions/` and `netlify/lib/` |
| Accounts, data and photos | Supabase. Changes are in `supabase/migrations/` |

`schema.sql` is the first draft of the database and is out of date. Use `supabase/migrations/`.
`supabase/needs-approval/` holds changes that have not been run. Each file says what it does and how to undo it.
`supabase/applied/` holds the two privacy changes that were run by hand on 24 December 2026, and how to undo them.
`supabase/retired/` holds a copy of the old $79 checkout, which is switched off.

When the terms change, update the date at the top of `terms.html` and `TERMS_VERSION` in `app.js`.
When the TaskMate business name is registered, remove the "pending" wording from the four pages and the footer in `index.html`.

## Accounts

One email address and password covers hiring and working. The switch at the top moves between the Customer Dashboard and the Worker Dashboard.

- `profiles.role` holds the access: `customer`, `worker` or `both`. New accounts get `both`.
- Older accounts with one kind of access turn on the other from its dashboard. This changes `role` to `both` on the same profile.
- The dashboard someone is viewing is remembered in their browser. It is not a permission.
- Other people see a first name and surname initial (`private.public_name`). `profiles.display_name` holds the full name, which only its owner, administrators and the payment functions read.
- Workers read jobs through `job_details`, which leaves out who posted them.
- Job posts, profiles, quotes and reviews are refused if they contain the writer's full name. Job posts and reviews are also refused if they contain a phone number or email address.
- Administrators are listed in `admin_users`. `role` never gives administrator access.
- The two scripts in `supabase/applied/` must be on any new copy of the database before the website is used with it. Without them, full names are shown.

## Rules

- **Tiers:** Bronze 18%, Silver 16%, Gold 14%, Platinum 11.9%. Workers need both the 30-day earnings and the completion rate.
- **Earnings that count:** completed jobs paid through TaskMate, minus refunds. Disputed and fraudulent payments do not count.
- **Completion rate:** finished jobs against finished jobs plus jobs the worker cancelled or left overdue. Customer cancellations do not count against the worker.
- **Dropping a tier:** a worker who falls below their tier has 30 days to recover.
- **TaskMate Professional – Gold:** $179 a month or $1,790 a year. The lowest rate that applies is used. Rates are never added.
- **GST:** off by default. Turn it on in Admin > Settings once registered. It is recorded separately from commission.

## Settings

Set in Netlify, never in code: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.

## Email

Confirmation and password emails are sent by Supabase, not by this website, so Netlify needs no email settings. Supabase's built-in sender only delivers to people on the Supabase team. Customers get emails only after an SMTP server is added in Supabase > Authentication > Emails > SMTP Settings. Keep the SMTP password there and never in this repository, which is public.

## Daily tier review

`review-tiers` runs at 2:00 am Brisbane time. Two Netlify projects build this repository, so it only runs on the project whose ID is in `MAIN_PROJECT` in `netlify/functions/review-tiers.mts`. Change that ID if TaskMate moves to another Netlify project. Running the review twice does no harm.

## Test and live payments

Live Stripe keys are refused unless `STRIPE_LIVE_APPROVED` is `true`. After switching keys, an administrator must also change the payment mode in Admin > Settings. Test and live records are kept apart.
