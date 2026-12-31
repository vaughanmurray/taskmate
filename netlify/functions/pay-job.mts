import { createHash } from 'node:crypto'
import type { Config } from '@netlify/functions'
import type Stripe from 'stripe'
import { database, endpoint, HttpError, requirePaymentsOpen, requireSameMode, requireUser, run, stripeClient } from '../lib/server.mts'
import { refreshAccount } from '../lib/connect.mts'
import { closeCheckout, recordJobPayment, transferGroup } from '../lib/payments.mts'

const line = (name: string, amount: number) => ({
  quantity: 1, price_data: { currency: 'aud', unit_amount: amount, product_data: { name } },
})
const HOUR = 3600
const PAID = 'This job has already been paid. Refresh to see it.'

/**
 * Opens the checkout for a booking. The customer pays TaskMate the job price and the booking fee.
 * Nothing goes to the worker here: their share is sent by settleBooking once the job is confirmed done.
 */
export default endpoint(async (req) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user } = await requireUser(req, db)
  await requireSameMode(db, livemode)
  await requirePaymentsOpen(db, livemode)

  const { bookingId, totalCents } = (await req.json()) as { bookingId: string; totalCents?: number }
  if (!/^[0-9a-f-]{36}$/i.test(bookingId ?? '')) throw new HttpError(400, 'Choose a job to pay for.')
  const booking = await run(
    db.from('bookings').select('id, stage, awaiting_payment, worker_id, jobs(title)').eq('id', bookingId).eq('customer_id', user.id).maybeSingle(),
  ) as { id: string; stage: string; awaiting_payment: boolean; worker_id: string; jobs: unknown } | null
  if (!booking) throw new HttpError(404, 'Booking not found.')
  const find = async () => await run(db.from('payments').select('*').eq('booking_id', booking.id).maybeSingle())
  let payment = await find()
  // "completed" is for work that was finished before customers paid up front.
  if (!payment || payment.status !== 'pending' || !(booking.awaiting_payment || booking.stage === 'completed')) {
    throw new HttpError(409, 'This job does not need a payment.')
  }

  // The fee and the Customer Plus membership are checked again now, not when the page was opened.
  const total = await run(db.rpc('svc_booking_total', { p_payment: payment.id, p_save: false })) as number
  const changed = total !== payment.amount_cents + payment.booking_fee_cents

  // Reuse an unfinished checkout, so one job can never have two that could both be paid.
  if (payment.stripe_checkout_session_id && payment.livemode === livemode) {
    let existing = await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id)
    if (existing.status === 'open' && (changed || existing.amount_total !== total)) {
      await closeCheckout(stripe, db, existing.id)
      existing = await stripe.checkout.sessions.retrieve(existing.id)
    }
    if (existing.status === 'open' && (totalCents ?? total) === total) return { url: existing.url }
    if (existing.status === 'complete') {
      await recordJobPayment(stripe, db, existing)
      if ((await find())!.status !== 'pending') throw new HttpError(409, PAID)
      // Still pending means it was refunded because of a reported problem. That is settled now, so a new checkout is fine.
      const intent = await stripe.paymentIntents.retrieve(existing.payment_intent as string, { expand: ['latest_charge'] })
      if (!(intent.latest_charge as Stripe.Charge | null)?.refunded) throw new HttpError(409, 'Your payment is being confirmed. Refresh in a moment.')
    }
  }
  if (changed) {
    await run(db.rpc('svc_booking_total', { p_payment: payment.id, p_save: true }))
    payment = (await find())!
  }
  if (totalCents != null && totalCents !== total) throw new HttpError(409, 'The total has changed since you opened this page. Refresh to see the new total before you pay.')

  const account = await refreshAccount(stripe, db, booking.worker_id, livemode)
  if (!account?.ready) throw new HttpError(409, 'This worker has not finished setting up payouts yet. We cannot take your payment until they do.')

  const origin = new URL(req.url).origin
  const metadata = { taskmate: 'job', payment_id: payment.id as string, booking_id: booking.id }
  // Closes itself after one to two hours, so a price or membership cannot stay out of date for long.
  const expires = (Math.floor(Date.now() / 1000 / HOUR) + 2) * HOUR
  // Pressing pay twice sends the same key, so it can only make one checkout. If a detail below changes, the key does too.
  // Otherwise Stripe would refuse the new checkout, and the customer could not pay for a day.
  const details = createHash('sha256').update([origin, user.email, payment.amount_cents, payment.booking_fee_cents, expires].join('|')).digest('hex').slice(0, 12)
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      customer_email: user.email,
      client_reference_id: user.id,
      allowed_payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } }, // Its pre-ticked "save my details" box blocks paying until a phone number is typed.
      adaptive_pricing: { enabled: false }, // Everyone is charged in Australian dollars.
      expires_at: expires,
      line_items: [
        line(`TaskMate job: ${(booking.jobs as { title: string }).title}`, payment.amount_cents),
        ...(payment.booking_fee_cents ? [line('TaskMate booking fee', payment.booking_fee_cents)] : []),
      ],
      metadata,
      payment_intent_data: {
        metadata,
        capture_method: 'automatic', // Stripe's fee is then known when the payment is recorded. The default works it out later.
        receipt_email: user.email,
        transfer_group: transferGroup(payment.id),
      },
      success_url: `${origin}/?payment=success&booking=${booking.id}#bookings/customer`,
      cancel_url: `${origin}/?payment=cancelled#bookings/customer`,
    },
    { idempotencyKey: `taskmate-job-${payment.id}-${payment.stripe_checkout_session_id ?? 'first'}-${details}` },
  )
  const saved = await run(db.from('payments').update({ stripe_checkout_session_id: session.id, livemode, updated_at: new Date().toISOString() })
    .eq('id', payment.id).eq('status', 'pending').select('id'))
  // Cancelled in another tab a moment ago.
  if (!saved.length) {
    await closeCheckout(stripe, db, session.id)
    throw new HttpError(409, 'This booking has changed. Refresh to see it.')
  }
  return { url: session.url }
})

export const config: Config = {
  path: '/api/jobs/pay', method: 'POST',
  // Stops one address from opening checkouts over and over. The Netlify plan allows two of these rules, and the other is on the memberships endpoint.
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
