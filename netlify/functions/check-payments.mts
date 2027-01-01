import type { Config, Context } from '@netlify/functions'
import { database, isMainProject, requireSameMode, run, stripeClient } from '../lib/server.mts'
import { catchUp, closeCheckout, recordJobPayment, settleBooking, syncPayouts } from '../lib/payments.mts'
import { refreshAccount } from '../lib/connect.mts'
import { catchUpEvents } from '../lib/events.mts'
import { alertOwner, watched } from '../lib/status.mts'
import { catchUpInvoices, stopRenewals } from '../lib/membership.mts'

const HOUR = 3_600_000
/** Netlify stops scheduled work after 30 seconds. No new step starts after this, so the last one can finish. */
const STOP_AFTER = 20_000
/** Missed messages stop here, so a long backlog can never keep refunds and worker payments waiting. What is left is handled an hour later. */
const MESSAGES_UNTIL = 10_000

/**
 * Hourly safety net: finds anything a webhook missed, retries what failed, and records bank payouts to workers.
 * The most important work comes first. Anything there was no time for is first in line an hour later.
 */
export default async (_req: Request, context: Context) => {
  if (isMainProject(context)) await watched('hourly-check', 'The hourly payment check', check)
}

/** Returns what went wrong, for the owner. One problem never stops the rest of the work. */
async function check() {
  const problems: string[] = []
  const started = Date.now()
  const hasTime = () => Date.now() - started < STOP_AFTER
  const db = database()
  const { stripe, livemode } = stripeClient()
  await requireSameMode(db, livemode)
  // Once a day, at 3:20 am in Brisbane, it looks further back.
  const daily = new Date().getUTCHours() === 17
  const ago = (hours: number) => new Date(started - hours * HOUR).toISOString()

  const attempt = async (what: string, work: () => Promise<unknown>) => {
    try { return await work() } catch (error) {
      console.error('Payment check', what, error)
      problems.push(`${what}: ${error instanceof Error ? error.message : error}`)
    }
  }
  /** A few at a time: quicker than one by one, and well under Stripe's limits. Returns how many were reached. */
  const each = async <T,>(rows: T[], what: (row: T) => string, work: (row: T) => Promise<unknown>) => {
    let next = 0
    const lane = async () => {
      while (next < rows.length && hasTime()) {
        const row = rows[next++]
        await attempt(what(row), () => work(row))
      }
    }
    await Promise.all([lane(), lane(), lane(), lane()])
    return next
  }

  // Switches the fixed booking fees on once, if that has never been decided. After that it does nothing, so switching them off on purpose is kept.
  await attempt('booking fees', () => run(db.rpc('svc_use_fixed_fees')))

  // 1. Refunds, chargebacks, payments and memberships whose message never arrived.
  const missed = await attempt('missed events', () => catchUpEvents(stripe, db, daily ? 7 * 24 : 3, () => Date.now() - started < MESSAGES_UNTIL))
  // Nothing is lost, but it means Stripe's messages are not reaching the website by themselves.
  if (missed) await alertOwner('missed-events', 'messages from Stripe are arriving late', [`${missed} message${missed === 1 ? '' : 's'} from Stripe had to be fetched by the hourly check. They have all been handled.`, 'If you get this again tomorrow, open Settings in Admin and check the webhook.'])

  // 2. Worker money that could not be moved last time.
  const stuck = await run(
    db.from('payments').select('id, stripe_payment_intent_id').not('attention', 'is', null).eq('status', 'paid').eq('livemode', livemode).order('updated_at').limit(50),
  )
  await each(stuck, (row) => row.id, (row) => catchUp(stripe, db, row.stripe_payment_intent_id, true))

  // 3. Refunds that are owed, and workers whose job is confirmed done. Usually this already happened when the button was pressed.
  const due = (await attempt('money due', () => run(db.rpc('svc_money_due', { p_livemode: livemode }))) ?? []) as { id: string }[]
  await each(due, (row) => row.id, (row) => settleBooking(stripe, db, row.id))

  // 4. Checkouts still open. Stripe closes them after a day, so older ones can never be paid.
  const waiting = await run(
    db.from('payments').select('id, stripe_checkout_session_id').eq('status', 'pending').eq('livemode', livemode)
      .not('stripe_checkout_session_id', 'is', null).gte('updated_at', ago(48)).order('updated_at', { ascending: false }).limit(50),
  )
  await each(waiting, (row) => row.id, async (row) => recordJobPayment(stripe, db, await stripe.checkout.sessions.retrieve(row.stripe_checkout_session_id)))

  // 5. Quotes that were chosen a day ago and never paid for. The job opens again so the worker is not left waiting.
  const unpaid = (await attempt('unpaid bookings', () => run(db.rpc('svc_unpaid_bookings', { p_livemode: livemode }))) ?? []) as { booking: string; session: string | null }[]
  await each(unpaid, (row) => row.booking, async (row) => {
    if (row.session && (await closeCheckout(stripe, db, row.session)) === 'complete') return
    await run(db.rpc('svc_cancel_unpaid', { p_booking: row.booking }))
  })

  // 6. Suspended accounts must not be charged again for a membership they cannot use.
  const renewing = await run(
    db.from('professional_subscriptions').select('user_id').eq('livemode', livemode).eq('cancel_at_period_end', false)
      .not('status', 'in', '("canceled","incomplete_expired")'),
  )
  const suspended = renewing.length
    ? await run(db.from('profiles').select('id').in('id', [...new Set(renewing.map((row) => row.user_id))]).not('suspended_at', 'is', null))
    : []
  await each(suspended, (row) => row.id, (row) => stopRenewals(stripe, db, row.id, livemode))

  // 7. Stripe retries a failed renewal for weeks, so once a day look back over a month.
  if (daily) await attempt('memberships', () => catchUpInvoices(stripe, db, { created: { gte: Math.floor(started / 1000) - 35 * 86400 } }))

  // 8. Payout accounts. Only workers with money on its way to their bank need checking every hour. The rest are checked once a day.
  const [unpaidOut, moving, old] = await Promise.all([
    run(db.from('worker_transfers').select('worker_id').eq('livemode', livemode).eq('kind', 'sent').is('payout_id', null).gte('created_at', ago(21 * 24)).limit(500)),
    run(db.from('worker_payouts').select('worker_id').eq('livemode', livemode).in('status', ['pending', 'in_transit']).limit(500)),
    run(db.from('stripe_accounts').select('worker_id').eq('livemode', livemode).lt('updated_at', ago(24)).order('updated_at').limit(100)),
  ])
  const active = [...new Set([...unpaidOut, ...moving].map((row) => row.worker_id as string))]
  const recent = active.length
    ? await run(db.from('stripe_accounts').select('worker_id').eq('livemode', livemode).in('worker_id', active.slice(0, 200)).lt('updated_at', ago(0.8)).order('updated_at'))
    : []
  const accounts = [...new Set([...recent, ...old].map((row) => row.worker_id as string))]
  const reached = await each(accounts, (id) => id, async (id) => {
    const account = await refreshAccount(stripe, db, id, livemode)
    if (account) await syncPayouts(stripe, db, id, account.id, livemode)
  })
  console.log(`Handled ${missed ?? 0} missed events, ${stuck.length} retries, ${due.length} refunds and worker payments due, ${unpaid.length} unpaid bookings, ${waiting.length} open checkouts, ${suspended.length} suspended members and ${reached} of ${accounts.length} payout accounts in ${((Date.now() - started) / 1000).toFixed(1)}s`)
  return problems
}

export const config: Config = { schedule: '20 * * * *' }
