import { getStore } from '@netlify/blobs'
import { gzipSync } from 'node:zlib'
import { database } from './server.mts'

const KEEP_DAYS = 35
const PAGE = 1000
/** Private. Other files in this store were made by hand, so only names that start with this are ever removed. */
const FOLDER = 'daily/'
const store = () => getStore({ name: 'database-backups', consistency: 'strong' })

/** Every table the website has, with the columns that put its rows in a fixed order. Asking the database means a new table is never forgotten. */
async function tables() {
  const key = Netlify.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const answer = await fetch(Netlify.env.get('SUPABASE_URL') + '/rest/v1/', { headers: { apikey: key, authorization: 'Bearer ' + key } })
  if (!answer.ok) throw new Error(`The list of tables could not be read (${answer.status}).`)
  const { definitions } = (await answer.json()) as { definitions: Record<string, { properties: Record<string, { description?: string; type?: string; format?: string }> }> }
  return Object.entries(definitions).map(([name, { properties }]) => {
    const keys = Object.entries(properties).filter(([, x]) => x.description?.includes('<pk')).map(([column]) => column)
    return { name, order: keys.length ? keys : Object.entries(properties).filter(([, x]) => !/json|\[\]/.test(x.format ?? '')).map(([column]) => column) }
  })
}

/** Saves every row and every account. Passwords are not included: after a restore people choose a new one. Photos and documents are not included either. */
export async function backup(now = new Date()) {
  const db = database()
  const all: Record<string, unknown[]> = {}
  const list = await tables()
  for (const name of ['profiles', 'jobs', 'bookings', 'payments']) if (!list.some((t) => t.name === name)) throw new Error(`The table ${name} is missing from the backup.`)
  await Promise.all(list.map(async ({ name, order }) => {
    const rows: unknown[] = all[name] = []
    for (;;) {
      let query = db.from(name).select('*').range(rows.length, rows.length + PAGE - 1)
      for (const column of order) query = query.order(column)
      const { data, error } = await query
      if (error) throw new Error(`${name}: ${error.message}`)
      rows.push(...data)
      if (data.length < PAGE) return
    }
  }))
  const users: object[] = []
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: PAGE })
    if (error) throw new Error('Accounts: ' + error.message)
    users.push(...data.users.map((u) => ({ id: u.id, email: u.email, email_confirmed_at: u.email_confirmed_at ?? null, created_at: u.created_at, raw_user_meta_data: u.user_metadata, raw_app_meta_data: u.app_metadata })))
    if (data.users.length < PAGE) break
  }
  const name = FOLDER + now.toISOString().slice(0, 16).replace(':', '') + '.json.gz'
  const rows = Object.values(all).reduce((n, t) => n + t.length, 0)
  const file = new Uint8Array(gzipSync(JSON.stringify({ madeAt: now.toISOString(), tables: all, users })))
  await store().set(name, new Blob([file]), { metadata: { rows, users: users.length } })
  // Read back, so a backup only counts once it is really there.
  const saved = await store().get(name, { type: 'arrayBuffer' })
  if (!saved || Buffer.compare(new Uint8Array(saved), file)) throw new Error('The backup was not saved correctly.')
  return { name, rows, users: users.length, bytes: file.length, tables: list.length }
}

export async function backups() {
  const { blobs } = await store().list({ prefix: FOLDER })
  return blobs.map((b) => b.key).sort().reverse()
}

/** Older daily backups go, which also removes what people asked TaskMate to delete. The newest seven always stay. */
export async function removeOld(now = Date.now()) {
  const limit = FOLDER + new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 16).replace(':', '')
  const old = (await backups()).slice(7).filter((name) => name < limit)
  for (const name of old) await store().delete(name)
  return old.length
}
