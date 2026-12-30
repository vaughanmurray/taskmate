# Database: rebuild, backup, rollback and tests

The live database is the Supabase project `ytlycbkgzlckbsxqkkus` (Free plan).

## What is in the repository

| Folder | What it holds |
|---|---|
| `supabase/baseline/` | The first tables, which were made by hand before TaskMate used migration files. Already live. |
| `supabase/migrations/` | Every change since, in date order. All are live. |
| `supabase/applied/` | Two changes run by hand on 24 December 2026, and how to undo them. |
| `supabase/needs-approval/` | Changes that are written and tested but **not run**. `undo/` has the reverse of each one. |

`tests/build-db.mjs` puts these together in the order they went live. On 28 December 2026 the result was compared with the live database: tables, columns, constraints, indexes, functions, triggers, access rules and permissions. There were no differences. Three changes have gone live since (`payment_safety`, `gold_membership_protection` and `fixed_booking_fees_and_customer_plus`). Their functions and permissions were compared too. `backup_20261229` is a copy of every table from before the last two. It holds personal details, so delete it once launch is settled.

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

## Running a waiting change

Two changes are waiting: 2 and 3. `2_and_3_together.sql` is both in one, with a check that it is the right project. Run that one, or 2 and then 3. Never run 3 before 2: photo uploads would stop working.

The update 5 that was made on 30 December 2026 is not the one from the lost file `taskmate-updates-2-to-5.sql`. If that file turns up, do not run its update 5.

1. Make a backup (above).
2. Supabase > SQL Editor > paste the whole file > Run. Each file runs as one step: if any line fails, nothing changes.
3. Open the website, log in, open Admin > Overview, and open one worker document.
4. If anything is wrong, run the matching file in `undo/`. None of these changes touch records, so undoing loses nothing.
5. Delete `2_and_3_together.sql`. Move the file you ran to `supabase/migrations/` with the date in front, so the repository matches the live database.

The website works before and after each file, so they can be run before or after the website is published.

## Rollback

- **Website:** publish the previous deploy in Netlify. The older website works with the updated database.
- **Database:** run the matching `undo/` file, newest first. This was tested for 1 to 4: the database was identical to how it started. The undo file for 5 only puts the 3% fee back. Customer Plus stays, because people may have paid for it.
- **Records:** restore from the backup. Only do this if records were damaged, because anything newer than the backup is lost. Compare with Stripe afterwards; the hourly check records payments from the last 7 days again on its own.

## Tests

The tests use Stripe **test mode** and a throwaway database on your own computer. They refuse a live key and never connect to the live database. No real money moves.

You need Node 22 or later, a local Postgres 17 where the `postgres` user can connect without a password, and [PostgREST](https://postgrest.org) (all free).

```
npm install && cd tests && npm install && npx playwright install chromium
STRIPE_TEST_KEY=sk_test_… TEST_POSTGRES=postgres://postgres@127.0.0.1:54321/ POSTGREST=/path/to/postgrest node run.mjs
node run.mjs --before-approval     # the database without the waiting changes
node run.mjs jobs:refunds          # one scenario
node run.mjs database plus          # needs no real Stripe key: any text starting with sk_test_ will do
```

Everything takes about three minutes. Three scenarios wait about two minutes for Stripe’s own test clock or bank simulation, which cannot be hurried.
The payout tests need at least one finished test worker account in the Stripe sandbox with the metadata `taskmate_test: 1`.
