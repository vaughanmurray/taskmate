import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requireAdmin, run, stripeClient } from '../lib/server.mts'
import { PLANS, PRODUCT_NAME } from '../lib/membership.mts'
import { catchUp } from '../lib/payments.mts'

const WEBHOOK_EVENTS = [
  'checkout.session.completed', 'payment_intent.payment_failed', 'invoice.paid', 'invoice.payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'charge.refunded', 'refund.failed', 'charge.dispute.created', 'charge.dispute.closed',
]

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
    webhookMissing: hook && !events.includes('*') ? WEBHOOK_EVENTS.filter((e) => !events.includes(e)) : [],
    webhookSecretSet: Boolean(Netlify.env.get('STRIPE_WEBHOOK_SECRET')),
  }
}

export default endpoint(async (req, context) => {
  const db = database()
  const { user } = await requireAdmin(req, db)
  const { stripe, livemode } = stripeClient()
  const log = (action: string, target: string | null, details: object = {}) =>
    run(db.from('admin_audit_log').insert({ admin_id: user.id, action, target_id: target, details }))

  switch (context.params.action) {
    case 'status': {
      const [ready, prices, products, settings, lastEvent] = await Promise.all([
        readiness(stripe, livemode),
        stripe.prices.list({ lookup_keys: Object.values(PLANS).map((p) => p.lookupKey), active: true }),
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
        otherProducts: products.data.filter((p) => p.name !== PRODUCT_NAME && !/^TaskMate (job:|booking fee)/.test(p.name)).map((p) => p.name),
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
    case 'refund-job': {
      const { paymentId, amountCents, includeBookingFee } = (await req.json()) as { paymentId: string; amountCents?: number; includeBookingFee?: boolean }
      const payment = await run(
        db.from('payments').select('id, status, amount_cents, refunded_cents, booking_fee_cents, booking_fee_refunded_cents, charge_disputed, livemode, stripe_payment_intent_id')
          .eq('id', paymentId).maybeSingle(),
      )
      if (!payment || payment.status !== 'paid') throw new HttpError(409, 'This payment cannot be refunded.')
      if (payment.livemode !== livemode) throw new HttpError(409, 'This payment was made in the other payment mode.')
      if (payment.charge_disputed) throw new HttpError(409, 'The customer’s bank is handling this payment. Answer the dispute in Stripe instead, so it is not refunded twice.')
      const jobLeft = payment.amount_cents - payment.refunded_cents
      const job = amountCents ?? jobLeft
      if (!Number.isInteger(job) || job < 0 || job > jobLeft) throw new HttpError(400, 'Enter an amount up to what is left of the job price.')
      // Refunds count towards the job price first, so the booking fee can only follow a full job refund.
      if (includeBookingFee && job !== jobLeft) throw new HttpError(400, 'The booking fee can only be returned with the full job price.')
      const total = job + (includeBookingFee ? payment.booking_fee_cents - payment.booking_fee_refunded_cents : 0)
      if (total <= 0) throw new HttpError(409, 'There is nothing left to refund.')
      const before = payment.refunded_cents + payment.booking_fee_refunded_cents
      // Pressing the button twice sends the same key, so it can only refund once.
      await stripe.refunds.create(
        { payment_intent: payment.stripe_payment_intent_id, amount: total },
        { idempotencyKey: `taskmate-refund-${payment.id}-${before}-${total}` },
      )
      await log('refund_job', payment.id, { job_cents: job, booking_fee_cents: total - job })
      // Takes back the worker's part and records it now. The webhook does the same if this is interrupted.
      await catchUp(stripe, db, payment.stripe_payment_intent_id)
      return { ok: true }
    }
    case 'cancel-membership': {
      const { subscriptionId } = (await req.json()) as { subscriptionId: string }
      const row = await run(db.from('professional_subscriptions').select('stripe_subscription_id, livemode').eq('id', subscriptionId).maybeSingle())
      if (!row || row.livemode !== livemode) throw new HttpError(404, 'Membership not found.')
      await stripe.subscriptions.update(row.stripe_subscription_id, { cancel_at_period_end: true })
      await log('cancel_membership', subscriptionId)
      return { ok: true }
    }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/admin/payments/:action', method: 'POST' }
