import type Stripe from 'stripe'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { protectLive, run } from './server.mts'
import { catchUp } from './payments.mts'

export type Interval = 'month' | 'year'

type Membership = { name: string; description: string; plans: Partial<Record<Interval, { lookupKey: string; amount: number }>> }
/** The two memberships. The key is saved in Stripe as "taskmate" on the product, price and subscription. */
export const MEMBERSHIPS = {
  professional_gold: {
    name: 'TaskMate Professional – Gold',
    description: 'Optional membership: Gold badge, featured listing, quotes shown first, up to 12 portfolio photos and a protected 14% commission rate.',
    plans: {
      month: { lookupKey: 'taskmate_professional_gold_month', amount: 17900 },
      year: { lookupKey: 'taskmate_professional_gold_year', amount: 179000 },
    },
  },
  customer_plus: {
    name: 'TaskMate Customer Plus',
    description: 'Optional membership for customers: no TaskMate booking fee on jobs booked while it is active.',
    plans: { year: { lookupKey: 'taskmate_customer_plus_year', amount: 8000 } },
  },
} satisfies Record<string, Membership>
export type Product = keyof typeof MEMBERSHIPS

export const isProduct = (name: unknown): name is Product => typeof name === 'string' && Object.hasOwn(MEMBERSHIPS, name)
export const planFor = (product: Product, interval: string) => {
  const plans: Membership['plans'] = MEMBERSHIPS[product].plans
  return Object.hasOwn(plans, interval) ? plans[interval as Interval] : undefined
}

/** Subscriptions in these states can still charge the member, so a second one is refused. */
const OPEN_STATES = ['active', 'trialing', 'past_due', 'unpaid', 'paused']

/** Which TaskMate membership something in Stripe belongs to, if any. */
export const membershipOf = (metadata: Stripe.Metadata | null | undefined) => (isProduct(metadata?.taskmate) ? metadata.taskmate : undefined)

/** Finds the price in Stripe and only creates what is missing, so nothing is duplicated. */
export async function findOrCreatePrice(stripe: Stripe, product: Product, interval: Interval): Promise<string> {
  const plan = planFor(product, interval)
  if (!plan) throw new Error(`${product} has no ${interval} plan`)
  const { data } = await stripe.prices.list({ lookup_keys: [plan.lookupKey], active: true, limit: 1 })
  const price = data[0]
  if (price) {
    if (price.unit_amount !== plan.amount || price.currency !== 'aud' || price.recurring?.interval !== interval || price.recurring.interval_count !== 1) {
      throw new Error(`Stripe price ${price.id} does not match the ${product} ${interval} plan`)
    }
    return price.id
  }

  const products = await stripe.products.list({ active: true, limit: 100 })
  const parent =
    products.data.find((p) => membershipOf(p.metadata) === product) ??
    (await stripe.products.create(
      {
        name: MEMBERSHIPS[product].name,
        description: MEMBERSHIPS[product].description,
        metadata: { taskmate: product },
      },
      { idempotencyKey: `taskmate-${product.replace('_', '-')}-product` },
    ))
  const created = await stripe.prices.create(
    {
      product: parent.id,
      currency: 'aud',
      unit_amount: plan.amount,
      recurring: { interval },
      lookup_key: plan.lookupKey,
      nickname: interval === 'month' ? 'Monthly' : 'Annual',
      metadata: { taskmate: product },
    },
    { idempotencyKey: `${plan.lookupKey}-price-${plan.amount}` },
  )
  return created.id
}

export const findCustomer = async (db: SupabaseClient, userId: string, livemode: boolean): Promise<string | undefined> =>
  (await run(db.from('stripe_customers').select('stripe_customer_id').eq('user_id', userId).eq('livemode', livemode).maybeSingle()))?.stripe_customer_id

export async function findOrCreateCustomer(
  stripe: Stripe, db: SupabaseClient, user: User, name: string, livemode: boolean,
): Promise<string> {
  const saved = await findCustomer(db, user.id, livemode)
  if (saved) return saved
  await protectLive(db, 'stripe_customers', 'user_id', user.id, livemode)
  const customer = await stripe.customers.create(
    { email: user.email, name, metadata: { taskmate_user_id: user.id } },
    { idempotencyKey: `taskmate-customer-${user.id}` },
  )
  await run(db.from('stripe_customers').upsert({ user_id: user.id, stripe_customer_id: customer.id, livemode }))
  return customer.id
}

