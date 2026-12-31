# Database: rebuild, backup, rollback and tests

The live database is the Supabase project `ytlycbkgzlckbsxqkkus` (Free plan).

## What is in the repository

| Folder | What it holds |
|---|---|
| `supabase/baseline/` | The first tables, which were made by hand before TaskMate used migration files. Already live. |
| `supabase/migrations/` | Every change since, in date order. All are live. |
| `supabase/applied/` | Two changes run by hand on 24 December 2026, and how to undo them. |
| `supabase/needs-approval/` | `6_pay_first.sql`, written and tested but **not run**, and `2_and_3_together.sql`, which has been run. `undo/` has the reverse of each change. |

`tests/build-db.mjs` puts these together in the order they went live. On 28 December 2026 the result was compared with the live database: tables, columns, constraints, indexes, functions, triggers, access rules and permissions. There were no differences. The changes since then were compared the same way. On 30 December 2026, after `permissions_and_photo_limits`, everything matched again and every record was unchanged.

The live database also has `backup_20261229`, a copy of every table made before updates 4 and 5. `backup_20261231` is the same kind of copy, made on 31 December 2026 before `6_pay_first.sql`. They hold personal details and nobody can reach them from the website. Delete them once launch is settled.

## Rebuilding after a disaster

1. Create a new, empty Supabase project.
2. In its SQL Editor, run the files in the order listed in `LIVE` in `tests/build-db.mjs`. Skip `tests/supabase-stand-ins.sql`, which is only for tests.
3. Create the storage buckets `worker-media` (public), `job-photos` and `worker-documents` (both private) if the migrations did not.
4. Restore the data from the latest backup.
5. Change `public/config.js`, the `Content-Security-Policy` in `netlify.toml`, `LIVE_DATABASE` in `netlify/lib/server.mts` and the `SUPABASE_*` settings in Netlify to the new project.

## Backup (free)

