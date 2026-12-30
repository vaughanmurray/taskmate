import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { paymentsOpen, run } from './server.mts'
import { refreshAccount } from './connect.mts'
import { settleMembership } from './membership.mts'

/** A problem that sending the event again cannot fix. It is kept in stripe_events for an administrator to look at. */
export class NotRecorded extends Error {
  name = 'NotRecorded'
}

export const refId = (ref: string | { id: string } | null | undefined) => (typeof ref === 'string' ? ref : ref?.id)

/** The payment and every transfer for one job carry this, so they can always be found together. */
export const transferGroup = (paymentId: string) => `taskmate_${paymentId}`

type Payment = {
  id: string; booking_id: string; worker_id: string; status: string; amount_cents: number; booking_fee_cents: number
  worker_payout_cents: number; refunded_cents: number; booking_fee_refunded_cents: number; dispute_status: string | null
  stripe_payment_intent_id: string | null; stripe_transfer_id: string | null; livemode: boolean; attention: string | null; failed_moves: number
  released_at: string | null; refund_due: 'job' | 'all' | null; stripe_charge_id: string | null; charge_disputed: boolean; stripe_checkout_session_id: string | null
}
const PAYMENT_FIELDS =
  'id, booking_id, worker_id, status, amount_cents, booking_fee_cents, worker_payout_cents, refunded_cents, booking_fee_refunded_cents, dispute_status, stripe_payment_intent_id, stripe_transfer_id, livemode, attention, failed_moves, released_at, refund_due, stripe_charge_id, charge_disputed, stripe_checkout_session_id'

/** Returns everything to the customer. Safe to repeat. Payments from the earlier website also have a transfer to take back. */
async function returnMoney(stripe: Stripe, charge: Stripe.Charge | null, intentId: string, why: 'cancelled' | 'duplicate' | 'on-hold') {
  try {
    await stripe.refunds.create(
      { payment_intent: intentId, reason: why === 'duplicate' ? why : undefined, ...(charge?.transfer && { reverse_transfer: true }), metadata: { taskmate: why } },
      { idempotencyKey: `taskmate-${why}-${intentId}` },
    )
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError && error.code === 'charge_already_refunded')) throw error
  }
}

/** Records a paid checkout. The webhook, the return page and the hourly check can all call this for the same payment. */
export async function recordJobPayment(stripe: Stripe, db: SupabaseClient, session: Stripe.Checkout.Session) {
  const intentId = refId(session.payment_intent)
  if (!intentId || session.payment_status !== 'paid' || session.currency !== 'aud') return
  const paymentId = session.metadata!.payment_id
  const payment = await run(db.from('payments').select('status').eq('id', paymentId).maybeSingle())
  // The payment record is always made before the checkout, so a missing one will never turn up later.
  if (!payment) throw new NotRecorded(`Job payment ${paymentId} was not recorded: unknown`)
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge.balance_transaction'] })
  const charge = intent.latest_charge as Stripe.Charge | null
  // The job was cancelled while the customer still had the checkout open. They must not pay for it.
  if (payment.status === 'cancelled') await returnMoney(stripe, charge, intentId, 'cancelled')
  // Already given back because a problem was open at the time. Once that is settled the customer pays with a new checkout.
  if (payment.status === 'pending' && charge?.refunded) {
    const refunds = await stripe.refunds.list({ payment_intent: intentId, limit: 10 })
    if (refunds.data.some((refund) => refund.metadata?.taskmate === 'on-hold')) return
  }
  const result = await run(
    db.rpc('svc_record_job_payment', {
      p_payment: paymentId, p_intent: intentId, p_charge: charge?.id ?? null, p_amount: session.amount_total,
      p_fee: (charge?.balance_transaction as Stripe.BalanceTransaction | null)?.fee ?? 0,
      p_transfer: refId(charge?.transfer) ?? null, p_receipt: charge?.receipt_url ?? null, p_livemode: session.livemode,
    }),
  )
  if (result === 'duplicate') return returnMoney(stripe, charge, intentId, 'duplicate')
  // A problem was reported while the checkout was open. The money goes back until the problem is settled.
  if (result === 'on_hold') return returnMoney(stripe, charge, intentId, 'on-hold')
  if (result !== 'paid' && result !== 'already') throw new NotRecorded(`Job payment ${paymentId} was not recorded: ${result}`)
  await catchUp(stripe, db, intentId)
  // Only does something for work that was already finished before it was paid for.
  await settleBooking(stripe, db, paymentId)
}

