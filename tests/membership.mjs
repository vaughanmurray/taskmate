// Worker Gold and Customer Plus: buying, renewing, failing, cancelling, refunds, chargebacks and suspension, in Stripe test mode.
import { admin, atEnd, booking, call, check, deliver, eq, hook, hourly, ignoreOthers, main, messages, one, openJob, payment, q, rpc, sleep, stripe, user, worker } from './lib.mjs'
import { closeBrowser, payCheckout } from './checkout.mjs'

const TYPES = ['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed', 'charge.refunded']
const saved = (u) => one('select status, plan_interval as plan, cancel_at_period_end as ending, paid_until as until, stripe_subscription_id as id from professional_subscriptions where user_id = $1 order by created_at desc limit 1', [u.id])
const rate = async (u) => { const d = await rpc(u, 'worker_dashboard'); return [d.commission_bps, d.professional] }
const days = (date) => Math.round((new Date(date) - Date.now()) / 864e5)
const intentOf = async (u) => (await one('select stripe_payment_intent_id as id from membership_payments where user_id = $1 order by created_at limit 1', [u.id])).id
const NONE = [1800, false], GOLD = [1400, true]

const PLUS = { product: 'customer_plus' }, plus = (u) => rpc(u, 'customer_plus')

/** A member with a real Stripe test subscription. With a clock, Stripe can be moved forward in time. */
async function member(name, { clock = false, method = 'pm_card_visa', record = true, every = 'month', product = 'worker_gold' } = {}) {
  const u = await user(name)
  const time = clock ? await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000) }) : null
  if (time) atEnd(() => stripe.testHelpers.testClocks.del(time.id))
  const customer = await stripe.customers.create({ email: u.email, metadata: { taskmate_user_id: u.id }, ...(time ? { test_clock: time.id } : {}) })
  await q('insert into stripe_customers (user_id, stripe_customer_id, livemode) values ($1, $2, false)', [u.id, customer.id])
  const setCard = async (pm) => {
    const card = await stripe.paymentMethods.attach(pm, { customer: customer.id })
    await stripe.customers.update(customer.id, { invoice_settings: { default_payment_method: card.id } })
  }
  await setCard(method)
  const { findOrCreatePrice, PRODUCTS } = await import(`${process.env.TEST_SITE ?? '..'}/netlify/lib/membership.mts`)
  const price = await findOrCreatePrice(stripe, product, every)
  const sub = await stripe.subscriptions.create({ customer: customer.id, items: [{ price }], metadata: { taskmate: PRODUCTS[product].tag, user_id: u.id } })
  if (!time) atEnd(() => stripe.subscriptions.cancel(sub.id).catch(() => {}))
  if (record) await deliver(sub.id, ['customer.subscription.created', 'invoice.paid'], 2)
  const advance = async (to) => {
    await stripe.testHelpers.testClocks.advance(time.id, { frozen_time: to })
    for (let i = 0; i < 90; i++) { if ((await stripe.testHelpers.testClocks.retrieve(time.id)).status === 'ready') return; await sleep(1000) }
    throw new Error('Stripe’s test clock is still moving')
  }
  return { u, sub, setCard, advance, end: sub.items.data[0].current_period_end }
}
const paidCount = async (customer) => (await stripe.invoices.list({ customer, limit: 20 })).data.filter((i) => i.status === 'paid').length

