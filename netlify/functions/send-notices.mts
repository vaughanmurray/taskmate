import type { Config, Context } from '@netlify/functions'
import { database, isMainProject } from '../lib/server.mts'
import { sendNotices } from '../lib/notices.mts'
import { alertOwner, health, watched } from '../lib/status.mts'

/** Emails people about quotes, messages, bookings and payments, and tells the owner if another scheduled job has stopped. */
export default async (_req: Request, context: Context) => {
  if (!isMainProject(context)) return
  await watched('notices', 'Sending emails', async () => { console.log(`Sent ${await sendNotices(database())} emails`) })
  // A job that never starts cannot report itself, so this one watches the others. One that never ran is new, not late.
  const late = (await health().catch(() => [])).filter((x) => x.late)
  if (late.length) await alertOwner('late', 'a scheduled job has stopped', late.map((x) => `${x.job} last ran at ${x.lastRun}.`))
}

export const config: Config = { schedule: '*/5 * * * *' }
