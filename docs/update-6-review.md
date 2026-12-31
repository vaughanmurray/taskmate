# Review of update 6, for the owner's approval

**Status on 31 December 2026: not run on the live database. It waits for the owner's explicit approval.**

- The complete SQL: [`supabase/needs-approval/6_pay_first.sql`](../supabase/needs-approval/6_pay_first.sql), 715 lines
- Its SHA-256, so that the file approved is the file that is run: `fde5b7629722ce8cb5a68d452608677185bfe850ca25ac24585d985ed5aff67e`
- The way back: [`supabase/needs-approval/undo/6_pay_first_undo.sql`](../supabase/needs-approval/undo/6_pay_first_undo.sql)

## In short

- It deletes no record. It has no `DELETE FROM`, no `TRUNCATE`, no `CASCADE`, and drops no table, column, function, constraint, index or trigger.
- It has 29 `UPDATE` statements and every one has a `WHERE`. Only two run during the update. Of the rest, 26 are inside functions and run later, when somebody books, pays or cancels. One is old text that is being replaced.
- It has five `DROP` statements. All five remove access rules, not data.
- **Its biggest effect is not in the SQL.** The published website is waiting for it. At its next hourly check, 20 minutes past the hour, the website opens live card payments by itself if Stripe passes every check.

## Every operation that removes or changes something

| Lines | Operation | What it changes | Why it is needed | Can data be lost? |
|---|---|---|---|---|
| 706 | `DROP POLICY "Users create own profile"` on `profiles` | An access rule | Exact duplicate of "Users can create own profile", which stays | No |
| 707 | `DROP POLICY "Users update own profile"` on `profiles` | An access rule | Exact duplicate of "Users can update own profile", which stays | No |
| 708 | `DROP POLICY "Profiles are readable by authenticated users"` on `profiles` | An access rule | It says any member may read any profile. A stricter rule already overrides it. Removing it means privacy no longer depends on that one rule | No |
| 709 | `DROP POLICY "Workers can submit their own quotes"` on `quotes` | An access rule | Quotes are made through `submit_quote`, which checks more. Direct writing is already refused by permissions | No |
| 710 | `DROP POLICY "Customers can request bookings"` on `bookings` | An access rule | Bookings are made through `choose_quote`. A direct booking would skip payment | No |
| 58 | `UPDATE platform_settings … WHERE fixed_booking_fees IS NULL` | Nothing on the live database: no row matches | A database rebuilt from the files needs the switch on | No |
| 83 | `UPDATE payments SET released_at … WHERE status = 'paid' AND stripe_transfer_id IS NOT NULL` | Fills one **new** column on the one existing payment | Its worker was already paid. Without this it would look unpaid | No. No existing value changes |
| 51, 66, 73 | `ALTER TABLE … ADD COLUMN` on `platform_settings`, `bookings`, `payments` | Adds 8 columns and one rule | They record what is paid, held, released or owed back | No. The tables are locked for a moment. If a lock takes more than 5 seconds, the whole update cancels |
| 86–477 | Replaces 16 existing functions | How booking, cancelling, commission records, dashboards and admin lists work. Listed below | Customers pay when they accept a quote instead of at the end | No, but the behaviour changes. The undo has the earlier versions |
| 545–670 | New table `payment_events`, five new triggers | A payment that was received can no longer be marked unpaid, a release cannot be undone, and history lines cannot be edited | Protects customers' and workers' money | No. It makes records harder to change |
| 556–557, 684–702 | `ENABLE ROW LEVEL SECURITY`, `REVOKE`, `GRANT` | Permissions on the **new** table and functions only | Members and visitors must not reach them | No |

The word "delete" is also in line 562. That trigger **blocks** deleting history lines.

### Functions it replaces (16)

- **Booking and payment:** `submit_quote`, `book_quote`, `respond_to_booking`, `cancel_booking`, `private.create_payment`, `svc_record_job_payment`, `admin_resolve_dispute`
- **What people see:** `pricing`, `job_quotes`, `my_bookings`, `worker_dashboard`, `customer_plus`
- **Administrator screens and tier totals:** `admin_overview`, `admin_money`, `admin_list`, `private.worker_stats`

Thirteen of them are changed only at an exact piece of text. If the live function is not the version that was reviewed, everything stops and nothing changes. It adds 23 functions and removes none. Fees, commission rates and tier rules do not change.

### Settings that change afterwards, by the website and not by this file

If every Stripe check passes, the next hourly check fills in `pay_first_at`, `live_approved_at` and `live_approved_by`, and adds a line to the activity log. From then on real cards can be charged. An administrator can pause this in Admin > Settings.

## Are existing records preserved?

Yes. The backup of 31 December 2026 was restored to a separate PostgreSQL 17.12 and this file was run on it. Every existing column of every table was then compared.

| Records | Before | After | Existing values changed |
|---|---|---|---|
| Members (`profiles`) | 4 | 4 | 0 |
| Jobs | 3 | 3 | 0 |
| Quotes | 2 | 2 | 0 |
| Bookings | 2 | 2 | 0 |
| Payments | 1 | 1 | 0 |
| Transfers to workers | 1 | 1 | 0 |
| Worker tiers and tier history | 4 and 4 | 4 and 4 | 0 |
| Reviews | 1 | 1 | 0 |
| All 30 tables | 641 | 641 | 0 |

One row is added, in the new table: a "history started" line for the existing payment.

## Tests on the restored copy

| Check | Result |
|---|---|
| Backup checksums, restore in order, and `3_check_the_restore.sql` against the expected answers | PASS |
| The live structure is the same as the restored copy (functions, columns, constraints, indexes, rules, triggers, permissions) | PASS, on 31 December 2026 |
| The file runs from start to finish | PASS |
| Every existing value is unchanged | PASS |
| Live payments are still closed straight after it | PASS |
| Running it twice | PASS: it refuses with ALREADY DONE |
| Changing one digit in the file on purpose | PASS: the check below cancelled everything |
| The undo puts back the same structure and records | PASS |

## The safety check that goes with it

When it is run, one read-only check is added just before `commit`. It works out a fingerprint of all functions, columns, constraints, indexes, rules, triggers and permissions. If that is not what the test produced, it cancels the whole update. It changes nothing itself.

## The way back

Run the undo file, and publish the earlier website at the same time. It refuses once somebody has paid the new way, because their payment could not be kept safe without these changes. After that, pause live payments in Admin > Settings instead.

A copy of all 30 tables was made in the live database just before, in `backup_20261231`. The website cannot reach it.
