// Shared by every test. Each test runs in its own process with its own throwaway database, so they can run side by side.
// Nothing here can reach real customers: it refuses a live Stripe key and never connects to the TaskMate Supabase project.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import http from 'node:http'
import { createClient } from '@supabase/supabase-js'
import { SignJWT, jwtVerify } from 'jose'
import pg from 'pg'
import Stripe from 'stripe'
import { EVENTS } from '../netlify/lib/events.mts'

const KEY = process.env.STRIPE_TEST_KEY ?? process.env.STRIPE_SECRET_KEY ?? ''
if (!/^sk_test_/.test(KEY)) throw new Error('Set STRIPE_TEST_KEY to a Stripe TEST key. Nothing was run.')
for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY']) delete process.env[name]
export const SERVER = process.env.TEST_POSTGRES ?? 'postgres://postgres@127.0.0.1:54321/'
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(SERVER)) throw new Error('TEST_POSTGRES must be on this computer. Nothing was run.')

export const stripe = new Stripe(KEY, { maxNetworkRetries: 4 })
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
export const TEMPLATE = process.env.TEST_TEMPLATE ?? 'taskmate_next'

// ---- database, with PostgREST in front of it exactly as on Supabase
const name = `t_${crypto.randomBytes(5).toString('hex')}`
const root = new pg.Client(SERVER + 'postgres')
await root.connect()
for (let i = 0; ; i++) {
  try { await root.query(`create database ${name} template ${TEMPLATE}`); break } catch (error) { if (i > 40) throw error; await sleep(250) }
}
export const sql = new pg.Pool({ connectionString: SERVER + name, max: 5 })
sql.on('error', () => {}) // The database is removed while its last idle connections close.
export const q = async (text, values) => (await sql.query(text, values)).rows
export const one = async (text, values) => (await q(text, values))[0]

const SECRET = crypto.randomBytes(40).toString('hex')
const jwt = (claims) => new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('6h').sign(new TextEncoder().encode(SECRET))
const freePort = () => new Promise((done) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) }) })
const restPort = await freePort()
const rest = spawn(process.env.POSTGREST ?? 'postgrest', [], {
  env: { PGRST_DB_URI: SERVER.replace(/\/\/[^@]+@/, '//authenticator@') + name, PGRST_DB_SCHEMAS: 'public', PGRST_DB_ANON_ROLE: 'anon', PGRST_JWT_SECRET: SECRET,
    PGRST_SERVER_PORT: String(restPort), PGRST_SERVER_HOST: '127.0.0.1', PGRST_DB_POOL: '6' },
  stdio: 'ignore',
})
export let requests = 0 // Database requests made through the website's own route.
/** Photos and documents, as "bucket/folder/name". It answers the way Supabase's file storage does, for the server's own key only. */
export const shelf = new Map()
async function storage(req, res, send) {
  const { payload } = await jwtVerify(req.headers.authorization?.slice(7), new TextEncoder().encode(SECRET)).catch(() => ({ payload: {} }))
  if (payload.role !== 'service_role') return send(400, { statusCode: '403', error: 'Unauthorized', message: 'not allowed' })
  const body = await new Promise((done) => { const parts = []; req.on('data', (x) => parts.push(x)).on('end', () => done(Buffer.concat(parts))) })
  const where = decodeURIComponent(req.url.slice('/storage/v1/'.length))
  if (where === 'bucket') return send(200, await q('select id, name, public from storage.buckets order by id'))
  if (where.startsWith('object/list/')) {
    const { prefix, limit, offset } = JSON.parse(body), start = `${where.slice(12)}/${prefix ? prefix + '/' : ''}`, found = new Map()
    for (const [name, x] of shelf) if (name.startsWith(start)) {
      const [first, ...rest] = name.slice(start.length).split('/')
      found.set(first, rest.length ? { name: first, id: null, updated_at: null, created_at: null, metadata: null } : { name: first, id: crypto.randomUUID(), updated_at: x.at, created_at: x.at, metadata: { size: x.body.length, mimetype: x.type } })
    }
    return send(200, [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).slice(offset, offset + limit))
  }
  const name = where.slice('object/'.length)
  if (req.method !== 'GET') { shelf.set(name, { body, type: req.headers['content-type'], at: new Date().toISOString() }); return send(200, { Key: name, Id: crypto.randomUUID() }) }
  const file = shelf.get(name)
  if (!file || file.broken) return send(400, { statusCode: '404', error: 'not_found', message: 'Object not found' })
  res.writeHead(200, { 'content-type': file.type }); res.end(file.body)
}
const gateway = http.createServer(async (req, res) => {
  requests++
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url.startsWith('/storage/v1/')) return storage(req, res, send)
  if (req.url.startsWith('/auth/v1/user')) {
    try {
      const { payload } = await jwtVerify(req.headers.authorization?.slice(7), new TextEncoder().encode(SECRET))
      const found = await one('select id, email from auth.users where id = $1', [payload.sub])
      return send(200, { ...found, id: found.id, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '' })
    } catch { return send(401, { msg: 'invalid' }) }
  }
  // What the server asks Supabase about accounts. Only its own secret key may.
  if (req.url.startsWith('/auth/v1/admin/users')) {
    const { payload } = await jwtVerify(req.headers.authorization?.slice(7), new TextEncoder().encode(SECRET)).catch(() => ({ payload: {} }))
    if (payload.role !== 'service_role') return send(403, { msg: 'not allowed' })
    const url = new URL(req.url, 'http://x'), [, one] = url.pathname.split('/users/'), page = Number(url.searchParams.get('page') || 1), size = Number(url.searchParams.get('per_page') || 50)
    const found = await q(`select id, email, email_confirmed_at, created_at, raw_user_meta_data as user_metadata, '{"provider":"email"}'::jsonb as app_metadata from auth.users where $1::uuid is null or id = $1 order by created_at, id limit $2 offset $3`, [one ?? null, size, (page - 1) * size])
    return one ? send(found.length ? 200 : 404, found[0] ?? { code: 404, error_code: 'user_not_found', msg: 'User not found' }) : send(200, { users: found, aud: 'authenticated' })
  }
  const forward = http.request({ port: restPort, host: '127.0.0.1', path: req.url.replace('/rest/v1', ''), method: req.method, headers: { ...req.headers, host: 'x' } },
    (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res) })
  forward.on('error', (error) => send(502, { message: String(error) }))
  req.pipe(forward)
}).listen(0, '127.0.0.1')
await new Promise((done) => gateway.on('listening', done))
export const API = `http://127.0.0.1:${gateway.address().port}`
for (let i = 0; i < 80; i++) { if (await fetch(`http://127.0.0.1:${restPort}/rpc/pricing`).then((r) => r.ok, () => false)) break; await sleep(100) }

