import { getStore } from '@netlify/blobs'
import { mailbox } from './email.mts'

/** When each scheduled job last worked, and what the owner was already told. Kept outside the database, so it still works when that does not. */
const store = () => getStore({ name: 'taskmate-status', consistency: 'strong' })
export const read = async <T,>(key: string) => (await store().get(key, { type: 'json' })) as T | null
export const write = async (key: string, value: unknown) => { await store().setJSON(key, value) }

const HOUR = 3_600_000
/** How long each job may be silent before something is wrong. */
export const JOBS = { 'hourly-check': 2.5, notices: 0.5, 'daily-backup': 30, 'tier-review': 26 } as const
export type Job = keyof typeof JOBS
type Beat = { at: string; ok: boolean }

export async function health(now = Date.now()) {
  const beats = await Promise.all((Object.keys(JOBS) as Job[]).map(async (job) => [job, await read<Beat>('beat/' + job)] as const))
  return beats.map(([job, beat]) => {
    const late = Boolean(beat) && now - Date.parse(beat!.at) > JOBS[job] * HOUR
    return { job, lastRun: beat?.at ?? null, late, ok: Boolean(beat?.ok) && !late }
  })
}

/** Emails the owner about a problem, at most once a day for each one. It never throws, so an alert can never stop the work. */
export async function alertOwner(key: string, subject: string, lines: string[], page = 'admin') {
  console.error('ALERT', subject, lines.join(' | '))
  try {
    const last = await read<string>('alert/' + key)
    if (last && Date.now() - Date.parse(last) < 24 * HOUR) return false
    const mail = mailbox()
    if (!mail) return false
    try { await mail.toOwner({ subject: 'TaskMate needs attention: ' + subject, lines, link: ['Open Admin', page] }) } finally { mail.close() }
    await write('alert/' + key, new Date().toISOString())
    return true
  } catch (error) { console.error('The alert was not sent', error); return false }
}

/** Runs a scheduled job, writes down that it ran, and tells the owner if it failed. "work" returns the problems it got past. */
export async function watched(job: Job, name: string, work: () => Promise<string[] | void>) {
  let problems: string[]
  try { problems = (await work()) ?? [] } catch (error) {
    console.error(name, error)
    problems = [error instanceof Error ? error.message : String(error)]
  }
  await write('beat/' + job, { at: new Date().toISOString(), ok: !problems.length } satisfies Beat).catch((error) => console.error('Status', error))
  if (problems.length) await alertOwner(job, `${name} had a problem`, [`${name} ran but something did not work. TaskMate tries again by itself.`, ...problems.slice(0, 10)])
  return problems
}
