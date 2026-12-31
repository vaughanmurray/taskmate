# Launch audit, 31 December 2026

**Decision: not ready for public launch.** The live database is missing update 6, so customers cannot accept a quote or pay on the published website. The owner is reviewing that update (`docs/update-6-review.md`). Email delivery and the legal items below also have to be settled.

PASS means it was run and worked. FAIL means it was run and did not. BLOCKED needs the owner. NOT TESTED means nobody has seen it work yet.

## Results by area

| Area | Status | What was checked |
|---|---|---|
| 1. Backup and restore | **PASS** | All 11 checksums. Restored in order to an empty PostgreSQL 17.12 with no errors. The check script gave exactly the expected answers. 6 photos match 6 storage records. Not restored to a new Supabase project |
| 2. Update 6 on a restored copy | **PASS** | 641 existing records identical before and after. Refuses to run twice. The undo restores the same structure |
| 2. Update 6 on the live database | **BLOCKED** | Not run. Waits for the owner's explicit approval |
| 2. Rules, permissions, triggers, keys | **PASS** | See Security |
| 3. Customer payments, test mode | **PASS** | All seven fees and their boundaries, checkout total against the Stripe charge, declined cards, double clicks, repeated and forged webhooks, cancellations, refunds and disputes |
| 3. Customer payments, live | **FAIL** | Broken until update 6 is run. No real card has been charged in this audit |
| 4. Worker payments, test mode | **PASS** | 18%, 16%, 14% and 11.9%, one transfer only, lost answers, failed transfers, reversals after refunds and disputes, payout setup checked before every transfer |
| 4. Worker payments, live | **NOT TESTED** | Two live worker accounts are ready in Stripe. No live transfer was made |
| 5. Memberships and tiers, test mode | **PASS** | Plus $80 a year. Gold $179 a month and $1,790 a year as separate prices. Renewal on Stripe's test clock, failed renewal, cancellation, refund. Platinum for free, 30-day grace, and paid Gold falling back to 14% |
| 5. Memberships, live | **NOT TESTED** | Both live Gold prices are correct. The live Plus price is created at the first purchase |
| 6. Customer, worker and admin screens | **PASS** | In Chromium at computer and phone size, on a test database. No real Android phone, Safari or Firefox |
| 6. Confirmation and password emails | **BLOCKED** | Whether they reach the public could not be seen |
| 6. Legal pages | **PASS** for being there | Terms, privacy, refunds, disputes, memberships and contact. A lawyer has not reviewed them |
| 6. Insurance | **BLOCKED** | Not arranged as far as this audit can tell. The website does not claim it |

## Problems found

| Level | Problem | State |
|---|---|---|
| CRITICAL | The live database is missing update 6. Accepting a quote, paying and the hourly payment check fail | Waits for approval |
| HIGH | After an outage, a backlog of missed Stripe messages could use up the hourly check's whole time, so refunds and worker payments that were due were never sent | **Fixed.** The new test fails on the old code and passes on the new |
| HIGH | Supabase's built-in email sender only delivers to the project's own team, so the public may not be able to confirm an account | Owner |
| HIGH | Legal advice is needed on holding customers' money, and the business name is still pending | Owner |
| HIGH | Operating under the ATO's Sharing Economy Reporting Regime has to be settled | Owner |
| MEDIUM | No limit on repeated payment and membership requests | **Fixed:** 30 a minute from one address |
| MEDIUM | No email or text about quotes, bookings or messages. They only show on the website | Open |
| MEDIUM | The free database plan has no automatic backups | Owner |
| MEDIUM | Some account protections in Supabase and Netlify can be stricter | Owner |
| LOW | No sitemap, canonical links or sharing details | **Fixed** |
| LOW | A test gave up on Stripe's test bank too early | **Fixed** |
| LOW | 18 foreign keys without an index. Old products in Stripe and an old closed checkout function | Open. No effect at today's size |

## Card processing cost

There is no separate line for Stripe's cost, as the owner decided on 31 December 2026. [Card surcharges are banned in Australia from 1 October 2026](https://www.rba.gov.au/payments-and-infrastructure/review-of-retail-payments-regulation/2026-03/conclusions-paper/faqs/) on Visa, Mastercard and eftpos. The booking fee stays, because it is the same however people pay. TaskMate pays Stripe's cost out of its fee and commission. It is never taken from the worker.

## Security

| Check | Status |
|---|---|
| Visitors cannot read member, job, booking or payment tables on the live site | PASS |
| On a restored copy, each real account sees none of the others' private records, and nine forbidden actions were refused | PASS |
| Row Level Security is on for every table. Server-only functions refuse members | PASS |
| Every administrator function checks for an administrator | PASS |
| Live payment endpoints refuse requests without a login. The live webhook refuses missing and forged signatures | PASS |
| Text with scripts in it is shown as text. No SQL is built from what people type | PASS |
| Private documents and photos | PASS |
| No secret keys in the repository or its history | PASS |

## Tests

`tests/run.mjs` runs 71 scenarios against Stripe's test mode and a throwaway database: **951 checks passed and none failed**, in one run on 31 December 2026. The database in these tests has update 6 in it. The live one does not.

| Asked for | Scenarios |
|---|---|
| Registration, login, password reset, job posting | `screens:accounts` |
| Booking and screens | `screens:customerAndWorker`, `plus:journey`, `database:bookingRules` |
| Booking fees and checkout | `plus:fixedFees`, `plus:wrongTotal`, `jobs:bookingFees`, `jobs:checkout` |
| Webhooks and missed messages | `jobs:checkout`, `plus:longBacklog`, `membership:refundThenLateMessages` |
| Commission, tiers, Platinum grace | `database:commissionRules`, `database:graceTiming`, `jobs:tiers` |
| Worker transfers | `jobs:release`, `jobs:lostTransfer`, `jobs:payouts` |
| Memberships | `membership:buyMonthly`, `buyYearly`, `buyPlus`, `renewals`, `renewYearly`, `plusRenewals`, `cancelAtPeriodEnd` |
| Refunds and disputes | `jobs:refunds`, `jobs:refundRefusedByBank`, `jobs:cancellations`, `jobs:chargeback` |
| Access and administrators | `database:privateRecords`, `privateFiles`, `serverDoors`, `functionsAndAdmins` |

## What the owner has to do

1. Read `docs/update-6-review.md` and approve or refuse update 6.
2. Set up an email sender in Supabase > Authentication > Emails > SMTP Settings. Then register with an address outside the team and check that the email arrives.
3. Get legal advice on holding customers' money, and on [Australia's payment licensing changes](https://www.hsfkramer.com/insights/2026-03/reforming-the-regulation-of-payment-service-providers).
4. Finish the business name registration. The website says it is pending.
5. Ask an accountant about [ATO reporting for platforms](https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/third-party-reporting/sharing-economy-reporting-regime/who-needs-to-report-under-the-serr). The next report is due on 31 January 2027.
6. Arrange the insurance. Do not mention it on the website before then.
7. After update 6, make one small real booking from start to finish and refund it.