// ---- the website's own functions, called the way Netlify calls them
export const WEBHOOK_SECRET = 'whsec_' + crypto.randomBytes(24).toString('hex')
export const env = { STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, SUPABASE_URL: API, SUPABASE_SERVICE_ROLE_KEY: await jwt({ role: 'service_role' }) }
export const context = { deploy: { context: 'production' } }
globalThis.Netlify = { env: { get: (key) => env[key] }, context }
export const load = (fn) => import(`${process.env.TEST_SITE ?? '..'}/netlify/functions/${fn}.mts`).then((m) => m.default)

export async function call(fn, user, body = {}, action) {
  const answer = await (await load(fn))(new Request('https://www.example.com/api/x', {
    method: 'POST', headers: user ? { authorization: 'Bearer ' + user.token } : {}, body: JSON.stringify(body),
  }), { params: { action } })
  const result = await answer.json()
  return { ...result, http: answer.status }
}
export async function hook(event, { secret = WEBHOOK_SECRET, timestamp } = {}) {
  const payload = JSON.stringify(event)
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret, ...(timestamp ? { timestamp } : {}) })
  const answer = await (await load('stripe-webhook'))(new Request('https://www.example.com/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': signature }, body: payload }))
  return `${answer.status} ${await answer.text()}`
}
export const scheduled = async (fn) => (await load(fn))(new Request('https://www.example.com/'), { site: { id: '88921930-563c-4b58-b327-33907f027933' } })
export async function hourly() {
  const started = Date.now()
  await scheduled('check-payments')
  return (Date.now() - started) / 1000
}

