import type { Config, Context } from '@netlify/functions'
import { backup, backupFiles, removeOld } from '../lib/backup.mts'
import { isMainProject } from '../lib/server.mts'
import { watched } from '../lib/status.mts'

/** Copies the whole database, and every new photo and document, to Netlify every night, so losing the database does not mean losing the business. See docs/database.md for how to restore one. */
export default async (_req: Request, context: Context) => {
  if (!isMainProject(context)) return
  await watched('daily-backup', 'The daily backup', async () => {
    const until = Date.now() + 20_000 // Netlify stops a scheduled function after 30 seconds.
    const made = await backup()
    console.log(`Backed up ${made.rows} rows from ${made.tables} tables and ${made.users} accounts to ${made.name}. Removed ${await removeOld()} old backups.`)
    const { files, copied, waiting } = await backupFiles(() => Date.now() < until)
    console.log(`Copied ${copied} of ${files} photos and documents.`)
    return waiting ? [`${waiting} photos or documents are not in the backup yet. TaskMate copies more every night.`] : []
  })
}

// 17:40 UTC is 3:40 am in Brisbane.
export const config: Config = { schedule: '40 17 * * *' }
