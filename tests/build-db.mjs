// Builds TaskMate's whole database from the files in supabase/, in the order they went live. See docs/database.md.
//   node build-db.mjs postgres://user@localhost:5432/empty_database [--stop-before-approval]
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const root = path.join(import.meta.dirname, '..')
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const migrations = fs.readdirSync(path.join(root, 'supabase/migrations')).sort().map((f) => `supabase/migrations/${f}`)
const byHand = ['supabase/applied/one_account_step_1_before_publishing.sql', 'supabase/applied/one_account_step_2_after_publishing.sql']

/** Everything already on the live database, oldest first. The two files run by hand belong between two migrations. */
export const LIVE = ['supabase/baseline/original_tables.sql',
  ...migrations.filter((f) => f < 'supabase/migrations/20261227'), ...byHand, ...migrations.filter((f) => f >= 'supabase/migrations/20261227')]
/** Written and tested, but waiting for the owner's approval. */
export const WAITING = ['supabase/needs-approval/2_tidy_permissions.sql', 'supabase/needs-approval/3_photo_limits_and_deletion.sql',
  'supabase/needs-approval/4_gold_membership_protection.sql', 'supabase/needs-approval/5_pay_first_and_customer_plus.sql']

export async function runFiles(url, files, quiet = true) {
  const db = new pg.Client(url)
  await db.connect()
  try {
    for (const file of files) {
      await db.query('reset all')
      await db.query(read(file)).catch((error) => { throw new Error(`${file}: ${error.message}`) })
      if (!quiet) console.log('ok', file)
    }
  } finally { await db.end() }
}

export async function build(url, { waiting = true, quiet = false } = {}) {
  const db = new pg.Client(url)
  await db.connect()
  const { rows } = await db.query("select count(*)::int n from pg_tables where schemaname = 'public'").finally(() => db.end())
  if (rows[0].n) throw new Error('This database is not empty. Nothing was changed.')
  await runFiles(url, ['tests/supabase-stand-ins.sql', ...LIVE, ...(waiting ? WAITING : [])], quiet)
}

if (process.argv[1] === import.meta.filename) await build(process.argv[2], { waiting: !process.argv.includes('--stop-before-approval') })
