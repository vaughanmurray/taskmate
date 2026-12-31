// The fixed booking fees and Customer Plus. Uses the throwaway database and a stand-in for Stripe, so it needs no Stripe key.
import { backlog, event, pay, renew, store } from './fake-stripe.mjs'
import { admin, booking, call, check, eq, hook, hourly, main, one, openJob, payment, q, refused, rpc, user, visitor } from './lib.mjs'

const FEES = [[2000, 796], [4999, 796], [5000, 1196], [9999, 1196], [10000, 1596], [14999, 1596], [15000, 2396], [19999, 2396], [20000, 3196], [24999, 3196],
  [25000, 3996], [29999, 3996], [30000, 4796], [50000, 4796], [1000000, 4796]]
const plus = async (person) => (await rpc(person, 'customer_plus')).active
const rate = async (person) => { const d = await rpc(person, 'worker_dashboard'); return [d.commission_bps, d.professional] }
const saved = (person, product) => one('select product, status, plan_interval as plan, cancel_at_period_end as ending from professional_subscriptions where user_id = $1 and product = $2 order by created_at desc limit 1', [person.id, product])
const paidOut = async (name) => {
  const person = await user(name), account = 'acct_fake_' + person.id.slice(0, 8)
  await q('insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, $2, true, true, false)', [person.id, account])
  return person
}
const send = (type, object) => hook(event(type, object))
const openSessions = () => store.sessions.filter((s) => s.status === 'open')
const buy = async (person, product, interval) => {
  const answer = await call('membership', person, { product, interval }, 'checkout')
  if (!answer.url) throw new Error('checkout: ' + JSON.stringify(answer))
  const session = openSessions()[0], made = pay(session)
  await send('customer.subscription.created', made.sub)
  await send('invoice.paid', made.invoice)
  return { session, ...made }
}

