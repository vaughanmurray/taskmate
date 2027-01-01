// Commission rules, permissions and private information. Uses the throwaway database only, apart from the last few checks.
import { admin, booking, call, feeFor, hourly, openJob, server, check, context, env, eq, hook, main, one, payment, q, refused, rpc, service, sql, user, visitor } from './lib.mjs'

const NEXT = process.env.TEST_TEMPLATE !== 'taskmate_live'
const tier = (person, rank) => q(`insert into worker_tiers (worker_id, tier_rank, last_reviewed_at, grace_started_at, grace_ends_at) values ($1, $2, now(), now(), now() + interval '20 days')
  on conflict (worker_id) do update set tier_rank = excluded.tier_rank, last_reviewed_at = now()`, [person.id, rank])
const gold = (person) => q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, livemode)
  values ($1::uuid, 'sub_local_' || ($1::uuid)::text, 'cus_local', 'month', 'active', now() + interval '10 days', false)`, [person.id])
/** Runs SQL as a signed-in member, the way Supabase does for files and direct reads. */
async function as(person, text, values) {
  const db = await sql.connect()
  try {
    await db.query('begin')
    await db.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(person.id ? { sub: person.id, role: 'authenticated' } : { role: 'anon' })])
    await db.query(`set local role ${person.id ? 'authenticated' : 'anon'}`)
    return (await db.query(text, values)).rows
  } finally { await db.query('rollback'); db.release() }
}

await main({
  async commissionRules() {
    const customer = await user('Casey Customer')
    const { fees, payments_open } = (await visitor.db.rpc('pricing')).data
    eq('the seven booking fees, as agreed', [fees.map((f) => [f.min_cents, f.fee_cents]), payments_open], [[[0, 796], [5000, 1196], [10000, 1596], [15000, 2396], [20000, 3196], [25000, 3996], [30000, 4796]], true])
    for (const [cents, fee] of [[2000, 796], [4999, 796], [5000, 1196], [9999, 1196], [10000, 1596], [14999, 1596], [15000, 2396], [19999, 2396], [20000, 3196], [24999, 3196], [25000, 3996], [29999, 3996], [30000, 4796], [9000000, 4796]]) {
      eq(`$${cents / 100}: fee $${fee / 100}`, (await one('select private.booking_fee($1) f', [cents])).f, fee)
    }
    eq('tier rates', (await q('select code, commission_bps from achievement_tiers order by rank').catch(() => q('select name as code, commission_bps from achievement_tiers order by rank'))).map((t) => t.commission_bps), [1800, 1600, 1400, 1190])
    for (const [rank, name, bps] of [[1, 'Bronze', 1800], [2, 'Silver', 1600], [3, 'Gold', 1400], [4, 'Platinum', 1190]]) {
      const person = await user(`Tier ${name}worker`)
      await tier(person, rank)
      for (const cents of [2000, 6000, 50000, 12345]) {
        const p = await payment(await booking(customer, person, cents)), commission = Math.round(cents * bps / 1e4)
        eq(`${name}, $${cents / 100}`, [p.commission_rate_bps, p.commission_cents, p.worker_payout_cents, p.booking_fee_cents, p.gst_cents], [bps, commission, cents - commission, feeFor(cents), 0])
      }
    }
    const member = await user('Gold Memberworker'), charged = async () => (await payment(await booking(customer, member, 10000))).commission_rate_bps
    await tier(member, 1); await gold(member)
    eq('a paid Gold member on Bronze pays 14%', await charged(), 1400)
    await tier(member, 4)
    eq('a paid Gold member who earns Platinum pays 11.9%', await charged(), 1190)
    await tier(member, 1)
    eq('losing Platinum while the membership is active goes to 14%, not 18%', await charged(), 1400)
    await q('update professional_subscriptions set livemode = true')
    eq('a membership from the other payment mode gives nothing', await charged(), 1800)
    await q("update professional_subscriptions set livemode = false, paid_until = now() - interval '1 hour', cancel_at_period_end = true")
    eq('an ended membership goes back to the earned tier', await charged(), 1800)
    await q("update professional_subscriptions set paid_until = now() + interval '10 days', status = 'canceled'")
    eq('a cancelled membership gives nothing, whatever date it has', await charged(), 1800)
  },

  /** A grace period can end hours before the daily review. The rate must be right for a job finished in between. */
  async graceTiming() {
    const customer = await user('Casey Customer'), member = await user('Gold Memberworker'), free = await user('Free Plainworker'), boss = await admin()
    await gold(member)
    const platinum = (person, ends) => q(`insert into worker_tiers (worker_id, tier_rank, last_reviewed_at, grace_started_at, grace_ends_at) values ($1, 4, now(), now() - interval '30 days', now() + $2::interval)
      on conflict (worker_id) do update set tier_rank = 4, grace_started_at = excluded.grace_started_at, grace_ends_at = excluded.grace_ends_at`, [person.id, ends])
    for (const [person, ends, bps, what] of [[member, '1 hour', 1190, 'member, grace period still running: 11.9%'], [member, '-1 hour', 1400, 'member, grace period over: 14%'], [free, '1 hour', 1190, 'no membership, grace period still running: 11.9%'], [free, '-1 hour', 1800, 'no membership, grace period over: the tier their results match']]) {
      const b = await booking(customer, person, 10000, 'awaiting')
      await platinum(person, ends)
      await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
      eq(what, (await payment(b)).commission_rate_bps, bps)
    }
    for (const [person, bps] of [[member, 1400], [free, 1800]]) {
      const kept = person === member, who = kept ? 'member' : 'no membership'
      eq(`${who}: the history says whether the membership protected the rate`, (await one("select protected from tier_history where worker_id = $1 and event = 'downgraded' order by id desc limit 1", [person.id])).protected, kept)
      await platinum(person, '1 hour')
      const b = await booking(customer, person, 10000, 'awaiting')
      await rpc(customer, 'open_dispute', { p_booking: b.id, p_reason: 'Not finished as agreed' })
      await platinum(person, '-1 hour')
      await rpc(boss, 'admin_resolve_dispute', { p_dispute: (await one('select id from disputes where booking_id = $1', [b.id])).id, p_resolution: 'completed', p_note: 'Finished' })
      eq(`${who}: the right rate when a problem is settled after the grace period`, (await payment(b)).commission_rate_bps, bps)
    }
  },

  async bookingRules() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), other = await user('Other Person')
    const { data } = await customer.db.from('jobs').insert({ title: 'Clean the gutters', description: 'Single storey house gutters', category: 'Cleaning', suburb: 'Ipswich', state: 'QLD', budget_cents: 9000 }).select('id').single()
    await refused('a quote under $20', () => rpc(person, 'submit_quote', { p_job: data.id, p_amount_cents: 1999, p_message: 'cheap one here' }), /between \$20/)
    const quote = await rpc(person, 'submit_quote', { p_job: data.id, p_amount_cents: 9000, p_message: 'I can do this one' })
    await refused('booking a worker who cannot be paid', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 9000 + 1196 }), /not finished setting up/)
    await booking(customer, person, 2000, 'unpaid') // Also gives the worker a payout account.
    await refused('booking at an out-of-date total', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 9000 }), /changed/)
    await refused('someone else accepting the quote', () => rpc(other, 'choose_quote', { p_quote: quote, p_total_cents: 10196 }), /not found/i)
    await refused('quoting on your own job', () => rpc(customer, 'submit_quote', { p_job: data.id, p_amount_cents: 9000, p_message: 'mine to do' }), /own job/)
    const early = await booking(customer, person, 8000, 'confirmed')
    await rpc(customer, 'cancel_booking', { p_booking: early.id, p_reason_code: 'plans_changed' })
    eq('a customer cancelling: job price owed back, not held against the worker', [(await payment(early)).refund_due, (await one('select outcome from bookings where id = $1', [early.id])).outcome], ['job', 'excluded'])
    const walked = await booking(customer, person, 8000, 'in_progress')
    await rpc(person, 'cancel_booking', { p_booking: walked.id, p_reason_code: 'other' })
    eq('a worker cancelling: everything owed back, counts against them and the job reopens', [(await payment(walked)).refund_due, (await one('select outcome from bookings where id = $1', [walked.id])).outcome, (await one('select status from jobs where id = $1', [walked.job])).status], ['all', 'worker_fault', 'open'])
    const late = await booking(customer, person, 8000, 'unpaid')
    await rpc(customer, 'cancel_booking', { p_booking: late.id, p_reason_code: 'x' })
    eq('a payment that lands in the same moment as a cancellation is recorded and owed back in full', [await server('svc_record_job_payment', { p_payment: (await payment(late)).id, p_intent: 'pi_late', p_charge: 'ch_late', p_amount: 8000 + 1196, p_fee: 100, p_transfer: null, p_receipt: null, p_livemode: false }),
      (await payment(late)).refund_due, (await one('select stage from bookings where id = $1', [late.id])).stage, await server('svc_release_payment', { p_payment: (await payment(late)).id })], ['paid', 'all', 'cancelled', 'A refund is on its way to the customer'])
    const done = await booking(customer, person, 8000, 'awaiting')
    await refused('cancelling after the work is done', () => rpc(customer, 'cancel_booking', { p_booking: done.id, p_reason_code: 'x' }), /no longer be cancelled/)
    await refused('a worker confirming their own work', () => rpc(person, 'confirm_booking_done', { p_booking: done.id }), /not marked/)
  },

  /** Even the server cannot release money early or rewrite what happened. */
  async history() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    const early = /cannot be released before the job is confirmed done/
    const release = (p) => service.from('payments').update({ released_at: new Date().toISOString() }).eq('id', p.id).select('id').then((x) => x.error?.message ?? 'released')
    for (const upto of ['pending', 'confirmed', 'in_progress', 'awaiting']) check(`the server cannot release a share while the job is "${upto}"`, early.test(await release(await payment(await booking(customer, person, 10000, upto)))))
    const b = await booking(customer, person, 10000), p = await payment(b)
    await rpc(boss, 'admin_hold_payout', { p_payment: p.id, p_hold: true, p_note: 'Checking the photos' })
    check('or while an administrator holds it', early.test(await release(p)))
    await rpc(boss, 'admin_hold_payout', { p_payment: p.id, p_hold: false, p_note: 'All fine' })
    eq('confirmed by the customer, it can', await server('svc_release_payment', { p_payment: p.id }), null)
    check('a release is never undone or repeated', /already released/.test(await release(p)))
    check('and a received payment stays received', /stays recorded as paid/.test((await service.from('payments').update({ status: 'pending' }).eq('id', p.id)).error?.message))
    const story = await rpc(boss, 'admin_payment_history', { p_payment: p.id })
    eq('administrators see every step and who did it', story.map((x) => [x.event, x.by]), [['payment_requested', 'Casey Customer (customer)'], ['customer_paid', 'TaskMate and Stripe, automatically'], ['worker_accepted', 'Wren Worker (worker)'],
      ['work_started', 'Wren Worker (worker)'], ['worker_marked_done', 'Wren Worker (worker)'], ['customer_authorised_release', 'Casey Customer (customer)'], ['put_on_hold', 'Ada Admin (administrator)'], ['hold_lifted', 'Ada Admin (administrator)'], ['released', 'TaskMate and Stripe, automatically']])
    const paid = story[1].details
    eq('with the amounts', [paid.paid_cents, paid.job_cents, paid.booking_fee_cents, paid.commission_cents, paid.worker_share_cents], [11596, 10000, 1596, 1800, 8200])
    for (const who of [customer, person]) await refused('members cannot read it', () => rpc(who, 'admin_payment_history', { p_payment: p.id }), /dministrator/)
    for (const [name, who] of [['a customer', customer], ['a worker', person], ['a visitor', visitor]]) eq(`${name} cannot read the table`, (await who.db.from('payment_events').select('*')).error?.code, '42501')
    for (const [what, change] of [['change', () => service.from('payment_events').update({ event: 'x' }).eq('payment_id', p.id)], ['delete', () => service.from('payment_events').delete().eq('payment_id', p.id)], ['add to', () => service.from('payment_events').insert({ payment_id: p.id, event: 'x' })]]) {
      eq(`the server cannot ${what} it`, (await change()).error?.code, '42501')
    }
    await refused('nor can someone using the database directly', () => q('delete from payment_events where payment_id = $1', [p.id]), /cannot be changed/)
    const bad = await booking(customer, person, 10000, 'awaiting')
    await rpc(customer, 'open_dispute', { p_booking: bad.id, p_reason: 'The palings are still broken' })
    check('a reported problem stops a release', early.test(await release(await payment(bad))))
    await rpc(boss, 'admin_resolve_dispute', { p_dispute: (await one('select id from disputes where booking_id = $1', [bad.id])).id, p_resolution: 'worker_fault', p_note: 'Not finished' })
    eq('and the decision is in the history', (await rpc(boss, 'admin_payment_history', { p_payment: (await payment(bad)).id })).slice(-3).map((x) => [x.event, x.by]).filter(([e]) => e !== 'refund_owed').map((x) => x.join(': ')),
      ['problem_reported: Casey Customer (customer)', 'problem_settled: Ada Admin (administrator)'])
  },

  /** Customers' membership, checked by the database at each step. The real Stripe purchase is in membership.mjs. */
  async customerPlus() {
    const customer = await user('Casey Customer', 'customer'), person = await user('Wren Worker')
    const join = (status, until, ending = false) => q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, cancel_at_period_end, livemode, product)
      values ($1::uuid, 'sub_plus_' || ($1::uuid)::text, 'cus_local', 'year', $2, now() + $3::interval, $4, false, 'customer_plus')
      on conflict (stripe_subscription_id) do update set status = excluded.status, paid_until = excluded.paid_until, cancel_at_period_end = excluded.cancel_at_period_end`, [customer.id, status, until, ending])
    const fee = async (cents = 20000) => { const b = await booking(customer, person, cents, 'pending'), x = await one('select booking_fee_cents f, booking_fee_waived_cents w from bookings where id = $1', [b.id]); return [x.f, x.w, (await payment(b)).booking_fee_cents] }
    eq('no membership: the normal fee', await fee(), [3196, 0, 3196])
    await join('active', '200 days')
    for (const cents of [2000, 5000, 10000, 15000, 20000, 25000, 30000]) eq(`active, $${cents / 100} job: no fee`, await fee(cents), [0, feeFor(cents), 0])
    const kept = await booking(customer, person, 20000, 'confirmed')
    eq('it does not change what the worker pays', (await payment(kept)).commission_rate_bps, 1800)
    await join('active', '200 days', true)
    eq('cancelled but paid for: still no fee until it ends', (await fee())[0], 0)
    await join('active', '-1 hour', true)
    eq('ended: the fee is back', (await fee())[0], 3196)
    await join('active', '-1 hour')
    eq('renewal being collected today: still no fee', (await fee())[0], 0)
    await join('active', '-4 days')
    eq('renewal never arrived: the fee is back', (await fee())[0], 3196)
    await join('past_due', '-1 hour')
    eq('renewal failed today: still no fee while Stripe tries the card again', (await fee())[0], 0)
    await join('past_due', '-4 days')
    eq('renewal failed days ago: the fee is back', (await fee())[0], 3196)
    await join('canceled', '200 days')
    eq('ended in Stripe, whatever date it has', (await fee())[0], 3196)
    eq('a booking made while it was active is never charged the fee later', [(await payment(kept)).booking_fee_cents, (await one('select booking_fee_cents f from bookings where id = $1', [kept.id])).f], [0, 0])
    await join('active', '200 days')
    await q("update professional_subscriptions set livemode = true where user_id = $1", [customer.id])
    eq('a membership from the other payment mode gives nothing', (await fee())[0], 3196)
    await q("update professional_subscriptions set livemode = false where user_id = $1", [customer.id])

    const both = await user('Bo Both')
    await q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, livemode, product) values ($1, 'sub_both', 'cus_x', 'year', 'active', now() + interval '1 year', false, 'customer_plus')`, [both.id])
    let d = await rpc(both, 'worker_dashboard')
    eq('Customer Plus does not give a worker the Gold rate or show as their Gold membership', [d.commission_bps, d.professional, d.subscription], [1800, false, null])
    await q("update professional_subscriptions set product = 'worker_gold' where user_id = $1", [both.id])
    d = await rpc(both, 'worker_dashboard')
    eq('worker Gold does not remove booking fees', [d.commission_bps, (await rpc(both, 'customer_plus')).active], [1400, false])
    const list = await rpc(customer, 'customer_plus')
    check('the member sees their status and what they saved', list.active && list.subscription.paid_until && list.saved_cents > 0, list)
  },

  /** Rates are fixed when the customer confirms the job, and the reports add up. */
  async commissionAndReports() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    const b = await booking(customer, person, 20000, 'awaiting')
    eq('worked out when the customer pays', [(await payment(b)).commission_rate_bps, (await payment(b)).worker_payout_cents], [1800, 16400])
    await tier(person, 2)
    await rpc(customer, 'confirm_booking_done', { p_booking: b.id })
    let p = await payment(b)
    eq('fixed at the worker’s rate on the day the job is confirmed', [p.commission_rate_bps, p.worker_payout_cents, p.platform_net_cents], [1600, 16800, 3200 + 3196 - 100])
    let books = await rpc(boss, 'admin_reconciliation', { p_from: '2020-01-01', p_to: '2099-01-01' })
    eq('before release it is held, not earned', [books.held_cents, books.commission_cents, books.difference_cents, books.customers_paid_cents], [20000, 0, 0, 23196])
    eq('and Admin overview agrees', (({ held_cents, commission_cents }) => [held_cents, commission_cents])(await rpc(boss, 'admin_money')), [20000, 0])
    eq('released once every condition is met', await server('svc_release_payment', { p_payment: p.id }), null)
    await tier(person, 1)
    await q('select private.create_payment($1)', [b.id])
    p = await payment(b)
    eq('after release nothing can change the commission', [p.commission_rate_bps, p.worker_payout_cents], [1600, 16800])
    books = await rpc(boss, 'admin_reconciliation', { p_from: '2020-01-01', p_to: '2099-01-01' })
    eq('the report adds up and shows the worker is still owed', [books.commission_cents, books.worker_earned_cents, books.held_cents, books.difference_cents, books.problems.map((x) => x.what)], [3200, 16800, 0, 0, ['worker has $0.00 but should have $168.00']])
    for (const kind of ['jobs', 'waiting_payouts', 'transfers', 'payments', 'bookings', 'memberships']) await rpc(boss, 'admin_list', { p_kind: kind, p_search: '' })
    eq('it is listed as waiting for its transfer', (await rpc(boss, 'admin_list', { p_kind: 'waiting_payouts', p_search: '' })).map((x) => [x.owed_cents, x.waiting_for]), [[16800, null]])

    const set = (fees, note = 'New prices') => rpc(boss, 'admin_set_booking_fees', { p_fees: fees, p_note: note })
    await refused('fees that skip the cheapest jobs', () => set([{ min_cents: 5000, fee_cents: 100 }]), /start at \$0/)
    await refused('two fees for one price', () => set([{ min_cents: 0, fee_cents: 100 }, { min_cents: 0, fee_cents: 200 }]), /same price/)
    await refused('a negative fee', () => set([{ min_cents: 0, fee_cents: -100 }]), /\$0 to \$200/)
    await refused('a change with no note', () => set([{ min_cents: 0, fee_cents: 100 }], ''), /note/)
    await refused('a member changing fees', () => rpc(customer, 'admin_set_booking_fees', { p_fees: [{ min_cents: 0, fee_cents: 0 }], p_note: 'free' }), /dministrator/)
    await set([{ min_cents: 0, fee_cents: 500 }, { min_cents: 10000, fee_cents: 900 }])
    eq('new fees apply to new bookings only', [(await payment(await booking(customer, person, 20000, 'pending'))).booking_fee_cents, (await payment(b)).booking_fee_cents], [900, 3196])
    check('and the change is in the activity log', (await one("select details from admin_audit_log where action = 'change_booking_fees'")).details.before.length === 7)

    const slow = await booking(customer, person, 5000, 'awaiting')
    await q("update bookings set marked_done_at = now() - interval '8 days' where id = $1", [slow.id])
    await rpc(boss, 'admin_confirm_done', { p_booking: slow.id, p_note: 'No answer for a week' })
    eq('an administrator can confirm for a customer who stopped answering', (await one('select stage from bookings where id = $1', [slow.id])).stage, 'completed')
  },

  /** A page left open from before pay-first, and jobs that were finished and paid the older way. */
  async olderWebsite() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    const quoteFor = async (cents) => rpc(person, 'submit_quote', { p_job: await openJob(customer, cents), p_amount_cents: cents, p_message: 'I can do this one' })
    const next = await quoteFor(5000)
    await refused('an old page cannot book without paying', () => rpc(customer, 'book_quote', { p_quote: next, p_total_cents: 6196 }), /Refresh the page/)
    eq('and nothing was booked', [(await q('select 1 from bookings')).length, (await one('select status from quotes where id = $1', [next])).status], [0, 'pending'])
    const b = await booking(customer, person, 20000, 'unpaid'), p = await payment(b)
    eq('paid the older way, with the worker’s share in the same step', await server('svc_record_job_payment', { p_payment: p.id, p_intent: 'pi_old', p_charge: 'ch_old', p_amount: 23196, p_fee: 100, p_transfer: 'tr_old', p_receipt: null, p_livemode: false }), 'paid')
    check('it counts as already sent, so the website never sends it twice', (await payment(b)).released_at && !(await server('svc_money_due', { p_livemode: false })).length)
    // The website published on 31 December 2026 opened live payments by itself while this was empty, by calling a function that no longer exists.
    eq('the earlier website can no longer open live payments', [(await one('select pay_first_at is not null as taken from platform_settings')).taken, (await q("select 1 from pg_proc where proname = 'svc_start_pay_first'")).length], [true, 0])
    await refused('and the mark that stops it cannot be emptied', () => q('update platform_settings set pay_first_at = null where id'), /not-null/)
    check('an administrator still has the way to open them', await one("select 1 from pg_proc where proname = 'svc_approve_live'") && boss)
  },

  /** Nothing real can be charged or sent while live payments are closed. */
  async liveLock() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    const done = await booking(customer, person, 20000), job = await openJob(customer, 5000)
    const quote = await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 5000, p_message: 'I can do this one' })
    const waiting = await booking(customer, person, 7000, 'unpaid'), left = await booking(customer, person, 6000, 'confirmed')
    // The records are in live mode, as they are for real customers today, and nobody has approved anything.
    await q("update platform_settings set stripe_livemode = true; update stripe_accounts set livemode = true; update payments set livemode = true")
    eq('visitors are told payments are not open', (await rpc(visitor, 'pricing')).payments_open, false)
    await refused('a quote cannot be booked', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 5000 + 1196 }), /not open yet/)
    eq('and the job stays open for later', (await one('select status from jobs where id = $1', [job])).status, 'open')
    eq('a worker’s share cannot be released', [await server('svc_release_payment', { p_payment: (await payment(done)).id }), (await payment(done)).released_at], ['Live payments have not been approved', null])
    const key = env.STRIPE_SECRET_KEY
    env.STRIPE_SECRET_KEY = 'sk_' + 'live_made_up'; env.STRIPE_LIVE_APPROVED = 'true' // As if the live key were in place. It is made up, so Stripe would refuse it.
    try {
      const said = 'Online payments are not open yet. You have not been charged.'
      eq('the checkout for a job is closed', (await call('pay-job', customer, { bookingId: waiting.id })).error, said)
      eq('so is the checkout for Customer Plus', (await call('membership', customer, { product: 'customer_plus', interval: 'year' }, 'checkout')).error, said)
      eq('and for worker Gold', (await call('membership', person, { interval: 'month' }, 'checkout')).error, said)
      eq('approving needs the exact words', (await call('admin-payments', boss, { words: 'yes', note: 'x' }, 'approve-live')).http, 400)
      eq('and a note', (await call('admin-payments', boss, { words: 'APPROVE LIVE PAYMENTS', note: '' }, 'approve-live')).http, 400)
      check('and Stripe has to be ready', (await call('admin-payments', boss, { words: 'APPROVE LIVE PAYMENTS', note: 'x' }, 'approve-live')).http >= 409)
      eq('it is still off after all that', (await one('select live_approved_at from platform_settings')).live_approved_at, null)
    } finally { env.STRIPE_SECRET_KEY = key; delete env.STRIPE_LIVE_APPROVED }
    eq('it cannot be approved with a test key', (await call('admin-payments', boss, { words: 'APPROVE LIVE PAYMENTS', note: 'x' }, 'approve-live')).http, 409)
    for (const who of [customer, boss]) await refused('nobody can approve it around the server', () => rpc(who, 'svc_approve_live', { p_admin: boss.id, p_on: true, p_note: 'x' }), /permission denied/)
    await rpc(person, 'cancel_booking', { p_booking: left.id, p_reason_code: 'other' })
    eq('refunds are still owed and found while it is off', (await server('svc_money_due', { p_livemode: true })).map((x) => x.booking), [left.id])
    await server('svc_approve_live', { p_admin: boss.id, p_on: true, p_note: 'Ready' })
    eq('once approved, the share can be released', await server('svc_release_payment', { p_payment: (await payment(done)).id }), null)
    await server('svc_approve_live', { p_admin: boss.id, p_on: false, p_note: 'Stop' })
    eq('and it can be switched off again, with both written down', [(await rpc(visitor, 'pricing')).payments_open, (await q("select action from admin_audit_log where action like '%live_payments' order by id")).map((x) => x.action)], [false, ['approve_live_payments', 'pause_live_payments']])
    eq('the server key cannot be used by a member', (await customer.db.rpc('svc_money_due', { p_livemode: true })).error?.code, '42501')
  },

  /** Real money waits for a person. Passing every Stripe check, and any number of hourly checks, opens nothing. */
  async launch() {
    const { EVENTS } = await import(`${process.env.TEST_SITE ?? '..'}/netlify/lib/events.mts`)
    const { missingForApproval, readiness } = await import(`${process.env.TEST_SITE ?? '..'}/netlify/lib/readiness.mts`)
    const { requirePaymentsOpen } = await import(`${process.env.TEST_SITE ?? '..'}/netlify/lib/server.mts`)
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    const job = await openJob(customer, 20000)
    const quote = await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 20000, p_message: 'I can do this one' })
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_local', true, true, true)", [person.id])
    await q('update platform_settings set stripe_livemode = true')
    const open = () => requirePaymentsOpen(service, true).then(() => true, () => false)
    // Stands in for the live Stripe account, so each check can fail on its own.
    const account = (wrong = {}) => ({
      accounts: { retrieve: async () => ({ id: 'acct_x', charges_enabled: wrong.charges ?? true, payouts_enabled: wrong.payouts ?? true, requirements: {}, settings: { dashboard: {} } }) },
      webhookEndpoints: { list: async () => ({ data: wrong.webhook === 'none' ? [] : [{ url: 'https://www.example.com/api/stripe/webhook', status: wrong.webhook ?? 'enabled', enabled_events: wrong.events ?? EVENTS }] }) },
      v2: { core: { accounts: { list: async () => { if (wrong.connect) throw new Error('Connect is off'); return { data: [] } } } } },
      balance: { retrieve: async () => ({ available: [], pending: [] }) },
      balanceSettings: { retrieve: async () => ({ payments: { payouts: { schedule: { interval: wrong.schedule ?? 'manual' } } } }) },
    })
    const missing = async (wrong) => missingForApproval(await readiness(account(wrong), true))
    eq('the update itself opens nothing', await open(), false)
    for (const [what, wrong] of Object.entries({ 'charges are off': { charges: false }, 'payouts are off': { payouts: false }, 'Connect is off': { connect: true }, 'there is no webhook': { webhook: 'none' },
      'the webhook is off': { webhook: 'disabled' }, 'the webhook misses a message': { events: EVENTS.slice(1) }, 'payouts to the bank are automatic': { schedule: 'daily' } })) {
      eq(`an administrator cannot open them while ${what}`, (await missing(wrong)).length, 1)
    }
    const secret = env.STRIPE_WEBHOOK_SECRET
    delete env.STRIPE_WEBHOOK_SECRET
    eq('or while the webhook secret is missing', (await missing()).length, 1)
    env.STRIPE_WEBHOOK_SECRET = secret
    eq('with everything ready there is nothing left to fix', await missing(), [])
    await q('update platform_settings set stripe_livemode = false'); await hourly(); await q('update platform_settings set stripe_livemode = true')
    eq('and still nothing opens by itself, hourly check included', [await open(), (await rpc(visitor, 'pricing')).payments_open, (await q("select 1 from admin_audit_log where action like '%live_payments'")).length], [false, false, 0])
    await refused('so nobody can book', () => rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 20000 + 3196 }), /not open yet/)
    await server('svc_approve_live', { p_admin: boss.id, p_on: true, p_note: 'Launch' })
    eq('an administrator opens them', [await open(), (await rpc(visitor, 'pricing')).payments_open], [true, true])
    check('a customer can book straight away', await rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 20000 + 3196 }))
    await server('svc_approve_live', { p_admin: boss.id, p_on: false, p_note: 'Stop' })
    await q('update platform_settings set stripe_livemode = false'); await hourly(); await q('update platform_settings set stripe_livemode = true')
    eq('the hourly check never undoes a pause', await open(), false)
    eq('every change is written down', (await q("select action from admin_audit_log where action like '%live_payments' order by id")).map((x) => x.action), ['approve_live_payments', 'pause_live_payments'])
  },

  /** Who may write to whom, what is stopped, and what nobody else can read. */
  async messages() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), rival = await user('Rae Rival'), nosy = await user('Nosy Neighbour'), hirer = await user('Only Hires', 'customer')
    const job = await openJob(customer, 10000)
    const send = (who, text, to = null) => rpc(who, 'send_message', { p_job: job, p_text: text, p_worker: to })
    const read = (who, to = null) => rpc(who, 'conversation', { p_job: job, p_worker: to })
    const unread = async (who) => { const n = await rpc(who, 'my_notices'); return [n.unread_customer, n.unread_worker] }
    await refused('a customer cannot write to a worker who never contacted them', () => send(customer, 'Hi there', person.id), /not available/)
    await refused('someone with no worker access cannot write to a customer', () => send(hirer, 'Hi there'), /Activate worker access/)
    eq('a worker asks about an open job', (await send(person, 'Is the post set in concrete?')).status, 'sent')
    eq('the customer has one unread message, and the worker none', [await unread(customer), await unread(person)], [[1, 0], [0, 0]])
    const seen = await read(customer, person.id)
    eq('the customer reads it, with a short name and no contact details', [seen.messages.map((m) => [m.text, m.mine]), seen.other_name, seen.contact, seen.role], [[['Is the post set in concrete?', false]], 'Wren W.', null, 'customer'])
    eq('which marks it as read', await unread(customer), [0, 0])
    eq('and the customer answers', (await send(customer, 'Yes it is', person.id)).status, 'sent')
    eq('the worker sees the customer’s short name only', [(await read(person)).other_name, (await rpc(person, 'my_conversations')).map((c) => [c.other_name, c.last, c.unread])], ['Casey C.', [['Casey C.', 'Yes it is', 0]]])
    await send(rival, 'I could also look at this')
    eq('a rival worker sees only their own messages', (await read(rival)).messages.map((m) => m.text), ['I could also look at this'])
    await refused('asking for a rival’s conversation gives their own, never the other', async () => { const c = await read(rival, person.id); if (c.messages.length === 1 && c.worker_id === rival.id) throw new Error('own only') }, /own only/)
    eq('a stranger sees no messages', [(await read(nosy)).messages, await rpc(nosy, 'my_conversations')], [[], []])
    await refused('a visitor cannot read or write', () => rpc(visitor, 'conversation', { p_job: job }), /permission denied/)
    for (const who of [nosy, person, visitor]) check('the messages table cannot be read or written directly', (await who.db.from('messages').select('*')).error?.code === '42501' && (await who.db.from('messages').insert({ job_id: job, sender_id: nosy.id, receiver_id: customer.id, message_text: 'x' })).error?.code === '42501')
    await refused('an empty message', () => send(person, '   '), /up to 2,000/)
    await refused('a very long message', () => send(person, 'a'.repeat(2001)), /up to 2,000/)
    await send(person, '<img src=x onerror=alert(1)>')
    const before = (await q('select 1 from messages')).length
    const tries = ['Call me on 0412 345 678', 'wren at example dot com', 'Pay me cash and we skip the fee']
    for (const text of tries) { const r = await send(person, text); check(`stopped: ${text}`, r.status === 'blocked' && r.warning.length > 40, r) }
    eq('nothing that was stopped is delivered', (await q('select 1 from messages')).length, before)
    eq('and each one is kept for review', (await q("select body from moderation_flags where sender_id = $1 and blocked", [person.id])).length, 3)
    await send(person, 'My number is 0412345678')
    const last = await send(person, 'Email me: wren@example.com')
    check('five in a day pauses messages', last.attempts_left === 0 && last.paused_until, last)
    eq('even for a harmless message', (await send(person, 'See you Friday')).status, 'paused')
    check('the member is told', (await rpc(person, 'my_notices')).paused_until)
    let quick = 0, slow = ''
    for (let i = 0; i < 20 && !slow; i++) await send(rival, `Question number ${'abcdefghijklmnopqrst'[i]}`).then(() => quick++, (e) => { slow = e.message })
    check('too many in a minute is refused', quick <= 15 && /very quickly/.test(slow), { quick, slow })
    eq('a quote that shares a phone number is stopped and recorded', [(await rpc(rival, 'send_quote', { p_job: job, p_amount_cents: 9000, p_message: 'Ring 0412 345 678 to book' })).status, (await q('select 1 from quotes where worker_id = $1', [rival.id])).length, (await q("select 1 from moderation_flags where source = 'quote'")).length], ['blocked', 0, 1])
    eq('a clean quote goes through', [(await rpc(rival, 'send_quote', { p_job: job, p_amount_cents: 9000, p_message: 'I can do this on Friday' })).status, (await q('select 1 from quotes where worker_id = $1', [rival.id])).length], ['sent', 1])
    eq('a job post is checked before it is saved', [(await rpc(customer, 'check_public_text', { p_source: 'job', p_fields: ['Fix a gate', 'Text me on 0412 345 678'] })).status, (await rpc(customer, 'check_public_text', { p_source: 'job', p_fields: ['Fix a gate', 'It squeaks'] })).status], ['blocked', 'ok'])

    // Once a job is booked, contact details may be shared. Payments still stay on TaskMate.
    const friend = await user('Fern Friend')
    await q("update profiles set phone = '0400 000 000' where id = $1", [customer.id])
    const b = await booking(customer, friend, 10000, 'confirmed'), on = (who, text, to = null) => rpc(who, 'send_message', { p_job: b.job, p_text: text, p_worker: to })
    eq('the assigned worker sees the customer’s phone number', (await rpc(friend, 'conversation', { p_job: b.job })).contact, { phone: '0400 000 000' })
    eq('and can send their own', [(await on(friend, 'I am on 0412 345 678')).status, (await on(friend, 'Just do a bank transfer to my BSB instead')).status], ['sent', 'blocked'])
    await rpc(friend, 'cancel_booking', { p_booking: b.id, p_reason_code: 'cannot_do_it' })
    const after = await rpc(customer, 'conversation', { p_job: b.job, p_worker: friend.id })
    eq('after a cancellation that number is hidden again', [after.contact, after.messages.at(-1).text], [null, null])
    await rpc(customer, 'cancel_job', { p_job: b.job })
    await refused('a cancelled job closes its conversations', () => on(friend, 'Hello?'), /closed/)
    await q('update profiles set suspended_at = now() where id = $1', [rival.id])
    await refused('a suspended member cannot write', () => send(rival, 'Hello'), /suspended/i)
  },

  /** One account cannot fill the public page with jobs. */
  async jobLimit() {
    const customer = await user('Casey Customer'), other = await user('Other Customer')
    const post = (who) => who.db.from('jobs').insert({ title: 'Repair a garden fence', description: 'Replace four broken palings please', category: 'Handyman', suburb: 'Ipswich', state: 'QLD', budget_cents: 5000 })
    const answers = await Promise.all(Array.from({ length: 14 }, () => post(customer)))
    eq('ten go through and the rest are refused, even all at once', [answers.filter((a) => !a.error).length, answers.filter((a) => /up to 10 jobs a day/.test(a.error?.message)).length, (await q('select 1 from jobs where customer_id = $1', [customer.id])).length], [10, 4, 10])
    eq('another customer is not affected', (await post(other)).error, null)
    await q("update jobs set created_at = now() - interval '25 hours' where customer_id = $1", [customer.id])
    eq('and a day later they can post again', (await post(customer)).error, null)
  },

  /** What an administrator can decide, and that the member feels it. */
  async moderation() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin(), job = await openJob(customer, 10000)
    const send = (text) => rpc(person, 'send_message', { p_job: job, p_text: text }), open = () => rpc(boss, 'admin_moderation', { p_view: 'open', p_search: '' })
    const decide = (who, flag, action, note = 'Looked at it', days = 3) => rpc(who, 'admin_review_flag', { p_flag: flag, p_action: action, p_note: note, p_days: days })
    for (const text of ['Call 0412 345 678', 'My email is wren@example.com', 'See www.example.com']) await send(text)
    const list = await open()
    eq('three to review, with who and why', [list.length, list[0].sender, list.map((f) => f.reasons[0]).sort()], [3, 'Wren Worker', ['email', 'link', 'phone']])
    await refused('a member cannot see the list', () => rpc(person, 'admin_moderation', { p_view: 'open' }), /dministrator/)
    await refused('or decide', () => decide(person, list[0].id, 'approve'), /dministrator/)
    await refused('a decision needs a note', () => decide(boss, list[0].id, 'approve', ''), /note/)
    const count = async () => (await q('select 1 from messages')).length
    await decide(boss, list[0].id, 'approve')
    eq('allowing a stopped message delivers it', await count(), 1)
    await refused('it cannot be decided twice', () => decide(boss, list[0].id, 'dismiss'), /already been reviewed/)
    await decide(boss, list[1].id, 'warn', 'Please keep contact details out of messages.')
    const [warning] = (await rpc(person, 'my_notices')).warnings
    eq('a warning reaches the member', warning.note, 'Please keep contact details out of messages.')
    await rpc(customer, 'read_warning', { p_id: warning.id })
    eq('someone else cannot mark it as read', (await rpc(person, 'my_notices')).warnings.length, 1)
    await rpc(person, 'read_warning', { p_id: warning.id })
    eq('the member can', (await rpc(person, 'my_notices')).warnings.length, 0)
    await decide(boss, list[2].id, 'restrict', 'Two days off', 2)
    eq('pausing stops their messages', (await send('Hello')).status, 'paused')
    const act = (action) => rpc(boss, 'admin_moderate_member', { p_user: person.id, p_action: action, p_note: 'Decided' })
    await act('lift')
    eq('and lifting it lets them write', (await send('Hello')).status, 'sent')
    await act('suspend')
    await refused('a suspended member cannot write', () => send('Hello again'), /suspended/i)
    await act('restore')
    eq('a restored one can', (await send('Hello again')).status, 'sent')
    await refused('an administrator cannot moderate themselves', () => rpc(boss, 'admin_moderate_member', { p_user: boss.id, p_action: 'lift', p_note: 'Myself' }), /own account/)
    const member = await rpc(boss, 'admin_member', { p_user: person.id })
    eq('the member’s page lists every decision', member.history.map((h) => h.action).sort(), ['approve', 'lift', 'restore', 'restrict', 'suspend', 'warn'])
    eq('and the activity log has them too', (await q("select action from admin_audit_log order by id")).length >= 6, true)
    eq('people and history can be listed', [(await rpc(boss, 'admin_moderation', { p_view: 'people', p_search: '' }))[0].display_name, (await rpc(boss, 'admin_moderation', { p_view: 'history', p_search: '' })).length], ['Wren Worker', 6])
  },

  async privateRecords() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), other = await user('Other Person')
    const b = await booking(customer, person, 30000), p = await payment(b)
    await q("update bookings set cancel_reason = 'private words' where id = $1", [b.id])
    await tier(person, 1); await gold(person)
    await q("insert into membership_payments (user_id, amount_cents, stripe_invoice_id) values ($1, 17900, 'in_local')", [person.id])
    await q("insert into worker_payouts (id, worker_id, stripe_account_id, amount_cents, status, livemode, created_at) values ('po_local', $1, 'acct_local', 100, 'paid', false, now())", [person.id])
    for (const table of ['jobs', 'quotes', 'bookings', 'payments', 'profiles', 'professional_subscriptions', 'membership_payments', 'stripe_accounts', 'worker_payouts', 'worker_transfers', 'worker_tiers', 'tier_history', 'disputes', 'messages', 'reviews',
      'worker_credentials', 'admin_users', 'admin_audit_log', 'platform_settings', 'stripe_customers', 'stripe_events', 'moderation_actions', 'message_flags']) {
      const mine = (rows, who) => (rows ?? []).filter((row) => !Object.values(row).includes(who?.id)).length
      const select = table === 'bookings' && NEXT ? 'id, customer_id, worker_id' : '*'
      const [stranger, outside] = [await other.db.from(table).select(select), await visitor.db.from(table).select(select)]
      eq(`${table}: a stranger and a visitor see nothing`, [mine(stranger.data, other), outside.data?.length ?? 0], [0, 0])
    }
    eq('a customer cannot see what TaskMate or the worker earned', (await customer.db.from('payments').select('id').eq('id', p.id)).data?.length ?? 0, 0)
    if (NEXT) {
      eq('a worker cannot read TaskMate’s own figures', (await person.db.from('payments').select('platform_net_cents')).error?.code, '42501')
      eq('neither side can read why the other cancelled', [(await person.db.from('bookings').select('cancel_reason')).error?.code, (await customer.db.from('bookings').select('cancel_reason')).error?.code], ['42501', '42501'])
    }
    for (const [table, change] of [['payments', { status: 'paid' }], ['bookings', { agreed_amount_cents: 1 }], ['professional_subscriptions', { paid_until: '2099-01-01' }], ['stripe_accounts', { stripe_account_id: 'acct_x' }], ['worker_tiers', { tier_rank: 4 }],
      ['platform_settings', { booking_fee_bps: 0 }], ['platform_settings', { live_approved_at: '2026-01-01' }], ['platform_settings', { booking_fees: [] }], ['achievement_tiers', { commission_bps: 0 }], ['admin_users', { user_id: other.id }], ['membership_payments', { status: 'paid' }], ['worker_credentials', { status: 'seen' }], ['profiles', { suspended_at: null }]]) {
      const key = { payments: 'worker_id', bookings: 'worker_id', professional_subscriptions: 'user_id', membership_payments: 'user_id', admin_users: 'user_id', platform_settings: 'id', achievement_tiers: 'rank', profiles: 'id' }[table] ?? 'worker_id'
      const answer = await person.db.from(table).update(change).eq(key, { platform_settings: true, achievement_tiers: 1 }[table] ?? person.id)
      check(`a member cannot change ${table}`, answer.error?.code === '42501', answer)
    }
    eq('a member cannot make themselves an administrator', (await person.db.from('admin_users').insert({ user_id: person.id })).error?.code, '42501')
    const changed = await other.db.from('profiles').update({ bio: 'hacked' }).eq('id', person.id).select()
    eq('a member cannot edit another profile', changed.data?.length ?? 0, 0)
  },

  async functionsAndAdmins() {
    const person = await user('Wren Worker'), boss = await admin()
    const all = await q("select p.proname as name, pg_get_function_identity_arguments(p.oid) as args, has_function_privilege('anon', p.oid, 'execute') as anyone, has_function_privilege('authenticated', p.oid, 'execute') as member from pg_proc p where pronamespace = 'public'::regnamespace")
    eq('visitors can only use the five public functions', all.filter((f) => f.anyone).map((f) => f.name).sort(), ['browse_jobs', 'list_workers', 'payments_are_live', 'pricing', 'worker_profile'])
    eq('no member can use a server function', all.filter((f) => /^svc_/.test(f.name) && (f.member || f.anyone)).map((f) => f.name), [])
    const closed = await q("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity")
    eq('every table has access rules switched on', closed, [])
    const loose = await q("select proname from pg_proc where pronamespace in ('public'::regnamespace, 'private'::regnamespace) and prosecdef and not coalesce(proconfig::text, '') like '%search_path=%'")
    eq('no privileged function can be tricked by a look-alike table', loose, [])
    const sample = { uuid: "'00000000-0000-0000-0000-000000000000'", integer: '1', boolean: 'true', text: "'x'", bigint: '1' }
    const failures = []
    for (const f of all.filter((x) => /^admin_/.test(x.name))) {
      const args = f.args.split(', ').filter(Boolean).map((a) => `${a.split(' ')[0]} => ${sample[a.split(' ').slice(1).join(' ')] ?? 'null'}`).join(', ')
      await as(person, `select public.${f.name}(${args})`).then(() => failures.push(f.name), (error) => { if (error.code !== '42501') failures.push(`${f.name}: ${error.message}`) })
    }
    eq(`a member is refused by all ${all.filter((x) => /^admin_/.test(x.name)).length} administrator functions`, failures, [])
    eq('an administrator is recognised', [await rpc(boss, 'am_i_admin'), await rpc(person, 'am_i_admin')], [true, false])
    await q('update profiles set suspended_at = now() where id = $1', [boss.id])
    if (NEXT) eq('a suspended administrator loses access', await rpc(boss, 'am_i_admin'), false)
    eq('a suspended administrator cannot move money', (await call('admin-payments', boss, {}, 'refund-job')).http, 403)
    if (NEXT) {
      const open = await q("select p.proname from pg_proc p where pronamespace = 'private'::regnamespace and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')) order by 1")
      eq('only the six helpers that access rules need are open to members', open.map((f) => f.proname), ['can_see_job', 'document_in_use', 'file_count', 'is_active', 'is_admin', 'is_job_worker'])
      const spare = await q("select distinct relname, privilege_type from information_schema.role_table_grants g join pg_class c on c.relname = g.table_name where g.table_schema = 'public' and grantee in ('anon', 'authenticated') and privilege_type in ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')")
      eq('members cannot delete or empty any table', spare, [])
    }
  },

  async privateFiles() {
    const person = await user('Wren Worker'), other = await user('Other Worker'), customer = await user('Casey Customer'), boss = await admin()
    const doc = `${person.id}/11111111-1111-1111-1111-111111111111.pdf`
    const put = (who, bucket, name) => as(who, 'insert into storage.objects (bucket_id, name) values ($1, $2) returning id', [bucket, name])
    const count = async (who, name) => (await as(who, 'select 1 from storage.objects where name = $1', [name])).length
    await q("insert into storage.objects (bucket_id, name) values ('worker-documents', $1)", [doc])
    eq('a private document opens for its worker and an administrator only',
      [await count(person, doc), await count(boss, doc), await count(other, doc), await count(customer, doc), await count({}, doc)], [1, 1, 0, 0, 0])
    await refused('uploading a document into another worker’s folder', () => put(other, 'worker-documents', `${person.id}/x.pdf`), /row-level security/)
    eq('another worker cannot delete it', (await as(other, 'delete from storage.objects where name = $1 returning id', [doc])).length, 0)
    await rpc(person, 'save_credential', { p_id: null, p_kind: 'licence', p_title: 'Electrical licence', p_issuer: 'QBCC', p_reference: 'SECRET-123', p_expires: null, p_document: doc })
    eq('a document in use cannot be deleted by mistake', (await as(person, 'delete from storage.objects where name = $1 returning id', [doc])).length, 0)
    const [mine, theirs] = [await rpc(person, 'my_credentials'), await rpc(other, 'my_credentials')]
    eq('a worker lists only their own documents', [mine.length, theirs.length], [1, 0])
    check('the public profile leaves out the number and the document', !/SECRET-123|\.pdf/.test(JSON.stringify(await rpc(visitor, 'worker_profile', { p_worker: person.id }))))
    const full = JSON.stringify([await rpc(visitor, 'worker_profile', { p_worker: person.id }), await rpc(visitor, 'list_workers', {})])
    check('the public pages leave out the full name and email address', !full.includes('Wren Worker') && !full.includes(person.email), full.slice(0, 200))
    const b = await booking(customer, person, 5000, 'pending')
    const photo = `${b.job}/a.jpg`
    await q("insert into storage.objects (bucket_id, name) values ('job-photos', $1)", [photo])
    eq('photos of a booked job open for the customer and that worker only', [await count(customer, photo), await count(person, photo), await count(other, photo), await count({}, photo)], [1, 1, 0, 0])
    if (NEXT) {
      await q("insert into storage.objects (bucket_id, name) select 'worker-media', $1 || '/' || n || '.jpg' from generate_series(1, 30) n", [person.id])
      await refused('more than 30 profile photos', () => put(person, 'worker-media', `${person.id}/one-more.jpg`), /row-level security/)
      await q("insert into storage.objects (bucket_id, name) select 'worker-documents', $1 || '/' || n || '.jpg' from generate_series(1, 39) n", [person.id])
      await refused('more than 40 private documents', () => put(person, 'worker-documents', `${person.id}/one-more.pdf`), /row-level security/)
      eq('a member deletes their own photo and nobody else’s', [(await as(person, "delete from storage.objects where bucket_id = 'worker-media' and name = $1 returning id", [`${person.id}/1.jpg`])).length,
        (await as(other, "delete from storage.objects where bucket_id = 'worker-media' and name = $1 returning id", [`${person.id}/2.jpg`])).length], [1, 0])
    }
    eq('a member can still add a photo of their own', (await put(other, 'worker-media', `${other.id}/a.jpg`)).length, 1)
  },

  async serverDoors() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), other = await user('Other Person')
    const b = await booking(customer, person, 30000, 'unpaid'), waiting = await booking(customer, person, 5000, 'awaiting')
    for (const [fn, action] of [['pay-job'], ['confirm-payment'], ['settle-job'], ['membership', 'checkout'], ['membership', 'cancel'], ['payouts', 'start'], ['admin-payments', 'refund-job'], ['admin-payments', 'stop-renewals']]) eq(`${fn} ${action ?? ''} needs a login`, (await call(fn, null, {}, action)).http, 401)
    for (const action of ['status', 'refund-job', 'cancel-membership', 'stop-renewals', 'use-current-mode', 'settle', 'approve-live', 'pause-live']) eq(`a member cannot use admin ${action}`, (await call('admin-payments', person, {}, action)).http, 403)
    eq('someone else cannot pay for or see a booking', [(await call('pay-job', other, { bookingId: b.id })).http, (await call('confirm-payment', other, { bookingId: b.id })).http, (await call('pay-job', person, { bookingId: b.id })).http], [404, 404, 404])
    eq('a made-up booking', (await call('pay-job', customer, { bookingId: "' or 1=1" })).http, 400)
    eq('paying twice', (await call('pay-job', customer, { bookingId: waiting.id })).http, 409)
    await q('update stripe_accounts set payouts_enabled = false, livemode = true')
    eq('paying a worker with no payout account', (await call('pay-job', customer, { bookingId: b.id })).http, 409)
    const event = { id: 'evt_x', object: 'event', type: 'checkout.session.completed', livemode: false, data: { object: {} } }
    eq('a forged Stripe message', await hook(event, { secret: 'whsec_wrong' }), '400 Invalid signature')
    eq('an old Stripe message sent again', await hook(event, { timestamp: Math.floor(Date.now() / 1000) - 3600 }), '400 Invalid signature')
    eq('a live message while in test mode', await hook({ ...event, livemode: true }), '200 Ignored: other payment mode')
    await q('update platform_settings set stripe_livemode = true')
    eq('payments pause if the key and the records are in different modes', (await call('pay-job', customer, { bookingId: b.id })).http, 503)
    await q('update platform_settings set stripe_livemode = false')
    const { STRIPE_SECRET_KEY: key, SUPABASE_URL: url } = env
    env.STRIPE_SECRET_KEY = 'sk_' + 'live_made_up'
    eq('a live key that has not been approved', (await call('pay-job', customer, { bookingId: b.id })).error, 'Live payments have not been approved yet.')
    env.STRIPE_LIVE_APPROVED = 'true'
    for (const where of ['deploy-preview', 'branch-deploy', 'dev']) {
      context.deploy.context = where
      eq(`a live key on ${where}`, (await call('pay-job', customer, { bookingId: b.id })).error, 'Live payments only work on the published TaskMate website, not on a preview.')
    }
    env.STRIPE_SECRET_KEY = key; delete env.STRIPE_LIVE_APPROVED
    env.SUPABASE_URL = 'https://ytlycbkgzlckbsxqkkus.supabase.co'
    for (const fn of ['pay-job', 'confirm-payment', 'membership', 'payouts', 'admin-payments']) eq(`the customer database from a preview: ${fn}`, (await call(fn, customer, {}, 'cancel')).error, 'This is a preview. It is not connected to real TaskMate accounts.')
    eq('and the webhook on a preview', await hook(event), '503 Payments are not available')
    env.SUPABASE_URL = url; context.deploy.context = 'production'
  },
})