/** The worker's tier does not count a payment while the customer's bank is disputing it, or if the dispute is lost. */
const isAgainstWorker = (dispute: Stripe.Dispute) => !['won', 'warning_closed', 'prevented'].includes(dispute.status)
/** In these states the bank has taken the money back from TaskMate. An early "warning" has not taken anything yet. */
const MONEY_TAKEN = ['needs_response', 'under_review', 'lost']

/** Reads refunds and card disputes from Stripe as they are right now, so the order that events arrive in does not matter. */
export async function catchUp(stripe: Stripe, db: SupabaseClient, intentId: string, restore = false) {
  const [intent, disputes] = await Promise.all([
    stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] }),
    stripe.disputes.list({ payment_intent: intentId, limit: 10 }),
  ])
  const refunded = (intent.latest_charge as Stripe.Charge | null)?.amount_refunded ?? 0
  await run(db.rpc('svc_record_refund', { p_intent: intentId, p_refunded: refunded }))
  const dispute = disputes.data.find(isAgainstWorker) ?? disputes.data[0]
  if (dispute) {
    const fee = disputes.data.flatMap((d) => d.balance_transactions).reduce((sum, t) => sum + t.fee, 0)
    await run(db.rpc('svc_record_dispute', { p_intent: intentId, p_open: isAgainstWorker(dispute), p_status: dispute.status, p_fee: fee }))
  }
  const payment = await run(db.from('payments').select(PAYMENT_FIELDS).eq('stripe_payment_intent_id', intentId).maybeSingle()) as Payment | null
  const charge = intent.latest_charge as Stripe.Charge | null
  if (payment) {
    // Stripe can attach the worker's transfer a moment after the payment. Without it their share could not be taken back.
    const transfer = refId(charge?.transfer)
    if (transfer && !payment.stripe_transfer_id) {
      await run(db.from('payments').update({ stripe_transfer_id: transfer }).eq('id', payment.id))
      payment.stripe_transfer_id = transfer
    }
    return settleWorker(stripe, db, payment, restore || dispute?.status === 'won')
  }
  await settleMembership(stripe, db, intentId, {
    returned: Boolean(charge && refunded >= charge.amount), lost: dispute?.status === 'lost', withBank: MONEY_TAKEN.includes(dispute?.status ?? ''),
  })
}

/**
 * The customer's bank refused a refund, so the money came back to TaskMate and the customer has not been paid.
 * Records it where administrators look, because Stripe never tries again by itself.
 */
export async function noteFailedRefund(stripe: Stripe, db: SupabaseClient, refund: Stripe.Refund) {
  const intentId = refId(refund.payment_intent)
  if (!intentId) return
  const text = `The customer’s bank refused a refund of $${(refund.amount / 100).toFixed(2)}, so they have not been paid back`
  const known = await run(db.from('payments').update({ failure_reason: `${text}. Pay them another way, such as a bank transfer.` }).eq('stripe_payment_intent_id', intentId).select('id'))
  if (known.length) return
  const membership = await run(db.from('membership_payments').update({ failure_reason: `The bank refused a refund of $${(refund.amount / 100).toFixed(2)}, so it has not been paid back.` })
    .eq('stripe_payment_intent_id', intentId).select('id'))
  if (membership.length) return
  // A payment that was sent straight back was never recorded against the job, so say exactly which one it was.
  const { metadata } = await stripe.paymentIntents.retrieve(intentId)
  if (metadata.taskmate !== 'job') return
  const note = `${text}. Refund ${intentId} in Stripe.`
  const payment = await run(db.from('payments').select('status').eq('id', metadata.payment_id).maybeSingle())
  // On a paid job, "attention" only says whether the worker's share is right, and is cleared once it is.
  await run(db.from('payments').update(payment?.status === 'paid' ? { failure_reason: note } : { attention: note }).eq('id', metadata.payment_id))
}

