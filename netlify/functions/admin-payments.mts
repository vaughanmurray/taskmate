import type { Config } from '@netlify/functions'
import { database, endpoint, HttpError, requireAdmin, run, stripeClient } from '../lib/server.mts'
import { PLANS, PRODUCT_NAME } from '../lib/membership.mts'

const WEBHOOK_EVENTS = [
  'checkout.session.completed', 'payment_intent.payment_failed', 'invoice.paid', 'invoice.payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'charge.refunded', 'charge.dispute.created', 'charge.dispute.closed',
]

export default endpoint(async (req, context) => {
  const db = database()
  const { user } = await requireAdmin(req, db)
  const { stripe, livemode } = stripeClient()
  const log = (action: string, target: string | null, details: object = {}) =>
    run(db.from('admin_audit_log').insert({ admin_id: user.id, action, target_id: target, details }))

  switch (context.params.action) {
    case 'status': {
      const [account, prices, products, hooks, settings] = await Promise.all([
        stripe.accounts.retrieve(null as unknown as string),
        stripe.prices.list({ lookup_keys: Object.values(PLANS).map((p) => p.lookupKey), active: true }),
        stripe.products.list({ active: true, limit: 100 }),
        stripe.webhookEndpoints.list({ limit: 100 }),
        run(db.from('platform_settings').select('stripe_livemode').single()),
      ])
      const hook = hooks.data.find((h) => new URL(h.url).pathname === '/api/stripe/webhook' && h.status === 'enabled')
      return {
        livemode,
        recordsLivemode: settings.stripe_livemode,
        chargesEnabled: account.charges_enabled,
        payoutsEnabled: account.payouts_enabled,
        prices: prices.data.map((p) => ({ amount: p.unit_amount, interval: p.recurring?.interval })),
        otherProducts: products.data.filter((p) => p.name !== PRODUCT_NAME && !p.name.startsWith('TaskMate job:')).map((p) => p.name),
        webhookUrl: hook?.url ?? null,
        webhookMissing: hook && !hook.enabled_events.includes('*') ? WEBHOOK_EVENTS.filter((e) => !(hook.enabled_events as string[]).includes(e)) : [],
        webhookSecretSet: Boolean(Netlify.env.get('STRIPE_WEBHOOK_SECRET')),
      }
    }
    case 'use-current-mode':
      await run(db.from('platform_settings').update({ stripe_livemode: livemode, updated_at: new Date().toISOString() }).eq('id', true))
      await log('switch_payment_mode', null, { livemode })
      return { livemode }
    case 'refund-job': {
      const { paymentId } = (await req.json()) as { paymentId: string }
      const payment = await run(db.from('payments').select('id, status, refund_status, livemode, stripe_payment_intent_id').eq('id', paymentId).maybeSingle())
      if (!payment || payment.status !== 'paid' || payment.refund_status === 'refunded') throw new HttpError(409, 'This payment cannot be refunded.')
      if (payment.livemode !== livemode) throw new HttpError(409, 'This payment was made in the other payment mode.')
      // The worker's share and TaskMate's commission are both returned.
      await stripe.refunds.create(
        { payment_intent: payment.stripe_payment_intent_id, reverse_transfer: true, refund_application_fee: true },
        { idempotencyKey: `taskmate-refund-${payment.id}` },
      )
      await log('refund_job', payment.id)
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
