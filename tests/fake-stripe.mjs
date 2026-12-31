// A small stand-in for Stripe, for tests that must run without a Stripe key. It keeps everything in memory and never uses the internet.
// It answers only what TaskMate's code asks for. It cannot show that Stripe itself accepts a request, so jobs.mjs and membership.mjs still matter.
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

const now = () => Math.floor(Date.now() / 1000)
const YEAR = 365 * 86400
export const store = { customers: [], products: [], prices: [], sessions: [], subs: [], invoices: [], intents: [], charges: [], transfers: [], reversals: [], refunds: [], requests: [] }
/** Messages that never arrived, and how long Stripe takes to answer about each one. */
export const backlog = { events: [], ms: 0 }
const all = Object.values(store).filter((list) => list !== store.requests)
let last = 0
const add = (list, prefix, object, fields) => { const made = { id: `${prefix}_fake_${++last}`, object, created: now(), livemode: false, metadata: {}, ...fields }; store[list].unshift(made); return made }
const find = (id) => all.flat().find((x) => x.id === id)

/** Turns a[b][0]=c into nested objects, the way Stripe reads it. */
function parse(text) {
  const out = {}
  for (const [key, value] of new URLSearchParams(text)) {
    const path = key.split(/[[\]]+/).filter(Boolean)
    let at = out
    path.forEach((part, i) => { at = i === path.length - 1 ? (at[part] = value) : (at[part] ??= {}) })
  }
  return out
}
const yes = (value) => value === 'true'
const page = (data) => ({ object: 'list', has_more: false, data })
class Refused extends Error { constructor(status, message) { super(message); this.status = status } }

function newInvoice(sub, reason) {
  const price = find(sub.items.data[0].price.id), { current_period_start: start, current_period_end: end } = sub.items.data[0]
  const intent = add('intents', 'pi', 'payment_intent', { amount: price.unit_amount, status: 'succeeded' })
  const charge = add('charges', 'ch', 'charge', { amount: price.unit_amount, amount_refunded: 0, refunded: false, disputed: false, payment_intent: intent.id, balance_transaction: { fee: 170 } })
  intent.latest_charge = charge.id
  const invoice = add('invoices', 'in', 'invoice', { status: 'paid', amount_paid: price.unit_amount, amount_due: price.unit_amount, attempt_count: 1, billing_reason: reason, customer: sub.customer,
    hosted_invoice_url: 'https://invoice.stripe.com/fake', lines: { data: [{ period: { start, end } }] }, intent: intent.id,
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } } })
  sub.latest_invoice = invoice.id
  return invoice
}
/** The customer finishes paying on Stripe's page. */
export function pay(session) {
  Object.assign(session, { status: 'complete', payment_status: 'paid' })
  if (session.mode === 'subscription') {
    const price = find(session.line_items[0].price), length = price.recurring.interval === 'year' ? YEAR : 30 * 86400
    const sub = add('subs', 'sub', 'subscription', { customer: session.customer, status: 'active', cancel_at_period_end: false, metadata: session.subscription_data.metadata,
      items: { data: [{ price, current_period_start: now(), current_period_end: now() + length }] } })
    session.subscription = sub.id
    return { sub, invoice: newInvoice(sub, 'subscription_create') }
  }
  // Customers pay TaskMate. Nothing goes to a worker until TaskMate asks for a transfer.
  const { transfer_group, metadata } = session.payment_intent_data
  if (session.payment_intent_data.transfer_data) throw new Error('The checkout would pay the worker straight away')
  const intent = add('intents', 'pi', 'payment_intent', { amount: session.amount_total, status: 'succeeded', metadata, transfer_group })
  const charge = add('charges', 'ch', 'charge', { amount: session.amount_total, amount_refunded: 0, refunded: false, disputed: false, payment_intent: intent.id, transfer: null,
    receipt_url: 'https://pay.stripe.com/fake', balance_transaction: { fee: Math.round(session.amount_total * 0.017) + 30 } })
  intent.latest_charge = charge.id; session.payment_intent = intent.id
  return { intent, charge }
}
/** A year passes and Stripe renews. With paid = false the card is declined. */
export function renew(sub, paid = true) {
  const item = sub.items.data[0], length = item.current_period_end - item.current_period_start
  item.current_period_start = item.current_period_end; item.current_period_end += length
  const invoice = newInvoice(sub, 'subscription_cycle')
  if (!paid) {
    sub.status = 'past_due'; Object.assign(invoice, { status: 'open', amount_paid: 0 })
    Object.assign(find(invoice.intent), { latest_charge: null, last_payment_error: { message: 'Your card was declined.' } })
  }
  return invoice
}
export const event = (type, object) => ({ id: `evt_fake_${++last}`, object: 'event', type, livemode: false, created: now(), data: { object } })

