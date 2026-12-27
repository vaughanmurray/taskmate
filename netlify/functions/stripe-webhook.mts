import type { Config } from '@netlify/functions'
import type { SupabaseClient } from '@supabase/supabase-js'
import Stripe from 'stripe'
import { database, run, stripeClient } from '../lib/server.mts'
import { catchUp, NotRecorded, recordJobPayment, refId } from '../lib/payments.mts'
import { isProfessional, saveInvoice, saveSubscription } from '../lib/membership.mts'

async function requireMember(db: SupabaseClient, userId: string) {
  const member = await run(db.from('profiles').select('id').eq('id', userId).maybeSingle())
  if (!member) throw new NotRecorded(`Membership for ${userId} was not recorded: no such account`)
}

async function process(stripe: Stripe, db: SupabaseClient, event: Stripe.Event) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object
      if (session.metadata?.taskmate === 'job') await recordJobPayment(stripe, db, session)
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
      await requireMember(db, event.data.object.metadata.user_id)
      // Events can arrive out of order, so always save what Stripe says right now.
      await saveSubscription(db, await stripe.subscriptions.retrieve(event.data.object.id))
      return
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const metadata = event.data.object.parent?.subscription_details?.metadata
      if (isProfessional(metadata)) await requireMember(db, metadata!.user_id)
      return saveInvoice(stripe, db, event.data.object, event.type === 'invoice.paid')
    }
    case 'charge.refunded':
    case 'refund.failed':
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const intentId = refId(event.data.object.payment_intent)
      // A refund that failed puts the worker's share back.
      if (intentId) await catchUp(stripe, db, intentId, event.type === 'refund.failed')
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
    console.error('Stripe webhook', event.type, event.id, error)
    await db.rpc('svc_finish_event', { p_id: event.id, p_error: String(error).slice(0, 500) })
    // Stripe switches off a webhook that keeps failing, so only ask for another try when one could work.
    if (error instanceof NotRecorded) return new Response('Not recorded')
    // A 500 makes Stripe send the event again later. Every step is safe to repeat.
    return new Response('Could not process', { status: 500 })
  }
}

export const config: Config = { path: '/api/stripe/webhook', method: 'POST' }
