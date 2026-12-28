import { createHash } from 'node:crypto'
import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requireSameMode, requireUser, run, stripeClient } from '../lib/server.mts'
import { refreshAccount } from '../lib/connect.mts'
import { recordJobPayment, transferGroup } from '../lib/payments.mts'

const line = (name: string, amount: number) => ({
  quantity: 1, price_data: { currency: 'aud', unit_amount: amount, product_data: { name } },
})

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
    if (existing.status === 'complete') {
      await recordJobPayment(stripe, db, existing)
      const now = await run(db.from('payments').select('status').eq('id', payment.id).single())
      if (now.status !== 'pending') throw new HttpError(409, 'This job has already been paid. Refresh to see it.')
      // Still pending means it was refunded because of a reported problem. That is settled now, so a new checkout is fine.
      const intent = await stripe.paymentIntents.retrieve(existing.payment_intent as string, { expand: ['latest_charge'] })
      if (!(intent.latest_charge as Stripe.Charge | null)?.refunded) throw new HttpError(409, 'Your payment is being confirmed. Refresh in a moment.')
    }
  }

  const account = await refreshAccount(stripe, db, booking.worker_id, livemode)
  if (!account?.ready) throw new HttpError(409, 'This worker has not finished setting up payouts yet. We cannot take your payment until they do.')

  const origin = new URL(req.url).origin
  const metadata = { taskmate: 'job', payment_id: payment.id as string, booking_id: booking.id }
  // Pressing pay twice sends the same key, so it can only make one checkout. If a detail below changes, the key does too.
  // Otherwise Stripe would refuse the new checkout, and the customer could not pay for a day.
  const details = createHash('sha256').update([origin, user.email, account.id, payment.amount_cents, payment.booking_fee_cents].join('|')).digest('hex').slice(0, 12)
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      customer_email: user.email,
      client_reference_id: user.id,
      allowed_payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } }, // Its pre-ticked "save my details" box blocks paying until a phone number is typed.
      adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
      line_items: [
        line(`TaskMate job: ${(booking.jobs as { title: string }).title}`, payment.amount_cents),
        ...(payment.booking_fee_cents ? [line('TaskMate booking fee', payment.booking_fee_cents)] : []),
      ],
      metadata,
      payment_intent_data: {
        metadata,
        capture_method: 'automatic', // Stripe's fee is then known when the payment is recorded. The default works it out later.
        receipt_email: user.email,
        // The worker is sent exactly their share. TaskMate keeps its commission and the booking fee, and pays Stripe from those.
        transfer_data: { destination: account.id, amount: payment.worker_payout_cents },
        transfer_group: transferGroup(payment.id),
      },
      success_url: `${origin}/?payment=success&booking=${booking.id}#bookings/customer`,
      cancel_url: `${origin}/?payment=cancelled#bookings/customer`,
    },
    { idempotencyKey: `taskmate-job-${payment.id}-${payment.stripe_checkout_session_id ?? 'first'}-${details}` },
  )
  await run(db.from('payments').update({ stripe_checkout_session_id: session.id, livemode, updated_at: new Date().toISOString() }).eq('id', payment.id).eq('status', 'pending'))
  return { url: session.url }
})

export const config: Config = { path: '/api/jobs/pay', method: 'POST' }
