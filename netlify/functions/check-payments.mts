import type { Config, Context } from '@netlify/functions'
import { database, isMainProject, requireSameMode, run, stripeClient } from '../lib/server.mts'
import { catchUp, recordJobPayment, syncPayouts } from '../lib/payments.mts'
import { refreshAccount } from '../lib/connect.mts'
import { catchUpInvoices } from '../lib/membership.mts'

/** Hourly safety net: finds payments a webhook missed, retries anything that failed, and records bank payouts to workers. */
export default async (_req: Request, context: Context) => {
  if (!isMainProject(context)) return
  const db = database()
  const { stripe, livemode } = stripeClient()
  await requireSameMode(db, livemode)
  const attempt = async (what: string, work: () => Promise<unknown>) => {
    try { await work() } catch (error) { console.error('Payment check', what, error) }
  }

  const waiting = await run(
    db.from('payments').select('id, stripe_checkout_session_id').eq('status', 'pending').eq('livemode', livemode)
      .not('stripe_checkout_session_id', 'is', null).order('updated_at', { ascending: false }).limit(50),
  )
  for (const row of waiting) {
    await attempt(row.id, async () => recordJobPayment(stripe, db, await stripe.checkout.sessions.retrieve(row.stripe_checkout_session_id)))
  }

  const stuck = await run(
    db.from('payments').select('id, stripe_payment_intent_id').not('attention', 'is', null).eq('status', 'paid').eq('livemode', livemode).limit(50),
  )
  for (const row of stuck) await attempt(row.id, () => catchUp(stripe, db, row.stripe_payment_intent_id, true))

  // Stripe retries a failed renewal for weeks, so look back over a month.
  await attempt('memberships', () => catchUpInvoices(stripe, db, { created: { gte: Math.floor(Date.now() / 1000) - 35 * 86400 } }))

  const accounts = await run(
    db.from('stripe_accounts').select('worker_id').eq('livemode', livemode).order('updated_at').limit(50),
  )
  for (const row of accounts) {
    await attempt(row.worker_id, async () => {
      const account = await refreshAccount(stripe, db, row.worker_id, livemode)
      if (account) await syncPayouts(stripe, db, row.worker_id, account.id, livemode)
    })
  }
  console.log(`Checked ${waiting.length} waiting payments, ${stuck.length} retries and ${accounts.length} payout accounts`)
}

export const config: Config = { schedule: '20 * * * *' }
