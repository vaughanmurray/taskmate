# Review of update 6

**Live since 1 January 2027, 16:22 UTC.** The owner approved it and confirmed Supabase's warning about destructive SQL. That warning is about the five `DROP POLICY` lines, the words "update or delete" in the trigger that *blocks* deleting, and the `UPDATE` lines. All of them are explained below.

Checked on the live database straight afterwards, without writing anything:

- The structure is exactly what was tested, and the newest migration is `20270101162231_pay_first`.
- All 23 tables that were compared with the backup still hold the same values. They include accounts, jobs, quotes, bookings, payments, transfers and memberships.
- The only additions are one "history started" line and the release time of the one existing payment.
- Live payments are closed: nobody has approved them, and the public price list says so.
- The database part of every Admin page answers, and the report on the one real payment has a difference of $0.00.
- A visitor who is not logged in is refused by the new functions and the payment history.

The first attempt at 16:12 UTC stopped itself and changed nothing. The nightly review of worker levels had just written its "last reviewed" time, and the comparison with the backup allowed no difference at all. With the owner's approval, the second attempt left out only times that are written automatically.

**Changed on 1 January 2027.** The earlier copy let the website open live card payments by itself at the next hourly check. The owner has since said that live payments need their explicit final approval. So that part was taken out: this copy opens nothing, and only an administrator can. If you already have the earlier copy, do not run it.

- The complete SQL: [`supabase/migrations/20270101162231_pay_first.sql`](../supabase/migrations/20270101162231_pay_first.sql), 701 lines
- Its SHA-256, so that the file approved is the file that is run: `d54bdd98a4fb5db80b77d8a4e7543506c050babe3e80a20880d7266901ca6ed7`
- The way back: [`supabase/needs-approval/undo/6_pay_first_undo.sql`](../supabase/needs-approval/undo/6_pay_first_undo.sql)

## In short

- It deletes no record. It has no `DELETE FROM`, no `TRUNCATE`, no `CASCADE`, and drops no table, column, function, constraint, index or trigger.
- It has 28 `UPDATE` statements and every one has a `WHERE`. Only two run during the update. Of the rest, 25 are inside functions and run later, when somebody books, pays or cancels. One is old text that is being replaced.
- It has five `DROP` statements. All five remove access rules, not data.
- **Live payments stay closed after it.** Nobody can book or be charged until an administrator types APPROVE LIVE PAYMENTS in Admin > Settings. This was tested with the website that is published today too, which still has the old automatic step: it opens nothing.
- **What customers notice:** the "Accept quote" button is replaced by a note that online payments are not open yet, until you approve them.

## Every operation that removes or changes something

| Lines | Operation | What it changes | Why it is needed | Can data be lost? |
|---|---|---|---|---|
| 692 | `DROP POLICY "Users create own profile"` on `profiles` | An access rule | Exact duplicate of "Users can create own profile", which stays | No |
| 693 | `DROP POLICY "Users update own profile"` on `profiles` | An access rule | Exact duplicate of "Users can update own profile", which stays | No |
| 694 | `DROP POLICY "Profiles are readable by authenticated users"` on `profiles` | An access rule | It says any member may read any profile. A stricter rule already overrides it. Removing it means privacy no longer depends on that one rule | No |
| 695 | `DROP POLICY "Workers can submit their own quotes"` on `quotes` | An access rule | Quotes are made through `submit_quote`, which checks more. Direct writing is already refused by permissions | No |
| 696 | `DROP POLICY "Customers can request bookings"` on `bookings` | An access rule | Bookings are made through `choose_quote`. A direct booking would skip payment | No |
| 59 | `UPDATE platform_settings … WHERE fixed_booking_fees IS NULL` | Nothing on the live database: no row matches | A database rebuilt from the files needs the switch on | No |
| 84 | `UPDATE payments SET released_at … WHERE status = 'paid' AND stripe_transfer_id IS NOT NULL` | Fills one **new** column on the one existing payment | Its worker was already paid. Without this it would look unpaid | No. No existing value changes |
| 51, 67, 74 | `ALTER TABLE … ADD COLUMN` on `platform_settings`, `bookings`, `payments` | Adds 8 columns and one rule | They record what is paid, held, released or owed back | No. The tables are locked for a moment. If a lock takes more than 5 seconds, the whole update cancels |
| 87–463 | Replaces 16 existing functions | How booking, cancelling, commission records, dashboards and admin lists work. Listed below | Customers pay when they accept a quote instead of at the end | No, but the behaviour changes. The undo has the earlier versions |
| 531–656 | New table `payment_events`, five new triggers | A payment that was received can no longer be marked unpaid, a release cannot be undone, and history lines cannot be edited | Protects customers' and workers' money | No. It makes records harder to change |
| 542–543, 670–688 | `ENABLE ROW LEVEL SECURITY`, `REVOKE`, `GRANT` | Permissions on the **new** table and functions only | Members and visitors must not reach them | No |

