# Database: rebuild, backup, rollback and tests

The live database is the Supabase project `ytlycbkgzlckbsxqkkus` (Free plan).

## What is in the repository

| Folder | What it holds |
|---|---|
| `supabase/baseline/` | The first tables, which were made by hand before TaskMate used migration files. Already live. |
| `supabase/migrations/` | Every change since, in date order. All are live. |
| `supabase/applied/` | Two changes run by hand on 24 December 2026, and how to undo them. |
| `supabase/needs-approval/` | `6_pay_first.sql`, written and tested but **not run**, and `2_and_3_together.sql`, which has been run. `undo/` has the reverse of each change. |

`tests/build-db.mjs` puts these together in the order they went live. On 28 December 2026 the result was compared with the live database: tables, columns, constraints, indexes, functions, triggers, access rules and permissions. There were no differences. On 1 January 2027 all 335 columns, 50 access rules, 173 constraints, 78 indexes, 9 triggers and 109 functions matched again. The live list of changes also has `20261229183405_backup_before_updates_2_to_5`, which only made the copy `backup_20261229` and is not in this folder. The changes since then were compared the same way. On 30 December 2026, after `permissions_and_photo_limits`, everything matched again and every record was unchanged.

The live database also has `backup_20261229`, a copy of every table made before updates 4 and 5. `backup_20261231` is the same kind of copy, made on 31 December 2026 before `6_pay_first.sql`. They hold personal details and nobody can reach them from the website. Delete them once launch is settled.

## Rebuilding after a disaster

1. Create a new, empty Supabase project.
2. In its SQL Editor, run the files in the order listed in `LIVE` in `tests/build-db.mjs`. Skip `tests/supabase-stand-ins.sql`, which is only for tests.
3. Create the storage buckets `worker-media` (public), `job-photos` and `worker-documents` (both private) if the migrations did not.
4. Restore the data from the latest backup. See “Restoring a daily backup” below.
5. Change `public/config.js`, the `Content-Security-Policy` in `netlify.toml`, `LIVE_DATABASE` in `netlify/lib/server.mts` and the `SUPABASE_*` settings in Netlify to the new project.

## Daily backup

`daily-backup` copies every row of every table and every account at 3:40 am Brisbane time to the private Netlify Blobs store `database-backups`, under `daily/`. That is a different company from Supabase, so losing the database does not lose the copy. Copies older than about 35 days are deleted, but the newest seven always stay. Admin > Settings has **Back up now**. Use it before every database change.

Photos and documents are copied too, under `files/`: each one once, and again when it changes. One that is deleted from the website leaves the backup about 35 days later. If some do not fit in the time Netlify gives, the rest follow the next night and the owner is told. Passwords are not copied. The copy reads one table at a time, so something saved in those few seconds can be in one table and not in another.

### Restoring a daily backup

1. Build a new, empty database as described above.
2. `netlify blobs:list database-backups`, then `netlify blobs:get database-backups daily/NAME.json.gz --output backup.json.gz`.
3. `node tests/restore-backup.mjs backup.json.gz "CONNECTION_STRING"`. It refuses the live database and any database that already has accounts. If one row does not fit, nothing is changed.
4. Put the photos and documents back: `NETLIFY_AUTH_TOKEN=… NETLIFY_SITE_ID=… SUPABASE_SERVICE_ROLE_KEY=… node tests/restore-backup.mjs --files https://NEW.supabase.co`, with the key of the **new** project. It refuses the live one.
5. Everyone keeps their account but chooses a new password with “Forgot password”.
6. Compare payments made after the backup with Stripe. The hourly check fetches what it missed in the last week.

`tests/run.mjs system:backups` makes a backup, restores it to a second database and compares every row. `system:backupOfFiles` does the same for 1,205 files. That database has the account columns of a real Supabase project, but the restore has **not** been tried on a real one. Practise once on a free Supabase project before relying on it.

## Backup by hand (free)

