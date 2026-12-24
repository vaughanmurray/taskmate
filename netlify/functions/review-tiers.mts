import type { Config } from '@netlify/functions'
import { database, run } from '../lib/server.mts'

/** Daily performance review: upgrades, grace periods and tier changes for every worker. */
export default async () => {
  const reviewed = await run(database().rpc('svc_review_all_workers'))
  console.log(`Reviewed ${reviewed} workers`)
}

// 16:00 UTC is 2:00 am in Brisbane.
export const config: Config = { schedule: '0 16 * * *' }