const charged = (intent) => ({ ...intent, latest_charge: intent.latest_charge ? find(intent.latest_charge) : null })
const ROUTES = [
  ['GET /v1/customers', () => page(store.customers)],
  ['POST /v1/customers', (b) => add('customers', 'cus', 'customer', b)],
  ['GET /v1/products', () => page(store.products)],
  ['POST /v1/products', (b) => add('products', 'prod', 'product', { ...b, active: true })],
  ['GET /v1/prices', (b) => page(store.prices.filter((p) => !b.lookup_keys || Object.values(b.lookup_keys).includes(p.lookup_key)))],
  ['POST /v1/prices', (b) => add('prices', 'price', 'price', { ...b, active: true, unit_amount: Number(b.unit_amount), recurring: { interval: b.recurring.interval, interval_count: 1 } })],
  ['GET /v1/checkout/sessions', (b) => page(store.sessions.filter((s) => s.customer === b.customer))],
  ['POST /v1/checkout/sessions', (b) => {
    const lines = Object.values(b.line_items)
    const made = add('sessions', 'cs', 'checkout.session', { ...b, line_items: lines, status: 'open', payment_status: 'unpaid', currency: 'aud',
      amount_total: lines.reduce((sum, l) => sum + (l.price ? find(l.price).unit_amount : Number(l.price_data.unit_amount)), 0) })
    return Object.assign(made, { url: `https://checkout.stripe.com/c/${made.id}` })
  }],
  ['GET /v1/checkout/sessions/:id', (b, id) => find(id)],
  ['POST /v1/checkout/sessions/:id/expire', (b, id) => Object.assign(find(id), { status: 'expired' })],
  ['GET /v1/subscriptions', (b) => page(store.subs.filter((s) => s.customer === b.customer))],
  ['GET /v1/subscriptions/:id', (b, id) => find(id)],
  ['POST /v1/subscriptions/:id', (b, id) => Object.assign(find(id), 'cancel_at_period_end' in b ? { cancel_at_period_end: yes(b.cancel_at_period_end) } : {})],
  ['DELETE /v1/subscriptions/:id', (b, id) => { if (!find(id)) throw new Refused(404, 'No such subscription'); return Object.assign(find(id), { status: 'canceled', canceled_at: now(), ended_at: now() }) }],
  ['GET /v1/invoices', (b) => page(store.invoices.filter((i) => (!b.customer || i.customer === b.customer) && (!b.status || i.status === b.status)
    && (!b.subscription || i.parent.subscription_details.subscription === b.subscription)))],
  ['POST /v1/invoices/:id/void', (b, id) => Object.assign(find(id), { status: 'void' })],
  ['GET /v1/invoice_payments', (b) => page([{ status: find(b.invoice).status === 'paid' ? 'paid' : 'open', payment: { payment_intent: find(b.invoice).intent } }])],
  ['GET /v1/payment_intents/:id', (b, id) => charged(find(id))],
  ['GET /v1/disputes', () => page([])],
  ['GET /v1/events', () => page(backlog.events)],
  ['GET /v1/payouts', () => page([])],
  ['GET /v1/transfers', (b) => page(store.transfers.filter((t) => t.transfer_group === b.transfer_group))],
  ['POST /v1/transfers', (b) => {
    const charge = find(b.source_transaction), amount = Number(b.amount)
    const sent = store.transfers.filter((t) => t.source_transaction === b.source_transaction).reduce((sum, t) => sum + t.amount - t.amount_reversed, 0)
    if (!charge || sent + amount > charge.amount) throw new Refused(400, 'Transfers from a payment cannot come to more than the payment')
    return add('transfers', 'tr', 'transfer', { ...b, amount, amount_reversed: 0, destination_payment: `py_fake_${++last}` })
  }],
  ['GET /v1/transfers/:id/reversals', (b, id) => page(store.reversals.filter((r) => r.transfer === id))],
  ['POST /v1/transfers/:id/reversals', (b, id) => { find(id).amount_reversed += Number(b.amount); return add('reversals', 'trr', 'transfer_reversal', { amount: Number(b.amount), transfer: id }) }],
  ['GET /v1/refunds', (b) => page(store.refunds.filter((r) => r.payment_intent === b.payment_intent))],
  ['GET /v1/refunds/:id', (b, id) => find(id)],
  ['POST /v1/refunds', (b) => {
    const charge = find(find(b.payment_intent).latest_charge), left = charge.amount - charge.amount_refunded, amount = Number(b.amount ?? left)
    if (amount > left) throw new Refused(400, 'Refund amount is greater than unrefunded amount on charge')
    charge.amount_refunded += amount; charge.refunded = charge.amount_refunded === charge.amount
    return add('refunds', 're', 'refund', { ...b, amount, status: 'succeeded', charge: charge.id })
  }],
  ['GET /v1/billing_portal/configurations', () => page([])],
  ['POST /v1/billing_portal/configurations', () => ({ id: 'bpc_fake', object: 'billing_portal.configuration' })],
  ['POST /v1/billing_portal/sessions', (b) => ({ id: 'bps_fake', object: 'billing_portal.session', url: 'https://billing.stripe.com/fake', return_url: b.return_url })],
  ['GET /v1/account', () => ({ id: 'acct_fake', object: 'account', charges_enabled: true, payouts_enabled: true, settings: { dashboard: { display_name: 'TaskMate' } } })],
  ['GET /v1/balance', () => ({ object: 'balance', available: [{ amount: 0, currency: 'aud' }], pending: [{ amount: 0, currency: 'aud' }] })],
  ['GET /v1/balance_settings', () => ({ object: 'balance_settings', payments: { payouts: { schedule: { interval: 'manual' } } } })],
  ['GET /v1/webhook_endpoints', () => page([])],
  ['GET /v2/core/accounts', () => ({ data: [], next_page_url: null })],
  ['GET /v2/core/accounts/:id', (b, id) => ({ id, object: 'v2.core.account', requirements: { entries: [] },
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' }, payouts: { status: 'active' } } } } } })],
].map(([route, work]) => { const [method, path] = route.split(' '); return { method, path: new RegExp(`^${path.replace(':id', '([^/]+)')}$`), work } })

const repeated = new Map() // Stripe gives the same answer to the same idempotency key.
const server = http.createServer(async (req, res) => {
  let text = ''
  for await (const part of req) text += part
  const url = new URL(req.url, 'http://x'), key = req.headers['idempotency-key']
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const body = { ...parse(url.search), ...parse(text) }
  store.requests.push({ method: req.method, path: url.pathname, body })
  const named = key && key.startsWith('taskmate')
  if (named && repeated.has(key)) return send(200, repeated.get(key))
  if (backlog.ms && req.method === 'GET' && url.pathname.startsWith('/v1/subscriptions/')) await new Promise((done) => setTimeout(done, backlog.ms))
  const route = ROUTES.find((r) => r.method === req.method && r.path.test(url.pathname))
  if (!route) return send(501, { error: { message: `The stand-in does not know ${req.method} ${url.pathname}` } })
  try {
    const answer = route.work(body, url.pathname.match(route.path)[1])
    if (!answer) throw new Refused(404, `No such object: ${url.pathname}`)
    if (named) repeated.set(key, structuredClone(answer))
    send(200, answer)
  } catch (error) { send(error.status ?? 500, { error: { type: 'invalid_request_error', message: error.message } }) }
}).listen(0, '127.0.0.1')
await new Promise((done) => server.on('listening', done))
server.unref()

// Everything the Stripe library sends goes to the stand-in. Anything else over https is refused, so a mistake here cannot reach a real service.
https.request = (options, ...rest) => {
  if (options?.host !== 'api.stripe.com') throw new Error(`Refused: ${options?.host}`)
  return http.request({ method: options.method, path: options.path, headers: options.headers, host: '127.0.0.1', port: server.address().port }, ...rest)
}
syncBuiltinESMExports()
