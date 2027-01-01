import type { Config, Context } from '@netlify/functions'
import { backup, removeOld } from '../lib/backup.mts'
import { isMainProject } from '../lib/server.mts'
import { watched } from '../lib/status.mts'

/** Copies the whole database to Netlify every night, so losing the database does not mean losing the business. See docs/database.md for how to restore one. */
export default async (_req: Request, context: Context) => {
  if (!isMainProject(context)) return
  await watched('daily-backup', 'The daily backup', async () => {
    const made = await backup()
    console.log(`Backed up ${made.rows} rows from ${made.tables} tables and ${made.users} accounts to ${made.name}. Removed ${await removeOld()} old backups.`)
  })
}

// 17:40 UTC is 3:40 am in Brisbane.
export const config: Config = { schedule: '40 17 * * *' }