await main({
  async fixedFees() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker')
    await q('update platform_settings set fixed_booking_fees = null')
    const before = await booking(customer, person, 6000, 'pending')
    eq('before they are switched on the fee is 3%, minimum $2', [before.fee, (await visitor.db.rpc('pricing')).data.fees], [200, null])
    await hourly()
    eq('the hourly check switches them on', (await one('select fixed_booking_fees f from platform_settings')).f, true)
    eq('visitors see the seven fees', (await visitor.db.rpc('pricing')).data.fees.map((f) => [f.min_cents, f.fee_cents]), [[0, 796], [5000, 1196], [10000, 1596], [15000, 2396], [20000, 3196], [25000, 3996], [30000, 4796]])
    for (const [cents, fee] of FEES) {
      const p = await payment(await booking(customer, person, cents, 'pending'))
      eq(`$${cents / 100} job: fee $${fee / 100}, commission still 18%`, [p.booking_fee_cents, p.commission_cents, p.worker_payout_cents], [fee, Math.round(cents * 0.18), cents - Math.round(cents * 0.18)])
    }
    eq('a job booked earlier keeps the fee the customer agreed to', (await one('select booking_fee_cents f from bookings where id = $1', [before.id])).f, 200)
    await q('update platform_settings set fixed_booking_fees = false')
    await hourly()
    eq('switched off on purpose, it stays off', [(await one('select fixed_booking_fees f from platform_settings')).f, (await booking(customer, person, 50000, 'pending')).fee], [false, 1500])
    for (const [who, client] of [['a visitor', visitor.db], ['a member', customer.db]]) {
      for (const fn of ['svc_use_fixed_fees', 'svc_sync_plus']) check(`${who} cannot run ${fn}`, Boolean((await client.rpc(fn)).error))
    }
    check('a visitor cannot read a membership', Boolean((await visitor.db.rpc('customer_plus')).error))
    check('a member cannot give themselves a membership', Boolean((await customer.db.from('professional_subscriptions').insert({ user_id: customer.id, product: 'customer_plus' })).error))
  },

  async wrongTotal() {
    const customer = await user('Casey Customer'), person = await paidOut('Wren Worker')
    const quote = await rpc(person, 'submit_quote', { p_job: await openJob(customer, 20000), p_amount_cents: 20000, p_message: 'I can do this on Friday' })
    await refused('a page still showing an old fee cannot book at the wrong total', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 20600 }), /total has changed/)
    await refused('a customer cannot leave the fee out', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 20000 }), /total has changed/)
    check('the right total is accepted', await rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 23196 }))
  },

  /** After an outage there can be more missed messages than one hourly check has time for. Refunds and worker payments must not wait behind them. */
  async longBacklog() {
    const customer = await user('Casey Customer'), person = await paidOut('Wren Worker'), member = await user('Pia Plus')
    const paid = async () => {
      const b = await booking(customer, person, 10000, 'unpaid')
      await call('pay-job', customer, { bookingId: b.id })
      const session = openSessions()[0], { intent } = pay(session)
      await send('checkout.session.completed', session)
      return { ...b, intent }
    }
    const cancelled = await paid(), done = await paid(), { sub } = await buy(member, 'customer_plus', 'year')
    await rpc(person, 'respond_to_booking', { p_booking: cancelled.id, p_accept: false })
    await rpc(person, 'respond_to_booking', { p_booking: done.id, p_accept: true }); await rpc(person, 'start_booking', { p_booking: done.id })
    await rpc(person, 'mark_booking_done', { p_booking: done.id }); await rpc(customer, 'confirm_booking_done', { p_booking: done.id })
    backlog.events = Array.from({ length: 60 }, () => event('customer.subscription.updated', sub)); backlog.ms = 700 // 42 seconds of work
    const seconds = await hourly()
    eq('the owed refund still goes out in full', store.refunds.filter((r) => r.payment_intent === cancelled.intent.id).map((r) => r.amount), [11596])
    eq('and the worker is still sent their share', store.transfers.map((t) => t.amount), [8200])
    check('inside the 30 seconds Netlify allows', seconds < 28, seconds)
    const handled = async () => (await one("select count(*)::int n from stripe_events where event_type = 'customer.subscription.updated' and processed")).n
    const first = await handled()
    check('some messages were handled and the rest are left', first > 5 && first < 60, first)
    backlog.ms = 0
    await hourly()
    eq('the next hour handles the rest', await handled(), 60)
  },

  /** Accept a quote, pay, do the work, release, worker is sent their share once, refund. Through the website's real server code. */
  async journey() {
    const customer = await user('Casey Customer'), person = await paidOut('Wren Worker'), boss = await admin()
    const b = await booking(customer, person, 50000, 'unpaid')
    const sent = async () => [(await payment(b)).worker_sent_cents, store.transfers.length]
    await refused('the worker cannot accept before the customer pays', () => rpc(person, 'respond_to_booking', { p_booking: b.id, p_accept: true }), /no longer waiting/)
    eq('someone else cannot pay for it', (await call('pay-job', person, { bookingId: b.id })).http, 404)
    const [one1, two] = await Promise.all([1, 2].map(() => call('pay-job', customer, { bookingId: b.id })))
    eq('two presses open one checkout', [one1.url === two.url, openSessions().length], [true, 1])
    const session = openSessions()[0], lines = session.line_items.map((l) => [l.price_data.product_data.name, Number(l.price_data.unit_amount)])
    eq('checkout charges $500 plus $47.96', [lines, session.amount_total], [[['TaskMate job: Repair a garden fence', 50000], ['TaskMate booking fee', 4796]], 54796])
    eq('coming back before paying changes nothing', (await call('confirm-payment', customer, { bookingId: b.id })).status, 'pending')
    const { intent, charge } = pay(session)
    eq('the webhook records it', await send('checkout.session.completed', session), '200 OK')
    eq('it is paid, and the worker has been sent nothing', [(await payment(b)).status, ...await sent()], ['paid', 0, 0])
    eq('it cannot be paid again', (await call('pay-job', customer, { bookingId: b.id })).http, 409)

    const nothing = async (when) => {
      for (const who of [person, customer]) await call('settle-job', who, { bookingId: b.id })
      await call('admin-payments', boss, { bookingId: b.id }, 'settle')
      await hourly()
      eq(`${when}: nobody can release it early`, await sent(), [0, 0])
      check(`${when}: the database refuses too`, await q('update payments set released_at = now() where booking_id = $1', [b.id]).then(() => false, (e) => /before the job is confirmed done/.test(e.message)))
    }
    await nothing('waiting for the worker')
    await rpc(person, 'respond_to_booking', { p_booking: b.id, p_accept: true }); await rpc(person, 'start_booking', { p_booking: b.id })
    await nothing('work under way')
    await rpc(person, 'mark_booking_done', { p_booking: b.id })
    await nothing('marked as done by the worker')
    await refused('the worker cannot confirm for the customer', () => rpc(person, 'confirm_booking_done', { p_booking: b.id }), /./)
    await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
    await Promise.all([1, 2, 3].map(() => call('settle-job', customer, { bookingId: b.id })))
    await hourly(); await send('checkout.session.completed', session)
    let p = await payment(b)
    eq('released once: one transfer of $410, 18% commission kept', [p.worker_sent_cents, p.commission_cents, store.transfers.map((t) => [t.amount, t.source_transaction])], [41000, 9000, [[41000, charge.id]]])
    eq('TaskMate keeps commission and booking fee, less Stripe’s fee', p.platform_net_cents, 9000 + 4796 - charge.balance_transaction.fee)
    eq('the return page agrees, and nothing is counted twice', [(await call('confirm-payment', customer, { bookingId: b.id })).status, (await one('select count(*)::int n from worker_transfers')).n], ['paid', 1])

    eq('a customer cannot send themselves a refund', (await call('admin-payments', customer, { paymentId: p.id, amountCents: 100 }, 'refund-job')).http, 403)
    eq('half back', (await call('admin-payments', boss, { paymentId: p.id, amountCents: 25000 }, 'refund-job')).confirmed, true)
    p = await payment(b)
    eq('the worker gives back half of their share', [p.refund_status, p.refunded_cents, p.booking_fee_refunded_cents, p.worker_sent_cents], ['partial', 25000, 0, 20500])
    await call('admin-payments', boss, { paymentId: p.id, includeBookingFee: true, alreadyRefundedCents: 25000 }, 'refund-job')
    p = await payment(b)
    eq('then everything, with the booking fee', [p.refund_status, p.refunded_cents, p.booking_fee_refunded_cents, p.worker_sent_cents], ['refunded', 50000, 4796, 0])
    eq('Stripe returned $547.96 and no more', store.refunds.filter((r) => r.payment_intent === intent.id).reduce((sum, r) => sum + r.amount, 0), 54796)
    const history = (await rpc(boss, 'admin_payment_history', { p_payment: p.id })).map((x) => x.event)
    check('the payment history has every step', ['payment_requested', 'customer_paid', 'worker_accepted', 'worker_marked_done', 'customer_authorised_release', 'released', 'sent_to_worker', 'refunded', 'taken_back_from_worker'].every((x) => history.includes(x)), history)
    await rpc(boss, 'admin_money')
  },

  async customerPlus() {
    const customer = await user('Pia Plus'), person = await paidOut('Wren Worker'), boss = await admin()
    const earlier = await booking(customer, person, 50000, 'pending')
    eq('before: normal fee', [earlier.fee, await plus(customer)], [4796, false])
    eq('there is no monthly plan', (await call('membership', customer, { product: 'customer_plus', interval: 'month' }, 'checkout')).http, 400)
    eq('an unknown membership is refused', (await call('membership', customer, { product: 'free_money', interval: 'year' }, 'checkout')).http, 400)
    eq('it needs an account', (await call('membership', null, { product: 'customer_plus', interval: 'year' }, 'checkout')).http, 401)
    eq('cancelling before joining', (await call('membership', customer, { product: 'customer_plus' }, 'cancel')).http, 404)
    await Promise.all([1, 2].map(() => call('membership', customer, { product: 'customer_plus', interval: 'year' }, 'checkout')))
    eq('two presses leave one open checkout', openSessions().length, 1)
    eq('opening checkout gives nothing', await plus(customer), false)
    const session = openSessions()[0], price = store.prices[0]
    eq('Stripe charges $80 AUD every year', [session.amount_total, session.mode, price.currency, price.recurring.interval, price.unit_amount], [8000, 'subscription', 'aud', 'year', 8000])
    check('it returns to the Customer Plus page', session.success_url.endsWith('#plus') && session.cancel_url.endsWith('#plus'), session.success_url)
    const { sub, invoice } = pay(session)
    await send('customer.subscription.created', sub)
    eq('a membership that is not paid yet gives nothing', await plus(customer), false)
    eq('the return page records it without waiting for the webhook', [(await call('membership', customer, { product: 'customer_plus' }, 'confirm')).saved, await plus(customer)], [1, true])
    await send('invoice.paid', invoice)
    eq('the webhook arriving later does not count it twice', (await q('select amount_cents a, status s from membership_payments')), [{ a: 8000, s: 'paid' }])
    eq('saved as Customer Plus', await saved(customer, 'customer_plus'), { product: 'customer_plus', status: 'active', plan: 'year', ending: false })
    eq('a second one is refused', (await call('membership', customer, { product: 'customer_plus', interval: 'year' }, 'checkout')).http, 409)

    const free = await booking(customer, person, 50000, 'unpaid'), p = await payment(free)
    eq('new bookings have no fee, and the worker’s commission is the same', [free.fee, p.booking_fee_cents, p.commission_cents, p.worker_payout_cents], [0, 0, 9000, 41000])
    await call('pay-job', customer, { bookingId: free.id })
    eq('checkout shows only the job price', [openSessions()[0].amount_total, openSessions()[0].line_items.length], [50000, 1])
    await send('checkout.session.completed', (pay(openSessions()[0]), store.sessions[0]))
    eq('and it is recorded as paid, with nothing sent to the worker yet', [(await payment(free)).status, (await payment(free)).worker_sent_cents], ['paid', 0])
    await call('admin-payments', boss, { paymentId: p.id, includeBookingFee: true }, 'refund-job')
    eq('a refund without a booking fee returns the job price', [(await payment(free)).refund_status, (await payment(free)).refunded_cents], ['refunded', 50000])
    eq('the job booked before joining keeps its fee', (await payment(earlier)).booking_fee_cents, 4796)
    eq('someone else still pays the fee', (await booking(await user('Otto Other'), person, 50000, 'pending')).fee, 4796)
    const quotes = async () => {
      const job = await openJob(customer, 50000)
      await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 50000, p_message: 'I can do this on Friday' })
      return (await rpc(customer, 'job_quotes', { p_job: job }))[0].booking_fee_cents
    }
    eq('quotes show no fee', await quotes(), 0)

    eq('it gives no worker benefits', await rate(customer), [1800, false])
    eq('and does not show on the worker membership page', [(await rpc(customer, 'worker_dashboard')).subscription, (await rpc(customer, 'worker_dashboard')).membership_payments], [null, []])
    eq('cancelling Gold does not touch it', [(await call('membership', customer, {}, 'cancel')).http, (await saved(customer, 'customer_plus')).ending], [404, false])

    const cancelled = await call('membership', customer, { product: 'customer_plus' }, 'cancel')
    eq('cancelling keeps the paid year', [cancelled.cancelAtPeriodEnd, cancelled.ended, await plus(customer), sub.cancel_at_period_end], [true, false, true, true])
    eq('changing their mind', [(await call('membership', customer, { product: 'customer_plus' }, 'resume')).cancelAtPeriodEnd, sub.cancel_at_period_end], [false, false])
    check('the card page opens', (await call('membership', customer, { product: 'customer_plus' }, 'card')).url)
    eq('Admin counts it', [(await rpc(boss, 'admin_overview')).plus_members, (await rpc(boss, 'admin_overview')).professional_members], [1, 0])
    eq('Admin lists it', (await rpc(boss, 'admin_list', { p_kind: 'memberships' })).map((m) => [m.product, m.benefits_active]), [['customer_plus', true]])
    eq('Admin payments list it', (await rpc(boss, 'admin_list', { p_kind: 'membership_payments' })).map((m) => [m.product, m.amount_cents]), [['customer_plus', 8000]])
  },

  async plusEnds() {
    const customer = await user('Pia Plus'), person = await user('Wren Worker'), { sub } = await buy(customer, 'customer_plus', 'year')
    const fee = async () => (await booking(customer, person, 10000, 'pending')).fee
    const booked = await booking(customer, person, 10000, 'pending')
    await send('invoice.paid', renew(sub))
    eq('a renewal is recorded', await q('select amount_cents a, is_renewal r from membership_payments order by period_start'), [{ a: 8000, r: false }, { a: 8000, r: true }])
    const until = (await one('select paid_until u from professional_subscriptions')).u
    check('and covers two years', new Date(until) - Date.now() > 729 * 864e5, until)
    await send('invoice.payment_failed', renew(sub, false))
    eq('a failed renewal gives no new time', [(await saved(customer, 'customer_plus')).status, String((await one('select paid_until u from professional_subscriptions')).u)], ['past_due', String(until)])
    await q("update professional_subscriptions set paid_until = now() - interval '2 days'")
    eq('three extra days while Stripe retries', await fee(), 0)
    await q("update professional_subscriptions set paid_until = now() - interval '4 days'")
    eq('then the normal fee', await fee(), 1596)
    eq('a job booked while a member stays free of a fee', (await one('select booking_fee_cents f from bookings where id = $1', [booked.id])).f, 0)
    const ended = await call('membership', customer, { product: 'customer_plus' }, 'cancel')
    eq('cancelling an overdue one ends it now, with no bill left', [ended.ended, sub.status, store.invoices.filter((i) => i.status === 'open').length], [true, 'canceled', 0])
    eq('they can join again', (await call('membership', customer, { product: 'customer_plus', interval: 'year' }, 'checkout')).http, 200)
  },

  async refundedPlus() {
    const customer = await user('Pia Plus'), { sub, invoice } = await buy(customer, 'customer_plus', 'year')
    const intent = store.intents.find((i) => i.id === invoice.intent), charge = store.charges.find((c) => c.id === intent.latest_charge)
    Object.assign(charge, { amount_refunded: 8000, refunded: true })
    await send('charge.refunded', charge)
    eq('a full refund ends it', [await plus(customer), sub.status, (await one('select status s from membership_payments')).s], [false, 'canceled', 'refunded'])
    await send('invoice.paid', invoice)
    eq('a late "paid" message does not bring it back', await plus(customer), false)
  },

  async bothMemberships() {
    const both = await user('Bo Both'), person = await user('Wren Worker'), customer = await user('Casey Customer')
    const gold = await buy(both, 'professional_gold', 'month')
    eq('Gold: 14% as a worker, normal fee as a customer', [...await rate(both), await plus(both), (await booking(both, person, 10000, 'pending')).fee], [1400, true, false, 1596])
    eq('Gold is still $179 a month', gold.session.amount_total, 17900)
    const yearly = await buy(both, 'customer_plus', 'year')
    eq('one Stripe customer, two memberships', [store.customers.length, store.subs.length, store.products.length], [1, 2, 2])
    eq('both work together', [...await rate(both), await plus(both), (await booking(both, person, 10000, 'pending')).fee], [1400, true, true, 0])
    eq('Gold’s customers still pay the fee', (await booking(customer, both, 10000, 'pending')).fee, 1596)
    // The website that is live today sends no membership name. That has to keep meaning Gold.
    eq('an older page cancels Gold only', [(await call('membership', both, {}, 'cancel')).cancelAtPeriodEnd, gold.sub.cancel_at_period_end, yearly.sub.cancel_at_period_end], [true, true, false])
    await send('customer.subscription.updated', yearly.sub)
    eq('each stays its own kind', (await q('select product p from professional_subscriptions order by product')).map((r) => r.p), ['customer_plus', 'worker_gold'])
    const boss = await admin()
    await rpc(boss, 'admin_set_suspended', { p_user: both.id, p_suspended: true, p_note: 'Test' })
    eq('suspending stops both', [(await call('admin-payments', boss, { userId: both.id }, 'stop-renewals')).stopped, gold.sub.cancel_at_period_end, yearly.sub.cancel_at_period_end], [2, true, true])
    eq('a suspended member cannot join', (await call('membership', both, { product: 'customer_plus', interval: 'year' }, 'checkout')).http, 403)
    eq('Gold yearly is still $1,790', (await buy(await user('Yara Yearly'), 'professional_gold', 'year')).session.amount_total, 179000)
    const workerOnly = await user('Walt Workeronly', 'worker'), customerOnly = await user('Cora Customeronly', 'customer')
    eq('each needs the right side of the account', [(await call('membership', workerOnly, { product: 'customer_plus', interval: 'year' }, 'checkout')).http,
      (await call('membership', customerOnly, { product: 'professional_gold', interval: 'month' }, 'checkout')).http], [403, 403])
  },
})