// ---- people and jobs
/** What Supabase gives someone when they log in. */
export const tokenFor = (id) => jwt({ sub: id, role: 'authenticated' })
const anon = await jwt({ role: 'anon' })
export const visitor = { db: createClient(API, anon, { auth: { persistSession: false } }) }
export async function user(fullName, role = 'both') {
  const id = crypto.randomUUID(), email = `taskmate-test-${id.slice(0, 8)}@example.com`
  await q('insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)', [id, email, { full_name: fullName, role }])
  await q('update profiles set role = $2 where id = $1', [id, role])
  const token = await jwt({ sub: id, role: 'authenticated' })
  return { id, email, token, db: createClient(API, anon, { global: { headers: { Authorization: 'Bearer ' + token } }, auth: { persistSession: false } }) }
}
export async function admin() {
  const person = await user('Ada Admin')
  await q('insert into admin_users (user_id) values ($1)', [person.id])
  return person
}
export async function rpc(person, fn, args) {
  const { data, error } = await person.db.rpc(fn, args)
  if (error) throw new Error(error.message)
  return data
}
/** Finished Stripe test accounts, shared by the test workers because Stripe takes minutes to approve a new one. */
export async function worker(fullName = 'Wren Worker', nth = 0) {
  const person = await user(fullName)
  const found = []
  for await (const account of stripe.v2.core.accounts.list({ limit: 20 })) {
    if (account.metadata?.taskmate_test !== '1') continue
    const full = await stripe.v2.core.accounts.retrieve(account.id, { include: ['configuration.recipient'] })
    if (full.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status === 'active') found.push(account.id)
    if (found.length > nth) break
  }
  if (!found.length) throw new Error('No finished test worker account in this Stripe sandbox. See docs/database.md.')
  await q('alter table stripe_accounts drop constraint if exists stripe_accounts_stripe_account_id_key')
  await q('insert into stripe_accounts (worker_id, stripe_account_id, charges_enabled, payouts_enabled, details_submitted, livemode) values ($1, $2, false, true, true, false)',
    [person.id, found.at(-1)])
  return { ...person, account: found.at(-1) }
}
/** The booking fee for each job price, written out again here so a mistake in the database is noticed. */
export const feeFor = (cents) => [[30000, 4796], [25000, 3996], [20000, 3196], [15000, 2396], [10000, 1596], [5000, 1196], [0, 796]].find(([from]) => cents >= from)[1]
export const service = createClient(API, anon, { global: { headers: { Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY } }, auth: { persistSession: false } })
export const server = async (fn, args) => rpc({ db: service }, fn, args)
export async function openJob(customer, cents) {
  // One customer makes many jobs here, and a real one may post 10 a day.
  await q("update jobs set created_at = now() - interval '2 days' where customer_id = $1 and (select count(*) from jobs where customer_id = $1 and created_at > now() - interval '1 day') >= 9", [customer.id])
  const { data, error } = await customer.db.from('jobs').insert({ title: 'Repair a garden fence', description: 'Replace four broken palings please', category: 'Handyman',
    suburb: 'Ipswich', state: 'QLD', budget_cents: cents }).select('id').single()
  if (error) throw new Error('job: ' + error.message)
  return data.id
}
const STEPS = ['unpaid', 'pending', 'confirmed', 'in_progress', 'awaiting', 'completed']
/**
 * Takes a job through the real steps, as the customer and worker, up to the stage asked for.
 * With a test card the payment is really made in Stripe. Without one it is only written down, which is quicker.
 */
export async function booking(customer, person, cents, upto = 'completed', card = null) {
  if (!person.account) await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1::uuid, 'acct_local_' || ($1::uuid)::text, true, true, false) on conflict do nothing", [person.id])
  const job = await openJob(customer, cents)
  const quote = await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: cents, p_message: 'I can do this on Friday' })
  const fee = (await rpc(customer, 'job_quotes', { p_job: job })).find((x) => x.id === quote).booking_fee_cents
  const id = await rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: cents + fee }), b = { id, job, quote, fee }
  const until = STEPS.indexOf(upto)
  if (until >= 1 && card) {
    Object.assign(b, await cardPayment(b, card))
    const answer = await hook(b.message)
    if (answer !== '200 OK') throw new Error('payment was not recorded: ' + answer)
  } else if (until >= 1) {
    await server('svc_record_job_payment', { p_payment: (await payment(b)).id, p_intent: 'pi_local_' + id, p_charge: 'ch_local_' + id, p_amount: cents + fee, p_fee: 100, p_transfer: null, p_receipt: null, p_livemode: false })
  }
  if (until >= 2) await rpc(person, 'respond_to_booking', { p_booking: id, p_accept: true })
  if (until >= 3) await rpc(person, 'start_booking', { p_booking: id })
  if (until >= 4) await rpc(person, 'mark_booking_done', { p_booking: id })
  if (until >= 5) await rpc(customer, 'confirm_booking_done', { p_booking: id })
  return b
}
export const payment = (b) => one('select * from payments where booking_id = $1', [b.id])