/** Every membership that could still charge this customer, or only those for one product. */
export async function openSubscriptions(stripe: Stripe, customer: string, product?: Product) {
  const { data } = await stripe.subscriptions.list({ customer, status: 'all', limit: 20 })
  return data.filter((s) => {
    const found = membershipOf(s.metadata)
    return found && (!product || found === product) && OPEN_STATES.includes(s.status)
  })
}

/** Stops every membership this account could still be charged for. Used when an account is suspended. */
export async function stopRenewals(stripe: Stripe, db: SupabaseClient, userId: string, livemode: boolean) {
  const customer = await findCustomer(db, userId, livemode)
  const open = customer ? await openSubscriptions(stripe, customer) : []
  for (const sub of open) await stopRenewal(stripe, db, sub)
  return open.length
}

const date = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000).toISOString() : null)

/** Copies the current state from Stripe. This never grants benefits: only a paid invoice does. */
export async function saveSubscription(db: SupabaseClient, sub: Stripe.Subscription) {
  const item = sub.items.data[0]
  await run(
    db.rpc(membershipOf(sub.metadata) === 'customer_plus' ? 'svc_sync_plus' : 'svc_sync_subscription', {
      p_user: sub.metadata.user_id,
      p_subscription: sub.id,
      p_customer: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
      p_interval: item.price.recurring?.interval,
      p_status: sub.status,
      p_start: date(item.current_period_start),
      p_end: date(item.current_period_end),
      p_cancel_at_end: sub.cancel_at_period_end || Boolean(sub.cancel_at && sub.cancel_at <= item.current_period_end),
      p_canceled: date(sub.canceled_at),
      p_ended: date(sub.ended_at),
      p_livemode: sub.livemode,
    }),
  )
}

/** Nothing has been paid for ahead in these states, and Stripe may still be trying the card. */
const UNPAID = ['past_due', 'unpaid', 'incomplete', 'paused']

/**
 * Makes sure this membership never charges the card again. Time already paid for is kept.
 * If a payment is overdue the membership ends now, because Stripe would otherwise keep trying to collect it.
 */
export async function stopRenewal(stripe: Stripe, db: SupabaseClient, sub: Stripe.Subscription) {
  if (UNPAID.includes(sub.status)) return endNow(stripe, db, sub)
  const updated = sub.cancel_at_period_end ? sub : await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true })
  await saveSubscription(db, updated)
  return updated
}

/** Ends the membership and its benefits today, and drops any bill that has not been paid. */
async function endNow(stripe: Stripe, db: SupabaseClient, sub: Stripe.Subscription) {
  const ended = sub.status === 'canceled' ? sub : await stripe.subscriptions.cancel(sub.id, { prorate: false, invoice_now: false })
  await saveSubscription(db, ended)
  const unpaid = await stripe.invoices.list({ subscription: sub.id, status: 'open', limit: 10 })
  for (const invoice of unpaid.data) await stripe.invoices.voidInvoice(invoice.id!)
  return ended
}

/**
 * Follows up a refund or bank dispute on a membership payment.
 * Paid back in full, or lost to the bank: the membership ends, so it cannot renew and charge the card again.
 * Still with the bank: it stops renewing, because charging again would invite another dispute and another dispute fee.
 */
export async function settleMembership(
  stripe: Stripe, db: SupabaseClient, intentId: string, money: { returned: boolean; lost: boolean; withBank: boolean },
) {
  if (!money.returned && !money.lost && !money.withBank) return
  const payment = await run(
    db.from('membership_payments').select('stripe_subscription_id, stripe_invoice_id, period_end').eq('stripe_payment_intent_id', intentId).maybeSingle(),
  )
  if (!payment?.stripe_subscription_id) return
  const sub = await stripe.subscriptions.retrieve(payment.stripe_subscription_id)
  if (sub.status === 'canceled') return saveSubscription(db, sub)
  const latest = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id
  // Giving back an old month must not end a month that has been paid for since.
  const current = latest === payment.stripe_invoice_id || new Date(payment.period_end) > new Date()
  if ((money.returned || money.lost) && current) await endNow(stripe, db, sub)
  else if (money.lost || money.withBank) await stopRenewal(stripe, db, sub)
}

