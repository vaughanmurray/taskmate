import type { Config, Context } from '@netlify/functions'
import { database, isMainProject, run } from '../lib/server.mts'
import { watched } from '../lib/status.mts'

/** Daily performance review: upgrades, grace periods and tier changes for every worker. */
export default async (_req: Request, context: Context) => {
  if (!isMainProject(context)) return
  await watched('tier-review', 'The daily worker review', async () => {
    console.log(`Reviewed ${await run(database().rpc('svc_review_all_workers'))} workers`)
  })
}

// 16:00 UTC is 2:00 am in Brisbane.
export const config: Config = { schedule: '0 16 * * *' }
