import type { Config, Context } from '@netlify/functions'
import { database, run } from '../lib/server.mts'

/** The one Netlify project that runs the daily review. Any other project built from this repository skips it. */
const MAIN_PROJECT = '88921930-563c-4b58-b327-33907f027933' // taskmate-8ege

/** Daily performance review: upgrades, grace periods and tier changes for every worker. */
export default async (_req: Request, context: Context) => {
  const project = context.site?.id
  if (project && project !== MAIN_PROJECT) {
    console.log(`Skipped: ${context.site.name ?? project} is not the main TaskMate project`)
    return
  }
  const reviewed = await run(database().rpc('svc_review_all_workers'))
  console.log(`Reviewed ${reviewed} workers`)
}

// 16:00 UTC is 2:00 am in Brisbane.
export const config: Config = { schedule: '0 16 * * *' }
