import type { Config } from '@netlify/functions'
import { database, endpoint, HttpError, requireSameMode, requireUser, run, stripeClient } from '../lib/server.mts'
import { settleBooking } from '../lib/payments.mts'

/**
 * Called after someone cancels, declines or confirms a job, so refunds and worker payments start straight away.
 * It cannot be used to choose where money goes: the database already decided that. The hourly check does the same.
 */
export default endpoint(async (req) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user } = await requireUser(req, db, true)
  await requireSameMode(db, livemode)
  const { bookingId } = (await req.json()) as { bookingId: string }
  if (!/^[0-9a-f-]{36}$/i.test(bookingId ?? '')) throw new HttpError(400, 'Choose a job.')
  const payment = await run(
    db.from('payments').select('id, livemode').eq('booking_id', bookingId).or(`customer_id.eq.${user.id},worker_id.eq.${user.id}`).maybeSingle(),
  )
  if (payment?.livemode === livemode) await settleBooking(stripe, db, payment.id)
})

export const config: Config = { path: '/api/jobs/settle', method: 'POST' }
