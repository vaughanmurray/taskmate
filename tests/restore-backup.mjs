// Puts a daily backup into a NEW, empty TaskMate database. It never touches the live one. See "Restoring a backup" in docs/database.md.
//   node restore-backup.mjs backup.json.gz postgres://…      the database must already be built with build-db.mjs or the files in supabase/
//   node restore-backup.mjs --files https://NEW.supabase.co  afterwards, the photos and documents. Needs NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID and the new project's SUPABASE_SERVICE_ROLE_KEY.
import fs from 'node:fs'
import { gunzipSync } from 'node:zlib'
import pg from 'pg'
import { createClient } from '@supabase/supabase-js'
import { getStore } from '@netlify/blobs'

const LIVE = 'ytlycbkgzlckbsxqkkus'
const name = (text) => `"${text.replaceAll('"', '""')}"`

export async function restore(file, url) {
  if (url.includes(LIVE)) throw new Error('This is the live database. A backup is only ever put into a new one. Nothing was changed.')
  const { tables, users, madeAt } = JSON.parse(gunzipSync(file).toString())
  const db = new pg.Client(url)
  await db.connect()
  try {
    // The address can be written in other ways, so what is inside decides: a database in use is never written over.
    const { rows: [{ n }] } = await db.query('select (select count(*) from auth.users)::int + (select count(*) from public.profiles)::int + (select count(*) from public.jobs)::int as n')
    if (n) throw new Error('This database already has accounts in it. Nothing was changed.')
    await db.query('begin')
    await db.query("set local session_replication_role = replica") // The rows are put back as they were, so nothing may react to them.
    const columns = async (schema, table) => (await db.query(
      `select column_name as c, data_type as t from information_schema.columns where table_schema = $1 and table_name = $2 and is_generated = 'NEVER'`, [schema, table])).rows
    const put = async (schema, table, rows) => {
      if (!rows.length) return
      const have = await columns(schema, table)
      if (!have.length) throw new Error(`The new database has no table ${schema}.${table}. Build it first.`)
      const extra = Object.keys(rows[0]).filter((c) => !have.some((x) => x.c === c))
      const { rows: generated } = await db.query(`select column_name as c from information_schema.columns where table_schema = $1 and table_name = $2 and is_generated = 'ALWAYS'`, [schema, table])
      const lost = extra.filter((c) => !generated.some((g) => g.c === c))
      if (lost.length) throw new Error(`The new database has no ${table}.${lost[0]}. Build it with the same updates as the old one.`)
      const list = have.filter((x) => x.c in rows[0]).map((x) => name(x.c)).join(', ')
      await db.query(`insert into ${schema}.${name(table)} (${list}) overriding system value select ${list} from jsonb_populate_recordset(null::${schema}.${name(table)}, $1::jsonb)`, [JSON.stringify(rows)])
    }
    const auth = (await columns('auth', 'users')).map((x) => x.c)
    // Supabase cannot read an account whose unused codes are empty instead of blank, and needs these three to let people log in.
    const fixed = { instance_id: '00000000-0000-0000-0000-000000000000', aud: 'authenticated', role: 'authenticated', encrypted_password: '', confirmation_token: '', recovery_token: '',
      email_change: '', email_change_token_new: '', email_change_token_current: '', phone_change: '', phone_change_token: '', reauthentication_token: '', is_sso_user: false, is_anonymous: false }
    const only = (row) => Object.fromEntries(Object.entries(row).filter(([c]) => auth.includes(c)))
    await put('auth', 'users', users.map((u) => only({ ...fixed, updated_at: u.created_at, ...u })))
    if ((await columns('auth', 'identities')).length) {
      await put('auth', 'identities', users.map((u) => ({ id: u.id, provider_id: u.id, user_id: u.id, provider: 'email', identity_data: { sub: u.id, email: u.email, email_verified: Boolean(u.email_confirmed_at) },
        created_at: u.created_at, updated_at: u.created_at })))
    }
    // The updates themselves add a few rows, such as the prices, so each table is emptied before its own rows go in.
    for (const table of Object.keys(tables)) await db.query(`delete from public.${name(table)} where true`)
    for (const [table, rows] of Object.entries(tables)) await put('public', table, rows)
    const { rows: numbered } = await db.query(`select table_name as t, column_name as c from information_schema.columns where table_schema = 'public' and (is_identity = 'YES' or column_default like 'nextval(%')`)
    for (const { t, c } of numbered) await db.query(`select setval(pg_get_serial_sequence('public.${name(t)}', '${c}'), coalesce(max(${name(c)}), 1), max(${name(c)}) is not null) from public.${name(t)}`)
    for (const [table, rows] of Object.entries(tables)) {
      const { rows: [{ n: now }] } = await db.query(`select count(*)::int as n from public.${name(table)}`)
      if (now !== rows.length) throw new Error(`${table} has ${now} rows instead of ${rows.length}. Nothing was changed.`)
    }
    await db.query('commit')
  } catch (error) { await db.query('rollback').catch(() => {}); throw error } finally { await db.end() }
  return { madeAt, rows: Object.values(tables).reduce((n, t) => n + t.length, 0), users: users.length }
}

/** Puts every photo and document back in its place. Ones that were deleted from the website before the backup stay deleted. */
export async function restoreFiles(store, url, key) {
  if (url.includes(LIVE)) throw new Error('This is the live project. A backup is only ever put into a new one. Nothing was changed.')
  const db = createClient(url, key, { auth: { persistSession: false } }), index = await store.get('files/index.json', { type: 'json' })
  if (!index) throw new Error('There is no backup of the photos.')
  const wanted = Object.entries(index).filter(([, x]) => !x.gone)
  for (const [name, { type }] of wanted) {
    const file = await store.get('files/' + name, { type: 'arrayBuffer' }), [bucket, ...path] = name.split('/')
    if (!file) throw new Error(`${name} is missing from the backup.`)
    const { error } = await db.storage.from(bucket).upload(path.join('/'), file, { contentType: type, upsert: true })
    if (error) throw new Error(`${name}: ${error.message}`)
  }
  return wanted.length
}

if (process.argv[1] === import.meta.filename && process.argv[2] === '--files') {
  const store = getStore({ name: 'database-backups', siteID: process.env.NETLIFY_SITE_ID, token: process.env.NETLIFY_AUTH_TOKEN })
  console.log(`Put back ${await restoreFiles(store, process.argv[3], process.env.SUPABASE_SERVICE_ROLE_KEY)} photos and documents.`)
} else if (process.argv[1] === import.meta.filename) {
  const done = await restore(fs.readFileSync(process.argv[2]), process.argv[3])
  console.log(`Put back ${done.rows} rows and ${done.users} accounts from ${done.madeAt}. Everyone chooses a new password with “Forgot password”.`)
}
