import type { Config } from '@netlify/functions'
import type { SupabaseClient } from '@supabase/supabase-js'
import Stripe from 'stripe'
import { database, endpoint, HttpError, requireAdmin, run, stripeClient } from '../lib/server.mts'
import { EVENTS } from '../lib/events.mts'
import { membershipOf, MEMBERSHIPS, stopRenewal, stopRenewals } from '../lib/membership.mts'
import { catchUp } from '../lib/payments.mts'

async function readiness(stripe: Stripe, livemode: boolean) {
  const [account, hooks, connect] = await Promise.all([
    stripe.accounts.retrieve(null as unknown as string),
    stripe.webhookEndpoints.list({ limit: 100 }),
    // Listing worker accounts only works once Connect is switched on for this Stripe account and mode.
    stripe.v2.core.accounts.list({ limit: 1 }).then(() => true, (error) => { console.error('Connect:', error.message); return false }),
  ])
  const hook = hooks.data.find((h) => new URL(h.url).pathname === '/api/stripe/webhook' && h.status === 'enabled')
  const events = (hook?.enabled_events ?? []) as string[]
  return {
    livemode,
    accountId: account.id,
    accountName: account.settings?.dashboard.display_name || account.business_profile?.name || '',
    chargesEnabled: account.charges_enabled,
    payoutsEnabled: account.payouts_enabled,
    connectEnabled: connect,
    webhookUrl: hook?.url ?? null,
    webhookMissing: hook && !events.includes('*') ? EVENTS.filter((e) => !events.includes(e)) : [],
    webhookSecretSet: Boolean(Netlify.env.get('STRIPE_WEBHOOK_SECRET')),
  }
}

const FAILED = ['failed', 'canceled']
const PAYMENT = 'id, status, amount_cents, refunded_cents, booking_fee_cents, booking_fee_refunded_cents, charge_disputed, dispute_status, livemode, stripe_payment_intent_id'

type RefundRequest = { paymentId?: string; bookingId?: string; amountCents?: number; includeBookingFee?: boolean; alreadyRefundedCents?: number }
type Log = (action: string, target: string | null, details?: object) => Promise<unknown>

/** Sends money back to a customer. It only says "sent" once Stripe has said so. */
async function refundJob(stripe: Stripe, db: SupabaseClient, livemode: boolean, ask: RefundRequest, log: Log) {
  const find = () => run(db.from('payments').select(PAYMENT).eq(ask.bookingId ? 'booking_id' : 'id', ask.bookingId ?? ask.paymentId ?? '').maybeSingle())
  let payment = await find()
  if (!payment || payment.status !== 'paid') throw new HttpError(409, 'This payment cannot be refunded.')
  if (payment.livemode !== livemode) throw new HttpError(409, 'This payment was made in the other payment mode.')
  const intent = payment.stripe_payment_intent_id as string
  // Start from what Stripe says now, in case a refund was made there or a bank refused one.
  await catchUp(stripe, db, intent)
  payment = (await find())!
  // An early enquiry from the bank has not taken any money, and a refund usually settles it.
  if (payment.charge_disputed && !payment.dispute_status?.startsWith('warning_')) {
    throw new HttpError(409, 'The customer’s bank is handling this payment. Answer the dispute in Stripe instead, so it is not refunded twice.')
  }
  const before = payment.refunded_cents + payment.booking_fee_refunded_cents
  if (ask.alreadyRefundedCents != null && ask.alreadyRefundedCents !== before) {
    throw new HttpError(409, 'This payment has changed since you opened the page. Refresh to see how much has been refunded.')
  }
  const jobLeft = payment.amount_cents - payment.refunded_cents
  const job = ask.amountCents ?? jobLeft
  if (!Number.isInteger(job) || job < 0 || job > jobLeft) throw new HttpError(400, 'Enter an amount up to what is left of the job price.')
  // Refunds count towards the job price first, so the booking fee can only follow a full job refund.
  if (ask.includeBookingFee && job !== jobLeft) throw new HttpError(400, 'The booking fee can only be returned with the full job price.')
  const total = job + (ask.includeBookingFee ? payment.booking_fee_cents - payment.booking_fee_refunded_cents : 0)
  if (total <= 0) {
    // Settling a dispute can be pressed again after the refund went through.
    if (ask.bookingId) return { ok: true, confirmed: true, cents: 0 }
    throw new HttpError(409, 'There is nothing left to refund.')
  }

  // Stripe repeats its first answer when it sees the same key again. So two presses send the same key and refund once,
  // and every attempt that failed changes the key, so trying again is a new refund.
  const [sent, refused] = await Promise.all([
    stripe.refunds.list({ payment_intent: intent, limit: 100 }),
    run(db.from('admin_audit_log').select('id').eq('action', 'refund_job_failed').eq('target_id', payment.id)),
  ])
  const failures = sent.data.filter((refund) => FAILED.includes(refund.status ?? '')).length + refused.length
  let refund: Stripe.Refund
  try {
    refund = await stripe.refunds.create(
      { payment_intent: intent, amount: total, metadata: { taskmate: 'admin' } },
      { idempotencyKey: `taskmate-refund-${payment.id}-${before}-${total}-${failures}` },
    )
    // The answer can be a repeat of an earlier one, so read what the refund is now.
    refund = await stripe.refunds.retrieve(refund.id)
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError)) throw error
    console.error('Refund', payment.id, error.message)
    if (error instanceof Stripe.errors.StripeInvalidRequestError || error instanceof Stripe.errors.StripeCardError) {
      await log('refund_job_failed', payment.id, { cents: total, reason: error.message })
      // Once a bank has refused a refund, Stripe never sends another to that card.
      if (/previous attempt to refund/i.test(error.message)) {
        throw new HttpError(409, 'Nothing was sent. The customer’s bank refused an earlier refund, so Stripe will not send another to that card. Pay the customer another way, such as a bank transfer, then press “Paid another way”.')
      }
      throw new HttpError(502, `The refund was not sent. Stripe said: ${error.message}`)
    }
    throw new HttpError(502, 'Stripe did not confirm the refund. Wait a minute, refresh to see whether it went through, then try again.')
  }
  const failed = FAILED.includes(refund.status ?? '')
  const details = { job_cents: job, booking_fee_cents: total - job, refund: refund.id, status: refund.status }
  if (failed) {
    await log('refund_job_refused', payment.id, { ...details, reason: refund.failure_reason })
    await catchUp(stripe, db, intent, true)
    throw new HttpError(502, 'The customer’s bank refused the refund, so nothing was sent. You can try again, or arrange another way to pay them.')
  }
  await log('refund_job', payment.id, details)
  await run(db.from('payments').update({ failure_reason: null }).eq('id', payment.id))
  // Takes back the worker's part and records it now. The webhook does the same if this is interrupted.
  await catchUp(stripe, db, intent)
  return { ok: true, confirmed: refund.status === 'succeeded', cents: total }
}