The Free plan has no automatic backups that you can download. This way also keeps the structure and the passwords. You need the free [Supabase command line tool](https://supabase.com/docs/guides/local-development/cli/getting-started) and the connection string from the **Connect** button in Supabase.

```
supabase db dump --db-url "CONNECTION_STRING" -f roles.sql --role-only
supabase db dump --db-url "CONNECTION_STRING" -f schema.sql
supabase db dump --db-url "CONNECTION_STRING" -f data.sql --use-copy --data-only
```

- Check that `data.sql` is not empty and mentions `public.payments`.
- These files hold customers' personal details. Keep them somewhere private and **never add them to this repository, which is public**.
- They do not include photos or documents. Download those from Supabase > Storage.

### Backups of 29 December 2026 to 1 January 2027

Full backups are kept outside Supabase, in this project's private Netlify Blobs store `database-backups`. The newest, `taskmate-database-2027-01-01T1530.zip`, was taken for `6_pay_first.sql`. `taskmate-database-2026-12-31T1318.zip` is from the day before. `taskmate-database-2026-12-30T0356.zip` was taken just before `permissions_and_photo_limits`. Each one holds the structure, every record, the sign-in accounts and the uploaded photos, with instructions for restoring it. They leave out active logins and one-time email links. Each was downloaded again and restored to an empty Postgres 17, and matched the live database. None has been restored to a new Supabase project.

```
netlify blobs:list database-backups
netlify blobs:get database-backups NAME.zip --output NAME.zip
```

## The waiting change

Two changes are waiting. The owner approved update 6 on 1 January 2027, provided live still matches the backup, and did not approve update 7. **Run neither without the owner.**

- `6_pay_first.sql` is needed before anyone can book or pay. `docs/update-6-review.md` lists everything it changes. It was changed on 1 January 2027 so that live payments never open by themselves, so use only the newest copy.
- `7_job_posting_limit.sql` is small and optional. It stops one account from posting more than 10 jobs a day. It can be run before or after update 6.

**On 30 December 2026 the website was published first.** The live database's list of changes did not have this file yet. Until it is run, this is what happens. It was tried on a throwaway copy of the live structure:

- Customers cannot accept a quote or pay for a job that is already finished.
- Refunds from Admin fail, and so does the payment check in Admin > Settings.
- Stripe's messages about job payments are answered with an error. A payment is still recorded, but a worker's share is not taken back after a refund or chargeback. Stripe keeps sending the messages for a few days, and can switch off a webhook that keeps failing.
- No worker is sent money by the new website, because the step that releases it is not there.

Either run the file, or publish the deploy from before it until you are ready to. Running it charges nobody and opens nothing. Live payments stay closed until an administrator approves them in Admin > Settings. Do not use an older copy, including `taskmate-final-update.sql` in the backup store, the version from pull request #17 or any copy from before 1 January 2027: with those, live payments could open by themselves, or the buttons that open and pause live payments and change booking fees fail on Supabase. See "Turning on live payments" in `README.md`.

1. Supabase > SQL Editor > paste the whole file > Run. It is one step: if any line fails, nothing changes. It says DONE at the end. If it says ALREADY DONE, it was run before.
2. Open the website, log in, and open Admin > Overview.
3. Move the file to `supabase/migrations/` with the date in front, so the repository matches the live database.

`2_and_3_together.sql` is still in the folder but has already been run. It only answers ALREADY DONE, so it can be deleted.

The original updates 2 and 3 went live together as `permissions_and_photo_limits`, and update 4 as `gold_membership_protection`. The original update 5 was never run. Its fees and Customer Plus went live as `fixed_booking_fees_and_customer_plus`, and the rest is now in `6_pay_first.sql`. Do not run `taskmate-updates-2-to-5.sql` if you still have it.

## Rollback

- **Website:** publish the previous deploy in Netlify. After update 6, customers cannot book with a website from before 30 December 2026.
- **Database:** run the matching `undo/` file, newest first. This was tested on a restored copy of the live records for 6 and for 2 and 3: the functions, columns, constraints, indexes, access rules, permissions and records were identical to before. `undo/6_pay_first_undo.sql` refuses once someone has paid the new way. The undo file for 5 only puts the 3% fee back, because people may have paid for Customer Plus.
- **Records:** restore from the backup. Only do this if records were damaged, because anything newer than the backup is lost. Compare with Stripe afterwards; the hourly check records payments from the last 7 days again on its own.

## Tests

The tests use Stripe **test mode** and a throwaway database on your own computer. They refuse a live key and never connect to the live database. No real money moves, and emails go to a pretend mail server on the same computer.

You need Node 22 or later, a local Postgres 17 where the `postgres` user can connect without a password, and [PostgREST](https://postgrest.org) (all free). That Postgres also needs [safeupdate](https://github.com/eradman/pg-safeupdate) (`make install`). Supabase uses it to refuse any `UPDATE` or `DELETE` without a `WHERE` that comes from the website, also inside functions, and the tests do the same.

```
npm install && cd tests && npm install && npx playwright install chromium
STRIPE_TEST_KEY=sk_test_… TEST_POSTGRES=postgres://postgres@127.0.0.1:54321/ POSTGREST=/path/to/postgrest node run.mjs
node run.mjs jobs:refunds          # one scenario
node run.mjs database plus system screens:plusPages   # needs no real Stripe key: any text starting with sk_test_ will do
node deployed.mjs https://ADDRESS  # a real deployed address: are the pages these files, and does every server function start?
node preview.mjs                   # sample previews only. Needs no database or Stripe key
```

The tests run with the two waiting changes in place. Everything takes about five minutes. Three scenarios wait about two minutes for Stripe’s own test clock or bank simulation, which cannot be hurried. `jobs:refundRefusedByBank` can take five and a half: Stripe’s test bank took from 2 to 4.5 minutes to refuse a refund. If only that one fails, Stripe had not refused it in time. `jobs:refundRefusedActedOut` checks the same handling without relying on it.
The payout tests need at least one finished test worker account in the Stripe sandbox with the metadata `taskmate_test: 1`. They also use up the sandbox's available balance. If a test says the worker’s share could not be sent, pay the sandbox with the test card `4000000000000077` and run it again.