The word "delete" is also in line 548. That trigger **blocks** deleting history lines.

### Functions it replaces (16)

- **Booking and payment:** `submit_quote`, `book_quote`, `respond_to_booking`, `cancel_booking`, `private.create_payment`, `svc_record_job_payment`, `admin_resolve_dispute`
- **What people see:** `pricing`, `job_quotes`, `my_bookings`, `worker_dashboard`, `customer_plus`
- **Administrator screens and tier totals:** `admin_overview`, `admin_money`, `admin_list`, `private.worker_stats`

Thirteen of them are changed only at an exact piece of text. If the live function is not the version that was reviewed, everything stops and nothing changes. It adds 22 functions and removes none. Fees, commission rates and tier rules do not change.

### Opening live payments afterwards

This is a separate decision, made by a person. An administrator opens Admin > Settings, types APPROVE LIVE PAYMENTS and writes a note. The server asks Stripe again whether everything is ready, then fills in `live_approved_at` and `live_approved_by` and adds a line to the activity log. From then on real cards can be charged. An administrator can pause this on the same page.

## Are existing records preserved?

Yes. A fresh backup of the live database was taken on 1 January 2027 at 15:30 UTC (`taskmate-database-2027-01-01T1530.zip`, 133 tables, 2,204 rows and six photos). It was restored to an empty PostgreSQL 17.12 and every table matched the live one. This file was then run on that copy, and the database itself counted what was written:

| Table | Rows added | Rows changed | Rows deleted |
|---|---|---|---|
| `payment_events` (new) | 1, "history started" for the one existing payment | 0 | 0 |
| `payments` | 0 | 1. The new column `released_at` is filled with the time it was paid. No existing value changes | 0 |
| Every other table, among them members, jobs, quotes, bookings, memberships, transfers and all Stripe records | 0 | 0 | 0 |

## Does it change anything unexpected?

Every function, column, constraint, index, access rule, trigger and table permission was listed before and after. Of 2,727 objects, 2,706 are untouched. Five access rules are removed and 16 functions replaced, all listed above. 53 objects are new.

## Tests on the restored copy, 1 January 2027

| Check | Result |
|---|---|
| The live structure is the same as the copy it was tested on | PASS. One rule on `profiles` is written with an extra pair of brackets on live, with the same meaning |
| The file runs from start to finish, and every existing value is unchanged | PASS |
| An error on purpose on the very last line | PASS: everything was undone |
| Changing one digit in the file on purpose | PASS: the safety check cancelled everything |
| One extra record since the backup | PASS: the safety check cancelled everything |
| Running it twice | PASS: it refuses with ALREADY DONE |
| The undo puts back all 2,727 objects and every record | PASS |
| Live payments are closed straight after it, also with the website published on 31 December 2026 | PASS |
| That website's 17 Admin pages open afterwards. Five of them do not today | PASS |

## The safety check that goes with it

It was run inside one transaction with three checks around it. The first made sure the SQL was the approved file, by its SHA-256. The second compared the records and the structure with the backup. The third compared the result with what was tested, just before it was saved. Any difference would have cancelled everything.

## The way back

The whole file is one transaction: it either finishes or changes nothing. To go back afterwards, run the undo file, and publish the earlier website at the same time. It refuses once somebody has paid the new way, because their payment could not be kept safe without these changes. After that, pause live payments in Admin > Settings instead.

A copy of all 30 tables was made in the live database just before, in `backup_20261231`. The website cannot reach it.