export default endpoint(async (req, context) => {
  const db = database()
  const { user } = await requireAdmin(req, db)
  const { stripe, livemode } = stripeClient()
  const log: Log = (action, target, details = {}) =>
    run(db.from('admin_audit_log').insert({ admin_id: user.id, action, target_id: target, details }))

  switch (context.params.action) {
    case 'status': {
      const [ready, prices, products, settings, lastEvent] = await Promise.all([
        readiness(stripe, livemode),
        stripe.prices.list({ lookup_keys: Object.values(MEMBERSHIPS.professional_gold.plans).map((p) => p.lookupKey), active: true }),
        stripe.products.list({ active: true, limit: 100 }),
        run(db.from('platform_settings').select('stripe_livemode').single()),
        // Events are only saved after their signature is checked, so one here proves the webhook and its secret work.
        run(db.from('stripe_events').select('event_type, created_at').eq('livemode', livemode).order('created_at', { ascending: false }).limit(1).maybeSingle()),
      ])
      return {
        ...ready,
        recordsLivemode: settings.stripe_livemode,
        lastEvent,
        prices: prices.data.map((p) => ({ amount: p.unit_amount, interval: p.recurring?.interval })),
        otherProducts: products.data.filter((p) => !membershipOf(p.metadata) && !/^TaskMate (job:|booking fee)/.test(p.name)).map((p) => p.name),
      }
    }
    case 'use-current-mode': {
      if (livemode) {
        // Nobody can be charged until everything needed to record the payment and pay the worker is in place.
        const ready = await readiness(stripe, livemode)
        const missing = [
          !ready.chargesEnabled && 'Stripe has not approved this account to take payments',
          !ready.payoutsEnabled && 'Stripe has not turned on payouts to your bank',
          !ready.connectEnabled && 'Stripe Connect is not switched on in live mode',
          (!ready.webhookUrl || ready.webhookMissing.length > 0) && 'the live webhook is not complete',
          !ready.webhookSecretSet && 'the webhook signing secret is missing',
        ].filter(Boolean)
        if (missing.length) throw new HttpError(409, `Live payments cannot start yet: ${missing.join('; ')}.`)
      }
      await run(db.from('platform_settings').update({ stripe_livemode: livemode, updated_at: new Date().toISOString() }).eq('id', true))
      await log('switch_payment_mode', null, { livemode })
      return { livemode }
    }
    case 'refund-job':
      return refundJob(stripe, db, livemode, (await req.json()) as RefundRequest, log)
    // Stripe cannot refund a card whose bank refused it. This clears the warning once the customer has been paid outside Stripe.
    case 'refund-settled': {
      const { paymentId, note } = (await req.json()) as { paymentId: string; note: string }
      if (!note?.trim()) throw new HttpError(400, 'Write how the customer was paid.')
      const cleared = await run(db.from('payments').update({ failure_reason: null }).eq('id', paymentId).eq('status', 'paid').not('failure_reason', 'is', null).select('id'))
      if (!cleared.length) throw new HttpError(409, 'This payment has no refund problem to clear.')
      await log('refund_paid_another_way', paymentId, { note: note.trim().slice(0, 500) })
      return { ok: true }
    }
    case 'cancel-membership': {
      const { subscriptionId } = (await req.json()) as { subscriptionId: string }
      const row = await run(db.from('professional_subscriptions').select('stripe_subscription_id, livemode').eq('id', subscriptionId).maybeSingle())
      if (!row || row.livemode !== livemode) throw new HttpError(404, 'Membership not found.')
      const { status } = await stopRenewal(stripe, db, await stripe.subscriptions.retrieve(row.stripe_subscription_id))
      await log('cancel_membership', subscriptionId, { status })
      return { ended: status === 'canceled' }
    }
    // Follows a suspension. The hourly check does the same if this is interrupted.
    case 'stop-renewals': {
      const { userId } = (await req.json()) as { userId: string }
      const person = await run(db.from('profiles').select('suspended_at').eq('id', userId).maybeSingle())
      if (!person?.suspended_at) throw new HttpError(409, 'This only applies to suspended accounts.')
      const stopped = await stopRenewals(stripe, db, userId, livemode)
      if (stopped) await log('stop_membership_renewal', userId, { reason: 'Account suspended' })
      return { stopped }
    }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/admin/payments/:action', method: 'POST' }
