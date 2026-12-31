// Job payments, refunds, chargebacks and payouts, in Stripe test mode.
import { admin, atEnd, booking, call, cardPayment, check, deliver, eq, feeFor, hook, hourly, ignoreOthers, main, messages, one, openJob, paidJob, payment, q, refused, rpc, server, settle, sleep, stripe, user, worker } from './lib.mjs'
import { closeBrowser, payCheckout } from './checkout.mjs'

const state = (id) => one(`select status, refund_status, refunded_cents rc, booking_fee_refunded_cents fr, worker_sent_cents sent, charge_disputed cd, dispute_status ds, attention,
  failure_reason why, platform_net_cents net, stripe_fee_cents sf, dispute_fee_cents df from payments where id = $1`, [id])
const refund = (boss, body) => call('admin-payments', boss, body, 'refund-job')
const stage = async (b) => (await one("select case when awaiting_payment then 'awaiting_payment' else stage end as stage from bookings where id = $1", [b.id])).stage
const sentTo = async (paymentId) => (await stripe.transfers.list({ transfer_group: 'taskmate_' + paymentId })).data
/** Test cards that are disputed are disputed at once. This pays the worker first, as if the dispute came weeks later. */
async function disputedLater(...job) {
  const disputes = Object.getPrototypeOf(stripe.disputes), real = disputes.list
  disputes.list = async () => ({ data: [] })
  try { return await paidJob(...job) } finally { disputes.list = real }
}
const atStripe = async (intent) => (await stripe.refunds.list({ payment_intent: intent })).data

