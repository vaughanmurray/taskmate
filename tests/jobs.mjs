// Job payments, refunds, chargebacks and payouts, in Stripe test mode.
import { admin, atEnd, booking, call, cardPayment, check, deliver, eq, hook, hourly, ignoreOthers, main, messages, one, paidJob, payment, q, rpc, sleep, stripe, user, worker } from './lib.mjs'
import { closeBrowser, payCheckout } from './checkout.mjs'

const state = (id) => one(`select status, refund_status, refunded_cents rc, booking_fee_refunded_cents fr, worker_sent_cents sent, charge_disputed cd, dispute_status ds, attention,
  failure_reason why, platform_net_cents net, stripe_fee_cents sf, dispute_fee_cents df from payments where id = $1`, [id])
const refund = (boss, body) => call('admin-payments', boss, body, 'refund-job')
const atStripe = async (intent) => (await stripe.refunds.list({ payment_intent: intent })).data

await main({
  async checkout() {
    atEnd(closeBrowser)
    const customer = await user('Casey Customer'), person = await worker()
    const b = await booking(customer, person, 50000), p = await payment(b)
    const [first, second] = [await call('pay-job', customer, { bookingId: b.id }), await call('pay-job', customer, { bookingId: b.id })]
    eq('pressing pay twice opens one checkout', first.url === second.url, true)
    eq('a declined card is refused on Stripe’s page', (await payCheckout(first.url, '4000000000000002', true)).declined, true)
    await deliver(p.id, ['payment_intent.payment_failed'])
    const declined = await state(p.id)
    check('the declined card is recorded and the job is still unpaid', declined.status === 'pending' && declined.why, declined)
    const page = await payCheckout(first.url)
    check('checkout shows $500 job, $15 booking fee and $515 total', /500\.00/.test(page.text) && /15\.00/.test(page.text) && /515\.00/.test(page.text) && /booking fee/i.test(page.text), page.text.slice(0, 300))
    check('the customer returns to TaskMate', /payment=success/.test(page.url))
    const sent = await deliver(p.id, ['checkout.session.completed'])
    eq('the webhook records it', sent.answers, ['200 OK'])
    eq('the same message again does nothing', await hook(sent.found[0]), '200 Already processed')
    const s = await state(p.id)
    eq('paid, and the worker is sent $410', [s.status, s.sent, s.why], ['paid', 41000, null])
    eq('TaskMate keeps commission + booking fee − Stripe’s fee', s.net, 9000 + 1500 - s.sf)
    const intent = await stripe.paymentIntents.retrieve((await payment(b)).stripe_payment_intent_id, { expand: ['latest_charge.transfer'] })
    eq('Stripe charged $515 and sent $410', [intent.amount_received, intent.latest_charge.transfer.amount, intent.currency], [51500, 41000, 'aud'])
    eq('the return page agrees', (await call('confirm-payment', customer, { bookingId: b.id })).status, 'paid')
    eq('the job cannot be paid again', (await call('pay-job', customer, { bookingId: b.id })).http, 409)
  },

  async refunds() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 50000), id = job.payment
    let r = await refund(boss, { paymentId: id, amountCents: 10000, alreadyRefundedCents: 0 })
    eq('part refund is confirmed by Stripe', [r.ok, r.confirmed, r.cents], [true, true, 10000])
    let s = await state(id)
    eq('$100 back: the worker gives back $82', [s.refund_status, s.rc, s.fr, s.sent], ['partial', 10000, 0, 32800])
    eq('a page that is out of date cannot refund', (await refund(boss, { paymentId: id, amountCents: 10000, alreadyRefundedCents: 0 })).http, 409)
    eq('booking fee without the full job price refused', (await refund(boss, { paymentId: id, amountCents: 100, includeBookingFee: true })).http, 400)
    eq('more than is left refused', (await refund(boss, { paymentId: id, amountCents: 40001 })).http, 400)
    eq('negative amount refused', (await refund(boss, { paymentId: id, amountCents: -5 })).http, 400)
    eq('a customer cannot refund', (await refund(customer, { paymentId: id })).http, 403)
    eq('a worker cannot refund', (await refund(person, { paymentId: id })).http, 403)
    await Promise.all([1, 2, 3].map(() => refund(boss, { paymentId: id, amountCents: 5000, alreadyRefundedCents: 10000 })))
    s = await state(id)
    eq('three presses at once refund once', [s.rc, (await atStripe(job.intent)).length], [15000, 2])
    r = await refund(boss, { paymentId: id, includeBookingFee: true })
    s = await state(id)
    eq('the rest and the booking fee', [r.confirmed, s.refund_status, s.rc, s.fr, s.sent], [true, 'refunded', 50000, 1500, 0])
    const sent = await deliver(job.intent, ['charge.refunded'], 3)
    check('refund messages arrive later and change nothing', sent.answers.length >= 3 && sent.answers.every((a) => a === '200 OK'), sent.answers)
    eq('same after the messages', await state(id), s)
    eq('nothing left to refund', (await refund(boss, { paymentId: id, includeBookingFee: true })).http, 409)
    eq('Stripe returned $515 in total', (await atStripe(job.intent)).reduce((sum, x) => sum + x.amount, 0), 51500)
  },

  async refundRefusedByBank() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000, 'pm_card_refundFail'), id = job.payment
    const first = await refund(boss, { paymentId: id })
    console.log('INFO first answer', JSON.stringify(first))
    const failed = await deliver(job.intent, ['refund.failed'], 1, 200)
    check('Stripe reports the refund failed', failed.answers.length >= 1 && failed.answers.every((a) => a === '200 OK'), failed.answers)
    let s = await state(id)
    eq('the record and the worker’s share are put back', [s.rc, s.refund_status, s.sent, s.status], [0, 'none', 8200, 'paid'])
    check('the admin is told what to do', /refused a refund of \$100\.00.*Pay them another way/.test(s.why ?? ''), s.why)
    // Stripe never sends a second refund to a card that refused one. The answer must say so instead of claiming success.
    const again = await refund(boss, { paymentId: id, alreadyRefundedCents: 0 })
    check('trying again says plainly that nothing was sent', again.http === 409 && /Nothing was sent.*Pay the customer another way/.test(again.error), again)
    eq('and nothing is recorded as refunded', [(await state(id)).rc, (await atStripe(job.intent)).length], [0, 1])
    eq('a note is needed to clear the warning', (await call('admin-payments', boss, { paymentId: id, note: ' ' }, 'refund-settled')).http, 400)
    eq('a member cannot clear it', (await call('admin-payments', customer, { paymentId: id, note: 'x' }, 'refund-settled')).http, 403)
    eq('the warning clears once the customer is paid another way', [(await call('admin-payments', boss, { paymentId: id, note: 'Bank transfer' }, 'refund-settled')).ok, (await state(id)).why], [true, null])
  },

  /** Refunds that never reached Stripe, or whose answer was lost, must be safe to press again. */
  async refundRetry() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const [lost, error] = [await paidJob(customer, person, 10000), await paidJob(customer, person, 10000)]
    const refunds = Object.getPrototypeOf(stripe.refunds), real = refunds.create, keys = []
    refunds.create = async function (body, options) {
      keys.push(options.idempotencyKey)
      await real.call(this, body, options)
      throw new stripe.constructor.errors.StripeConnectionError({ message: 'The connection dropped' })
    }
    const first = await refund(boss, { paymentId: lost.payment, amountCents: 4000 })
    check('a lost answer is not called a success', first.http === 502 && /did not confirm/.test(first.error), first)
    refunds.create = real
    const stale = await refund(boss, { paymentId: lost.payment, amountCents: 4000, alreadyRefundedCents: 0 })
    eq('pressing again finds the first refund instead of sending a second', [stale.http, (await atStripe(lost.intent)).length, (await state(lost.payment)).rc], [409, 1, 4000])

    refunds.create = function (body, options) { keys.push(options.idempotencyKey); return real.call(this, { ...body, amount: 99_999_999 }, options) } // Stripe itself refuses this.
    const no = await refund(boss, { paymentId: error.payment })
    check('a refund Stripe refuses is reported as not sent', no.http === 502 && /not sent/.test(no.error), no)
    refunds.create = function (body, options) { keys.push(options.idempotencyKey); return real.call(this, body, options) }
    const yes = await refund(boss, { paymentId: error.payment })
    refunds.create = real
    eq('trying again really refunds', [yes.confirmed, (await atStripe(error.intent)).length, (await state(error.payment)).rc], [true, 1, 10000])
    check('because each failed attempt changes the key', keys.at(-1) !== keys.at(-2), keys)
  },

  async lateTransfer() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const b = await booking(customer, person, 10000)
    const { intent, message } = await cardPayment(b, person, 'pm_card_visa', 'automatic_async') // Stripe attaches the transfer a moment later.
    await hook(message)
    await sleep(4000)
    const id = (await payment(b)).id
    await refund(boss, { paymentId: id, amountCents: 5000 })
    const s = await state(id)
    eq('the worker’s share is still found and half is taken back', [s.rc, s.sent, (await atStripe(intent)).length], [5000, 4100, 1])
  },

  async refundPending() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000, 'pm_card_pendingRefund')
    const r = await refund(boss, { paymentId: job.payment })
    eq('a refund still on its way is not called confirmed', [r.ok, r.confirmed], [true, false])
    const again = await refund(boss, { paymentId: job.payment })
    eq('it cannot be sent twice while it is on its way', [again.http, (await atStripe(job.intent)).length], [409, 1])
  },

  async chargeback() {
    const customer = await user('Casey Customer'), person = await worker('Wren Worker', 1), boss = await admin()
    const [won, lost] = await Promise.all([paidJob(customer, person, 20000, 'pm_card_createDispute'), paidJob(customer, person, 20000, 'pm_card_createDispute')])
    const follow = async (job, evidence, result) => {
      const opened = await deliver(job.intent, ['charge.dispute.created'])
      let s = await state(job.payment)
      eq(`${result}: the worker’s share is taken back while the bank decides`, [s.cd, s.ds, s.sent], [true, 'needs_response', 0])
      eq(`${result}: refunding on top of a chargeback is refused`, (await refund(boss, { paymentId: job.payment })).http, 409)
      const dispute = opened.found[0].data.object.id
      await stripe.disputes.update(dispute, { evidence: { uncategorized_text: evidence }, submit: true })
      const updated = await deliver(dispute, ['charge.dispute.updated'], 1, 60)
      check(`${result}: charge.dispute.updated is handled`, updated.answers.length && updated.answers.every((a) => a === '200 OK'), updated.answers)
      await deliver(dispute, ['charge.dispute.closed'])
      return state(job.payment)
    }
    const [a, b] = await Promise.all([follow(won, 'winning_evidence', 'won'), follow(lost, 'losing_evidence', 'lost')])
    eq('won: the worker is paid again', [a.cd, a.ds, a.sent, a.attention], [false, 'won', 16400, null])
    eq('lost: the worker keeps nothing', [b.cd, b.ds, b.sent], [true, 'lost', 0])
    const old = (await messages(lost.intent, ['charge.dispute.created']))[0]
    await q('delete from stripe_events where id = $1', [old.id])
    await hook(old)
    eq('an old "opened" message after it is lost changes nothing', [(await state(lost.payment)).ds, (await state(lost.payment)).sent], ['lost', 0])
  },

  async bankEnquiry() {
    const customer = await user('Casey Customer'), person = await worker('Wren Worker', 2), boss = await admin()
    const job = await paidJob(customer, person, 20000, 'pm_card_createDisputeInquiry')
    await deliver(job.intent, ['charge.dispute.created'])
    let s = await state(job.payment)
    eq('an early enquiry has not taken the money, so the worker keeps their share', [s.cd, s.ds, s.sent], [true, 'warning_needs_response', 16400])
    const r = await refund(boss, { paymentId: job.payment })
    s = await state(job.payment)
    eq('the customer can be refunded, which avoids a chargeback', [r.confirmed, s.rc, s.sent], [true, 20000, 0])
  },

  async missedMessages() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const [refunded, disputed, unpaid] = await Promise.all([paidJob(customer, person, 10000), paidJob(customer, person, 10000, 'pm_card_createDispute'), booking(customer, person, 2000)])
    // A payment whose message never arrives, a refund made by hand in Stripe, and a chargeback. No webhook for any of them.
    const paid = await cardPayment(unpaid, person)
    await stripe.refunds.create({ payment_intent: refunded.intent })
    await messages(refunded.intent, ['charge.refunded'])
    await messages(disputed.intent, ['charge.dispute.created'])
    await ignoreOthers(refunded.intent, disputed.intent)
    console.log('INFO hourly check took', await hourly(), 's')
    let s = await state(refunded.payment)
    eq('the hourly check finds a missed refund', [s.refund_status, s.rc, s.sent], ['refunded', 10000, 0])
    s = await state(disputed.payment)
    eq('the hourly check finds a missed chargeback', [s.cd, s.ds, s.sent], [true, 'needs_response', 0])
    await hook(paid.message)
    const recorded = await state((await payment(unpaid)).id)
    eq('$20 job: 18% commission, worker sent $16.40, $2 booking fee', [recorded.status, recorded.sent, recorded.net], ['paid', 1640, 560 - recorded.sf])
    check('a $20 job still earns TaskMate money after Stripe’s fee', recorded.net > 0, recorded)
    eq('a second hourly check changes nothing', await hourly().then(() => state(refunded.payment)), await state(refunded.payment))
    await rpc(boss, 'admin_money')
  },

  async problemsDuringCheckout() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const b = await booking(customer, person, 10000)
    await rpc(customer, 'open_dispute', { p_booking: b.id, p_reason: 'The gate still does not close' })
    let paid = await cardPayment(b, person)
    await hook(paid.message)
    eq('a problem reported mid-checkout: not recorded as paid', (await payment(b)).status, 'pending')
    eq('the full $103 goes back', (await atStripe(paid.intent)).map((x) => x.amount), [10300])
    const open = await one("select id from disputes where booking_id = $1 and status = 'open'", [b.id])
    await rpc(boss, 'admin_resolve_dispute', { p_dispute: open.id, p_resolution: 'excluded', p_note: 'Cancelled' })
    paid = await cardPayment(b, person)
    await hook(paid.message)
    const s = await state((await payment(b)).id)
    eq('paying a cancelled job is returned in full', [s.refund_status, s.rc, s.fr, s.sent], ['refunded', 10000, 300, 0])

    const twice = await paidJob(customer, person, 10000)
    const extra = await cardPayment(twice, person)
    await hook(extra.message)
    eq('a second payment for one job is returned', [(await atStripe(extra.intent)).map((x) => x.amount), (await state(twice.payment)).sent], [[10300], 8200])
    await hook({ ...extra.message, id: extra.message.id + 'b' })
    eq('and only once', (await atStripe(extra.intent)).length, 1)
  },

  async disputeWithRefund() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000)
    await rpc(customer, 'open_dispute', { p_booking: job.id, p_reason: 'The palings fell off the next day' })
    const d = await one('select id from disputes where booking_id = $1', [job.id])
    const r = await refund(boss, { bookingId: job.id, includeBookingFee: true })
    eq('refund from the dispute screen: job price and booking fee', [r.confirmed, r.cents], [true, 10300])
    const repeat = await refund(boss, { bookingId: job.id, includeBookingFee: true })
    eq('pressing it again sends nothing more', [repeat.ok, repeat.cents, (await atStripe(job.intent)).length], [true, 0, 1])
    await rpc(boss, 'admin_resolve_dispute', { p_dispute: d.id, p_resolution: 'worker_fault', p_note: 'Refunded' })
    eq('the booking counts against the worker', (await one('select outcome from bookings where id = $1', [job.id])).outcome, 'worker_fault')
  },

  async payouts() {
    const person = await worker(), fresh = await user('Nora Newworker'), boss = await admin()
    await q("update stripe_accounts set updated_at = now() - interval '1 hour'")
    let s = await call('payouts', person, {}, 'status')
    eq('a finished worker is ready', [s.started, s.ready], [true, true])
    check('their bank payouts are recorded', (await one('select count(*)::int n from worker_payouts where worker_id = $1', [person.id])).n > 0)
    const began = Date.now()
    await call('payouts', person, {}, 'status')
    check('opening the dashboard again does not ask Stripe', Date.now() - began < 250, `${Date.now() - began} ms`)
    const links = [await call('payouts', fresh, {}, 'start'), await call('payouts', fresh, {}, 'start')]
    check('a new worker gets Stripe’s sign-up page', links.every((l) => /^https:\/\/connect\.stripe\.com\//.test(l.url ?? '')), links)
    eq('pressing it twice keeps one account', (await q('select 1 from stripe_accounts where worker_id = $1', [fresh.id])).length, 1)
    s = await call('payouts', fresh, {}, 'status')
    eq('not ready until Stripe has finished', [s.started, s.ready], [true, false])
    const customer = await user('Casey Customer'), b = await booking(customer, fresh, 5000)
    eq('a customer cannot pay a worker who cannot be paid', (await call('pay-job', customer, { bookingId: b.id })).http, 409)
    const status = await call('admin-payments', boss, {}, 'status')
    eq('the admin Stripe page loads', [status.http, status.livemode, status.connectEnabled], [200, false, true])
    for (const kind of ['payments', 'payouts', 'workers', 'bookings', 'disputes', 'memberships', 'membership_payments', 'accounts', 'log']) await rpc(boss, 'admin_list', { p_kind: kind, p_search: '' })
    check('every admin list loads', true)
  },

  /** 60 payout accounts and 30 open checkouts in one hour is far more than TaskMate has today. */
  async hourlyCheckIsQuick() {
    const person = await worker(), customer = await user('Casey Customer')
    for (let i = 0; i < 59; i++) {
      const other = await user('Busy Worker')
      await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode, updated_at) values ($1, $2, true, true, false, now() - interval '2 days')", [other.id, person.account])
    }
    await q("update stripe_accounts set updated_at = now() - interval '2 days'")
    const b = await booking(customer, person, 5000), { url } = await call('pay-job', customer, { bookingId: b.id })
    check('checkout opened', url)
    await ignoreOthers(customer.id)
    const seconds = await hourly()
    const left = (await one("select count(*)::int n from stripe_accounts where updated_at < now() - interval '1 day'")).n
    console.log(`INFO ${seconds.toFixed(1)}s, ${60 - left} of 60 accounts reached`)
    check('it finishes well inside Netlify’s 30 seconds', seconds < 26, seconds)
    await q("update stripe_accounts set updated_at = now() - interval '2 hours'")
    const quiet = await hourly()
    console.log(`INFO a quiet hour takes ${quiet.toFixed(1)}s`)
    check('a quiet hour is quick', quiet < 10, quiet)
    await stripe.checkout.sessions.expire(url.match(/cs_test_\w+/)[0]).catch(() => {})
    await sleep(0)
  },
})
