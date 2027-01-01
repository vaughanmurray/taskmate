import type { Config, Context } from '@netlify/functions'
import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { database, stripeClient } from '../lib/server.mts'
import { handleEvent } from '../lib/events.mts'
import { alertOwner } from '../lib/status.mts'

export default async (req: Request, context?: Context) => {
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
    const result = await handleEvent(stripe, db, event)
    // Stripe switches off a webhook that keeps failing, so only ask for another try when one could work.
    return new Response({ done: 'OK', already: 'Already processed', 'not-recorded': 'Not recorded' }[result])
  } catch (error) {
    console.error('Stripe webhook', event.type, event.id, error)
    const told = alertOwner('webhook', 'a message from Stripe could not be handled', [`Stripe said: ${event.type} (${event.id}).`, String(error).slice(0, 300), 'Stripe sends it again, and the hourly check looks for it too.'])
    context?.waitUntil?.(told)
    // A 500 makes Stripe send the event again later.
    return new Response('Could not process', { status: 500 })
  }
}

export const config: Config = { path: '/api/stripe/webhook', method: 'POST' }