await main({
  async buyMonthly() {
    atEnd(closeBrowser)
    const u = await user('Gwen Goldmember')
    eq('before: Bronze pays 18%', await rate(u), NONE)
    eq('an unknown plan is refused', (await call('membership', u, { interval: 'week' }, 'checkout')).http, 400)
    const [a, b] = await Promise.all([1, 2].map(() => call('membership', u, { interval: 'month' }, 'checkout')))
    const urls = [a, b].map((r) => r.url).filter(Boolean)
    const open = (await stripe.checkout.sessions.list({ customer: (await one('select stripe_customer_id id from stripe_customers where user_id = $1', [u.id])).id })).data.filter((s) => s.status === 'open')
    eq('two presses at once leave one open checkout', open.length, 1)
    const page = await payCheckout(open[0].url)
    check('checkout shows $179 a month', /179\.00/.test(page.text) && /month/i.test(page.text) && urls.length, page.text.slice(0, 200))
    eq('the return page records it without the webhook', (await call('membership', u, {}, 'confirm')).saved, 1)
    eq('the member pays 14%', await rate(u), GOLD)
    const s = await saved(u)
    check('paid for one month', s.plan === 'month' && days(s.until) >= 28 && days(s.until) <= 31, s)
    const price = (await stripe.subscriptions.retrieve(s.id)).items.data[0].price
    eq('Stripe’s price is $179 AUD monthly', [price.unit_amount, price.currency, price.recurring.interval], [17900, 'aud', 'month'])
    const sent = await deliver(s.id, TYPES, 2)
    check('the webhooks arrive later without counting it twice', sent.answers.every((x) => x === '200 OK') && (await one('select count(*)::int n from membership_payments')).n === 1, sent.answers)
    eq('a second membership is refused', (await call('membership', u, { interval: 'year' }, 'checkout')).http, 409)
    eq('cancel', await call('membership', u, {}, 'cancel'), { cancelAtPeriodEnd: true, ended: false, http: 200 })
    eq('benefits stay until the paid time ends', [...await rate(u), (await saved(u)).ending], [...GOLD, true])
    eq('changing their mind', [(await call('membership', u, {}, 'resume')).cancelAtPeriodEnd, (await saved(u)).ending], [false, false])
    check('the card page opens', /^https:\/\/billing\.stripe\.com\//.test((await call('membership', u, {}, 'card')).url ?? ''))
  },

  /** The whole Customer Plus purchase on Stripe's own page, then a booking with no fee. */
  async buyPlus() {
    atEnd(closeBrowser)
    const u = await user('Polly Plusmember', 'customer'), person = await worker()
    eq('before: no membership', (await plus(u)).active, false)
    eq('only the yearly plan exists', (await call('membership', u, { ...PLUS, interval: 'month' }, 'checkout')).http, 400)
    eq('a made-up membership is refused', (await call('membership', u, { product: 'free_everything', interval: 'year' }, 'checkout')).http, 400)
    eq('a customer cannot buy the worker membership', (await call('membership', u, { interval: 'month' }, 'checkout')).http, 403)
    const page = await payCheckout((await call('membership', u, { ...PLUS, interval: 'year' }, 'checkout')).url)
    check('checkout shows $80 a year', /80\.00/.test(page.text) && /year/i.test(page.text) && /Customer Plus/.test(page.text), page.text.slice(0, 300))
    await call('membership', u, PLUS, 'confirm')
    let s = await plus(u)
    eq('active for a year, $80 recorded, renewing', [s.active, s.subscription.status, days(s.subscription.paid_until) >= 364, s.payments.map((p) => [p.amount_cents, p.status]), s.subscription.cancel_at_period_end], [true, 'active', true, [[8000, 'paid']], false])
    const sub = await stripe.subscriptions.retrieve((await saved(u)).id)
    eq('Stripe has one yearly plan at $80 AUD', [sub.items.data[0].price.unit_amount, sub.items.data[0].price.currency, sub.items.data[0].price.recurring.interval, sub.cancel_at_period_end], [8000, 'aud', 'year', false])
    eq('a second one is refused', (await call('membership', u, { ...PLUS, interval: 'year' }, 'checkout')).http, 409)
    await deliver(sub.id, TYPES, 2)
    eq('the webhook afterwards adds nothing', (await plus(u)).payments.length, 1)

    const b = await booking(u, person, 30000, 'pending', 'pm_card_visa'), p = await payment(b)
    eq('a $300 job costs exactly $300', [(await stripe.paymentIntents.retrieve(b.intent)).amount_received, p.booking_fee_cents, (await plus(u)).saved_cents], [30000, 0, 4796])
    eq('cancelling keeps the time that is paid for', [(await call('membership', u, PLUS, 'cancel')).cancelAtPeriodEnd, (await plus(u)).active, (await plus(u)).subscription.cancel_at_period_end], [true, true, true])
    eq('and can be changed back', [(await call('membership', u, PLUS, 'resume')).cancelAtPeriodEnd, (await plus(u)).subscription.cancel_at_period_end], [false, false])
    check('the card page opens', /^https:\/\/billing\.stripe\.com\//.test((await call('membership', u, PLUS, 'card')).url ?? ''))
  },

  async plusRenewals() {
    const { u, sub, setCard, advance, end } = await member('Penny Plusrenewal', { clock: true, every: 'year', product: 'customer_plus' })
    const first = (await saved(u)).until
    await advance(end + 7200)
    await deliver(sub.id, TYPES, 5)
    const second = (await saved(u)).until
    eq('it renews by itself for $80', (await plus(u)).payments.map((p) => [p.amount_cents, p.status]), [[8000, 'paid'], [8000, 'paid']])
    check('and moves the paid date forward a year', days(second) - days(first) >= 364, [first, second])
    await setCard('pm_card_chargeCustomerFail')
    await advance((await stripe.subscriptions.retrieve(sub.id)).items.data[0].current_period_end + 7200)
    await deliver(sub.id, ['invoice.payment_failed', 'customer.subscription.updated'], 3)
    // The database cannot move forward with Stripe's clock, so the paid date is moved back instead.
    await q("update professional_subscriptions set paid_until = now() - interval '4 days'")
    const s = await plus(u)
    eq('a failed renewal: overdue, no longer fee-free, and the reason is shown', [s.subscription.status, s.active, Boolean(s.payments.find((p) => p.status === 'failed')?.failure_reason)], ['past_due', false, true])
    const person = await worker()
    eq('so the next booking has the normal fee', (await payment(await booking(u, person, 10000, 'pending'))).booking_fee_cents, 1596)
    eq('cancelling an overdue membership ends it now', [(await call('membership', u, PLUS, 'cancel')).ended, (await stripe.subscriptions.retrieve(sub.id)).status], [true, 'canceled'])
  },

  /** The two memberships on one account never touch each other, and a refund ends only the one that was refunded. */
  async bothMemberships() {
    const { u, sub } = await member('Bea Bothmember', { every: 'year', product: 'customer_plus' })
    eq('Customer Plus alone leaves the worker on 18%', [...await rate(u), (await plus(u)).active], [...NONE, true])
    const gold = await call('membership', u, { interval: 'month' }, 'checkout')
    check('the Gold checkout still opens', gold.url, gold)
    await call('membership', u, {}, 'cancel').then((r) => eq('cancelling Gold does not touch Customer Plus', [r.http, 'none'], [404, 'none']))
    eq('Customer Plus is still active and renewing', [(await plus(u)).active, (await stripe.subscriptions.retrieve(sub.id)).cancel_at_period_end], [true, false])
    const card = (await stripe.customers.retrieve(sub.customer)).invoice_settings.default_payment_method
    const price = (await stripe.prices.list({ lookup_keys: ['taskmate_professional_gold_month'] })).data[0].id
    const goldSub = await stripe.subscriptions.create({ customer: sub.customer, default_payment_method: card, items: [{ price }], metadata: { taskmate: 'professional_gold', user_id: u.id } })
    atEnd(() => stripe.subscriptions.cancel(goldSub.id).catch(() => {}))
    await deliver(goldSub.id, ['customer.subscription.created', 'invoice.paid'], 2)
    eq('with both: 14% as a worker, no fees as a customer', [...await rate(u), (await plus(u)).active], [...GOLD, true])
    await stripe.refunds.create({ payment_intent: await intentOf(u) })
    await deliver(await intentOf(u), ['charge.refunded'])
    eq('refunding Customer Plus in full ends it, and Gold carries on', [(await plus(u)).active, (await stripe.subscriptions.retrieve(sub.id)).status, ...await rate(u)], [false, 'canceled', ...GOLD])
    const boss = await admin(), o = await rpc(boss, 'admin_overview')
    eq('Admin counts them separately', [o.plus_members, o.plus_revenue_cents], [0, 0])
  },

  /** The membership is checked when the customer presses Pay, not when they opened the page. */
  async plusAtCheckout() {
    const { u } = await member('Pia Plustiming', { every: 'year', product: 'customer_plus' }), person = await worker()
    const b = await booking(u, person, 10000, 'unpaid')
    const pay = (totalCents) => call('pay-job', u, { bookingId: b.id, totalCents }), id = (url) => url.match(/cs_test_\w+/)[0], look = (url) => stripe.checkout.sessions.retrieve(id(url))
    const free = await pay(10000)
    eq('a member’s checkout is the job price only', (await look(free.url)).amount_total, 10000)
    await q("update professional_subscriptions set paid_until = now() - interval '5 days', status = 'past_due'")
    const stale = await pay(10000)
    eq('the membership ended: the old total is refused and its checkout closed', [stale.http, (await look(free.url)).status, (await payment(b)).booking_fee_cents], [409, 'expired', 1596])
    const full = await pay(11596)
    eq('the new checkout includes the fee', (await look(full.url)).amount_total, 11596)
    await q("update professional_subscriptions set paid_until = now() + interval '5 days', status = 'active'")
    eq('joining before paying removes it', [(await pay(11596)).http, (await look((await pay(10000)).url)).amount_total, (await look(full.url)).status], [409, 10000, 'expired'])
    await call('membership', u, PLUS, 'cancel')
  },

  async buyYearly() {
    atEnd(closeBrowser)
    const u = await user('Yara Yearly')
    const page = await payCheckout((await call('membership', u, { interval: 'year' }, 'checkout')).url)
    check('checkout shows $1,790 a year', /1,790\.00/.test(page.text) && /year/i.test(page.text), page.text.slice(0, 200))
    await deliver(u.id, TYPES, 2)
    const s = await saved(u)
    eq('the webhook alone records it: yearly, 14%', [s.plan, s.status, days(s.until) >= 364, ...await rate(u)], ['year', 'active', true, ...GOLD])
    eq('$1,790 is recorded', (await one('select amount_cents a from membership_payments')).a, 179000)
    await stripe.subscriptions.cancel(s.id)
    const ended = await deliver(s.id, ['customer.subscription.deleted'])
    eq('ending it in Stripe ends the benefits', await rate(u), NONE)
    const old = await messages(s.id, ['customer.subscription.created'])
    await q('delete from stripe_events where id = $1', [old[0].id])
    await hook(old[0])
    eq('an old "created" message cannot bring it back', [(await saved(u)).status, ...await rate(u), ended.answers.length > 0], ['canceled', ...NONE, true])
  },

  async renewals() {
    const { u, sub, setCard, advance, end } = await member('Rae Renewal', { clock: true })
    const first = (await saved(u)).until
    await advance(end + 7200)
    await deliver(sub.id, TYPES, 5)
    const second = (await saved(u)).until
    check('a renewal moves the paid date forward a month', days(second) - days(first) >= 28, [first, second])
    eq('the renewal is recorded as $179', await q('select amount_cents a, is_renewal r, status s from membership_payments order by period_start'), [{ a: 17900, r: false, s: 'paid' }, { a: 17900, r: true, s: 'paid' }])
    await setCard('pm_card_chargeCustomerFail')
    await advance((await stripe.subscriptions.retrieve(sub.id)).items.data[0].current_period_end + 7200)
    await deliver(sub.id, ['invoice.payment_failed', 'customer.subscription.updated'], 3)
    const failed = await saved(u)
    eq('a failed renewal gives no new paid time', [failed.status, String(failed.until)], ['past_due', String(second)])
    check('the reason is saved', (await one("select failure_reason r from membership_payments where status = 'failed'"))?.r)
    await q("update professional_subscriptions set paid_until = now() - interval '4 days'")
    eq('benefits stop after 3 unpaid days', await rate(u), NONE)
    const cancelled = await call('membership', u, {}, 'cancel')
    eq('cancelling an overdue membership ends it now', [cancelled.ended, (await stripe.subscriptions.retrieve(sub.id)).status], [true, 'canceled'])
    eq('and Stripe has no unpaid bill left to retry', (await stripe.invoices.list({ subscription: sub.id })).data.filter((i) => ['open', 'draft'].includes(i.status)).length, 0)
  },

  async renewYearly() {
    const { u, sub, advance, end } = await member('Yan Yearlyrenewal', { clock: true, every: 'year' })
    const first = (await saved(u)).until
    await advance(end + 7200)
    await deliver(sub.id, TYPES, 5)
    const second = await saved(u)
    eq('a yearly renewal charges $1,790 again', await q('select amount_cents a, is_renewal r, status s from membership_payments order by period_start'), [{ a: 179000, r: false, s: 'paid' }, { a: 179000, r: true, s: 'paid' }])
    check('and moves the paid date forward a year', second.plan === 'year' && days(second.until) - days(first) >= 364, [first, second])
    eq('the member still pays 14%', await rate(u), GOLD)
  },

  async cancelAtPeriodEnd() {
    const { u, sub, advance, end } = await member('Kai Cancels', { clock: true })
    await call('membership', u, {}, 'cancel')
    await advance(end + 7200)
    await deliver(sub.id, ['customer.subscription.deleted'])
    eq('it ends on the paid date and is not charged again', [(await saved(u)).status, await paidCount(sub.customer), ...await rate(u)], ['canceled', 1, ...NONE])
    eq('there is nothing left to cancel', (await call('membership', u, {}, 'cancel')).http, 404)
  },

  async refundThenLateMessages() {
    const { u, sub } = await member('Rita Refunded')
    eq('member before the refund', await rate(u), GOLD)
    const intent = await intentOf(u), late = await messages(sub.id, ['invoice.paid', 'customer.subscription.created'], 2)
    await stripe.refunds.create({ payment_intent: intent })
    await deliver(intent, ['charge.refunded'])
    eq('a full refund ends the benefits', await rate(u), NONE)
    eq('and ends the membership in Stripe, so it cannot renew', (await stripe.subscriptions.retrieve(sub.id)).status, 'canceled')
    for (const message of late) {
      await q('delete from stripe_events where id = $1', [message.id])
      await hook(message)
      eq(`${message.type} arriving after the refund does not bring Gold back`, await rate(u), NONE)
    }
    eq('the return page does not bring it back', [(await call('membership', u, {}, 'confirm')).http, ...await rate(u)], [200, ...NONE])
    await ignoreOthers(sub.id, intent)
    await q('delete from stripe_events where id = any($1)', [late.map((m) => m.id)])
    await hourly()
    eq('the hourly check does not bring it back', await rate(u), NONE)
    const row = await one('select status, refunded_cents r from membership_payments')
    eq('the payment shows as refunded', [row.status, row.r], ['refunded', 17900])
  },

  async refundBeforePayment() {
    const { u, sub } = await member('Ruth Refundfirst', { record: false })
    const [created, invoice] = [await messages(sub.id, ['customer.subscription.created']), await messages(sub.id, ['invoice.paid'])]
    const intent = (await stripe.invoicePayments.list({ invoice: invoice[0].data.object.id })).data[0].payment.payment_intent
    await stripe.refunds.create({ payment_intent: intent })
    await deliver(intent, ['charge.refunded'])
    await hook(created[0])
    await hook(invoice[0])
    eq('a refund that arrives before the payment still counts', [(await one('select refunded_cents r from membership_payments')).r, ...await rate(u)], [17900, ...NONE])
    eq('and the membership is ended in Stripe', (await stripe.subscriptions.retrieve(sub.id)).status, 'canceled')
  },

  async partRefund() {
    const { u, sub } = await member('Pat Partrefund')
    const intent = await intentOf(u)
    await stripe.refunds.create({ payment_intent: intent, amount: 5000 })
    await deliver(intent, ['charge.refunded'])
    eq('a part refund keeps the membership', [(await stripe.subscriptions.retrieve(sub.id)).status, ...await rate(u)], ['active', ...GOLD])
  },

  async chargeback() {
    const { u, sub } = await member('Dina Disputes', { method: 'pm_card_createDispute' })
    const intent = await intentOf(u), opened = await deliver(intent, ['charge.dispute.created'])
    const current = await stripe.subscriptions.retrieve(sub.id)
    eq('while the bank decides it will not renew', [current.status, current.cancel_at_period_end], ['active', true])
    const dispute = opened.found[0].data.object.id
    await stripe.disputes.update(dispute, { evidence: { uncategorized_text: 'losing_evidence' }, submit: true })
    await deliver(dispute, ['charge.dispute.closed'])
    eq('a lost chargeback ends the benefits', await rate(u), NONE)
    eq('and ends the membership in Stripe', (await stripe.subscriptions.retrieve(sub.id)).status, 'canceled')
    const late = (await messages(sub.id, ['invoice.paid']))[0]
    await q('delete from stripe_events where id = $1', [late.id])
    await hook(late)
    eq('a late payment message does not bring Gold back', await rate(u), NONE)
  },

  async suspended() {
    const boss = await admin()
    const [own, byAdmin, byHour] = await Promise.all(['Sam Selfcancel', 'Sue Suspended', 'Hal Hourly'].map((n, i) => member(n, { clock: i === 1 })))
    const suspend = (u) => rpc(boss, 'admin_set_suspended', { p_user: u.id, p_suspended: true, p_note: 'Test' })
    const ending = async (m) => (await stripe.subscriptions.retrieve(m.sub.id)).cancel_at_period_end

    await suspend(own.u)
    const seen = await own.u.db.from('professional_subscriptions').select('status, cancel_at_period_end')
    eq('a suspended member can see their membership', seen.data, [{ status: 'active', cancel_at_period_end: false }])
    eq('and can cancel it', [(await call('membership', own.u, {}, 'cancel')).http, await ending(own)], [200, true])
    for (const action of ['checkout', 'resume', 'card', 'confirm']) eq(`but cannot use ${action}`, (await call('membership', own.u, { interval: 'month' }, action)).http, 403)

    eq('an active account cannot be stopped this way', (await call('admin-payments', boss, { userId: byAdmin.u.id }, 'stop-renewals')).http, 409)
    await suspend(byAdmin.u)
    eq('suspending in Admin stops the renewal', [(await call('admin-payments', boss, { userId: byAdmin.u.id }, 'stop-renewals')).stopped, await ending(byAdmin)], [1, true])
    eq('a member cannot use that', (await call('admin-payments', byHour.u, { userId: byAdmin.u.id }, 'stop-renewals')).http, 403)
    await byAdmin.advance(byAdmin.end + 7200)
    eq('the card is not charged after suspension', [await paidCount(byAdmin.sub.customer), (await stripe.subscriptions.retrieve(byAdmin.sub.id)).status], [1, 'canceled'])

    await suspend(byHour.u)
    await ignoreOthers(own.sub.id, byAdmin.sub.id, byHour.sub.id)
    await hourly()
    eq('if that step is missed, the hourly check stops it', await ending(byHour), true)

    const list = await rpc(boss, 'admin_list', { p_kind: 'memberships', p_search: '' })
    eq('Admin lists all three memberships', list.length, 3)
    await rpc(boss, 'admin_set_suspended', { p_user: byHour.u.id, p_suspended: false, p_note: 'Test' })
    eq('after being restored the member can turn it back on', [(await call('membership', byHour.u, {}, 'resume')).http, await ending(byHour)], [200, false])
    const row = await one('select id from professional_subscriptions where user_id = $1', [byHour.u.id])
    eq('an administrator can stop a renewal', [await call('admin-payments', boss, { subscriptionId: row.id }, 'cancel-membership'), await ending(byHour), (await saved(byHour.u)).ending], [{ ended: false, http: 200 }, true, true])
  },
})
