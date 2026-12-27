import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requireSameMode, requireWorker, stripeClient } from '../lib/server.mts'
import { catchUpInvoices, findOpenSubscription, findOrCreateCustomer, findOrCreatePrice, PLANS, saveSubscription, type Interval } from '../lib/membership.mts'

async function portalConfiguration(stripe: Stripe) {
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 })
  const found = data.find((c) => c.metadata?.taskmate === 'card_update')
  if (found) return found.id
  const created = await stripe.billingPortal.configurations.create(
    {
      features: { payment_method_update: { enabled: true }, invoice_history: { enabled: true } },
      metadata: { taskmate: 'card_update' },
    },
    { idempotencyKey: 'taskmate-portal-card-update' },
  )
  return created.id
}

export default endpoint(async (req, context) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user, profile } = await requireWorker(req, db)
  await requireSameMode(db, livemode)
  const origin = new URL(req.url).origin
  const customer = await findOrCreateCustomer(stripe, db, user, profile.display_name, livemode)
  const current = await findOpenSubscription(stripe, customer)

  switch (context.params.action) {
    case 'checkout': {
      const { interval } = (await req.json()) as { interval: Interval }
      if (!Object.hasOwn(PLANS, interval)) throw new HttpError(400, 'Choose monthly or annual.')
      if (current) throw new HttpError(409, 'You already have a TaskMate Professional membership.')
      // Close any earlier unfinished checkout so it cannot be paid as a second membership.
      const open = await stripe.checkout.sessions.list({ customer, status: 'open', limit: 20 })
      for (const session of open.data) {
        if (session.mode === 'subscription') await stripe.checkout.sessions.expire(session.id)
      }
      const metadata = { taskmate: 'professional_gold', user_id: user.id }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer,
        client_reference_id: user.id,
        line_items: [{ price: await findOrCreatePrice(stripe, interval), quantity: 1 }],
        allowed_payment_method_types: ['card'],
        wallet_options: { link: { display: 'never' } }, // Its pre-ticked "save my details" box blocks paying until a phone number is typed.
        adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
        metadata,
        subscription_data: { metadata },
        success_url: `${origin}/?membership=success#membership`,
        cancel_url: `${origin}/?membership=cancelled#membership`,
      })
      return { url: session.url }
    }
    // Called when a worker returns from checkout, so a slow or missed webhook never leaves them without what they paid for.
    case 'confirm':
      return { saved: await catchUpInvoices(stripe, db, { customer }) }
    case 'cancel':
    case 'resume': {
      if (!current) throw new HttpError(404, 'You do not have an active membership.')
      const stopping = context.params.action === 'cancel'
      const updated = await stripe.subscriptions.update(current.id, { cancel_at_period_end: stopping })
      await saveSubscription(db, updated)
      return { cancelAtPeriodEnd: stopping }
    }
    case 'card': {
      const session = await stripe.billingPortal.sessions.create({
        customer, configuration: await portalConfiguration(stripe), return_url: `${origin}/#membership`,
      })
      return { url: session.url }
    }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/membership/:action', method: 'POST' }
