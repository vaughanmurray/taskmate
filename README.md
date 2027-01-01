# TaskMate

A Queensland local job marketplace. Customers post jobs for free, workers quote, and the customer pays online when they accept a quote. TaskMate sends the worker their share once the job is confirmed as done.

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
`supabase/needs-approval/` holds `6_pay_first.sql`, which has not been run and which this website needs, and `2_and_3_together.sql`, which has. Each file says what it does. `undo/` has the reverse of each change.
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

People change their own email and password on the Profile page, and need their current password for both. New passwords are checked against the public list of stolen ones at Have I Been Pwned, which only ever gets five characters of a fingerprint.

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
- **Booking fee:** customers pay the job price plus one fee, set by the job price: under $50 $7.96, from $50 $11.96, from $100 $15.96, from $150 $23.96, from $200 $31.96, from $250 $39.96, from $300 $47.96. The numbers are in `platform_settings.booking_fees` and can be changed in Admin > Settings. Change `terms.html` to match. The fee is fixed on each booking. It is a fee for using TaskMate, never a card surcharge, so it must not depend on how someone pays.
- **Switching the fixed fees:** `platform_settings.fixed_booking_fees` is true (on), false (off on purpose, so 3% with a $2 minimum) or empty (never decided). `check-payments` switches it on once if it is empty and never changes it after that. The website follows whichever is on.
- **TaskMate Customer Plus:** $80 a year. No booking fee on bookings paid while it is active. The database checks it when the quote is accepted and again when the checkout opens. It has nothing to do with worker commission, and worker Gold has nothing to do with booking fees. Both use `professional_subscriptions`, marked by `product`, and `membership_payments`.
- **Lowest job price:** $20 (`min_job_cents`). Below about $12 a job can cost more in Stripe fees than TaskMate earns.
- **GST:** off by default. Turn it on in Admin > Settings once registered. It is recorded separately from commission, and as already included in the booking fee.

## How money moves

This is Stripe's "separate charges and transfers". TaskMate is the seller of record on the card payment, so it carries the risk of refunds and card disputes.

The short version: **the customer pays everything when they accept a quote, TaskMate keeps the money in its Stripe balance while the work is done, the customer checks the work and releases the payment, and Stripe then transfers the worker's share.** `docs/payments.md` has each step, each state and who can do what. This is not escrow and must never be called that.

1. The customer accepts a quote and pays TaskMate the job price and booking fee on Stripe's page. `bookings.awaiting_payment` is true until Stripe confirms the payment. If it is not paid within a day the booking ends and the job opens again. The worker is asked to accept only after payment.
2. The worker marking a job as done releases nothing. The customer has to press "Confirm and release payment", or an administrator has to settle a reported problem. The money stays in TaskMate's Stripe balance. `svc_release_payment` lets the worker's share go only when `private.payout_block` finds nothing in the way: job confirmed, no open problem, refund, card dispute, fraud flag or administrator hold, amounts that add up, a finished payout account, and live payments approved. The server then makes one transfer tied to that payment.
3. The webhook, the return page and `check-payments` (hourly) can each record the payment. Recording it twice does nothing.
   The hourly check also asks Stripe for its recent messages and handles any that never arrived, including refunds and chargebacks.
4. Refunds come off the job price first, then the booking fee. If the worker already has their share, their part is taken back in proportion.
   When a booking is cancelled, the database writes down what is owed (`refund_due`) and the server sends it straight away, or within the hour.
5. While a bank disputes a payment the worker's share is taken back. It is sent again if the dispute is won.
   Every step is also written to `payment_events` by the database itself. Nobody can edit it. Read it in Admin > Job payments > History.
6. `worker_transfers` lists every amount sent to or taken back from a worker. `worker_payouts` lists what reached their bank.
7. Membership payments are recorded the same three ways: webhook, return page and hourly check.
8. If moving money fails, the reason shows in Admin > Job payments and it is tried again every hour.
9. Stripe lets TaskMate keep a payment for up to 90 days. So workers can only accept dates in the next 60 days, and Admin warns about payments held for more than 75.
10. A refund is only called sent once Stripe confirms it. Pressing it twice sends one refund. A failed attempt can be tried again, except on a card whose bank refused a refund: Stripe blocks that card, so pay the customer another way and press "Paid another way".

## Turning on live payments

Live payments never open by themselves. A person opens them, once all of this is true:

1. `supabase/needs-approval/6_pay_first.sql` has been run, and the website that goes with it is published.
2. The live Stripe key and its webhook secret are in Netlify, for production only, and `STRIPE_LIVE_APPROVED` is `true`.
3. Stripe has approved the account, Connect is on, the webhook is complete, and payouts from Stripe to TaskMate's own bank are **manual**. With automatic payouts Stripe would send TaskMate the money it is holding for unfinished jobs.

An administrator then goes to Admin > Settings, types APPROVE LIVE PAYMENTS and writes a note. The server asks Stripe about each of these first (`missingForApproval` in `netlify/lib/readiness.mts`) and refuses if one is missing. Approving sets `platform_settings.live_approved_at` and is written in the activity log. Until then nobody can book or be charged. Do not set `live_approved_at` by hand in SQL: that would skip the Stripe checks.

"Pause live payments" in Admin > Settings stops new checkouts and new payments to workers. Refunds and cancellations keep working. Only an administrator can open them again.

When moving TaskMate's own earnings to its bank, never take out more than the available balance less the amount Admin > Overview says is being held.