class Waiting extends Error {}

const FAILED = ['failed', 'canceled']

/**
 * Sends money back to a customer. Stripe repeats its first answer when it sees the same key again, so two requests at once
 * refund once. Every attempt that failed changes the key, so trying again is a new refund.
 */
export async function sendRefund(stripe: Stripe, intent: string, paymentId: string, before: number, cents: number, refused: number, why: string) {
  const sent = await stripe.refunds.list({ payment_intent: intent, limit: 100 })
  const failures = sent.data.filter((refund) => FAILED.includes(refund.status ?? '')).length + refused
  const { id } = await stripe.refunds.create(
    { payment_intent: intent, amount: cents, metadata: { taskmate: why } },
    { idempotencyKey: `taskmate-refund-${paymentId}-${before}-${cents}-${failures}` },
  )
  // The answer can be a repeat of an earlier one, so read what the refund is now.
  const refund = await stripe.refunds.retrieve(id)
  return { refund, failed: FAILED.includes(refund.status ?? '') }
}

const findPayment = async (db: SupabaseClient, id: string) =>
  await run(db.from('payments').select(PAYMENT_FIELDS).eq('id', id).maybeSingle()) as Payment | null

/**
 * Does whatever a booking's money is waiting for: closes a checkout nobody should pay, sends a refund that is owed,
 * or sends the worker their share. The database decides which, so this is safe to call at any time and to repeat.
 * Returns why the worker's share is still waiting, if it is.
 */
export async function settleBooking(stripe: Stripe, db: SupabaseClient, paymentId: string): Promise<string | null> {
  let payment = await findPayment(db, paymentId)
  if (!payment) return null
  if (payment.status === 'cancelled') {
    if (payment.stripe_checkout_session_id) await closeCheckout(stripe, db, payment.stripe_checkout_session_id)
    return null
  }
  if (payment.status !== 'paid' || (payment.released_at && !payment.refund_due) || !payment.stripe_payment_intent_id) return null
  // Start from what Stripe says now, in case of a refund made there or a dispute that has just been opened.
  await catchUp(stripe, db, payment.stripe_payment_intent_id)
  payment = (await findPayment(db, paymentId))!
  if (payment.refund_due) {
    await refundOwed(stripe, db, payment)
    return null
  }
  await refreshAccount(stripe, db, payment.worker_id, payment.livemode)
  const waiting = await run(db.rpc('svc_release_payment', { p_payment: payment.id })) as string | null
  if (waiting) return waiting
  await settleWorker(stripe, db, (await findPayment(db, paymentId))!, false)
  return null
}

/** Closes a checkout so it can never be paid. If it was paid a moment ago, that is recorded, and returned if the job was cancelled. */
export async function closeCheckout(stripe: Stripe, db: SupabaseClient, sessionId: string) {
  let session = await stripe.checkout.sessions.retrieve(sessionId)
  if (session.status === 'open') {
    try {
      session = await stripe.checkout.sessions.expire(sessionId)
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error
      session = await stripe.checkout.sessions.retrieve(sessionId)
      if (session.status === 'open') throw error
    }
  }
  if (session.status === 'complete') await recordJobPayment(stripe, db, session)
  return session.status
}