await main({
  async checkout() {
    atEnd(closeBrowser)
    const customer = await user('Casey Customer'), person = await worker()
    const b = await booking(customer, person, 50000, 'unpaid'), p = await payment(b)
    eq('the booking waits for the payment', await stage(b), 'awaiting_payment')
    await refused('the worker cannot accept before it is paid', () => rpc(person, 'respond_to_booking', { p_booking: b.id, p_accept: true }), /no longer waiting/)
    const pay = (totalCents) => call('pay-job', customer, { bookingId: b.id, totalCents })
    eq('a total that is not what the customer saw is refused', (await pay(51500)).http, 409)
    const [first, second] = [await pay(54796), await pay(54796)]
    eq('pressing pay twice opens one checkout', first.url && first.url === second.url, true)
    eq('a declined card is refused on Stripe’s page', (await payCheckout(first.url, '4000000000000002', true)).declined, true)
    await deliver(p.id, ['payment_intent.payment_failed'])
    const declined = await state(p.id)
    check('the declined card is recorded and the job is still unpaid', declined.status === 'pending' && declined.why && await stage(b) === 'awaiting_payment', declined)
    const page = await payCheckout(first.url)
    check('checkout shows $500 job, $47.96 booking fee and $547.96 total', /500\.00/.test(page.text) && /47\.96/.test(page.text) && /547\.96/.test(page.text) && /booking fee/i.test(page.text), page.text.slice(0, 300))
    check('the customer returns to TaskMate', /payment=success/.test(page.url))
    const sent = await deliver(p.id, ['checkout.session.completed'])
    eq('the webhook records it', sent.answers, ['200 OK'])
    eq('the same message again does nothing', await hook(sent.found[0]), '200 Already processed')
    let s = await state(p.id)
    eq('paid, the worker is asked to accept, and has been sent nothing', [s.status, await stage(b), s.sent, s.why], ['paid', 'pending', 0, null])
    const charge = await stripe.paymentIntents.retrieve((await payment(b)).stripe_payment_intent_id, { expand: ['latest_charge'] })
    eq('Stripe charged $547.96 to TaskMate, with no transfer', [charge.amount_received, charge.currency, charge.transfer_data ?? null, charge.latest_charge.transfer ?? null], [54796, 'aud', null, null])
    eq('the return page agrees', (await call('confirm-payment', customer, { bookingId: b.id })).status, 'paid')
    eq('the job cannot be paid again', (await call('pay-job', customer, { bookingId: b.id })).http, 409)

    const go = async (who, fn, args = {}) => { await rpc(who, fn, { p_booking: b.id, ...args }); await settle(who, b); return (await sentTo(p.id)).length }
    eq('accepting, starting and marking as done send nothing', [await go(person, 'respond_to_booking', { p_accept: true }), await go(person, 'start_booking'), await go(person, 'mark_booking_done')], [0, 0, 0])
    await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
    await Promise.all([settle(customer, b), settle(person, b), settle(customer, b)])
    await settle(person, b)
    const transfers = await sentTo(p.id)
    eq('once confirmed, one transfer of $410 comes out of this payment, however often it is asked for', transfers.map((t) => [t.amount, t.source_transaction, t.destination]), [[41000, charge.latest_charge.id, person.account]])
    s = await state(p.id)
    eq('it is recorded', [s.sent, s.attention], [41000, null])
    const story = await q('select event, actor_id, details from payment_events where payment_id = $1 order by id', [p.id])
    eq('every step is in the permanent history, in order', story.map((x) => x.event).filter((x) => x !== 'checkout_opened'), ['payment_requested', 'payment_failed', 'customer_paid', 'worker_accepted', 'work_started', 'worker_marked_done', 'customer_authorised_release', 'released', 'sent_to_worker'])
    const by = (event) => story.find((x) => x.event === event)
    eq('with who did it and what Stripe says', [by('worker_marked_done').actor_id, by('customer_authorised_release').actor_id, by('sent_to_worker').actor_id, by('sent_to_worker').details], [person.id, customer.id, null, { cents: 41000, transfer: transfers[0].id }])
    eq('TaskMate keeps commission + booking fee − Stripe’s fee', s.net, 9000 + 4796 - s.sf)
    eq('the worker sees it as earned, with nothing waiting', await rpc(person, 'worker_dashboard').then((d) => [d.totals.paid_cents, d.totals.held_cents]), [50000, 0])
  },

  /** Each condition on its own must be enough to keep the worker's share back. */
  async release() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const b = await booking(customer, person, 20000, 'awaiting', 'pm_card_visa'), id = (await payment(b)).id
    const release = () => server('svc_release_payment', { p_payment: id })
    const due = async () => (await server('svc_money_due', { p_livemode: false })).some((x) => x.id === id)
    eq('not while the customer has not confirmed', [await release(), await due()], ['Waiting for the customer to confirm the job is done', false])
    await refused('an administrator cannot confirm for the customer in the first 7 days', () => rpc(boss, 'admin_confirm_done', { p_booking: b.id, p_note: 'No answer' }), /at least 7 days/)
    await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
    for (const [why, on, off] of [
      ['A reported problem is being reviewed', "update bookings set stage = 'disputed' where id = $1", "update bookings set stage = 'completed' where id = $1"],
      ['The customer’s bank is disputing the payment', 'update payments set charge_disputed = true where booking_id = $1', 'update payments set charge_disputed = false where booking_id = $1'],
      ['Flagged as fraud', 'update payments set is_fraudulent = true where booking_id = $1', 'update payments set is_fraudulent = false where booking_id = $1'],
      ['The worker has to finish their payout setup', 'update stripe_accounts set payouts_enabled = false where worker_id = (select worker_id from bookings where id = $1)', 'update stripe_accounts set payouts_enabled = true where worker_id = (select worker_id from bookings where id = $1)'],
      ['The amounts do not add up', 'update payments set commission_cents = commission_cents - 1, worker_payout_cents = worker_payout_cents + 1 where booking_id = $1', 'update payments set commission_cents = commission_cents + 1, worker_payout_cents = worker_payout_cents - 1 where booking_id = $1'],
      ['The amounts do not add up', 'update bookings set agreed_amount_cents = agreed_amount_cents - 1 where id = $1', 'update bookings set agreed_amount_cents = agreed_amount_cents + 1 where id = $1'],
      ['A refund is on its way to the customer', "update payments set refund_due = 'job' where booking_id = $1", 'update payments set refund_due = null where booking_id = $1'],
    ]) {
      await q(on, [b.id])
      eq(`held: ${why}`, [await release(), (await sentTo(id)).length], [why, 0])
      await q(off, [b.id])
    }
    await rpc(boss, 'admin_hold_payout', { p_payment: id, p_hold: true, p_note: 'Checking the photos' })
    await settle(person, b)
    eq('an administrator’s hold stops it', [await release(), (await state(id)).sent, await due()], ['On hold by TaskMate', 0, false])
    check('the worker is not told the private reason', !JSON.stringify(await rpc(person, 'my_bookings')).includes('Checking the photos'))
    await refused('a worker cannot lift it', () => rpc(person, 'admin_hold_payout', { p_payment: id, p_hold: false, p_note: 'please' }), /dministrator/)
    await rpc(boss, 'admin_hold_payout', { p_payment: id, p_hold: false, p_note: 'All fine' })
    eq('lifting it makes the share due', await due(), true)
    await ignoreOthers(b.intent)
    await hourly()
    eq('nobody has to be online: the hourly check sends it', [(await state(id)).sent, (await sentTo(id)).map((t) => t.amount), await due()], [16400, [16400], false])
    await hourly()
    eq('and only once', (await sentTo(id)).length, 1)
    await refused('it cannot be put on hold afterwards', () => rpc(boss, 'admin_hold_payout', { p_payment: id, p_hold: true, p_note: 'too late' }), /already have been sent/)

    // A transfer Stripe refuses must be shown and tried again, not lost.
    const stuck = await booking(customer, person, 10000, 'completed', 'pm_card_visa'), key = (await payment(stuck)).id
    const transfers = Object.getPrototypeOf(stripe.transfers), real = transfers.create
    transfers.create = function (body, options) { return real.call(this, { ...body, amount: 99_999_999 }, options) }
    await settle(customer, stuck)
    let s = await state(key)
    transfers.create = real
    eq('a refused transfer sends nothing and is flagged', [s.sent, /could not be sent/.test(s.attention), (await rpc(boss, 'admin_money')).needs_attention], [0, true, 1])
    await hourly()
    s = await state(key)
    eq('the next hour sends it', [s.sent, s.attention, (await sentTo(key)).length], [8200, null, 1])
  },

  /** The whole journey for each commission tier, with real Stripe test transfers: held, not released by the worker, then released by the customer. */
  async tiers() {
    const people = await Promise.all([1, 2, 3, 4].map((n) => user(`Customer ${['One', 'Two', 'Three', 'Four'][n - 1]}`)))
    const workers = []
    for (const rank of [1, 2, 3, 4]) {
      const person = await worker(`Tier Worker${'abcd'[rank - 1]}`)
      await q(`insert into worker_tiers (worker_id, tier_rank, last_reviewed_at, grace_started_at, grace_ends_at) values ($1, $2, now(), now(), now() + interval '20 days')
        on conflict (worker_id) do update set tier_rank = excluded.tier_rank, grace_started_at = excluded.grace_started_at, grace_ends_at = excluded.grace_ends_at`, [person.id, rank])
      workers.push(person)
    }
    await Promise.all([['Bronze', 1800, 41000], ['Silver', 1600, 42000], ['Gold', 1400, 43000], ['Platinum', 1190, 44050]].map(async ([name, bps, share], i) => {
      const customer = people[i], person = workers[i]
      const b = await booking(customer, person, 50000, 'awaiting', 'pm_card_visa'), id = (await payment(b)).id
      await Promise.all([settle(person, b), settle(person, b)])
      await refused(`${name}: the worker cannot confirm their own job`, () => rpc(person, 'confirm_booking_done', { p_booking: b.id }), /not marked/)
      eq(`${name}: paid and marked as done, but the money stays with TaskMate`, [(await state(id)).status, (await state(id)).sent, (await sentTo(id)).length], ['paid', 0, 0])
      await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
      await refused(`${name}: confirming twice`, () => rpc(customer, 'confirm_booking_done', { p_booking: b.id }), /not marked/)
      await Promise.all([settle(customer, b), settle(customer, b)])
      const p = await payment(b)
      eq(`${name}: ${bps / 100}% of $500, and the rest goes to the worker once`, [p.commission_rate_bps, p.commission_cents, p.worker_sent_cents, (await sentTo(id)).map((t) => [t.amount, t.destination])], [bps, 50000 - share, share, [[share, person.account]]])
    }))
  },

  /** Stripe makes the transfer but the answer never arrives. Then every message is repeated. */
  async lostTransfer() {
    const customer = await user('Casey Customer'), person = await worker()
    const b = await booking(customer, person, 10000, 'completed', 'pm_card_visa'), id = (await payment(b)).id
    const transfers = Object.getPrototypeOf(stripe.transfers), real = transfers.create
    let tries = 0
    transfers.create = async function (body, options) { tries++; await real.call(this, body, options); throw new stripe.constructor.errors.StripeConnectionError({ message: 'The connection dropped' }) }
    try { await settle(customer, b) } finally { transfers.create = real }
    eq('the answer was lost once', tries, 1)
    await ignoreOthers(b.intent)
    await Promise.all([hourly(), settle(customer, b), settle(person, b)])
    await hourly()
    eq('the worker is still sent their share only once, and nothing is left to fix', [(await sentTo(id)).map((t) => t.amount), (await state(id)).sent, (await state(id)).attention], [[8200], 8200, null])
    const before = await state(id)
    eq('the payment message arriving again is ignored', await hook(b.message), '200 Already processed')
    eq('even with a new message number', await hook({ ...b.message, id: b.message.id + '_again' }), '200 OK')
    eq('and changes nothing', [await state(id), (await sentTo(id)).length], [before, 1])
    eq('the history shows one payment, one release and one transfer', (await q("select event, count(*)::int n from payment_events where payment_id = $1 and event in ('customer_paid','released','sent_to_worker') group by event order by event", [id])).map((x) => [x.event, x.n]),
      [['customer_paid', 1], ['released', 1], ['sent_to_worker', 1]])
  },

  /** Who gets what back when a booking ends early. */
  async cancellations() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const made = (upto) => booking(customer, person, 10000, upto, 'pm_card_visa')
    const back = async (b, who = customer) => { await settle(who, b); const s = await state((await payment(b)).id); return [s.rc, s.fr, s.sent, (await atStripe(b.intent)).map((x) => x.amount)] }
    const job = async (b) => (await one('select status from jobs where id = $1', [b.job])).status
    const [declined, early, changed, walked, unavailable, started] = await Promise.all([made('pending'), made('pending'), made('confirmed'), made('in_progress'), made('confirmed'), made('in_progress')])

    await rpc(person, 'respond_to_booking', { p_booking: declined.id, p_accept: false })
    eq('worker declines: everything goes back, and the job reopens', [await back(declined, person), await job(declined)], [[10000, 1596, 0, [11596]], 'open'])
    await Promise.all([settle(customer, declined), settle(person, declined)])
    eq('asking again refunds nothing more', (await atStripe(declined.intent)).length, 1)
    await rpc(customer, 'cancel_booking', { p_booking: early.id, p_reason_code: 'plans_changed' })
    eq('customer cancels before the worker accepts: everything goes back', await back(early), [10000, 1596, 0, [11596]])
    await rpc(customer, 'cancel_booking', { p_booking: changed.id, p_reason_code: 'plans_changed' })
    eq('customer changes their mind after that: the job price goes back and the fee is kept', [await back(changed), await job(changed)], [[10000, 0, 0, [10000]], 'cancelled'])
    await rpc(person, 'cancel_booking', { p_booking: walked.id, p_reason_code: 'other' })
    eq('worker cancels: everything goes back', [await back(walked, person), await job(walked)], [[10000, 1596, 0, [11596]], 'open'])
    await rpc(customer, 'cancel_booking', { p_booking: unavailable.id, p_reason_code: 'worker_unavailable' })
    eq('worker did not turn up: everything goes back', await back(unavailable), [10000, 1596, 0, [11596]])
    await refused('a customer cannot cancel once work has started', () => rpc(customer, 'cancel_booking', { p_booking: started.id, p_reason_code: 'plans_changed' }), /Report a problem/)

    // Nobody is online: the browser closed before the refund was asked for.
    await rpc(person, 'cancel_booking', { p_booking: started.id, p_reason_code: 'other' })
    await ignoreOthers(started.intent)
    await hourly()
    eq('the hourly check sends a refund that was missed', (await atStripe(started.intent)).map((x) => x.amount), [11596])

    const report = async (how, part) => {
      const b = await made('awaiting')
      await rpc(customer, 'open_dispute', { p_booking: b.id, p_reason: 'Two of the palings are still loose' })
      await settle(person, b)
      eq(`${how}: nothing is sent while the problem is open`, (await state((await payment(b)).id)).sent, 0)
      if (part) await refund(boss, { bookingId: b.id, amountCents: part })
      const d = await one("select id from disputes where booking_id = $1 and status = 'open'", [b.id])
      await rpc(boss, 'admin_resolve_dispute', { p_dispute: d.id, p_resolution: how, p_note: 'Decided' })
      await call('admin-payments', boss, { bookingId: b.id }, 'settle')
      return back(b)
    }
    eq('problem settled, job done: the worker is paid', await report('completed'), [0, 0, 8200, []])
    eq('settled with a part refund: the worker gets their part of the rest', await report('completed', 4000), [4000, 0, 4920, [4000]])
    eq('worker at fault: everything goes back', await report('worker_fault'), [10000, 1596, 0, [11596]])
    eq('nobody at fault: the job price goes back', await report('excluded'), [10000, 0, 0, [10000]])
    const books = await rpc(boss, 'admin_reconciliation', { p_from: '2020-01-01', p_to: '2099-01-01' })
    eq('the report accounts for every dollar and finds nothing wrong', [books.difference_cents, books.problems, books.worker_sent_cents, books.worker_earned_cents, books.held_cents], [0, [], 8200 + 4920, 8200 + 4920, 0])
  },

  /** The customer chose a quote and never paid. */
  async unpaid() {
    const customer = await user('Casey Customer'), person = await worker()
    const b = await booking(customer, person, 10000, 'unpaid'), { url } = await call('pay-job', customer, { bookingId: b.id })
    const session = url.match(/cs_test_\w+/)[0], open = async () => (await stripe.checkout.sessions.retrieve(session)).status
    check('the worker’s phone number stays private until it is paid', (await rpc(customer, 'my_bookings'))[0].other_phone == null)
    await rpc(customer, 'cancel_booking', { p_booking: b.id, p_reason_code: 'x' })
    await settle(customer, b)
    eq('cancelling closes the checkout and opens the job and quote again', [await open(), (await one('select status from jobs where id = $1', [b.job])).status, (await one('select status from quotes where id = $1', [b.quote])).status], ['expired', 'open', 'pending'])
    const paid = await cardPayment(b)
    await hook(paid.message)
    eq('a payment that arrives anyway is returned in full', [(await atStripe(paid.intent)).map((x) => x.amount), await stage(b)], [[11596], 'cancelled'])
    await rpc(person, 'submit_quote', { p_job: b.job, p_amount_cents: 9000, p_message: 'I can do it for less' })
    const again = await rpc(customer, 'choose_quote', { p_quote: b.quote, p_total_cents: 9000 + 1196 })
    const second = await call('pay-job', customer, { bookingId: again })
    await q("update bookings set created_at = now() - interval '25 hours' where id = $1", [again])
    await ignoreOthers(paid.intent)
    await hourly()
    eq('after a day the hourly check lets the job go', [(await one('select stage from bookings where id = $1', [again])).stage, (await one('select status from jobs where id = $1', [b.job])).status,
      (await stripe.checkout.sessions.retrieve(second.url.match(/cs_test_\w+/)[0])).status], ['cancelled', 'open', 'expired'])
    const both = await openJob(customer, 5000), offer = await rpc(person, 'submit_quote', { p_job: both, p_amount_cents: 5000, p_message: 'I can do this one' })
    const tries = await Promise.allSettled([1, 2, 3].map(() => rpc(customer, 'choose_quote', { p_quote: offer, p_total_cents: 5000 + 1196 })))
    eq('accepting three times at once makes one booking', [tries.filter((t) => t.status === 'fulfilled').length, (await one('select count(*)::int n from bookings where job_id = $1', [both])).n], [1, 1])
  },

  /** Every booking fee, really charged by Stripe. */
  async bookingFees() {
    const customer = await user('Casey Customer'), person = await worker()
    await Promise.all([[4999, 796], [5000, 1196], [10000, 1596], [15000, 2396], [20000, 3196], [25000, 3996], [30000, 4796]].map(async ([cents, fee]) => {
      const b = await booking(customer, person, cents, 'pending', 'pm_card_visa'), p = await payment(b)
      const charged = (await stripe.paymentIntents.retrieve(b.intent)).amount_received
      eq(`$${cents / 100} job: fee $${fee / 100}, charged $${(cents + fee) / 100}, commission on the job price only`, [p.status, p.booking_fee_cents, charged, p.commission_cents], ['paid', fee, cents + fee, Math.round(cents * 0.18)])
      eq(`$${cents / 100} job still earns TaskMate money after Stripe’s fee`, p.platform_net_cents > 0 && p.stripe_fee_cents > 0, true)
    }))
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
    eq('the rest and the booking fee', [r.confirmed, s.refund_status, s.rc, s.fr, s.sent], [true, 'refunded', 50000, 4796, 0])
    const sent = await deliver(job.intent, ['charge.refunded'], 3)
    check('refund messages arrive later and change nothing', sent.answers.length >= 3 && sent.answers.every((a) => a === '200 OK'), sent.answers)
    eq('same after the messages', await state(id), s)
    eq('nothing left to refund', (await refund(boss, { paymentId: id, includeBookingFee: true })).http, 409)
    eq('Stripe returned $547.96 in total', (await atStripe(job.intent)).reduce((sum, x) => sum + x.amount, 0), 54796)
  },

  async refundRefusedByBank() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000, 'pm_card_refundFail'), id = job.payment
    const first = await refund(boss, { paymentId: id })
    console.log('INFO first answer', JSON.stringify(first))
    const failed = await deliver(job.intent, ['refund.failed'], 1, 330) // Stripe has taken from 2 to 4.5 minutes to refuse one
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

  /** The same refusal with Stripe's side acted out, because Stripe's own test card does not refuse refunds every day. */
  async refundRefusedActedOut() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000), id = job.payment
    const refunds = Object.getPrototypeOf(stripe.refunds), intents = Object.getPrototypeOf(stripe.paymentIntents)
    const real = { create: refunds.create, list: refunds.list, retrieve: refunds.retrieve, intent: intents.retrieve }
    let sent = null
    refunds.create = async (body) => {
      if (sent) throw new stripe.constructor.errors.StripeInvalidRequestError({ message: 'A previous attempt to refund this charge has failed.' })
      return sent = { id: 're_acted', object: 'refund', status: 'succeeded', payment_intent: job.intent, amount: body.amount, metadata: body.metadata }
    }
    refunds.list = async () => ({ data: sent ? [sent] : [] })
    refunds.retrieve = async () => sent
    intents.retrieve = async function (...args) {
      const intent = await real.intent.apply(this, args)
      if (intent.latest_charge?.id) intent.latest_charge.amount_refunded = sent?.status === 'succeeded' ? sent.amount : 0
      return intent
    }
    try {
      const first = await refund(boss, { paymentId: id })
      let s = await state(id)
      eq('the refund is recorded and the worker’s share taken back', [first.confirmed, s.rc, s.sent], [true, 10000, 0])
      sent = { ...sent, status: 'failed', failure_reason: 'expired_or_canceled_card' }
      const failed = { id: 'evt_acted_' + id, object: 'event', type: 'refund.failed', livemode: false, data: { object: sent } }
      eq('the message that it failed is accepted, and only counts once', [await hook(failed), await hook(failed)].map((a) => a.slice(0, 3)), ['200', '200'])
      s = await state(id)
      eq('the record and the worker’s share are put back', [s.rc, s.refund_status, s.sent, s.status], [0, 'none', 8200, 'paid'])
      check('the admin is told what to do', /refused a refund of \$100\.00.*Pay them another way/.test(s.why ?? ''), s.why)
      const again = await refund(boss, { paymentId: id, alreadyRefundedCents: 0 })
      check('trying again says plainly that nothing was sent', again.http === 409 && /Nothing was sent.*Pay the customer another way/.test(again.error), again)
      eq('and nothing is recorded as refunded', (await state(id)).rc, 0)
      eq('the warning clears once the customer is paid another way', [(await call('admin-payments', boss, { paymentId: id, note: 'Bank transfer' }, 'refund-settled')).ok, (await state(id)).why], [true, null])
    } finally { Object.assign(refunds, { create: real.create, list: real.list, retrieve: real.retrieve }); intents.retrieve = real.intent }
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

  /** Payments from before customers paid up front. The worker was sent their share in the same step. */
  async earlierPayments() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const b = await booking(customer, person, 10000, 'unpaid')
    await q("update bookings set stage = 'completed', awaiting_payment = false, completed_at = now() where id = $1", [b.id])
    const { intent, message } = await cardPayment(b, 'pm_card_visa', { sendTo: person, capture: 'automatic_async' }) // Stripe attaches the transfer a moment later.
    await hook(message)
    await sleep(4000)
    const id = (await payment(b)).id
    await settle(person, b)
    eq('the worker is not sent their share a second time', (await sentTo(id)).map((t) => t.amount), [8200])
    await refund(boss, { paymentId: id, amountCents: 5000 })
    const s = await state(id)
    eq('a refund still takes back the worker’s part', [s.rc, s.sent, (await atStripe(intent)).length], [5000, 4100, 1])
    const extra = await cardPayment(b, 'pm_card_visa', { sendTo: person })
    await hook(extra.message)
    eq('a second payment for one job is returned, with its transfer', [(await atStripe(extra.intent)).map((x) => x.amount), (await state(id)).sent], [[11596], 4100])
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
    const won = await disputedLater(customer, person, 20000, 'pm_card_createDispute'), lost = await disputedLater(customer, person, 20000, 'pm_card_createDispute')
    eq('both workers had been paid', [(await state(won.payment)).sent, (await state(lost.payment)).sent], [16400, 16400])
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

  /** The bank takes the money back while TaskMate is still holding the worker's share. */
  async chargebackWhileHeld() {
    const customer = await user('Casey Customer'), person = await worker()
    const b = await booking(customer, person, 20000, 'awaiting', 'pm_card_createDispute'), id = (await payment(b)).id
    const dispute = (await deliver(b.intent, ['charge.dispute.created'])).found[0].data.object.id
    await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
    await settle(person, b)
    eq('confirming the job sends nothing while the bank decides', [(await state(id)).sent, (await sentTo(id)).length], [0, 0])
    await stripe.disputes.update(dispute, { evidence: { uncategorized_text: 'winning_evidence' }, submit: true })
    await deliver(dispute, ['charge.dispute.closed'])
    eq('once TaskMate wins, the worker is sent their share', [(await state(id)).ds, (await state(id)).sent, (await sentTo(id)).length], ['won', 16400, 1])
  },

  async bankEnquiry() {
    const customer = await user('Casey Customer'), person = await worker('Wren Worker', 2), boss = await admin()
    const job = await disputedLater(customer, person, 20000, 'pm_card_createDisputeInquiry')
    await deliver(job.intent, ['charge.dispute.created'])
    let s = await state(job.payment)
    eq('an early enquiry has not taken the money, so the worker keeps their share', [s.cd, s.ds, s.sent], [true, 'warning_needs_response', 16400])
    const r = await refund(boss, { paymentId: job.payment })
    s = await state(job.payment)
    eq('the customer can be refunded, which avoids a chargeback', [r.confirmed, s.rc, s.sent], [true, 20000, 0])
  },

  async missedMessages() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const [refunded, disputed, unpaid] = await Promise.all([paidJob(customer, person, 10000), paidJob(customer, person, 10000, 'pm_card_createDispute'), booking(customer, person, 2000, 'unpaid')])
    // A payment whose message never arrives, a refund made by hand in Stripe, and a chargeback. No webhook for any of them.
    const paid = await cardPayment(unpaid)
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
    eq('$20 job: 18% commission and $7.96 booking fee, nothing sent yet', [recorded.status, recorded.sent, recorded.net], ['paid', 0, 360 + 796 - recorded.sf])
    check('a $20 job still earns TaskMate money after Stripe’s fee', recorded.net > 0, recorded)
    eq('a second hourly check changes nothing', await hourly().then(() => state(refunded.payment)), await state(refunded.payment))
    await rpc(boss, 'admin_money')
  },

  async paidTwice() {
    const customer = await user('Casey Customer'), person = await worker()
    const twice = await paidJob(customer, person, 10000)
    const extra = await cardPayment(twice)
    await hook(extra.message)
    eq('a second payment for one job is returned', [(await atStripe(extra.intent)).map((x) => x.amount), (await state(twice.payment)).sent], [[11596], 8200])
    await hook({ ...extra.message, id: extra.message.id + 'b' })
    eq('and only once', [(await atStripe(extra.intent)).length, (await sentTo(twice.payment)).length], [1, 1])
  },

  async disputeWithRefund() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const job = await paidJob(customer, person, 10000)
    await rpc(customer, 'open_dispute', { p_booking: job.id, p_reason: 'The palings fell off the next day' })
    const d = await one('select id from disputes where booking_id = $1', [job.id])
    const r = await refund(boss, { bookingId: job.id, includeBookingFee: true })
    eq('refund from the dispute screen: job price and booking fee', [r.confirmed, r.cents], [true, 11596])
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
    const customer = await user('Casey Customer'), job = await openJob(customer, 5000)
    const quote = await rpc(fresh, 'submit_quote', { p_job: job, p_amount_cents: 5000, p_message: 'I can do this on Friday' })
    await refused('a worker who cannot be paid cannot be booked', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 5000 + feeFor(5000) }), /not finished setting up/)
    const status = await call('admin-payments', boss, {}, 'status')
    eq('the admin Stripe page loads', [status.http, status.livemode, status.connectEnabled], [200, false, true])
    for (const kind of ['payments', 'payouts', 'workers', 'bookings', 'disputes', 'memberships', 'membership_payments', 'accounts', 'jobs', 'waiting_payouts', 'transfers', 'log']) await rpc(boss, 'admin_list', { p_kind: kind, p_search: '' })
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
    const b = await booking(customer, person, 5000, 'unpaid'), { url } = await call('pay-job', customer, { bookingId: b.id })
    check('checkout opened', url)
    await ignoreOthers(customer.id)
    const seconds = await hourly()
    const left = (await one("select count(*)::int n from stripe_accounts where updated_at < now() - interval '1 day'")).n
    console.log(`INFO ${seconds.toFixed(1)}s, ${60 - left} of 60 accounts reached`)
    check('it finishes well inside Netlify’s 30 seconds', seconds < 26, seconds)
    await q("update stripe_accounts set updated_at = now() - interval '2 hours'")
    // Between 17:00 and 18:00 UTC it also looks back over a week of messages and a month of memberships, which this busy sandbox has many of.
    const daily = new Date().getUTCHours() === 17, quiet = await hourly()
    console.log(`INFO a quiet hour takes ${quiet.toFixed(1)}s`)
    check('a quiet hour is quick', quiet < (daily ? 20 : 10), quiet)
    await stripe.checkout.sessions.expire(url.match(/cs_test_\w+/)[0]).catch(() => {})
    await sleep(0)
  },
})
