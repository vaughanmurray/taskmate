# Launch audit, 1 January 2027

**Decision: not ready for public launch.** People can register, post jobs, quote and write to each other. They cannot book or pay, because live payments have not been approved. Update 6 went live on 1 January 2027 (`docs/update-6-review.md`). Email delivery and the legal items below still have to be settled.

PASS means it was run and worked. BLOCKED needs the owner. NOT TESTED means nobody has seen it work yet.

## Results by area

| Area | Status | What was checked |
|---|---|---|
| Customer and worker journey, test mode | **PASS** | Registration to finished and paid job, in real pages on a throwaway database, with Stripe test cards |
| Messages between customers and workers | **PASS** on a test database | New pages. Who may write to whom, what is stopped, pauses, warnings and administrator decisions. Also run on a copy of the live structure without update 6 |
| Customer payments, refunds, disputes, test mode | **PASS** | Seven fees and their boundaries, declined cards, double clicks, repeated and forged webhooks, cancellations, refunds, chargebacks |
| Customer payments, live | **BLOCKED** | Waits for approval. One real payment was made before this audit: $22.00 charged, $16.40 sent to the worker. Stripe and the database agree on it |
| Worker payments, test mode | **PASS** | 18%, 16%, 14% and 11.9%, one transfer only, failed transfers, reversals |
| Worker payouts to a bank, live | **NOT TESTED** | One live transfer to a worker's Stripe balance exists. The new way, where the share is sent after the customer confirms, has never run live |
| Memberships, test mode | **PASS** | $80 a year, $179 a month, $1,790 a year. Renewals on Stripe's test clock |
| Memberships, live | **NOT TESTED** | |
| Administrator controls | **PASS** on a test database | Hold and release, refunds, disputes, suspension, moderation, pausing payments, fees, reports |
| Update 6 and its undo | **PASS** on the real backup, restored | A fresh backup of 1 January 2027. Nothing deleted, no existing value changed, and the report on the one real payment adds up. Live since 1 January 2027, 16:22 UTC, with the same result |
| Old unfinished Stripe messages | **Explained** | 377 messages from 24 to 27 December 2026. All are test-mode, from tests whose accounts were deleted. The one live message was handled, Stripe has no undelivered live message, and there is no live membership. Nothing to repair |
| Emails about jobs, alerts to the owner | **PASS** in tests | Against a pretend mail server. No real email has been sent yet: that needs an email account |
| Daily backup and restore | **PASS** in tests | Every row came back the same in a second database. Photos and documents are included. Not restored to a real Supabase project |
| Changing a password or email, and "Forgot password" | **PASS** in tests | The pages are real and Supabase's answers are acted out |
| Confirmation and password emails to the public | **BLOCKED** | Supabase's built-in sender only reaches the project's own team |
| Website address, certificate, security headers | **PASS** | Only the free netlify.app address. There is no custom domain |
| Real phones, Safari and Firefox | **NOT TESTED** | Chromium at computer and phone size only |

## Problems found

| Level | Problem | State |
|---|---|---|
| CRITICAL | The live database was missing update 6. Accepting a quote, paying and the hourly payment check failed. So did five Admin pages on the published website: Jobs, Payout eligibility, Transfers, Reports and Settings | **Fixed.** Update 6 is live, and every list and report those pages use answers on the live database |
| CRITICAL | After update 6, the website would have opened live card payments by itself within the hour | **Fixed** in the website and in update 6. Only an administrator can open them |
| CRITICAL | A preview of this work was built without two new packages. The build said it succeeded, but every server function crashed, payments included. It was never published | **Fixed.** Every build now installs what `package-lock.json` lists, and `tests/deployed.mjs` checks a real address |
| HIGH | The preview of pull request #20 failed to build. The placeholder for two preview secrets was the word "disabled", which is also in normal website code | **Fixed.** The placeholders are now words that appear nowhere |
| HIGH | Customers and workers had no way to write to each other. The database was ready but there were no pages for it, and nobody could see what it had stopped | **Fixed** |
| HIGH | The public may not get confirmation emails | Owner |
| HIGH | Legal advice on holding customers' money, the business name, and ATO reporting | Owner |
| MEDIUM | The live Stripe key was set for every kind of deploy, not only production | **Fixed.** Previews and branch deploys now have a test key |
| MEDIUM | Deploy previews shared production's Stripe webhook secret and Supabase service key | **Fixed.** Checked for each kind of deploy on 1 January 2027: only production has the live ones |
| MEDIUM | The job form offered every state, but only Queensland is accepted | **Fixed** |
| MEDIUM | Previews lost their sample data inside the Netlify dashboard, where browsers can refuse storage | **Fixed** |
| MEDIUM | One account can post any number of jobs | Written and tested as update 7. Waits for approval |
| MEDIUM | No email about quotes, bookings or messages. They only showed on the website | **Fixed.** Needs an email account to send from |
| MEDIUM | The free database plan has no automatic backups | **Fixed.** A daily copy is kept at Netlify, with photos and documents but without passwords |
| MEDIUM | Only the missing password stopped a preview from sending real email | **Fixed.** The code refuses too |
| MEDIUM | Nobody was told when a scheduled job, a Stripe message or a page failed | **Fixed.** The owner is emailed, and an outside monitor can watch `/api/health` |
| MEDIUM | Nobody could change their own password or email without using "Forgot password" | **Fixed** |
| MEDIUM | Supabase's check for leaked passwords needs a paid plan | **Fixed** in the website instead |
| LOW | Sign up has no CAPTCHA. Supabase limits how often one address can try | Open. Add one if fake accounts appear |
| LOW | 18 foreign keys without an index, and an old closed checkout function | Open. No effect at today's size |