const event = (type, object) => ({ id: 'evt_local_' + crypto.randomUUID(), object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } })
/**
 * A real test card payment with the same details as TaskMate's checkout, without opening a browser. Returns the message Stripe would send.
 * "sendTo" pays the way the website did before customers paid up front, when the worker was sent their share in the same step.
 */
export async function cardPayment(b, method = 'pm_card_visa', { sendTo = null, capture = 'automatic' } = {}) {
  const p = await payment(b)
  const metadata = { taskmate: 'job', payment_id: p.id, booking_id: b.id }
  const intent = await stripe.paymentIntents.create({
    amount: p.amount_cents + p.booking_fee_cents, currency: 'aud', payment_method: method, confirm: true, metadata, capture_method: capture,
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' }, transfer_group: 'taskmate_' + p.id,
    ...(sendTo && { transfer_data: { destination: sendTo.account, amount: p.worker_payout_cents } }),
  })
  return { intent: intent.id, message: event('checkout.session.completed', { id: 'cs_test_local', object: 'checkout.session', payment_intent: intent.id, payment_status: 'paid',
    currency: 'aud', amount_total: intent.amount, metadata, livemode: false }) }
}
export const settle = (person, b) => call('settle-job', person, { bookingId: b.id })
/** Paid, done, confirmed, and the worker has been sent their share. */
export async function paidJob(customer, person, cents, method = 'pm_card_visa') {
  const b = await booking(customer, person, cents, 'completed', method)
  await settle(customer, b)
  return { ...b, payment: (await payment(b)).id }
}

const START = Math.floor(Date.now() / 1000) - 5
/** Waits for Stripe's own messages that mention something, oldest first. */
export async function messages(about, types, want = 1, seconds = 90) {
  let found = []
  for (const stop = Date.now() + seconds * 1000; Date.now() < stop; await sleep(1200)) {
    found = []
    for await (const e of stripe.events.list({ limit: 100, created: { gte: START }, types })) if (JSON.stringify(e).includes(about)) found.push(e)
    if (found.length >= want) break
  }
  return found.reverse()
}
export async function deliver(about, types, want, seconds) {
  const found = await messages(about, types, want, seconds)
  const answers = []
  for (const e of found) answers.push(await hook(e))
  return { found, answers }
}
/** Other tests share the Stripe sandbox. This keeps their messages out of this database when the hourly check looks for missed ones. */
export async function ignoreOthers(...about) {
  // From 17:00 to 18:00 UTC the hourly check does its daily look back over a week, so the tests have to hide a week too.
  const hours = [new Date(), new Date(Date.now() + 10 * 60_000)].some((t) => t.getUTCHours() === 17) ? 7 * 24 + 1 : 4
  for await (const e of stripe.events.list({ limit: 100, types: [...EVENTS], created: { gte: START - hours * 3600 } })) {
    if (!about.some((text) => JSON.stringify(e).includes(text))) {
      await q('insert into stripe_events (id, event_type, livemode, processed) values ($1, $2, false, true) on conflict do nothing', [e.id, e.type])
    }
  }
}

// ---- results
let passed = 0
const failed = []
export function check(what, good, detail = '') {
  if (good) passed++
  else failed.push(what)
  console.log(`${good ? 'PASS' : 'FAIL'} ${what}${good ? '' : '  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`)
}
export const eq = (what, got, want) => check(what, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
export async function refused(what, work, pattern) {
  try { check(what, false, 'was allowed: ' + JSON.stringify(await work())?.slice(0, 200)) } catch (error) { check(what, pattern.test(error.message), error.message) }
}
const closing = []
export const atEnd = (work) => closing.push(work)
/** Runs the scenario named on the command line, then removes its database and ends any test membership it left running. */
export async function main(scenarios) {
  const which = process.argv[2]
  if (!Object.hasOwn(scenarios, which)) throw new Error('Choose one of: ' + Object.keys(scenarios).join(', '))
  try { await scenarios[which]() } catch (error) { check(`${which} finished`, false, error.stack?.slice(0, 900) ?? String(error)) }
  for (const work of closing) await work().catch((error) => console.log('INFO clean up:', error.message))
  for (const { id } of await q('select stripe_subscription_id as id from professional_subscriptions').catch(() => [])) await stripe.subscriptions.cancel(id).catch(() => {})
  rest.kill(); gateway.close(); gateway.closeAllConnections(); await sql.end()
  await root.query(`drop database ${name} with (force)`); await root.end()
  console.log(`RESULT ${passed} ${failed.length}`)
  process.exit(failed.length ? 1 : 0)
}
