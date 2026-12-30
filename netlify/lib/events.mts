import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { run } from './server.mts'
import { catchUp, noteFailedRefund, NotRecorded, recordJobPayment, refId, settleBooking } from './payments.mts'
import { productOf, saveInvoice, saveSubscription } from './membership.mts'

/** Every Stripe message TaskMate acts on. The live webhook must send all of these. */
export const EVENTS = [
  'checkout.session.completed', 'payment_intent.payment_failed', 'invoice.paid', 'invoice.payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'charge.refunded', 'refund.failed', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed',
] as const satisfies Stripe.EventListParams['types']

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
      if (!productOf(event.data.object.metadata)) return
      await requireMember(db, event.data.object.metadata.user_id)
      // Events can arrive out of order, so always save what Stripe says right now.
      await saveSubscription(db, await stripe.subscriptions.retrieve(event.data.object.id))
      return
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const metadata = event.data.object.parent?.subscription_details?.metadata
      if (productOf(metadata)) await requireMember(db, metadata!.user_id)
      return saveInvoice(stripe, db, event.data.object, event.type === 'invoice.paid')
    }
    case 'refund.failed':
    case 'charge.refunded':
    case 'charge.dispute.created':
    case 'charge.dispute.updated':
    case 'charge.dispute.closed': {
      const intentId = refId(event.data.object.payment_intent)
      // A refund that failed puts the worker's share back.
      if (intentId) await catchUp(stripe, db, intentId, event.type === 'refund.failed')
      // A dispute TaskMate has just won can be the last thing a worker's share was waiting for.
      const [held] = intentId ? await run(db.from('payments').select('id').eq('stripe_payment_intent_id', intentId).is('released_at', null)) : []
      if (held) await settleBooking(stripe, db, held.id)
      if (event.type === 'refund.failed') await noteFailedRefund(stripe, db, event.data.object)
      return
    }
  }
}

/** Handles one message from Stripe once. Every step is safe to repeat, so a message that failed part way can be sent again. */
export async function handleEvent(stripe: Stripe, db: SupabaseClient, event: Stripe.Event): Promise<'done' | 'already' | 'not-recorded'> {
  const isNew = await run(db.rpc('svc_claim_event', { p_id: event.id, p_type: event.type, p_livemode: event.livemode }))
  if (!isNew) return 'already'
  try {
    await process(stripe, db, event)
  } catch (error) {
    await db.rpc('svc_finish_event', { p_id: event.id, p_error: String(error).slice(0, 500) })
    if (!(error instanceof NotRecorded)) throw error
    console.error('Stripe event', event.type, event.id, error.message)
    return 'not-recorded'
  }
  await run(db.rpc('svc_finish_event', { p_id: event.id }))
  return 'done'
}

/**
 * Asks Stripe for its recent messages and handles any that never arrived or failed: refunds, chargebacks, payments and memberships.
 * This is one request to Stripe and one to the database when nothing was missed.
 */
export async function catchUpEvents(stripe: Stripe, db: SupabaseClient, hours: number, hasTime: () => boolean) {
  const since = Math.floor(Date.now() / 1000) - hours * 3600
  const events = await stripe.events.list({ types: [...EVENTS], created: { gte: since }, limit: 100 }).autoPagingToArray({ limit: 2000 })
  events.reverse() // Oldest first.
  let handled = 0
  for (let at = 0; at < events.length && hasTime(); at += 100) {
    const batch = events.slice(at, at + 100)
    const seen = await run(db.from('stripe_events').select('id, processed, error').in('id', batch.map((e) => e.id)))
    // One that can never be recorded is already kept for an administrator, so it is not tried again.
    const finished = new Set(seen.filter((row) => row.processed || row.error?.startsWith('NotRecorded')).map((row) => row.id))
    for (const event of batch) {
      if (finished.has(event.id)) continue
      if (!hasTime()) break
      try {
        if (await handleEvent(stripe, db, event) === 'done') handled++
      } catch (error) {
        console.error('Missed Stripe event', event.type, event.id, error) // One bad record must not stop the others.
      }
    }
  }
  return handled
}
