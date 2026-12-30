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

The whole database can be rebuilt from this repository. `docs/database.md` explains that, backups, rollback and the tests.

`schema.sql` is the first draft of the database and is out of date. Use `supabase/baseline/` and `supabase/migrations/`.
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

## Worker profiles and reviews

- TaskMate does not ask for, show or promote workers' own businesses or websites. The old `business_name` and `website` columns are kept but the website does not use them.
- Customers see services, experience, qualifications, licences, certificates, insurance, job history and reviews on a worker's profile, and a summary on each quote before they accept it.
- Qualifications, licences and insurance are in `worker_credentials`. Numbers and documents are private to the worker and administrators. Documents are in the private `worker-documents` bucket. Expired and declined entries are not shown.
- "Document seen by TaskMate" means an administrator looked at the document in Admin > Worker documents. It is not a check with whoever issued it.
- The customer and the worker can each review a booking once, after it is completed and paid for through TaskMate. `private.check_review` enforces this on every new review. A review cannot be edited or moved to another booking.
- Anyone can read reviews of workers. Reviews of customers can be read by that customer and by workers they have booked. Other workers see only the customer's star rating on a job.
- Members report reviews. Administrators hide, restore or keep them in Admin > Reviews. Hiding never deletes, and every decision is in the activity log.

## Rules

- **Tiers:** Bronze 18%, Silver 16%, Gold 14%, Platinum 11.9%. Workers need both the 30-day earnings and the completion rate.
- **Earnings that count:** completed jobs paid through TaskMate, minus refunds. Disputed and fraudulent payments do not count.
- **Completion rate:** finished jobs against finished jobs plus jobs the worker cancelled or left overdue. Customer cancellations do not count against the worker.
- **Dropping a tier:** a worker who falls below their tier has a 30-day grace period. When it ends they move to the tier their results match, unless they have recovered.
- **TaskMate Professional – Gold:** $179 a month or $1,790 a year. The lowest rate that applies is used. Rates are never added.
- **Gold protection:** a paid member can earn Platinum (11.9%). If they lose it, they pay 14%, never 18%, while the membership is paid. `worker_tiers.tier_rank` always holds the free tier, so nothing is left over when a membership ends.
- **Booking fee:** customers pay the job price plus a fixed fee: $7.96 under $50, $11.96 from $50, $15.96 from $100, $23.96 from $150, $31.96 from $200, $39.96 from $250 and $47.96 from $300. It is a fee for using TaskMate, never a card surcharge, so it must not depend on how someone pays. It is fixed on each booking when the quote is accepted.
- **Switching the fixed fees:** `platform_settings.fixed_booking_fees` is empty (not switched on yet, so 3% with a $2 minimum), true (on) or false (off on purpose). `check-payments` switches it on once, within an hour of this version being published. The website reads the fees from the database, but `public/terms.html` has its own copy, so change both together.
- **TaskMate Customer Plus:** $80 a year, for customers. New bookings have no booking fee while it is paid. It never changes a worker's commission, and Gold never removes a booking fee. `professional_subscriptions.product` says which membership a row is.
- **Lowest job price:** $20 (`min_job_cents`). Below about $12 a job can cost more in Stripe fees than TaskMate earns.
- **GST:** off by default. Turn it on in Admin > Settings once registered. It is recorded separately from commission, and as already included in the booking fee.

## How money moves

1. The customer confirms the job is done, then pays the job price and booking fee on Stripe's page.
2. Stripe sends the worker exactly their share in the same step. TaskMate keeps the rest and pays Stripe's fees from it.
3. The webhook, the return page and `check-payments` (hourly) can each record the payment. Recording it twice does nothing.
   The hourly check also asks Stripe for its recent messages and handles any that never arrived, including refunds and chargebacks.
4. Refunds come off the job price first, then the booking fee. The worker's part is taken back in proportion.
5. While a bank disputes a payment the worker's share is taken back. It is sent again if the dispute is won.
6. `worker_transfers` lists every amount sent to or taken back from a worker. `worker_payouts` lists what reached their bank.
7. Membership payments are recorded the same three ways: webhook, return page and hourly check.
8. If moving money fails, the reason shows in Admin > Job payments and it is tried again every hour.
9. A refund is only called sent once Stripe confirms it. Pressing it twice sends one refund. A failed attempt can be tried again, except on a card whose bank refused a refund: Stripe blocks that card, so pay the customer another way and press "Paid another way".

## When a membership ends

- Cancelling keeps the paid time and stops the next charge. If a payment is overdue it ends straight away, because Stripe would otherwise keep trying the card.
- A full refund or a lost chargeback ends the membership in Stripe and its benefits. A message that arrives late cannot bring it back.
- Suspending an account stops its membership renewing. Suspended members can still see and cancel it. The hourly check repeats this if it was missed.

## Settings

Set in Netlify, never in code: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_LIVE_APPROVED`.

`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` must come from the same Stripe mode. Production uses the live pair; every other context uses the test pair.

## Previews

Preview addresses contain `--`. They never connect to the live database: `public/config.js` leaves it out of the pages and `netlify/lib/server.mts` refuses it on the server. Live Stripe keys are refused too. So a preview shows the pages and layout, but nobody can log in.

To make previews fully usable, create a second free Supabase project, build it with `docs/database.md`, put its address and publishable key in `TEST` in `public/config.js`, add the address to `Content-Security-Policy` in `netlify.toml`, and set the three `SUPABASE_*` settings for preview contexts only.

## Email

Confirmation and password emails are sent by Supabase, not by this website, so Netlify needs no email settings. Supabase's built-in sender only delivers to people on the Supabase team. Customers get emails only after an SMTP server is added in Supabase > Authentication > Emails > SMTP Settings. Keep the SMTP password there and never in this repository, which is public.

## Daily tier review

`review-tiers` runs at 2:00 am Brisbane time. Two Netlify projects build this repository, so scheduled work only runs on the project whose ID is in `MAIN_PROJECT` in `netlify/lib/server.mts`. Change that ID if TaskMate moves to another Netlify project. Running the review twice does no harm.

## Test and live payments

Live Stripe keys are refused unless `STRIPE_LIVE_APPROVED` is `true`, and are always refused on previews. New keys only take effect on the next production deploy. After switching keys, an administrator must also change the payment mode in Admin > Settings. Test and live records are kept apart.
The switch to live is refused until Stripe has approved the account, Connect is on, and the live webhook is complete.

The webhook address is `https://taskmate-8ege.netlify.app/api/stripe/webhook`. It needs these events: `checkout.session.completed`, `payment_intent.payment_failed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `refund.failed`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`. The list in `netlify/lib/events.mts` is what Admin > Settings checks against.

There must be no test-mode webhook with this address. Test messages belong on a preview.