The Free plan has no automatic backups that you can download, so make one yourself before every database change and at least once a week. You need the free [Supabase command line tool](https://supabase.com/docs/guides/local-development/cli/getting-started) and the connection string from the **Connect** button in Supabase.

```
supabase db dump --db-url "CONNECTION_STRING" -f roles.sql --role-only
supabase db dump --db-url "CONNECTION_STRING" -f schema.sql
supabase db dump --db-url "CONNECTION_STRING" -f data.sql --use-copy --data-only
```

- Check that `data.sql` is not empty and mentions `public.payments`.
- These files hold customers' personal details. Keep them somewhere private and **never add them to this repository, which is public**.
- They do not include photos or documents. Download those from Supabase > Storage.

### Backups of 29 to 31 December 2026

Full backups are kept outside Supabase, in this project's private Netlify Blobs store `database-backups`. The newest, `taskmate-database-2026-12-31T1318.zip`, was taken for `6_pay_first.sql`. `taskmate-database-2026-12-30T0356.zip` was taken just before `permissions_and_photo_limits`. Each one holds the structure, every record, the sign-in accounts and the uploaded photos, with instructions for restoring it. They leave out active logins and one-time email links. Each was downloaded again and restored to an empty Postgres 17, and matched the live database. None has been restored to a new Supabase project.

```
netlify blobs:list database-backups
netlify blobs:get database-backups NAME.zip --output NAME.zip
```

## The waiting change

One change is waiting: `6_pay_first.sql`. **The owner is reviewing it, so do not run it without their explicit approval.** `docs/update-6-review.md` lists everything it changes. It was extended on 30 December 2026 with the payment history and the guard against early release, so use only the newest copy. **It has to be run before the website that goes with it is published.** The website from before it keeps working after it, so there is no rush between the two steps.

**On 30 December 2026 the website was published first.** The live database's list of changes did not have this file yet. Until it is run, this is what happens. It was tried on a throwaway copy of the live structure:

- Customers cannot accept a quote or pay for a job that is already finished.
- Refunds from Admin fail, and so does the payment check in Admin > Settings.
- Stripe's messages about job payments are answered with an error. A payment is still recorded, but a worker's share is not taken back after a refund or chargeback. Stripe keeps sending the messages for a few days, and can switch off a webhook that keeps failing.
- No worker is sent money by the new website, because the step that releases it is not there.

Either run the file, or publish the deploy from before it until you are ready to. **Running it is what launches live payments.** The file charges nobody and does not open payments itself. Once it is in place, the published website opens them at the next hourly check, 20 minutes past the hour, if Stripe passes every check. An administrator can open them sooner in Admin > Settings. Do not use an older copy, including `taskmate-final-update.sql` in the backup store or the version from pull request #17: with those, the buttons that open and pause live payments and change booking fees fail on Supabase. See "Turning on live payments" in `README.md`.

1. Supabase > SQL Editor > paste the whole file > Run. It is one step: if any line fails, nothing changes. It says DONE at the end. If it says ALREADY DONE, it was run before.
2. Open the website, log in, and open Admin > Overview.
3. Move the file to `supabase/migrations/` with the date in front, so the repository matches the live database.

`2_and_3_together.sql` is still in the folder but has already been run. It only answers ALREADY DONE, so it can be deleted.

The original updates 2 and 3 went live together as `permissions_and_photo_limits`, and update 4 as `gold_membership_protection`. The original update 5 was never run. Its fees and Customer Plus went live as `fixed_booking_fees_and_customer_plus`, and the rest is now in `6_pay_first.sql`. Do not run `taskmate-updates-2-to-5.sql` if you still have it.

## Rollback

- **Website:** publish the previous deploy in Netlify. The older website works with the updated database, but once live payments have opened with the new one, customers cannot book with it.
- **Database:** run the matching `undo/` file, newest first. This was tested on a restored copy of the live records for 6 and for 2 and 3: the functions, columns, constraints, indexes, access rules, permissions and records were identical to before. `undo/6_pay_first_undo.sql` refuses once someone has paid the new way. The undo file for 5 only puts the 3% fee back, because people may have paid for Customer Plus.
- **Records:** restore from the backup. Only do this if records were damaged, because anything newer than the backup is lost. Compare with Stripe afterwards; the hourly check records payments from the last 7 days again on its own.

## Tests

The tests use Stripe **test mode** and a throwaway database on your own computer. They refuse a live key and never connect to the live database. No real money moves.

You need Node 22 or later, a local Postgres 17 where the `postgres` user can connect without a password, and [PostgREST](https://postgrest.org) (all free). That Postgres also needs [safeupdate](https://github.com/eradman/pg-safeupdate) (`make install`). Supabase uses it to refuse any `UPDATE` or `DELETE` without a `WHERE` that comes from the website, also inside functions, and the tests do the same.

```
npm install && cd tests && npm install && npx playwright install chromium
STRIPE_TEST_KEY=sk_test_… TEST_POSTGRES=postgres://postgres@127.0.0.1:54321/ POSTGREST=/path/to/postgrest node run.mjs
node run.mjs jobs:refunds          # one scenario
node run.mjs database plus screens:plusPages   # needs no real Stripe key: any text starting with sk_test_ will do
node preview.mjs                   # sample previews only. Needs no database or Stripe key
```

The website and these tests need the waiting change. Everything takes about five minutes. Three scenarios wait about two minutes for Stripe’s own test clock or bank simulation, which cannot be hurried. `jobs:refundRefusedByBank` can take five and a half: Stripe’s test bank took from 2 to 4.5 minutes to refuse a refund. If only that one fails, Stripe had not refused it in time. `jobs:refundRefusedActedOut` checks the same handling without relying on it.
The payout tests need at least one finished test worker account in the Stripe sandbox with the metadata `taskmate_test: 1`. They also use up the sandbox's available balance. If a test says the worker’s share could not be sent, pay the sandbox with the test card `4000000000000077` and run it again.