export async function saveInvoice(stripe: Stripe, db: SupabaseClient, invoice: Stripe.Invoice, paid: boolean) {
  const ref = invoice.parent?.subscription_details?.subscription
  if (!ref || !invoice.id) return
  const sub = await stripe.subscriptions.retrieve(typeof ref === 'string' ? ref : ref.id)
  if (!membershipOf(sub.metadata)) return
  await saveSubscription(db, sub)

  const payments = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 10 })
  const chosen = payments.data.find((p) => p.status === 'paid') ?? payments.data[0]
  const intent = chosen?.payment.payment_intent
  const intentId = typeof intent === 'string' ? intent : intent?.id
  let failure: string | null = null
  if (!paid && intentId) {
    failure = (await stripe.paymentIntents.retrieve(intentId)).last_payment_error?.message ?? 'The payment did not go through.'
  }
  let charge: Stripe.Charge | null = null
  if (paid && intentId) {
    charge = (await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge.balance_transaction'] })).latest_charge as Stripe.Charge | null
  }
  const fee = (charge?.balance_transaction as Stripe.BalanceTransaction | null)?.fee ?? 0
  const periods = invoice.lines.data.map((line) => line.period)
  await run(
    db.rpc('svc_membership_invoice', {
      p_subscription: sub.id,
      p_invoice: invoice.id,
      p_paid: paid,
      p_amount: paid ? invoice.amount_paid : invoice.amount_due,
      p_intent: intentId ?? null,
      p_start: date(Math.min(...periods.map((p) => p.start))),
      p_end: date(Math.max(...periods.map((p) => p.end))),
      p_renewal: invoice.billing_reason === 'subscription_cycle',
      p_failure: failure,
      p_url: invoice.hosted_invoice_url ?? null,
    }),
  )
  if (fee) await run(db.from('membership_payments').update({ stripe_fee_cents: fee }).eq('stripe_invoice_id', invoice.id))
  // This message can arrive after the money was already given back. Then it must not switch the benefits on.
  if (intentId && (charge?.amount_refunded || charge?.disputed)) await catchUp(stripe, db, intentId)
}

/**
 * Asks Stripe for membership payments the webhook missed and records them.
 * Payments already recorded as paid are left alone, so a refunded or disputed one is never switched back on.
 */
export async function catchUpInvoices(stripe: Stripe, db: SupabaseClient, which: { customer: string } | { created: { gte: number } }) {
  const invoices = (await stripe.invoices.list({ ...which, limit: 100 }).autoPagingToArray({ limit: 1000 }))
    .filter((i) => membershipOf(i.parent?.subscription_details?.metadata))
    .filter((i) => i.status === 'paid' || (i.status === 'open' && i.attempt_count > 0))
    .reverse() // Oldest first, so the newest state is saved last.
  let saved = 0
  for (let at = 0; at < invoices.length; at += 50) {
    const batch = invoices.slice(at, at + 50)
    const userOf = (i: Stripe.Invoice) => i.parent!.subscription_details!.metadata!.user_id
    const [rows, members] = await Promise.all([
      run(db.from('membership_payments').select('stripe_invoice_id, paid_at').in('stripe_invoice_id', batch.map((i) => i.id))),
      run(db.from('profiles').select('id').in('id', [...new Set(batch.map(userOf))])),
    ])
    for (const invoice of batch) {
      const row = rows.find((r) => r.stripe_invoice_id === invoice.id)
      const paid = invoice.status === 'paid'
      if (row && (row.paid_at || !paid)) continue
      if (!members.some((m) => m.id === userOf(invoice))) continue
      try {
        await saveInvoice(stripe, db, invoice, paid)
        saved++
      } catch (error) {
        console.error('Membership payment', invoice.id, error) // One bad record must not stop the others.
      }
    }
  }
  return saved
}
