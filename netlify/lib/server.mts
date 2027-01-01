import Stripe from 'stripe'
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js'
import type { Context } from '@netlify/functions'
import { alertOwner } from './status.mts'

/** An error whose message is safe to show to the person using the site. */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

/** The Supabase project that holds real customers. Only the published website may open it. */
const LIVE_DATABASE = 'ytlycbkgzlckbsxqkkus'
/** Previews and branch deploys. Unknown counts as published, so a missing value can never stop real payments. */
const isPreview = () => (Netlify.context?.deploy?.context ?? 'production') !== 'production'

export function database(): SupabaseClient {
  const url = Netlify.env.get('SUPABASE_URL')
  const key = Netlify.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!url || !key) throw new HttpError(503, 'The account service is not set up yet.')
  if (isPreview() && url.includes(LIVE_DATABASE)) {
    throw new HttpError(503, 'This is a preview. It is not connected to real TaskMate accounts.')
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** Live keys are refused until STRIPE_LIVE_APPROVED is set to "true" on purpose, and always outside the published website. */
export function stripeClient(): { stripe: Stripe; livemode: boolean } {
  const key = Netlify.env.get('STRIPE_SECRET_KEY')
  if (!key) throw new HttpError(503, 'Payments are not set up yet.')
  const livemode = /^(sk|rk)_live_/.test(key)
  if (livemode && Netlify.env.get('STRIPE_LIVE_APPROVED') !== 'true') {
    throw new HttpError(503, 'Live payments have not been approved yet.')
  }
  // Previews share this project's settings, so without this a test on a preview could charge a real card.
  if (livemode && isPreview()) {
    throw new HttpError(503, 'Live payments only work on the published TaskMate website, not on a preview.')
  }
  return { stripe: new Stripe(key, { maxNetworkRetries: 2 }), livemode }
}

/** Test and live records never mix: the key and the database must be in the same mode. */
export async function requireSameMode(db: SupabaseClient, livemode: boolean) {
  const settings = await run(db.from('platform_settings').select('stripe_livemode').single())
  if (settings.stripe_livemode !== livemode) {
    throw new HttpError(503, 'Payments are paused while TaskMate switches payment mode.')
  }
}

/** Real money only moves while live payments are open. An administrator can pause them in Admin > Settings. Test payments are never held up by this. */
export async function paymentsOpen(db: SupabaseClient, livemode: boolean) {
  if (!livemode) return true
  return Boolean((await run(db.from('platform_settings').select('live_approved_at').single())).live_approved_at)
}

/** Refuses anything that would charge a real card. Refunds and cancellations never call this. */
export async function requirePaymentsOpen(db: SupabaseClient, livemode: boolean) {
  if (!(await paymentsOpen(db, livemode))) throw new HttpError(503, 'Online payments are not open yet. You have not been charged.')
}

/** Each person has one saved Stripe record. Going live replaces a test one, but testing must never replace a live one. */
export async function protectLive(db: SupabaseClient, table: 'stripe_accounts' | 'stripe_customers', column: 'worker_id' | 'user_id', userId: string, livemode: boolean) {
  if (livemode) return
  const saved = await run(db.from(table).select('livemode').eq(column, userId).maybeSingle())
  if (saved?.livemode) throw new HttpError(409, 'This account is already set up for live payments, so it cannot be used for testing.')
}

export async function run<T>(query: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<NonNullable<T>> {
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return data as NonNullable<T>
}

/** The one Netlify project that runs scheduled work. Any other project built from this repository skips it. */
const MAIN_PROJECT = '88921930-563c-4b58-b327-33907f027933' // taskmate-8ege

export function isMainProject(context: Context) {
  const project = context.site?.id
  if (!project || project === MAIN_PROJECT) return true
  console.log(`Skipped: ${context.site.name ?? project} is not the main TaskMate project`)
  return false
}

export type Profile = { id: string; display_name: string; role: string; suspended_at: string | null }

/** Suspended accounts are refused, except where the caller lets them in to stop being charged. */
export async function requireUser(req: Request, db: SupabaseClient, suspendedToo = false): Promise<{ user: User; profile: Profile }> {
  const token = req.headers.get('authorization')?.replace(/^Bearer /i, '')
  if (!token) throw new HttpError(401, 'Please log in first.')
  const { data, error } = await db.auth.getUser(token)
  if (error || !data.user) throw new HttpError(401, 'Your session has ended. Please log in again.')
  const profile = await run(
    db.from('profiles').select('id, display_name, role, suspended_at').eq('id', data.user.id).maybeSingle(),
  )
  if (!profile) throw new HttpError(403, 'Your profile is missing. Please contact TaskMate support.')
  if (profile.suspended_at && !suspendedToo) throw new HttpError(403, 'This account is suspended. Please contact TaskMate support.')
  return { user: data.user, profile }
}

export async function requireWorker(req: Request, db: SupabaseClient) {
  const found = await requireUser(req, db)
  if (!['worker', 'both'].includes(found.profile.role)) throw new HttpError(403, 'Activate worker access on your account first.')
  return found
}

export async function requireCustomer(req: Request, db: SupabaseClient) {
  const found = await requireUser(req, db)
  if (!['customer', 'both'].includes(found.profile.role)) throw new HttpError(403, 'Activate customer access on your account first.')
  return found
}

export async function requireAdmin(req: Request, db: SupabaseClient) {
  const found = await requireUser(req, db)
  const admin = await run(db.from('admin_users').select('user_id').eq('user_id', found.user.id).maybeSingle())
  if (!admin) throw new HttpError(403, 'Administrator access required.')
  return found
}

export function endpoint(fn: (req: Request, context: Context) => Promise<unknown>) {
  return async (req: Request, context: Context) => {
    const headers = { 'Cache-Control': 'no-store' }
    try {
      return Response.json((await fn(req, context)) ?? { ok: true }, { headers })
    } catch (error) {
      if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status, headers })
      const { pathname } = new URL(req.url)
      console.error(pathname, error)
      // People still get their answer straight away. The email goes out after it.
      const told = alertOwner('error' + pathname, 'something broke on the website', [`The website could not finish a request to ${pathname}.`, String(error).slice(0, 300), 'If it keeps happening, look at the function logs in Netlify.'])
      if (context.waitUntil) context.waitUntil(told)
      return Response.json({ error: 'Something went wrong. Please try again.' }, { status: 500, headers })
    }
  }
}
