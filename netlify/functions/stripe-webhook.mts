import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { database, run, stripeClient } from '../lib/server.mts'
import { isProfessional, saveInvoice, saveSubscription } from '../lib/membership.mts'

const id = (ref: string | { id: string } | null | undefined) => (typeof ref === 'string' ? ref : ref?.id)

async function jobPaid(stripe: Stripe, db: SupabaseClient, session: Stripe.Checkout.Session) {
  const intentId = id(session.payment_intent)
  if (!intentId || session.payment_status !== 'paid' || session.currency !== 'aud') return
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge.balance_transaction'] })
  const charge = intent.latest_charge as Stripe.Charge | null
  const fee = (charge?.balance_transaction as Stripe.BalanceTransaction | null)?.fee ?? 0
  const result = await run(
    db.rpc('svc_mark_job_paid', {
      p_payment: session.metadata!.payment_id, p_intent: intentId, p_charge: charge?.id ?? null,
      p_amount: session.amount_total, p_fee: fee, p_livemode: session.livemode,
    }),
  )
  if (result === 'duplicate') {
    await stripe.refunds.create(
      { payment_intent: intentId, reason: 'duplicate', reverse_transfer: true, refund_application_fee: true },
      { idempotencyKey: `taskmate-duplicate-${intentId}` },
    )
  } else if (result !== 'paid' && result !== 'already') {
    throw new Error(`Job payment ${session.metadata!.payment_id} was not recorded: ${result}`)
  } else {
    await catchUp(stripe, db, intentId)
  }
}

/**
 * A refund or card dispute can reach us before the payment itself, when there is nothing to attach it to yet.
 * So once the payment is recorded, ask Stripe whether either has already happened.
 */
async function catchUp(stripe: Stripe, db: SupabaseClient, intentId: string) {
  const [intent, disputes] = await Promise.all([
    stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] }),
    stripe.disputes.list({ payment_intent: intentId, limit: 10 }),
  ])
  const refunded = (intent.latest_charge as Stripe.Charge | null)?.amount_refunded ?? 0
  if (refunded > 0) await run(db.rpc('svc_record_refund', { p_intent: intentId, p_refunded: refunded }))
  if (disputes.data.some((d) => !['won', 'warning_closed', 'prevented'].includes(d.status))) {
    await run(db.rpc('svc_charge_dispute', { p_intent: intentId, p_open: true }))
  }
}

async function process(stripe: Stripe, db: SupabaseClient, event: Stripe.Event) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object
      if (session.metadata?.taskmate === 'job') await jobPaid(stripe, db, session)
      return
    }
    case 'payment_intent.payment_failed': {
      const intent = event.data.object
      if (intent.metadata.taskmate === 'job') {
        await run(db.rpc('svc_job_payment_failed', {
          p_payment: intent.metadata.payment_id, p_reason: intent.last_payment_error?.message ?? 'The payment did not go through.',
        }))
      }
      return
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      if (!isProfessional(event.data.object.metadata)) return
      // Events can arrive out of order, so always save what Stripe says right now.
      await saveSubscription(db, await stripe.subscriptions.retrieve(event.data.object.id))
      return
    }
    case 'invoice.paid':
      return saveInvoice(stripe, db, event.data.object, true)
    case 'invoice.payment_failed':
      return saveInvoice(stripe, db, event.data.object, false)
    case 'charge.refunded': {
      const charge = await stripe.charges.retrieve(event.data.object.id)
      const intentId = id(charge.payment_intent)
      if (intentId) await run(db.rpc('svc_record_refund', { p_intent: intentId, p_refunded: charge.amount_refunded }))
      return
    }
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const dispute = event.data.object
      const intentId = id(dispute.payment_intent)
      const against = event.type === 'charge.dispute.created' || dispute.status === 'lost'
      if (intentId) await run(db.rpc('svc_charge_dispute', { p_intent: intentId, p_open: against }))
      return
    }
  }
}

export default async (req: Request) => {
  const secret = Netlify.env.get('STRIPE_WEBHOOK_SECRET')
  const signature = req.headers.get('stripe-signature')
  if (!secret) return new Response('Webhook is not set up', { status: 503 })
  if (!signature) return new Response('Missing signature', { status: 400 })

  let stripe: Stripe, livemode: boolean, db: SupabaseClient
  try {
    ({ stripe, livemode } = stripeClient())
    db = database()
  } catch (error) {
    console.error('Stripe webhook:', error)
    return new Response('Payments are not available', { status: 503 })
  }

  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(await req.text(), signature, secret)
  } catch {
    return new Response('Invalid signature', { status: 400 })
  }
  if (event.livemode !== livemode) return new Response('Ignored: other payment mode')

  try {
    const isNew = await run(db.rpc('svc_claim_event', { p_id: event.id, p_type: event.type, p_livemode: event.livemode }))
    if (!isNew) return new Response('Already processed')
    await process(stripe, db, event)
    await run(db.rpc('svc_finish_event', { p_id: event.id }))
    return new Response('OK')
  } catch (error) {
    // A 500 makes Stripe send the event again later. Every step is safe to repeat.
    console.error('Stripe webhook', event.type, event.id, error)
    await db.rpc('svc_finish_event', { p_id: event.id, p_error: String(error).slice(0, 500) })
    return new Response('Could not process', { status: 500 })
  }
}

export const config: Config = { path: '/api/stripe/webhook', method: 'POST' }
