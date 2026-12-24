import type { Config } from '@netlify/functions'
import { database, endpoint, HttpError, requireSameMode, requireUser, run, stripeClient } from '../lib/server.mts'
import { refreshAccount } from '../lib/connect.mts'

export default endpoint(async (req) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user } = await requireUser(req, db)
  await requireSameMode(db, livemode)

  const { bookingId } = (await req.json()) as { bookingId: string }
  if (!/^[0-9a-f-]{36}$/i.test(bookingId ?? '')) throw new HttpError(400, 'Choose a job to pay for.')
  const booking = await run(
    db.from('bookings').select('id, stage, worker_id, jobs(title)').eq('id', bookingId).eq('customer_id', user.id).maybeSingle(),
  ) as { id: string; stage: string; worker_id: string; jobs: unknown } | null
  if (!booking) throw new HttpError(404, 'Booking not found.')
  if (booking.stage !== 'completed') throw new HttpError(409, 'Confirm the job is done before paying.')
  const payment = await run(db.from('payments').select('*').eq('booking_id', booking.id).single())
  if (payment.status !== 'pending') throw new HttpError(409, 'This job does not need a payment.')

  // Reuse an unfinished checkout, so one job can never have two that could both be paid.
  if (payment.stripe_checkout_session_id && payment.livemode === livemode) {
    const existing = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id)
    if (existing.status === 'open') return { url: existing.url }
    if (existing.status === 'complete') throw new HttpError(409, 'Your payment is being confirmed. Refresh in a moment.')
  }

  const account = await refreshAccount(stripe, db, booking.worker_id, livemode)
  if (!account?.ready) throw new HttpError(409, 'This worker has not finished setting up payouts yet. We cannot take your payment until they do.')

  const origin = new URL(req.url).origin
  const metadata = { taskmate: 'job', payment_id: payment.id as string, booking_id: booking.id }
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      customer_email: user.email,
      client_reference_id: user.id,
      allowed_payment_method_types: ['card'],
      adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'aud',
          unit_amount: payment.amount_cents,
          product_data: { name: `TaskMate job: ${(booking.jobs as { title: string }).title}` },
        },
      }],
      metadata,
      payment_intent_data: {
        metadata,
        capture_method: 'automatic', // Stripe's fee is then known when the payment is recorded. The default works it out later.
        // Stripe keeps TaskMate's commission (plus any GST on it) and sends the rest to the worker.
        application_fee_amount: payment.commission_cents + payment.gst_cents,
        transfer_data: { destination: account.id },
      },
      success_url: `${origin}/?payment=success#bookings/customer`,
      cancel_url: `${origin}/?payment=cancelled#bookings/customer`,
    },
    { idempotencyKey: `taskmate-job-${payment.id}-${payment.stripe_checkout_session_id ?? 'first'}` },
  )
  await run(db.from('payments').update({ stripe_checkout_session_id: session.id, livemode }).eq('id', payment.id).eq('status', 'pending'))
  return { url: session.url }
})

export const config: Config = { path: '/api/jobs/pay', method: 'POST' }
