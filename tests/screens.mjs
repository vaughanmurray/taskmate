// Opens the real pages in a browser, on a computer-sized and a phone-sized screen, against the throwaway database.
import fs from 'node:fs'
import path from 'node:path'
if (process.argv[2] === 'plusPages') await import('./fake-stripe.mjs') // This scenario needs no Stripe key.
import { chromium } from 'playwright'
import { admin, API, atEnd, booking, call, check, deliver, eq, main, one, paidJob, payment, q, stripe, user, worker } from './lib.mjs'

const PUBLIC = path.join(process.env.TEST_SITE ?? path.join(import.meta.dirname, '..'), 'public')
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' }
const SIZES = { computer: { width: 1280, height: 900 }, phone: { width: 390, height: 844 } }
const ENDPOINT = { 'jobs/pay': 'pay-job', 'jobs/confirm': 'confirm-payment', admin: 'admin-payments' }

const browser = await chromium.launch()
atEnd(() => browser.close())

/** Serves the website from this folder, sends its /api calls to the real functions, and its database calls to the test database. */
async function open(person, address, size = 'computer', host = 'taskmate.example') {
  const page = await (await browser.newContext({ viewport: SIZES[size], locale: 'en-AU', isMobile: size === 'phone', hasTouch: size === 'phone' })).newPage()
  page.setDefaultTimeout(8000)
  const problems = [], outside = []
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url().slice(0, 120)}`) })
  await page.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url())
    if (url.host === host && url.pathname.startsWith('/api/')) {
      const parts = url.pathname.slice(5).split('/')
      const { http, ...json } = await call(ENDPOINT[parts.join('/')] ?? ENDPOINT[parts[0]] ?? parts[0], person, request.postDataJSON() ?? {}, parts.at(-1))
      return route.fulfill({ status: http, json })
    }
    if (url.host === host) {
      const file = url.pathname === '/' ? '/index.html' : url.pathname.includes('.') ? url.pathname : url.pathname + '.html'
      return route.fulfill({ body: fs.readFileSync(PUBLIC + file), contentType: TYPES[path.extname(file)] })
    }
    outside.push(url.host)
    if (!url.host.endsWith('.supabase.co')) return route.abort()
    const headers = { ...request.headers() }
    delete headers.host
    if (person) headers.authorization = 'Bearer ' + person.token
    else delete headers.authorization
    const answer = await fetch(API + url.pathname + url.search, { method: request.method(), headers, body: request.postData() ?? undefined })
    return route.fulfill({ status: answer.status, body: await answer.text(), headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
  })
  if (person) {
    await page.addInitScript((session) => localStorage.setItem('sb-ytlycbkgzlckbsxqkkus-auth-token', session), JSON.stringify({
      access_token: person.token, refresh_token: 'x', token_type: 'bearer', expires_in: 20000, expires_at: Math.floor(Date.now() / 1000) + 20000,
      user: { id: person.id, email: person.email, aud: 'authenticated', app_metadata: {}, user_metadata: {} },
    }))
  }
  await page.goto(`https://${host}${address}`)
  await page.waitForFunction(() => { const text = document.querySelector('#view')?.innerText.trim(); return !document.querySelector('#view') || (text && !/Loading…|Checking /.test(text)) }, null, { timeout: 15000 }).catch(() => {})
  const text = () => page.locator('body').innerText()
  return { page, problems, outside, text, waitText: (pattern) => page.waitForFunction((p) => new RegExp(p, 'i').test(document.body.innerText), pattern.source, { timeout: 25000 }).then(() => true, () => false),
    shot: async (name) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${size}.png`, fullPage: true }) },
    fits: () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1) }
}
async function shows(what, view, size, ...patterns) {
  const text = await view.text(), missing = patterns.filter((p) => !p.test(text))
  check(`${what} (${size})`, !missing.length && !view.problems.length && await view.fits(), { missing: missing.map(String), problems: view.problems, fits: await view.fits(), text: missing.length ? text.slice(0, 500) : '' })
}
const member = (person, status, ending = false) => q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, current_period_end, cancel_at_period_end, livemode)
  values ($1::uuid, 'sub_screen_' || ($1::uuid)::text, 'cus_screen', 'month', $2, now() + interval '20 days', now() + interval '20 days', $3, false)`, [person.id, status, ending])