async function refundOwed(stripe: Stripe, db: SupabaseClient, payment: Payment) {
  const save = (values: object) => run(db.from('payments').update({ ...values, updated_at: new Date().toISOString() }).eq('id', payment.id))
  // The bank already gave the customer everything back.
  if (payment.dispute_status === 'lost') return save({ refund_due: null })
  // Refunding while the bank is deciding could pay the customer twice.
  if (payment.charge_disputed && !payment.dispute_status?.startsWith('warning_')) return
  const before = payment.refunded_cents + payment.booking_fee_refunded_cents
  const cents = payment.amount_cents + (payment.refund_due === 'all' ? payment.booking_fee_cents : 0) - before
  if (cents <= 0) return save({ refund_due: null, attention: null })
  try {
    const { refund, failed } = await sendRefund(stripe, payment.stripe_payment_intent_id!, payment.id, before, cents, payment.failed_moves, 'cancelled-job')
    // Stripe never tries a refused refund again, so an administrator has to arrange another way to pay.
    if (failed) await noteFailedRefund(stripe, db, refund)
    await save({ refund_due: null, attention: null })
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError)) throw error
    console.error('Refund owed', payment.id, error.message)
    return save({ attention: 'A refund the customer is owed could not be sent. TaskMate tries again every hour.', failed_moves: payment.failed_moves + 1 })
  }
  await catchUp(stripe, db, payment.stripe_payment_intent_id!)
}

/**
 * Makes what the worker holds match what they are owed: nothing until their share is released, then their share of the
 * job price less their part of any refund, and nothing while the bank has the money. Then writes down every transfer. Safe to repeat.
 */
async function settleWorker(stripe: Stripe, db: SupabaseClient, payment: Payment, restore: boolean) {
  const group = transferGroup(payment.id)
  // Only the transfer from the recorded payment and any sent again by us. A duplicate payment also makes a transfer, which
  // returnMoney takes back. Counting it here would take the worker's real share away.
  const list = async () => (await stripe.transfers.list({ transfer_group: group, limit: 100 })).data
    .filter((t) => t.id === payment.stripe_transfer_id || t.metadata.payment_id === payment.id)
  let transfers = await list()
  const held = transfers.reduce((sum, t) => sum + t.amount - t.amount_reversed, 0)
  const owed = !payment.released_at || MONEY_TAKEN.includes(payment.dispute_status ?? '')
    ? 0
    : payment.worker_payout_cents - Math.round((payment.worker_payout_cents * payment.refunded_cents) / payment.amount_cents)
  let attention: string | null = null

  try {
    let excess = held - owed
    for (const transfer of transfers) {
      const amount = Math.min(excess, transfer.amount - transfer.amount_reversed)
      if (amount <= 0) continue
      // The key includes what was already taken back, so two events at once can only do this one time.
      // It also counts earlier failures, because Stripe repeats a failed answer to the same key instead of trying again.
      await stripe.transfers.createReversal(transfer.id, { amount }, { idempotencyKey: `taskmate-take-back-${transfer.id}-${transfer.amount_reversed}-${amount}-${payment.failed_moves}` })
      excess -= amount
    }
    const share = { currency: 'aud', transfer_group: group, metadata: { taskmate: 'job', payment_id: payment.id } }
    if (held < owed && !(await paymentsOpen(db, payment.livemode))) {
      if (restore || !transfers.length) attention = 'The worker is owed money, but live payments are not approved.'
    } else if (held < owed && !transfers.length) {
      // A problem can be reported in the moment between release and sending, so look once more.
      const { stage } = await run(db.from('bookings').select('stage').eq('id', payment.booking_id).single())
      if (stage !== 'completed') throw new Waiting()
      // The worker's share, for the first and only time. It can only come out of this customer's payment, so Stripe itself
      // refuses to send more than was paid, and it arrives as soon as Stripe has cleared that payment.
      const { stripe_account_id: destination } = await run(
        db.from('stripe_accounts').select('stripe_account_id').eq('worker_id', payment.worker_id).eq('livemode', payment.livemode).single())
      await stripe.transfers.create(
        { ...share, amount: owed, destination, source_transaction: payment.stripe_charge_id! },
        { idempotencyKey: `taskmate-release-${payment.id}-${payment.failed_moves}` },
      )
    } else if (held < owed && restore) {
      // Only sent again when a dispute is won or a refund fails. A reversal made by hand in Stripe is left alone.
      await stripe.transfers.create(
        { ...share, amount: owed - held, destination: refId(transfers[0].destination)! },
        { idempotencyKey: `taskmate-give-back-${payment.id}-${transfers.length}-${held}-${owed}-${payment.failed_moves}` },
      )
    }
  } catch (error) {
    if (!(error instanceof Stripe.errors.StripeError || error instanceof Waiting)) throw error
    console.error('Worker balance', payment.id, error.message)
    attention = error instanceof Waiting ? 'The worker has not been sent their share, because a problem was reported.' : held > owed
      ? 'Part of the worker’s share could not be taken back. TaskMate tries again every hour.'
      : 'The worker’s share could not be sent to them. TaskMate tries again every hour.'
  }

  if (held !== owed) transfers = await list()
  await saveTransfers(stripe, db, payment, transfers)
  const sent = transfers.reduce((sum, t) => sum + t.amount - t.amount_reversed, 0)
  await run(db.from('payments').update({
    ...(transfers.length && !payment.stripe_transfer_id && { stripe_transfer_id: transfers.at(-1)!.id }), worker_sent_cents: sent, attention, failed_moves: payment.failed_moves + (attention ? 1 : 0), updated_at: new Date().toISOString(),
  }).eq('id', payment.id))
}