## Card processing cost

There is no separate line for Stripe's cost, as the owner decided on 31 December 2026. [Card surcharges are banned in Australia from 1 October 2026](https://www.rba.gov.au/payments-and-infrastructure/review-of-retail-payments-regulation/2026-03/conclusions-paper/faqs/) on Visa, Mastercard and eftpos. The booking fee stays, because it is the same however people pay. TaskMate pays Stripe's cost out of its fee and commission. It is never taken from the worker.

## The $20 example

A Bronze worker on a $20 job gets $16.40: the job price less 18% commission of $3.60. That has not changed. What the customer pays has: since the fixed booking fees were switched on, a new $20 job costs $20 plus $7.96, so **$27.96**. The $22.00 in the earlier real payment was under the old fee of $2.00.

## Security

| Check | Status |
|---|---|
| Visitors cannot read member, job, booking or payment tables on the live site | PASS |
| Strangers and visitors see none of 23 private tables. Members cannot change prices, payments or their own rights | PASS |
| Nobody can read another pair's messages, or read or write the messages table directly | PASS |
| Row Level Security is on for every table. Server-only functions refuse members. Every administrator function refuses members | PASS |
| Live payment endpoints refuse requests without a login. The live webhook refuses missing and forged signatures | PASS |
| Text with scripts in it is shown as text | PASS |
| Private documents and photos | PASS |
| No secret keys in the files of this repository. No known problems in the packages it uses | PASS |

## Tests

`tests/run.mjs` runs every scenario against Stripe's test mode and a throwaway database. The last full run on 1 January 2027 passed all **1,202 checks in 85 scenarios**. The database in these tests has updates 6 and 7 in it. The live one does not.

| Asked for | Scenarios |
|---|---|
| Registration, login, password reset, job posting | `screens:accounts` |
| Messages and moderation | `database:messages`, `database:moderation`, `screens:messages`, `preview:messages` |
| Booking and screens | `screens:customerAndWorker`, `screens:customerJourney`, `plus:journey`, `database:bookingRules` |
| Booking fees and checkout | `plus:fixedFees`, `plus:wrongTotal`, `jobs:bookingFees`, `jobs:checkout` |
| Webhooks and missed messages | `jobs:checkout`, `jobs:missedMessages`, `plus:longBacklog`, `membership:refundThenLateMessages` |
| Commission, tiers, Platinum grace | `database:commissionRules`, `database:graceTiming`, `jobs:tiers` |
| Worker transfers | `jobs:release`, `jobs:lostTransfer`, `jobs:payouts` |
| Live payments stay closed until a person approves | `database:launch`, `database:liveLock`, `screens:paymentsClosed` |
| Memberships | `membership:buyMonthly`, `buyYearly`, `buyPlus`, `renewals`, `renewYearly`, `plusRenewals`, `cancelAtPeriodEnd` |
| Refunds and disputes | `jobs:refunds`, `jobs:refundRefusedByBank`, `jobs:cancellations`, `jobs:chargeback` |
| Emails, alerts, backup and restore | `system:notices`, `noticesBeforeUpdate`, `alerts`, `backupFails`, `backups`, `backupOfFiles`, `previewsNeverEmail`, `screens:adminOnLiveDatabase`, `screens:adminSystem` |
| Access, administrators and limits | `database:privateRecords`, `privateFiles`, `serverDoors`, `functionsAndAdmins`, `jobLimit`, `screens:adminActions`, `adminMoney`, `adminSuspend` |

## What the owner has to do

See [launch-steps.md](launch-steps.md).