await main({
  async publicPages() {
    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('home', await open(null, '/', size), size, /Post a job/, /Sign Up/)
      await shows('rates: 18, 16, 14 and 11.9%, $179 and $1,790', await open(null, '/#membership', size), size, /18%/, /16%/, /14%/, /11\.9%/, /\$179\b/, /\$1,790/)
      for (const page of ['terms', 'privacy', 'refunds', 'contact']) await shows(page, await open(null, '/' + page, size), size, /TaskMate/)
    }))
  },

  async previews() {
    for (const [host, size] of [['deploy-preview-9--taskmate-8ege.netlify.app', 'computer'], ['agent-abc--taskmate-8ege.netlify.app', 'phone']]) {
      for (const address of ['/', '/#membership', '/admin.html']) {
        const view = await open(null, address, size, host)
        check(`${address} on a preview explains itself`, /not connected to any accounts/.test(await view.text()), (await view.text()).slice(0, 300))
        eq(`${address} on a preview never contacts the customer database`, view.outside.filter((h) => /supabase/.test(h)), [])
        eq(`${address} on a preview has no script errors`, view.problems, [])
      }
      const view = await open(null, '/', size, host)
      await view.page.locator('[data-action="auth"][data-screen="login"]').first().click()
      check('logging in on a preview explains itself', /Accounts are unavailable[\s\S]*not connected to any accounts/.test(await view.text()))
    }
    const live = await open(null, '/', 'computer', 'taskmate-8ege.netlify.app')
    check('the published website still connects', live.outside.some((h) => h === 'ytlycbkgzlckbsxqkkus.supabase.co') && !/This is a preview/.test(await live.text()), live.outside)
  },

  async customerAndWorker() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker')
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_screen', true, true, false)", [person.id])
    await booking(customer, person, 50000)
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const pay = await open(customer, '/#bookings/customer', size)
      await shows('customer sees $500 job, $15 fee and $515 total', pay, size, /\$515/, /\$500/, /\$15/)
      await pay.page.locator('[data-action="askPay"]').click()
      await pay.waitText(/Job price/)
      await shows('the pay window shows job price, booking fee and total', pay, size, /Job price/, /booking fee/i, /Total/)
      await shows('customer dashboard', await open(customer, '/#customer', size), size, /Post a job/)
      await shows('post a job', await open(customer, '/#post', size), size, /Category/i)
      await shows('worker dashboard', await open(person, '/#dashboard', size), size, /18%/, /Bronze/)
      await shows('worker sees $90 commission and $410 share', await open(person, '/#bookings/worker', size), size, /\$90/, /\$410/)
      await shows('worker membership page', await open(person, '/#membership', size), size, /\$179\b/, /\$1,790/, /Choose monthly/)
    }))
  },

  /** The fixed fees and Customer Plus, from the price table to joining, booking without a fee and cancelling. */
  async plusPages() {
    const { pay, store } = await import('./fake-stripe.mjs')
    const customer = await user('Pia Plus'), person = await user('Wren Worker'), boss = await admin()
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_screen', true, true, false)", [person.id])
    await shows('before the switch, pages still show 3%', await open(null, '/'), 'computer', /3% of the job price, minimum \$2/)
    const settings = await open(boss, '/admin.html#settings')
    await settings.waitText(/Customer booking fees/)
    await shows('and so does Admin', settings, 'computer', /3% of the job price/, /switch on by themselves/)
    await q('update platform_settings set fixed_booking_fees = true')
    const TABLE = [/Under \$50\s+\$7\.96/, /\$50 to \$99\.99\s+\$11\.96/, /\$100 to \$149\.99\s+\$15\.96/, /\$150 to \$199\.99\s+\$23\.96/, /\$200 to \$249\.99\s+\$31\.96/, /\$250 to \$299\.99\s+\$39\.96/, /\$300 or more\s+\$47\.96/]
    await booking(customer, person, 50000)
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const home = await open(null, '/', size)
      await shows('home shows the new fee range', home, size, /\$7\.96 to \$47\.96, depending on the job price/)
      check(`and no longer says 3% (${size})`, !/\b3%/.test(await home.text()))
      const page = await open(null, '/#plus', size)
      await shows('a visitor sees the fee table and $80 a year', page, size, /\$80\s+AUD per year/, /Create a free account/, ...TABLE)
      await page.shot('plus-visitor')
      await shows('the terms have the same fees', await open(null, '/terms', size), size, /\$80 AUD a year/, ...TABLE)
      await shows('$500 job: $47.96 fee, $547.96 total', await open(customer, '/#bookings/customer', size), size, /\$547\.96/, /\$47\.96/)
      const post = await open(customer, '/#post', size)
      for (const [price, total] of [['49', '56.96'], ['50', '61.96'], ['299', '338.96'], ['300', '347.96']]) {
        await post.page.fill('#budget', price)
        check(`posting a $${price} job shows $${total} in total (${size})`, (await post.text()).includes(`you would pay $${total} in total`), (await post.text()).match(/you would pay.*/)?.[0])
      }
      check(`a customer is offered Customer Plus (${size})`, /Join Customer Plus/.test(await (await open(customer, '/#plus', size)).text()))
    }))

    // Join, the way a customer does.
    const view = await open(customer, '/#plus')
    await view.page.route('https://checkout.stripe.com/**', (route) => route.fulfill({ body: '<h1>Stripe</h1>', contentType: 'text/html' }))
    await view.page.locator('[data-action="askJoinPlus"]').click()
    check('the window says $80, yearly, and how to cancel', /\$80 AUD per year, charged now and every year until you cancel/.test(await view.text()), (await view.text()).slice(-500))
    await view.page.locator('[data-action="joinPlus"]').click()
    await view.page.waitForURL(/checkout\.stripe\.com/)
    const { sub } = pay(store.sessions[0])
    const back = await open(customer, '/?membership=success#plus')
    check('coming back from Stripe confirms it', await back.waitText(/Welcome to Customer Plus/), (await back.text()).slice(0, 400))
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const page = await open(customer, '/#plus', size)
      await shows('a member sees it is active, when it renews and the payment', page, size, /membership is active/, /It renews on/, /Cancel membership/, /\$80/, /Invoice/)
      await page.shot('plus-member')
      const post = await open(customer, '/#post', size)
      await post.page.fill('#budget', '500')
      await shows('a member sees no booking fee when posting', post, size, /With Customer Plus there is no booking fee\. At this price you would pay \$500 in total/)
      await shows('Gold is not affected', await open(customer, '/#membership', size), size, /Choose monthly/)
    }))

    // Accept a quote without a fee.
    const { data } = await customer.db.from('jobs').insert({ title: 'Mow the back lawn', description: 'About 200 square metres', category: 'Gardening', suburb: 'Ipswich', state: 'QLD', budget_cents: 8000 }).select('id').single()
    await person.db.rpc('submit_quote', { p_job: data.id, p_amount_cents: 8000, p_message: 'I can do this on Friday' })
    const quotes = await open(customer, `/#job/${data.id}`)
    quotes.problems.splice(0, Infinity, ...quotes.problems.filter((p) => !/storage\/v1\/object\/list/.test(p))) // The test database has no photo storage.
    await shows('the quote shows no booking fee', quotes, 'computer', /no booking fee with Customer Plus/)
    await quotes.page.locator('[data-action="askAcceptQuote"]').click()
    check('and so does accepting it', /You have Customer Plus, so there is no booking fee/.test(await quotes.text()) && /Accept for \$80/.test(await quotes.text()))
    await quotes.page.locator('[data-action="acceptQuote"]').click()
    check('the job is booked', await quotes.waitText(/Quote accepted/), (await quotes.text()).slice(0, 300))
    eq('with no fee', (await one('select booking_fee_cents f from bookings where job_id = $1', [data.id])).f, 0)

    const cancel = await open(customer, '/#plus')
    await cancel.page.locator('[data-action="askCancelMembership"]').click()
    check('cancelling explains the paid year is kept', /until the end of the year you have paid for/.test(await cancel.text()))
    await cancel.page.locator('[data-action="cancelMembership"]').click()
    check('cancelled', await cancel.waitText(/Your membership will not renew/), (await cancel.text()).slice(0, 300))
    eq('Stripe agrees', sub.cancel_at_period_end, true)
    await cancel.page.locator('[data-action="resumeMembership"]').click()
    check('and turned back on', await cancel.waitText(/will keep renewing/), (await cancel.text()).slice(0, 300))
    await member(customer, 'active')
    await Promise.all(['computer', 'phone'].map(async (size) => {
      for (const [tab, ...patterns] of [['accounts', /Customer Plus, annual/, /Gold, monthly/], ['memberships', /Customer Plus, annual/, /Gold, monthly/], ['membership_payments', /Customer Plus, annual/], ['overview', /Customer Plus\s+1/], ['settings', /\$47\.96/]]) {
        const list = await open(boss, '/admin.html#' + tab, size)
        await list.waitText(patterns[0])
        await shows(`Admin ${tab}`, list, size, ...patterns)
      }
    }))
    await q('update profiles set suspended_at = now() where id = $1', [customer.id])
    const stopped = await open(customer, '/', 'phone')
    await shows('a suspended member can cancel either one', stopped, 'phone', /Your Customer Plus membership/, /Your Professional Gold membership/)
    await stopped.page.locator('[data-action="askCancelMembership"][data-product="customer_plus"]').click()
    await stopped.page.locator('[data-action="cancelMembership"]').click()
    check('and it cancels the right one', await stopped.waitText(/Your membership will not renew/), (await stopped.text()).slice(0, 300))
    eq('Customer Plus stopped, Gold untouched', await q('select product p, cancel_at_period_end e from professional_subscriptions order by product'), [{ p: 'customer_plus', e: true }, { p: 'worker_gold', e: false }])
  },

  async memberships() {
    const [active, late, suspended, stopped] = await Promise.all(['Amy Active', 'Lou Late', 'Sid Suspended', 'Stu Stopped'].map((n) => user(n)))
    await member(active, 'active'); await member(late, 'past_due'); await member(suspended, 'active'); await member(stopped, 'active', true)
    await q('update profiles set suspended_at = now() where id = any($1)', [[suspended.id, stopped.id]])
    const boss = await admin()
    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('an active member', await open(active, '/#membership', size), size, /membership is active/, /It renews on/, /Cancel membership/)
      const overdue = await open(late, '/#membership', size)
      await shows('an overdue member', overdue, size, /did not go through/, /Cancel membership/)
      await overdue.page.locator('[data-action="askCancelMembership"]').click()
      check(`an overdue member is told it ends today (${size})`, /membership ends today/.test(await overdue.text()))
      const view = await open(suspended, '/', size)
      await shows('a suspended member is told, and can cancel', view, size, /account is suspended/i, /set to renew on/, /Cancel membership/)
      await view.shot('suspended')
      await shows('a suspended member who cancelled', await open(stopped, '/#membership', size), size, /You will not be charged again/)
      const list = await open(boss, '/admin.html#memberships', size)
      await list.waitText(/Sid Suspended/)
      await shows('Admin memberships', list, size, /Payment overdue, Stripe is retrying/, /Account suspended/, /will not be charged again/, /Stop renewal/, /End now/)
      await list.shot('admin-memberships')
      const accounts = await open(boss, '/admin.html#accounts', size)
      await accounts.waitText(/Sid Suspended/)
      await shows('Admin accounts show the membership', accounts, size, /MEMBERSHIPS/i, /Payment overdue/, /Renews/)
      await accounts.shot('admin-accounts')
    }))
  },

  /** Presses the real buttons in Admin, with real Stripe test payments behind them. */
  async adminActions() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const [first, second] = [await paidJob(customer, person, 20000), await paidJob(customer, person, 10000)]
    let view = await open(boss, '/admin.html#payments')
    await view.waitText(/Repair a garden fence/)
    await view.page.locator(`[data-action="askRefund"][data-id="${first.payment}"]`).click()
    await view.page.fill('#back', '50')
    await view.page.locator('#modalcontent [type=submit]').click()
    check('a refund says Stripe confirmed it', await view.waitText(/Stripe confirmed the refund of \$50/), (await view.text()).slice(0, 300))
    eq('exactly $50 went back', [(await one('select refunded_cents r from payments where id = $1', [first.payment])).r, (await stripe.refunds.list({ payment_intent: first.intent })).data.length], [5000, 1])

    // Two administrators with the same page open.
    const stale = await open(boss, '/admin.html#payments')
    await stale.waitText(/Repair a garden fence/)
    await stale.page.locator(`[data-action="askRefund"][data-id="${first.payment}"]`).click()
    await call('admin-payments', boss, { paymentId: first.payment, amountCents: 1000 }, 'refund-job')
    await stale.page.locator('#modalcontent [type=submit]').click()
    check('a page that is out of date asks to refresh instead of refunding', await stale.waitText(/has changed since you opened the page/), (await stale.text()).slice(-300))

    const { data } = await customer.db.rpc('open_dispute', { p_booking: second.id, p_reason: 'It fell down the next day' })
    view = await open(boss, '/admin.html#disputes', 'phone')
    await view.waitText(/It fell down/)
    await view.page.locator('[data-action="askResolve"]').click()
    await view.page.selectOption('#how', 'worker_fault')
    await view.page.fill('#note', 'Refund agreed')
    await view.page.locator('#modalcontent [type=submit]').click()
    await view.page.waitForTimeout(700)
    eq('a paid dispute cannot be settled without choosing about the refund', (await one('select status from disputes')).status, 'open')
    await view.page.selectOption('#money', 'all')
    await view.page.locator('#modalcontent [type=submit]').click()
    check('settling it refunds first and says so', await view.waitText(/Dispute resolved\. Stripe confirmed the refund of \$103/), (await view.text()).slice(0, 300) + data)
    const s = await payment(second)
    eq('job price and booking fee went back', [s.refunded_cents, s.booking_fee_refunded_cents, (await one('select status from disputes')).status], [10000, 300, 'resolved'])

    const gold = await user('Gail Goldmember')
    const cu = await stripe.customers.create({ email: gold.email }), card = await stripe.paymentMethods.attach('pm_card_visa', { customer: cu.id })
    await q('insert into stripe_customers (user_id, stripe_customer_id, livemode) values ($1, $2, false)', [gold.id, cu.id])
    const price = (await stripe.prices.list({ lookup_keys: ['taskmate_professional_gold_month'] })).data[0].id
    const sub = await stripe.subscriptions.create({ customer: cu.id, default_payment_method: card.id, items: [{ price }], metadata: { taskmate: 'professional_gold', user_id: gold.id } })
    atEnd(() => stripe.subscriptions.cancel(sub.id).catch(() => {}))
    await deliver(sub.id, ['customer.subscription.created', 'invoice.paid'], 2)
    view = await open(boss, '/admin.html#accounts')
    await view.waitText(/Gail Goldmember/)
    await view.page.locator(`[data-action="askSuspend"][data-id="${gold.id}"]`).click()
    await view.page.fill('#note', 'Test')
    await view.page.locator('#modalcontent [type=submit]').click()
    check('suspending says the membership will not be charged again', await view.waitText(/will not be charged again/), (await view.text()).slice(0, 300))
    eq('Stripe agrees', (await stripe.subscriptions.retrieve(sub.id)).cancel_at_period_end, true)
    view = await open(boss, '/admin.html#settings')
    await view.waitText(/Test mode/)
    check('Admin settings show the Stripe status', /Test mode/.test(await view.text()), (await view.text()).slice(0, 400))
    await view.page.goto('about:blank')
  },
})
