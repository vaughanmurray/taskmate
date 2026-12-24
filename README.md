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
`supabase/needs-approval/` holds changes that have not been run.
`supabase/retired/` holds a copy of the old $79 checkout, which is switched off.

When the terms change, update the date at the top of `terms.html` and `TERMS_VERSION` in `app.js`.
When the TaskMate business name is registered, remove the "pending" wording from the four pages and the footer in `index.html`.

## Rules

- **Tiers:** Bronze 18%, Silver 16%, Gold 14%, Platinum 11.9%. Workers need both the 30-day earnings and the completion rate.
- **Earnings that count:** completed jobs paid through TaskMate, minus refunds. Disputed and fraudulent payments do not count.
- **Completion rate:** finished jobs against finished jobs plus jobs the worker cancelled or left overdue. Customer cancellations do not count against the worker.
- **Dropping a tier:** a worker who falls below their tier has 30 days to recover.
- **TaskMate Professional – Gold:** $179 a month or $1,790 a year. The lowest rate that applies is used. Rates are never added.
- **GST:** off by default. Turn it on in Admin > Settings once registered. It is recorded separately from commission.

## Settings

Set in Netlify, never in code: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.

## Test and live payments

Live Stripe keys are refused unless `STRIPE_LIVE_APPROVED` is `true`. After switching keys, an administrator must also change the payment mode in Admin > Settings. Test and live records are kept apart.