## Messages

A worker can ask about an open job, and a customer can answer workers who quoted, asked or were booked. The rules are in the database (`send_message`, `conversation`), so the website cannot get around them.

- Until a worker has accepted the booked job, messages, quotes, job posts and profiles with phone numbers, email addresses, links or payment details are stopped. The member sees why and can change the text. Afterwards contact details are fine, but paying outside TaskMate is still stopped.
- Five stopped attempts in 24 hours pause that member's messages for a day. Nobody can send more than 15 messages a minute.
- Stopped and flagged text is in Admin > Moderation. An administrator can allow it, warn the member, pause their messages or suspend the account. Every decision is recorded.
- Members see new messages only on the website. No email or text is sent.

## When a membership ends

- Cancelling keeps the paid time and stops the next charge. If a payment is overdue it ends straight away, because Stripe would otherwise keep trying the card.
- A full refund or a lost chargeback ends the membership in Stripe and its benefits. A message that arrives late cannot bring it back.
- Suspending an account stops its memberships renewing. Suspended members can still see and cancel it. The hourly check repeats this if it was missed.

## Settings

Set in Netlify, never in code: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_LIVE_APPROVED`, `SMTP_USER`, `SMTP_PASS`.

`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` must come from the same Stripe mode. Production has to use the live pair and every other context the test pair. Since 1 January 2027 `STRIPE_SECRET_KEY` is the live key in production and a test key everywhere else. The same is true of `STRIPE_WEBHOOK_SECRET` and `SUPABASE_SERVICE_ROLE_KEY`, which previews do not need at all. Previews hold made-up placeholders for those two. Never use an ordinary word as a placeholder: Netlify looks for every secret value in the code and stops the build if it finds one.

## Previews

Preview addresses contain `--`. They never connect to the live database: `public/config.js` leaves it out of the pages and `netlify/lib/server.mts` refuses it on the server. Live Stripe keys are refused too.

Instead, a preview opens with sample people, jobs and payments from `public/demo.js`. The strip at the top switches between a customer, two workers and an administrator, so every step from quote to payout can be clicked through. The records stay in that browser tab, and "Start again" resets them. The published website never loads this file. `node tests/preview.mjs` checks both. Photos, documents, account suspension and Admin > Settings are not in the sample.

The sample copies the rules in the database so that the screens look right. It is not proof that payments work: the other tests are. When a payment rule or a function used by the pages changes, change `public/demo.js` too.

To test previews against a real database and Stripe's test mode instead, create a second free Supabase project, build it with `docs/database.md`, put its address and publishable key in `TEST` in `public/config.js`, add the address to `Content-Security-Policy` in `netlify.toml`, and set the three `SUPABASE_*` settings for preview contexts only.

## Email

There are two kinds, and both can use the same email account.

- **Confirmation and password emails** are sent by Supabase. Its built-in sender only delivers to people on the Supabase team, so customers get them only after an SMTP server is added in Supabase > Authentication > Emails > SMTP Settings. Keep the password there and never in this repository, which is public.
- **News about jobs** is sent by `send-notices`, every five minutes: new quotes, unread messages (one email until they are read), payments, accepted and finished jobs, cancellations, refunds, problems, worker payments and failed membership payments. Names are short and the words of a message are never included. Booking and payment emails need update 6. Suspended and unconfirmed accounts get nothing.

Set `SMTP_USER` and `SMTP_PASS` for production only. Without `SMTP_HOST` and `SMTP_PORT` it uses `smtp.gmail.com` on port `587`, where the password must be an app password. The connection must be encrypted before the login is sent. `EMAIL_FROM` and `ALERT_EMAIL` are optional. Until an account is set, nothing is sent and nothing is saved up for later.

## Alerts and backups

Each scheduled job writes down when it last worked (`netlify/lib/status.mts`, in the private Netlify Blobs store `taskmate-status`). The owner is emailed at most once a day about each problem: a job that failed or stopped, a page or Stripe message that broke, money that could not be moved, a failed refund, a bank dispute or a reported problem.

`/api/health` answers 200 when every job has worked recently and 503 when one has not. Point an outside monitor at it, because TaskMate cannot email anyone if Netlify or the email account is down. Until update 6 is run the hourly payment check fails, so it answers 503.

`daily-backup` copies every table, account, photo and document at 3:40 am Brisbane time. See `docs/database.md`. Admin > Settings shows all of this, and has buttons for a test email and a backup.

## Daily tier review

`review-tiers` runs at 2:00 am Brisbane time. Two Netlify projects build this repository, so scheduled work only runs on the project whose ID is in `MAIN_PROJECT` in `netlify/lib/server.mts`. Change that ID if TaskMate moves to another Netlify project. Running the review twice does no harm.

## Test and live payments

Live Stripe keys are refused unless `STRIPE_LIVE_APPROVED` is `true`, and are always refused on previews. New keys only take effect on the next production deploy. After switching keys, an administrator must also change the payment mode in Admin > Settings. Test and live records are kept apart.
The switch to live is refused until Stripe has approved the account, Connect is on, and the live webhook is complete.

The webhook address is `https://taskmate-8ege.netlify.app/api/stripe/webhook`. It needs these events: `checkout.session.completed`, `payment_intent.payment_failed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `refund.failed`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`. The list in `netlify/lib/events.mts` is what Admin > Settings checks against.

There must be no test-mode webhook with this address. Test messages belong on a preview.
