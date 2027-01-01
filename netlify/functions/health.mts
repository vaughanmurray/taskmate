import type { Config } from '@netlify/functions'
import { health } from '../lib/status.mts'

/** For an outside monitor: 200 when every scheduled job has worked recently, 503 when one has not. It shows no names, numbers or settings. */
export default async () => {
  const jobs = await health().catch((error) => { console.error('Health', error); return null })
  const ok = Boolean(jobs?.every((x) => x.ok))
  return Response.json({ ok, jobs: jobs?.map(({ job, ok }) => ({ job, ok })) ?? [] }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}

export const config: Config = { path: '/api/health' }
