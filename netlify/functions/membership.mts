import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requireCustomer, requireSameMode, requireUser, requireWorker, stripeClient } from '../lib/server.mts'
import { catchUpInvoices, findCustomer, findOrCreateCustomer, findOrCreatePrice, isProduct, MEMBERSHIPS, openSubscriptions, planFor, saveSubscription, stopRenewal, type Interval } from '../lib/membership.mts'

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
  // Pages opened before Customer Plus existed do not say which membership they mean. It was always Gold.
  const { product = 'professional_gold', interval = '' } = (await req.json().catch(() => ({}))) as { product?: string; interval?: string }
  if (!isProduct(product)) throw new HttpError(400, 'Choose a membership.')
  const { name } = MEMBERSHIPS[product], page = product === 'customer_plus' ? 'plus' : 'membership'
  // Anyone who is being charged can stop it, even if their account is suspended or no longer has the right access.
  const { user, profile } = action === 'cancel' ? await requireUser(req, db, true)
    : product === 'customer_plus' ? await requireCustomer(req, db) : await requireWorker(req, db)
  await requireSameMode(db, livemode)
  const origin = new URL(req.url).origin
  const customer = action === 'checkout'
    ? await findOrCreateCustomer(stripe, db, user, profile.display_name, livemode)
    : await findCustomer(db, user.id, livemode)
  if (!customer) throw new HttpError(404, 'You do not have an active membership.')

  switch (action) {
    case 'checkout': {
      if (!planFor(product, interval)) throw new HttpError(400, product === 'customer_plus' ? 'Customer Plus is a yearly membership.' : 'Choose monthly or annual.')
      if ((await openSubscriptions(stripe, customer, product)).length) throw new HttpError(409, `You already have a ${name} membership.`)
      // Close any earlier unfinished checkout so it cannot be paid as a second membership.
      const earlier = await stripe.checkout.sessions.list({ customer, limit: 20 })
      for (const session of earlier.data) {
        if (session.status === 'open' && session.mode === 'subscription' && session.metadata?.taskmate === product) await stripe.checkout.sessions.expire(session.id)
      }
      const metadata = { taskmate: product, user_id: user.id }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer,
        client_reference_id: user.id,
        line_items: [{ price: await findOrCreatePrice(stripe, product, interval as Interval), quantity: 1 }],
        allowed_payment_method_types: ['card'],
        wallet_options: { link: { display: 'never' } }, // Its pre-ticked "save my details" box blocks paying until a phone number is typed.
        adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
        metadata,
        subscription_data: { metadata },
        success_url: `${origin}/?membership=success#${page}`,
        cancel_url: `${origin}/?membership=cancelled#${page}`,
      }, { idempotencyKey: `taskmate-${product}-${customer}-${interval}-${earlier.data[0]?.id ?? 'first'}` }) // Two presses at once open one checkout.
      return { url: session.url }
    }
    // Called when a member returns from checkout, so a slow or missed webhook never leaves them without what they paid for.
    case 'confirm':
      return { saved: await catchUpInvoices(stripe, db, { customer }) }
    case 'cancel':
    case 'resume': {
      const current = await openSubscriptions(stripe, customer, product)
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
        customer, configuration: await portalConfiguration(stripe), return_url: `${origin}/#${page}`,
      })
      return { url: session.url }
    }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/membership/:action', method: 'POST' }
