import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requireCustomer, requirePaymentsOpen, requireSameMode, requireUser, requireWorker, stripeClient } from '../lib/server.mts'
import { catchUpInvoices, findCustomer, findOrCreateCustomer, findOrCreatePrice, openSubscriptions, PRODUCTS, saveSubscription, stopRenewal, type Interval, type Product } from '../lib/membership.mts'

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
  const { action } = context.params
  // Anyone who is being charged can stop it, even if their account is suspended or no longer has the right access.
  const ask = (await req.json().catch(() => ({}))) as { product?: Product | 'professional_gold'; interval?: Interval }
  // Pages that were open before this version call the worker membership by its Stripe name, or do not say.
  const which = !ask.product || ask.product === 'professional_gold' ? 'worker_gold' : ask.product
  if (!Object.hasOwn(PRODUCTS, which)) throw new HttpError(400, 'Choose a membership.')
  const product = PRODUCTS[which]
  const { user, profile } = action === 'cancel' ? await requireUser(req, db, true)
    : which === 'worker_gold' ? await requireWorker(req, db) : await requireCustomer(req, db)
  await requireSameMode(db, livemode)
  if (action === 'checkout') {
    await requirePaymentsOpen(db, livemode)
    if (!ask.interval || !Object.hasOwn(product.plans, ask.interval)) throw new HttpError(400, 'Choose one of the plans shown.')
  }
  const origin = new URL(req.url).origin
  const customer = action === 'checkout'
    ? await findOrCreateCustomer(stripe, db, user, profile.display_name, livemode)
    : await findCustomer(db, user.id, livemode)
  if (!customer) throw new HttpError(404, 'You do not have an active membership.')

  switch (action) {
    case 'checkout': {
      const interval = ask.interval!
      if ((await openSubscriptions(stripe, customer, which)).length) throw new HttpError(409, `You already have a ${product.name} membership.`)
      // Close any earlier unfinished checkout so it cannot be paid as a second membership.
      const earlier = await stripe.checkout.sessions.list({ customer, limit: 20 })
      for (const session of earlier.data) {
        if (session.status === 'open' && session.mode === 'subscription' && session.metadata?.taskmate === product.tag) await stripe.checkout.sessions.expire(session.id)
      }
      const metadata = { taskmate: product.tag, user_id: user.id }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer,
        client_reference_id: user.id,
        line_items: [{ price: await findOrCreatePrice(stripe, which, interval), quantity: 1 }],
        allowed_payment_method_types: ['card'],
        wallet_options: { link: { display: 'never' } }, // Its pre-ticked "save my details" box blocks paying until a phone number is typed.
        adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
        metadata,
        subscription_data: { metadata },
        success_url: `${origin}/?membership=success#${product.page}`,
        cancel_url: `${origin}/?membership=cancelled#${product.page}`,
      }, { idempotencyKey: `taskmate-${product.tag}-${customer}-${interval}-${earlier.data[0]?.id ?? 'first'}` }) // Two presses at once open one checkout.
      return { url: session.url }
    }
    // Called when a member returns from checkout, so a slow or missed webhook never leaves them without what they paid for.
    case 'confirm':
      return { saved: await catchUpInvoices(stripe, db, { customer }) }
    case 'cancel':
    case 'resume': {
      const current = await openSubscriptions(stripe, customer, which)
      if (!current.length) throw new HttpError(404, 'You do not have an active membership.')
      if (action === 'resume') {
        await saveSubscription(db, await stripe.subscriptions.update(current[0].id, { cancel_at_period_end: false }))
        return { cancelAtPeriodEnd: false }
      }
      let ended = false
      for (const subscription of current) ended = (await stopRenewal(stripe, db, subscription)).status === 'canceled'
      return { cancelAtPeriodEnd: true, ended }
    }
    case 'card': {
      const session = await stripe.billingPortal.sessions.create({
        customer, configuration: await portalConfiguration(stripe), return_url: `${origin}/#${product.page}`,
      })
      return { url: session.url }
    }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = {
  path: '/api/membership/:action', method: 'POST',
  // Stops one address from opening checkouts over and over. The Netlify plan allows two of these rules, and the other is on the job payment endpoint.
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
