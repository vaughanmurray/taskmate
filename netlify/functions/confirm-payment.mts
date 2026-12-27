import type { Config } from '@netlify/functions'
import { database, endpoint, HttpError, requireSameMode, requireUser, run, stripeClient } from '../lib/server.mts'
import { recordJobPayment } from '../lib/payments.mts'

/** Called when a customer returns from checkout. It asks Stripe directly, so a slow webhook never leaves them waiting. */
export default endpoint(async (req) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user } = await requireUser(req, db)
  await requireSameMode(db, livemode)
  const { bookingId } = (await req.json()) as { bookingId: string }
  if (!/^[0-9a-f-]{36}$/i.test(bookingId ?? '')) throw new HttpError(400, 'Choose a job.')
  const find = () => run(
    db.from('payments').select('status, livemode, stripe_checkout_session_id').eq('booking_id', bookingId).eq('customer_id', user.id).maybeSingle(),
  )
  const payment = await find()
  if (!payment) throw new HttpError(404, 'Payment not found.')
  if (payment.status === 'pending' && payment.stripe_checkout_session_id && payment.livemode === livemode) {
    await recordJobPayment(stripe, db, await stripe.checkout.sessions.retrieve(payment.stripe_checkout_session_id))
    return { status: (await find()).status }
  }
  return { status: payment.status }
})

export const config: Config = { path: '/api/jobs/confirm', method: 'POST' }
