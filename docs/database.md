# Database: rebuild, backup, rollback and tests

The live database is the Supabase project `ytlycbkgzlckbsxqkkus` (Free plan).

## What is in the repository

| Folder | What it holds |
|---|---|
| `supabase/baseline/` | The first tables, which were made by hand before TaskMate used migration files. Already live. |
| `supabase/migrations/` | Every change since, in date order. All are live. |
| `supabase/applied/` | Two changes run by hand on 24 December 2026, and how to undo them. |
| `supabase/needs-approval/` | Changes that are written and tested but **not run**. `undo/` has the reverse of each one. |

`tests/build-db.mjs` puts these together in the order they went live. On 28 December 2026 the result was compared with the live database: tables, columns, constraints, indexes, functions, triggers, access rules and permissions. There were no differences.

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

### Backup of 29 December 2026

A full backup taken before the waiting changes is kept outside Supabase, in this project's private Netlify Blobs store `database-backups`. It holds the structure, every record, the sign-in accounts and the uploaded photos, with instructions for restoring it. It leaves out active logins and one-time email links. It was downloaded again and restored to an empty Postgres 17, and matched the live database. It has not been restored to a new Supabase project.

```
netlify blobs:list database-backups
netlify blobs:get database-backups NAME.zip --output NAME.zip
```

## Running a waiting change

Do one file at a time, in number order, at a quiet time.

1. Make a backup (above).
2. Supabase > SQL Editor > paste the whole file > Run. Each file runs as one step: if any line fails, nothing changes.
3. Open the website, log in, open Admin > Overview, and open one worker document.
4. If anything is wrong, run the matching file in `undo/`. Files 2 to 4 do not touch records, so undoing them loses nothing. File 5 can be undone until someone uses the new payments or Customer Plus. After that its undo file refuses.
5. Move the file to `supabase/migrations/` with the date in front, so the repository matches the live database.

File 1 was run on 29 December 2026 and is now in `supabase/migrations/`. The same database store that holds the backup has `taskmate-updates-2-to-5.sql`, which runs the other four as one step.

The website works before and after files 2 to 4. **File 5 must be run before the website that goes with it is published**, because that website needs its booking fees. The earlier website keeps working after file 5, except that quotes cannot be booked while live payments are off.

## Rollback

- **Website:** publish the previous deploy in Netlify. The older website works with the updated database, but customers cannot book with it after file 5.
- **Database:** run the matching `undo/` file, newest first. This was tested: after each undo file the functions, columns, constraints, indexes, access rules and permissions were identical to before.
- **Records:** restore from the backup. Only do this if records were damaged, because anything newer than the backup is lost. Compare with Stripe afterwards; the hourly check records payments from the last 7 days again on its own.

## Tests

The tests use Stripe **test mode** and a throwaway database on your own computer. They refuse a live key and never connect to the live database. No real money moves.

You need Node 22 or later, a local Postgres 17 where the `postgres` user can connect without a password, and [PostgREST](https://postgrest.org) (all free).

```
npm install && cd tests && npm install && npx playwright install chromium
STRIPE_TEST_KEY=sk_test_… TEST_POSTGRES=postgres://postgres@127.0.0.1:54321/ POSTGREST=/path/to/postgrest node run.mjs
node run.mjs jobs:refunds          # one scenario
```

The website and these tests need all the waiting changes. Everything takes about three minutes. Three scenarios wait about two minutes for Stripe’s own test clock or bank simulation, which cannot be hurried.
The payout tests need at least one finished test worker account in the Stripe sandbox with the metadata `taskmate_test: 1`. They also use up the sandbox's available balance. If a test says the worker’s share could not be sent, pay the sandbox with the test card `4000000000000077` and run it again.