const at = (seconds: number) => new Date(seconds * 1000).toISOString()

async function saveTransfers(stripe: Stripe, db: SupabaseClient, payment: Payment, transfers: Stripe.Transfer[]) {
  const rows = []
  for (const transfer of transfers) {
    const shared = {
      payment_id: payment.id, worker_id: payment.worker_id, stripe_transfer_id: transfer.id,
      destination_payment: refId(transfer.destination_payment) ?? null, livemode: transfer.livemode,
    }
    rows.push({ ...shared, id: transfer.id, kind: 'sent', amount_cents: transfer.amount, created_at: at(transfer.created) })
    if (!transfer.amount_reversed) continue
    const reversals = await stripe.transfers.listReversals(transfer.id, { limit: 100 })
    for (const back of reversals.data) {
      rows.push({ ...shared, id: back.id, kind: 'taken_back', amount_cents: back.amount, created_at: at(back.created) })
    }
  }
  if (rows.length) await run(db.from('worker_transfers').upsert(rows))
}

/** Copies the worker's bank payouts from Stripe and links each one to the jobs inside it. */
export async function syncPayouts(stripe: Stripe, db: SupabaseClient, workerId: string, account: string, livemode: boolean) {
  const options = { stripeAccount: account }
  const { data } = await stripe.payouts.list({ limit: 50 }, options)
  if (!data.length) return
  await run(
    db.from('worker_payouts').upsert(data.map((p) => ({
      id: p.id, worker_id: workerId, stripe_account_id: account, amount_cents: p.amount, status: p.status, arrival_date: at(p.arrival_date),
      failure_reason: p.failure_message, livemode, created_at: at(p.created), updated_at: new Date().toISOString(),
    }))),
  )
  const unmatched = await run(db.from('worker_payouts').select('id').eq('worker_id', workerId).eq('livemode', livemode).eq('matched', false))
  for (const { id } of unmatched) {
    // Stripe only lists the contents of its automatic payouts.
    if (data.find((p) => p.id === id)?.automatic) {
      const sources: string[] = []
      for await (const line of stripe.balanceTransactions.list({ payout: id, limit: 100 }, options)) {
        const source = refId(line.source as string | { id: string } | null)
        if (source && line.type !== 'payout') sources.push(source)
      }
      if (sources.length) await run(db.from('worker_transfers').update({ payout_id: id }).in('destination_payment', sources).eq('worker_id', workerId))
    }
    await run(db.from('worker_payouts').update({ matched: true }).eq('id', id))
  }
}
