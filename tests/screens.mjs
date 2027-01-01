// Opens the real pages in a browser, on a computer-sized and a phone-sized screen, against the throwaway database.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
if (['plusPages', 'accounts'].includes(process.argv[2])) await import('./fake-stripe.mjs') // These scenarios need no Stripe key.
import { chromium } from 'playwright'
import { close, inbox, MAIL } from './fake-mail.mjs'
import { admin, API, atEnd, booking, call, check, deliver, env, eq, main, one, openJob, paidJob, payment, q, rpc, scheduled, stripe, tokenFor, user, worker } from './lib.mjs'

const PUBLIC = path.join(process.env.TEST_SITE ?? path.join(import.meta.dirname, '..'), 'public')
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' }
const SIZES = { computer: { width: 1280, height: 900 }, phone: { width: 390, height: 844 } }
const ENDPOINT = { 'jobs/pay': 'pay-job', 'jobs/confirm': 'confirm-payment', 'jobs/settle': 'settle-job', admin: 'admin-payments', 'admin/system/status': 'admin-system', 'admin/system/backup': 'admin-system', 'admin/system/test-email': 'admin-system' }

const browser = await chromium.launch()
atEnd(() => browser.close())
atEnd(close)

/** Serves the website from this folder, sends its /api calls to the real functions, and its database calls to the test database. */
async function open(person, address, size = 'computer', host = 'taskmate.example') {
  const page = await (await browser.newContext({ viewport: SIZES[size], locale: 'en-AU', isMobile: size === 'phone', hasTouch: size === 'phone' })).newPage()
  page.setDefaultTimeout(8000)
  const problems = [], outside = []
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('response', (r) => { if (r.status() >= 400) problems.push(`${r.status()} ${r.url().slice(0, 120)}`) })
  await page.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url())
    // Someone who logged in on the page itself. The website's public key is not a login, so it is left out.
    const login = request.headers().authorization?.match(/^Bearer (eyJ.+)/)?.[1], asking = person ?? (login ? { token: login } : null)
    if (url.host === host && url.pathname.startsWith('/api/')) {
      const parts = url.pathname.slice(5).split('/')
      const { http, ...json } = await call(ENDPOINT[parts.join('/')] ?? ENDPOINT[parts[0]] ?? parts[0], asking, request.postDataJSON() ?? {}, parts.at(-1))
      return route.fulfill({ status: http, json })
    }
    if (url.host === host) {
      const file = url.pathname === '/' ? '/index.html' : url.pathname.includes('.') ? url.pathname : url.pathname + '.html'
      return route.fulfill({ body: fs.readFileSync(PUBLIC + file), contentType: TYPES[path.extname(file)] })
    }
    outside.push(url.host)
    if (!url.host.endsWith('.supabase.co')) return route.abort()
    // There is no file storage here, so every job has no photos.
    if (url.pathname.startsWith('/storage/v1/object/list/')) return route.fulfill({ json: [], headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
    const headers = { ...request.headers() }
    delete headers.host
    if (asking) headers.authorization = 'Bearer ' + asking.token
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
    fits: () => page.evaluate((width) => document.documentElement.scrollWidth <= width + 1, SIZES[size].width) }
}
async function shows(what, view, size, ...patterns) {
  const text = await view.text(), missing = patterns.filter((p) => !p.test(text))
  check(`${what} (${size})`, !missing.length && !view.problems.length && await view.fits(), { missing: missing.map(String), problems: view.problems, fits: await view.fits(), text: missing.length ? text.slice(0, 500) : '' })
}
const member = (person, status, ending = false, product = 'worker_gold') => q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, current_period_end, cancel_at_period_end, livemode, product)
  values ($1::uuid, 'sub_screen_' || $4::text || ($1::uuid)::text, 'cus_screen', case $4::text when 'customer_plus' then 'year' else 'month' end, $2, now() + interval '20 days', now() + interval '20 days', $3, false, $4)`, [person.id, status, ending, product])

await main({
  /** Registering, confirming an email, logging in and asking for a new password. Supabase's answers are acted out; the accounts, rules and pages are real. */
  async accounts() {
    const asked = [], stolen = []
    let password = 'a-good-password'
    const signIn = async (view) => {
      // The public list of stolen passwords. It is only ever told five characters.
      await view.page.route('https://api.pwnedpasswords.com/**', (route) => {
        stolen.push(route.request().url())
        const bad = crypto.createHash('sha1').update('password123').digest('hex').toUpperCase()
        return route.fulfill({ body: `0000000000000000000000000000000000A:0\r\n${route.request().url().endsWith(bad.slice(0, 5)) ? bad.slice(5) + ':251682' : ''}`, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
      })
      await view.page.route('**/auth/v1/**', async (route) => {
        const url = new URL(route.request().url()), body = route.request().postDataJSON() ?? {}, what = url.pathname.split('/').at(-1)
        const reply = (status, json) => route.fulfill({ status, json, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
        if (route.request().method() === 'OPTIONS') return reply(200, {})
        asked.push([what, body, url.searchParams.get('redirect_to')])
        const found = body.email && await one('select id, email, email_confirmed_at as confirmed from auth.users where email = $1', [body.email])
        const person = (u) => ({ id: u.id, email: u.email, aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, identities: [{ id: '1' }], created_at: '2026-12-31T00:00:00Z' })
        if (what === 'user') {
          const { payload } = { payload: JSON.parse(Buffer.from(route.request().headers().authorization.split('.')[1], 'base64url').toString()) }
          const me = await one('select id, email from auth.users where id = $1', [payload.sub])
          if (body.password && route.request().method() === 'PUT') {
            if (body.password === password) return reply(422, { error_code: 'same_password', msg: 'same' })
            password = body.password
          }
          return reply(200, person(me))
        }
        if (what === 'signup') {
          if (found) return reply(200, { ...person(found), identities: [] })
          return reply(200, person(await one('insert into auth.users (email, email_confirmed_at, raw_user_meta_data) values ($1, null, $2) returning id, email', [body.email, body.data])))
        }
        if (what === 'token') {
          if (!found || body.password !== password) return reply(400, { error_code: 'invalid_credentials', msg: 'Invalid login credentials' })
          if (!found.confirmed) return reply(400, { error_code: 'email_not_confirmed', msg: 'Email not confirmed' })
          return reply(200, { access_token: await tokenFor(found.id), refresh_token: 'x', token_type: 'bearer', expires_in: 20000, expires_at: Math.floor(Date.now() / 1000) + 20000, user: person(found) })
        }
        return reply(200, {})
      })
    }
    for (const [size, start, name] of [['computer', 'customer', 'Robin Example'], ['phone', 'worker', 'Sasha Sample']]) {
      const view = await open(null, '/', size), { page } = view, email = `taskmate-test-${start}@example.com`
      await signIn(view)
      const show = (screen) => page.evaluate((s) => { const b = document.createElement('button'); b.dataset.action = 'auth'; b.dataset.screen = s; document.body.append(b); b.click(); b.remove() }, screen)
      const register = async () => {
        await show('register')
        await page.check(`input[name=start][value=${start}]`)
        await page.fill('#authName', name); await page.fill('#authEmail', email); await page.fill('#authPassword', 'a-good-password')
        await page.check('#authTerms'); await page.click('#modalcontent [type=submit]')
      }
      await show('register')
      await page.fill('#authName', name); await page.fill('#authEmail', email); await page.fill('#authPassword', 'a-good-password'); await page.click('#modalcontent [type=submit]')
      eq(`${start}: nothing is created until the terms are accepted`, (await q('select 1 from auth.users where email = $1', [email])).length, 0)
      await register()
      check(`${start}: is told to open the confirmation link`, await view.waitText(/We sent a confirmation link/))
      const made = asked.findLast(([what]) => what === 'signup')
      eq(`${start}: the terms version and choice are kept, and the link returns to TaskMate`, [Boolean(made[1].data.terms_version), made[1].data.start, made[2]], [true, start, 'https://taskmate.example/'])
      const profile = await one('select p.display_name, p.role::text, p.id from profiles p join auth.users u on u.id = p.id where u.email = $1', [email])
      eq(`${start}: gets one profile that can hire and work, and is not an administrator`, [profile.display_name, profile.role, (await q('select 1 from admin_users where user_id = $1', [profile.id])).length], [name, 'both', 0])
      await register()
      check(`${start}: the same email cannot register twice`, await view.waitText(/already exists/))
      const login = async (password) => { await show('login'); await page.fill('#authEmail', email); await page.fill('#authPassword', password); await page.click('#modalcontent [type=submit]') }
      await login('a-good-password')
      check(`${start}: cannot log in before confirming the email`, await view.waitText(/Please confirm your email address first/))
      await q('update auth.users set email_confirmed_at = now() where email = $1', [email])
      await login('wrong-password')
      check(`${start}: a wrong password is refused without saying which part was wrong`, await view.waitText(/Incorrect email or password/))
      await show('forgot'); await page.fill('#authEmail', email); await page.click('#modalcontent [type=submit]')
      check(`${start}: asking for a new password never says whether the account exists`, await view.waitText(/If that email has a TaskMate account/) && asked.at(-1)[0] === 'recover')
      await login('a-good-password')
      check(`${start}: is logged in`, await view.waitText(/Welcome back to TaskMate/))

      // Account settings on the Profile page.
      const fill = async (values) => { for (const [name, value] of Object.entries(values)) await page.fill(`#modalcontent [name=${name}]`, value); await page.click('#modalcontent [type=submit]') }
      await page.evaluate(() => { location.hash = '#profile' })
      await page.waitForSelector('[data-action=askPassword]'); await view.shot('account-settings')
      await page.click('[data-action=askPassword]'); await view.shot('change-password'); await fill({ current: 'not-it-at-all', password: 'a-better-password' })
      check(`${start}: changing a password needs the current one`, await view.waitText(/Your current password is not correct/) && password === 'a-good-password')
      await fill({ current: 'a-good-password', password: 'password123' })
      check(`${start}: a password from a data leak is refused`, await view.waitText(/has appeared in a data leak/) && password === 'a-good-password')
      eq(`${start}: only five characters of its fingerprint left the page`, [...new Set(stolen.map((u) => u.split('/range/')[1].length))], [5])
      await fill({ current: 'a-good-password', password: 'a-better-password' })
      check(`${start}: the password is changed`, await view.waitText(/Your password has been changed/) && password === 'a-better-password')
      await page.click('[data-action=askEmail]'); await fill({ email: `new-${email}`, current: 'wrong-again' })
      check(`${start}: changing the email needs the password`, await view.waitText(/Your current password is not correct/) && !asked.some(([w, b]) => w === 'user' && b.email === `new-${email}`))
      await fill({ email: `new-${email}`, current: 'a-better-password' })
      check(`${start}: a link is sent to the new email`, await view.waitText(/We sent a link to new-/) && asked.findLast(([w]) => w === 'user')[1].email === `new-${email}` && asked.findLast(([w]) => w === 'user')[2] === 'https://taskmate.example/')

      // The link in a "forgot password" email, opened in a browser that is not logged in.
      const reset = await open(null, '/', size), id = (await one('select id from auth.users where email = $1', [email])).id
      await signIn(reset)
      await reset.page.goto('about:blank')
      await reset.page.goto(`https://taskmate.example/#access_token=${await tokenFor(id)}&expires_in=3600&refresh_token=x&token_type=bearer&type=recovery`)
      check(`${start}: the link from the email asks for a new password`, await reset.waitText(/Choose a new password/))
      eq(`${start}: the secret part of the link is gone from the address`, new URL(reset.page.url()).hash, '')
      await reset.shot('recovery')
      await reset.page.fill('#newpass', 'a-third-password'); await reset.page.click('#modalcontent [type=submit]')
      check(`${start}: and saves it`, await reset.waitText(/Your password has been changed/) && password === 'a-third-password')
      check(`${start}: with no errors`, !reset.problems.length && await reset.fits(), reset.problems)
      for (const [link, says] of [['#error=access_denied&error_description=Email+link+is+invalid+or+has+expired', /That link did not work/], ['#message=Confirmation+link+accepted.+Please+proceed', /open the link we sent to your other address too/]]) {
        const other = await open(null, '/' + link, size)
        check(`${start}: a ${link.slice(1, 8)} link is explained`, await other.waitText(says) && !other.problems.length, other.problems)
      }
      password = 'a-good-password'
      if (start === 'customer') {
        await page.goto('https://taskmate.example/#post'); await page.waitForSelector('[data-form=post]')
        await page.fill('[data-form=post] [name=title]', 'Fix <img src=x onerror=window.hacked=1> gate')
        await page.fill('[data-form=post] [name=description]', 'The gate <script>window.hacked=1</script> will not close properly')
        await page.selectOption('[data-form=post] [name=category]', 'Handyman')
        await page.fill('[data-form=post] [name=suburb]', 'Ipswich'); await page.fill('[data-form=post] [name=budget]', '80')
        await page.click('[data-form=post] [type=submit]')
        check('a job can be posted from the page', await view.waitText(/Your job is live/), { problems: view.problems, text: (await view.text()).slice(0, 700) })
        check('code typed into a job is shown as text and never runs', await view.waitText(/<img src=x/) && !(await page.evaluate(() => window.hacked)))
      }
      check(`${start}: the page fits the screen with no errors`, await view.fits() && !view.problems.filter((p) => !/^400 .*\/auth\/v1\/token/.test(p)).length, view.problems)
    }
  },

  async publicPages() {
    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('home', await open(null, '/', size), size, /Post a job/, /Sign Up/)
      await shows('rates: 18, 16, 14 and 11.9%, $179 and $1,790', await open(null, '/#membership', size), size, /18%/, /16%/, /14%/, /11\.9%/, /\$179\b/, /\$1,790/)
      await shows('every booking fee and the $80 membership', await open(null, '/#plus', size), size, /Under \$50/, /\$50 to \$99\.99/, /\$300 or more/, ...['7.96', '11.96', '15.96', '23.96', '31.96', '39.96', '47.96'].map((f) => new RegExp('\\$' + f.replace('.', '\\.'))), /\$80/)
      await shows('the same fees in the terms', await open(null, '/terms', size), size, ...['7.96', '11.96', '15.96', '23.96', '31.96', '39.96', '47.96'].map((f) => new RegExp('\\$' + f.replace('.', '\\.'))), /\$80 AUD a year/)
      for (const page of ['terms', 'privacy', 'refunds', 'contact']) await shows(page, await open(null, '/' + page, size), size, /TaskMate/)
    }))
  },

  async customerAndWorker() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker')
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_screen', true, true, false)", [person.id])
    await booking(customer, person, 50000, 'unpaid')
    await booking(customer, person, 20000, 'awaiting')
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const pay = await open(customer, '/#bookings/customer', size)
      await shows('customer sees $500 job, $47.96 fee and $547.96 total', pay, size, /\$547\.96/, /\$500/, /\$47\.96/, /Not booked yet/)
      await pay.page.locator('[data-action="askPay"]').click()
      await pay.waitText(/only after you confirm/)
      await shows('the pay window shows job price, booking fee, total and what happens next', pay, size, /Job price/, /booking fee/i, /Total/, /only after you confirm/, /no extra charge for using a card/)
      await pay.shot('pay')
      await shows('payment history', await open(customer, '/#payments', size), size, /Repair a garden fence/, /\$31\.96/, /\$231\.96/)
      const services = await open(customer, '/#workers', size)
      await services.page.locator('.chip', { hasText: 'Gardening' }).click()
      check(`picking a service searches for it (${size})`, await services.page.inputValue('#wsearch').then((v) => v === 'Gardening'))
      await shows('customer dashboard', await open(customer, '/#customer', size), size, /Post a job/)
      await shows('post a job', await open(customer, '/#post', size), size, /Category/i)
      await shows('worker dashboard', await open(person, '/#dashboard', size), size, /18%/, /Bronze/)
      await shows('worker sees $90 commission and $410 share', await open(person, '/#bookings/worker', size), size, /\$90/, /\$410/, /\$36/, /\$164/)
      const earnings = await open(person, '/#dashboard', size)
      await shows('and on the dashboard that $164 is waiting for the customer', earnings, size, /TaskMate has the customer’s payment\. Waiting for the customer to confirm/, /\$164 more is paid by customers/)
      await earnings.shot('worker-dashboard')
      await shows('worker membership page', await open(person, '/#membership', size), size, /\$179\b/, /\$1,790/, /Choose monthly/)
    }))
    const areas = await open(person, '/#dashboard')
    await areas.page.locator('#tabs a[href="#profile"]').click()
    await areas.page.locator('[name=regions][value=Ipswich]').check()
    await areas.page.locator('[name=regions][value="Gold Coast"]').check()
    await areas.page.locator('[name=services][value=Gardening]').check()
    await areas.page.fill('#p-areas', 'Goodna')
    await areas.page.fill('#p-bio', 'I look after gardens')
    await areas.page.locator('[data-form=profile] [type=submit]').click()
    check('the profile saves', await areas.waitText(/Your profile was saved/))
    eq('ticked services and areas are saved with the typed ones', await one('select skills, service_areas from profiles where id = $1', [person.id]), { skills: ['Gardening'], service_areas: ['Ipswich', 'Gold Coast', 'Goodna'] })
    check('and stay ticked', await areas.page.locator('[name=regions][value=Ipswich]').isChecked() && await areas.page.inputValue('#p-areas') === 'Goodna')
  },

  /** Accept a quote, cancel, confirm, and choose someone else, by pressing the real buttons with real test payments behind them. */
  async customerJourney() {
    const customer = await user('Casey Customer'), person = await worker()
    const job = await openJob(customer, 12000)
    await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 12000, p_message: 'I can do this on Friday' })
    const view = await open(customer, '/#job/' + job, 'phone')
    await shows('the quote shows the whole price', view, 'phone', /\$135\.96/, /\$120 job price \+ \$15\.96 TaskMate booking fee/)
    await view.page.locator('[data-action="askAcceptQuote"]').click()
    await shows('accepting shows the breakdown first', view, 'phone', /Accept and pay \$135\.96/, /you get everything back/)
    await view.shot('accept')
    let checkout = null
    await view.page.route('https://checkout.stripe.com/**', (route) => { checkout = route.request().url(); return route.fulfill({ body: 'Stripe' }) })
    await view.page.locator('[data-action="acceptQuote"]').click()
    await view.page.waitForURL(/checkout\.stripe\.com/, { timeout: 20000 })
    eq('it opens Stripe’s page for $135.96', (await stripe.checkout.sessions.retrieve(checkout.match(/cs_test_\w+/)[0])).amount_total, 13596)
    const back = await open(customer, '/?payment=cancelled#bookings/customer', 'phone')
    check('closing it says nothing was charged', /You have not been charged/.test(await back.text()))
    await back.page.locator('[data-action="cancelUnpaid"]').click()
    check('choosing someone else opens the job again', await back.waitText(/Your job is open again/), (await back.text()).slice(0, 300))
    eq('and closes the checkout', (await stripe.checkout.sessions.retrieve(checkout.match(/cs_test_\w+/)[0])).status, 'expired')

    const done = await booking(customer, person, 20000, 'awaiting', 'pm_card_visa')
    const confirm = await open(customer, '/#bookings/customer')
    check('the customer is told TaskMate still has the money', await confirm.waitText(/TaskMate keeps your payment until you release it/), (await confirm.text()).slice(0, 600))
    await confirm.page.locator('[data-action="confirmDone"]').click()
    await confirm.waitText(/Release the payment\?/)
    await shows('releasing says exactly what is being authorised', confirm, 'computer', /you authorise TaskMate to release your \$200 job payment/, /Report a problem/, /Confirm and release payment/)
    await confirm.shot('release')
    eq('opening that window sends nothing', (await payment(done)).worker_sent_cents, 0)
    await confirm.page.locator('[data-action="confirmDoneNow"]').click()
    check('confirming thanks the customer', await confirm.waitText(/Thanks for confirming/), (await confirm.text()).slice(0, 300))
    eq('and the worker is sent $164', (await payment(done)).worker_sent_cents, 16400)
    const changed = await booking(customer, person, 20000, 'confirmed', 'pm_card_visa')
    const cancel = await open(customer, '/#bookings/customer', 'phone')
    await cancel.page.locator(`[data-action="askCancel"][data-id="${changed.id}"]`).click()
    check('cancelling says what comes back first', await cancel.waitText(/You get the \$200 job price back/), (await cancel.text()).slice(-400))
    await cancel.page.locator('#modalcontent [type=submit]').click()
    await cancel.waitText(/The booking was cancelled/)
    check('and then shows the refund', await cancel.waitText(/\$200 was refunded/), (await cancel.text()).slice(0, 900))
    eq('Stripe agrees', (await stripe.refunds.list({ payment_intent: changed.intent })).data.map((x) => x.amount), [20000])
  },

  async customerPlus() {
    const [active, late, fresh] = await Promise.all(['Amy Active', 'Lou Late', 'Fay Fresh'].map((n) => user(n))), person = await user('Wren Worker')
    await member(active, 'active', false, 'customer_plus'); await member(late, 'past_due', false, 'customer_plus')
    const job = await openJob(active, 30000)
    await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 30000, p_message: 'I can do this on Friday' })
    await booking(active, person, 10000, 'confirmed')
    const boss = await admin()
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const page = await open(active, '/#plus', size)
      await shows('an active member sees the renewal date and what they saved', page, size, /Customer Plus is active/, /It renews on .* for \$80/, /saved \$15\.96/, /Cancel membership/)
      await page.shot('plus-active')
      const quote = await open(active, '/#job/' + job, size)
      await shows('a member’s quote has no fee', quote, size, /\$300 job price \+ no booking fee\. Customer Plus saves you \$47\.96/)
      await quote.page.locator('[data-action="askAcceptQuote"]').click()
      await shows('and none in the breakdown', quote, size, /Free with Customer Plus/, /Accept and pay \$300/)
      await shows('an overdue member', await open(late, '/#plus', size), size, /renewal did not go through/, /Cancel membership/)
      const join = await open(fresh, '/#plus', size)
      await join.page.locator('[data-action="askJoinPlus"]').click()
      await shows('joining says the price and that it renews', join, size, /\$80 AUD per year, charged now and every year until you cancel/)
      await join.shot('plus-join')
      await shows('customer dashboard shows the membership', await open(active, '/#customer', size), size, /Customer Plus is active/)
      const list = await open(boss, '/admin.html#memberships', size)
      await list.waitText(/Lou Late/)
      await shows('Admin tells the memberships apart', list, size, /Customer Plus/, /Annual/)
    }))
  },

  /** Customer Plus from joining to booking without a fee, cancelling and suspension, and what everyone sees while the fixed fees are off. */
  async plusPages() {
    const { pay, store } = await import('./fake-stripe.mjs')
    const stripePage = (view) => view.page.route('https://checkout.stripe.com/**', (route) => route.fulfill({ body: '<h1>Stripe</h1>', contentType: 'text/html' }))
    const customer = await user('Pia Plus'), person = await user('Wren Worker'), boss = await admin()
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_screen', true, true, false)", [person.id])

    // The fixed fees switched off on purpose. The database charges 3%, so every page has to say so and still work.
    await q('update platform_settings set fixed_booking_fees = false')
    await shows('fixed fees off: visitors see 3%', await open(null, '/'), 'computer', /3% of the job price, minimum \$2/)
    await shows('fixed fees off: the fee page works', await open(null, '/#plus'), 'computer', /The booking fee is 3% of the job price, minimum \$2/)
    const off = await open(customer, '/#post')
    await off.page.fill('#budget', '500')
    await shows('fixed fees off: the estimate matches what is charged', off, 'computer', /you would pay \$515 in total, including a \$15 TaskMate booking fee/)
    await shows('fixed fees off: Admin says so', await open(boss, '/admin.html#settings'), 'computer', /fixed fees are switched off, so customers are charged 3%/)
    await q('update platform_settings set fixed_booking_fees = true')

    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('home shows the fee range', await open(null, '/', size), size, /\$7\.96 to \$47\.96, depending on the job price/)
      const post = await open(customer, '/#post', size)
      for (const [price, total] of [['49', '56.96'], ['50', '61.96'], ['299', '338.96'], ['300', '347.96']]) {
        await post.page.fill('#budget', price)
        check(`posting a $${price} job shows $${total} in total (${size})`, (await post.text()).includes(`you would pay $${total} in total`), (await post.text()).match(/you would pay.*/)?.[0])
      }
      check(`Admin does not warn while the fixed fees are on (${size})`, !/switched off/.test(await (await open(boss, '/admin.html#settings', size)).text()))
    }))

    // Join, the way a customer does.
    const view = await open(customer, '/#plus')
    await stripePage(view)
    await view.page.locator('[data-action="askJoinPlus"]').click()
    await view.page.locator('[data-action="joinPlus"]').click()
    await view.page.waitForURL(/checkout\.stripe\.com/)
    const { sub } = pay(store.sessions[0])
    const back = await open(customer, '/?membership=success#plus')
    check('coming back from Stripe confirms it', await back.waitText(/You now pay no TaskMate booking fees/), (await back.text()).slice(0, 400))
    const job = await openJob(customer, 8000)
    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('a member sees it is active, the payment and how it works', await open(customer, '/#plus', size), size, /Customer Plus is active/, /It renews on/, /\$80/, /Invoice/, /How Customer Plus works/)
      const post = await open(customer, '/#post', size)
      await post.page.fill('#budget', '500')
      await shows('a member sees no booking fee when posting', post, size, /you would pay \$500 in total, with no booking fee because you have Customer Plus/)
      // Straight to a job, without passing a page that is about the membership.
      const edit = await open(customer, '/#job/' + job, size)
      await edit.page.locator('[data-action="editJob"]').click()
      check(`and when changing a job (${size})`, await edit.waitText(/you would pay \$80 in total, with no booking fee because you have Customer Plus/), (await edit.text()).slice(-600))
      await shows('Gold is not affected', await open(customer, '/#membership', size), size, /Choose monthly/)
    }))

    // Accept a quote without a fee, then pay on Stripe.
    await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 8000, p_message: 'I can do this on Friday' })
    const quotes = await open(customer, '/#job/' + job)
    await stripePage(quotes)
    await quotes.page.locator('[data-action="askAcceptQuote"]').click()
    await quotes.page.locator('[data-action="acceptQuote"]').click()
    await quotes.page.waitForURL(/checkout\.stripe\.com/)
    eq('Stripe asks for the job price only', [store.sessions[0].amount_total, (await one('select booking_fee_cents f from bookings where job_id = $1', [job])).f], [8000, 0])

    const cancel = await open(customer, '/#plus')
    await cancel.page.locator('[data-action="askCancelMembership"]').click()
    check('cancelling explains the paid time is kept', /until the end of the time you have paid for/.test(await cancel.text()))
    await cancel.page.locator('[data-action="cancelMembership"]').click()
    check('cancelled', await cancel.waitText(/Your membership will not renew/), (await cancel.text()).slice(0, 300))
    eq('Stripe agrees', sub.cancel_at_period_end, true)
    await cancel.page.locator('[data-action="resumeMembership"]').click()
    check('and turned back on', await cancel.waitText(/will keep renewing/), (await cancel.text()).slice(0, 300))

    await member(customer, 'active')
    await q('update profiles set suspended_at = now() where id = $1', [customer.id])
    const stopped = await open(customer, '/', 'phone')
    await shows('a suspended member can cancel either one', stopped, 'phone', /Your Customer Plus membership/, /Your Professional Gold membership/)
    await stopped.page.locator('[data-action="askCancelMembership"][data-product="customer_plus"]').click()
    await stopped.page.locator('[data-action="cancelMembership"]').click()
    check('and it cancels the right one', await stopped.waitText(/Your membership will not renew/), (await stopped.text()).slice(0, 300))
    eq('Customer Plus stopped, Gold untouched', await q('select product p, cancel_at_period_end e from professional_subscriptions order by product'), [{ p: 'customer_plus', e: true }, { p: 'worker_gold', e: false }])
  },

  /** What everyone sees while live payments are switched off, as they are on the real website. */
  async paymentsClosed() {
    const customer = await user('Casey Customer'), person = await user('Wren Worker'), boss = await admin()
    await booking(customer, person, 2000, 'unpaid')
    const job = await openJob(customer, 12000)
    await rpc(person, 'submit_quote', { p_job: job, p_amount_cents: 12000, p_message: 'I can do this on Friday' })
    await q('update platform_settings set stripe_livemode = true; update stripe_accounts set livemode = true')
    for (const size of ['computer', 'phone']) {
      const view = await open(customer, '/#job/' + job, size)
      await shows('the customer is told, and sees the quote', view, size, /payments are not open yet/, /\$135\.96/)
      eq(`there is no button to pay (${size})`, await view.page.locator('[data-action="askAcceptQuote"]').count(), 0)
      const plus = await open(customer, '/#plus', size)
      eq(`or to buy a membership (${size})`, [await plus.page.locator('[data-action="askJoinPlus"]').count(), /once online payments open/.test(await plus.text())], [0, true])
    }
    const settings = await open(boss, '/admin.html#settings')
    await settings.waitText(/Live payments are off/)
    check('Admin says live payments are off, with no button to approve', /Live payments are off/.test(await settings.text()) && !await settings.page.locator('[data-action="askLive"]').count())
  },

  /** The new website on today's live database, before update 6. Five admin pages need that update and have to say so. The rest work. */
  async adminOnLiveDatabase() {
    const boss = await admin(), view = await open(boss, '/admin')
    const waiting = []
    for (const tab of await view.page.$$eval('#tabs a', (links) => links.map((a) => a.hash.slice(1)))) {
      view.problems.length = 0
      await view.page.evaluate((h) => { location.hash = h }, tab)
      await view.page.waitForFunction(() => { const t = document.querySelector('#view').innerText; return t.trim() && !/Loading…/.test(t) })
      await view.page.waitForTimeout(400)
      const text = await view.page.locator('#view').innerText()
      if (/waiting for a database update/.test(text)) waiting.push(tab)
      else check(`${tab} works`, !view.problems.length && !/went wrong|Unknown|is not/.test(text), { problems: view.problems, text: text.slice(0, 200) })
    }
    eq('only the pages that need update 6 wait for it, and they say so', waiting, ['jobs', 'waiting_payouts', 'transfers', 'reports', 'settings'])
  },

  /** Emails, backups and scheduled jobs in Admin > Settings. */
  async adminSystem() {
    const boss = await admin()
    for (const size of ['computer', 'phone']) {
      const view = await open(boss, '/admin.html#settings', size)
      check(`Admin warns that no email account is connected (${size})`, await view.waitText(/No email account is connected/))
      eq(`so there is no test email button (${size})`, await view.page.locator('[data-action=testEmail]').count(), 0)
    }
    Object.assign(env, MAIL)
    await scheduled('review-tiers')
    for (const size of ['computer', 'phone']) {
      const view = await open(boss, '/admin.html#settings', size)
      await view.waitText(/An email account is connected/)
      await shows('which jobs have run', view, size, /Daily worker review: worked/, /Daily backup: has not run yet|backups? kept/)
      await view.page.click('[data-action=testEmail]')
      check(`a test email is sent (${size})`, await view.waitText(/A test email is on its way/) && inbox.at(-1).to === boss.email)
      await view.page.click('[data-action=backupNow]')
      check(`a backup is made and shown (${size})`, await view.waitText(/Backed up \d+ rows and 1 account\. 0 of 0 photos/) && await view.waitText(/[12] daily backups? kept/), await view.text())
      await view.shot('admin-system')
    }
  },

  async memberships() {
    const [active, late, suspended, stopped] = await Promise.all(['Amy Active', 'Lou Late', 'Sid Suspended', 'Stu Stopped'].map((n) => user(n)))
    await member(active, 'active'); await member(late, 'past_due'); await member(suspended, 'active'); await member(suspended, 'active', false, 'customer_plus'); await member(stopped, 'active', true)
    await q('update profiles set suspended_at = now() where id = any($1)', [[suspended.id, stopped.id]])
    const boss = await admin()
    await Promise.all(['computer', 'phone'].map(async (size) => {
      await shows('an active member', await open(active, '/#membership', size), size, /membership is active/, /It renews on/, /Cancel membership/)
      const overdue = await open(late, '/#membership', size)
      await shows('an overdue member', overdue, size, /did not go through/, /Cancel membership/)
      await overdue.page.locator('[data-action="askCancelMembership"]').click()
      check(`an overdue member is told it ends today (${size})`, /membership ends today/.test(await overdue.text()))
      const view = await open(suspended, '/', size)
      await shows('a suspended member is told, and can cancel', view, size, /account is suspended/i, /set to renew on/, /Cancel membership/, /Customer Plus/)
      await view.shot('suspended')
      await shows('a suspended member who cancelled', await open(stopped, '/#membership', size), size, /You will not be charged again/)
      const list = await open(boss, '/admin.html#memberships', size)
      await list.waitText(/Sid Suspended/)
      await shows('Admin memberships', list, size, /Payment overdue, Stripe is retrying/, /Account suspended/, /will not be charged again/, /Stop renewal/, /End now/)
      await list.shot('admin-memberships')
      const accounts = await open(boss, '/admin.html#accounts', size)
      await accounts.waitText(/Sid Suspended/)
      await shows('Admin accounts show the membership', accounts, size, /Worker Gold/, /Customer Plus/, /Payment overdue/, /Renews/)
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
    check('settling it refunds first and says so', await view.waitText(/Dispute resolved\. Stripe confirmed the refund of \$115\.96/), (await view.text()).slice(0, 300) + data)
    const s = await payment(second)
    eq('job price and booking fee went back', [s.refunded_cents, s.booking_fee_refunded_cents, (await one('select status from disputes')).status], [10000, 1596, 'resolved'])

  },

  async adminMoney() {
    const customer = await user('Casey Customer'), person = await worker(), boss = await admin()
    const [held] = await Promise.all([booking(customer, person, 10000, 'awaiting', 'pm_card_visa'), paidJob(customer, person, 20000)])
    let view
    await customer.db.rpc('open_dispute', { p_booking: held.id, p_reason: 'Only half of it is finished' })
    view = await open(boss, '/admin.html#waiting_payouts')
    check('Payout eligibility says why it is waiting', await view.waitText(/A reported problem is being reviewed/), (await view.text()).slice(0, 500))
    await view.shot('admin-payouts')
    view = await open(boss, '/admin.html#disputes')
    await view.waitText(/Only half/)
    await view.page.locator('[data-action="askResolve"]').click()
    await view.shot('admin-resolve')
    await view.page.fill('#part', '40')
    await view.page.fill('#note', 'Both agreed')
    await view.page.locator('#modalcontent [type=submit]').click()
    check('a part refund and the worker’s share of the rest', await view.waitText(/refund of \$40\.[\s\S]*\$49\.20 was sent to the worker/), (await view.text()).slice(0, 400))
    view = await open(boss, '/admin.html#payments')
    await view.waitText(/TaskMate net/i)
    await view.page.locator(`[data-action="history"][data-id="${(await payment(held)).id}"]`).click()
    await view.waitText(/Problem settled/i)
    await shows('an administrator can read the whole history', view, 'computer', /Payment history/, /Problem reported/, /Problem settled/, /Sent to worker/)
    await view.shot('admin-history')
    view = await open(boss, '/admin.html#reports')
    await shows('the report adds up', view, 'computer', /All 2 job payments add up/, /Booking fees/, /TaskMate keeps/)
    await view.shot('admin-reports')
    const file = await Promise.all([view.page.waitForEvent('download'), view.page.locator('[data-action="csv"]').click()]).then(([d]) => d.path())
    check('and downloads', /"Job prices","300\.00"/.test(fs.readFileSync(file, 'utf8')), fs.readFileSync(file, 'utf8').slice(0, 300))
    for (const [tab, text] of [['jobs', /Handyman/], ['transfers', /Sent to worker/], ['bookings', /Repair a garden fence/], ['payments', /TaskMate net/i]]) { view = await open(boss, '/admin.html#' + tab, 'phone'); await view.waitText(text); await shows(`Admin ${tab}`, view, 'phone', text) }
    view = await open(boss, '/admin.html#settings')
    await view.waitText(/Test mode/)
    await view.page.locator('[data-form="fees"] [name=fee]').first().fill('8.50')
    await view.page.fill('#feenote', 'Testing the form')
    await view.page.locator('[data-form="fees"] [type=submit]').click()
    check('booking fees can be changed', await view.waitText(/Booking fees saved/), (await view.text()).slice(0, 300))
    eq('only that one changed', (await one('select booking_fees f from platform_settings')).f.map((x) => x.fee_cents), [850, 1196, 1596, 2396, 3196, 3996, 4796])

  },

  /** A worker asks, the customer answers, a phone number is stopped, and an administrator decides. */
  async messages() {
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const customer = await user('Casey Customer'), person = await user('Wren Worker'), job = await openJob(customer, 12000)
      const worker = await open(person, '/#job/' + job, size)
      await worker.page.getByRole('link', { name: 'Ask the customer a question' }).click()
      await worker.waitText(/No messages yet/)
      const write = async (view, text) => { await view.page.fill('#text', text); await view.page.locator('[data-form=message] [type=submit]').click() }
      await write(worker, 'Is the <b>post</b> set in concrete?')
      check(`what was typed is sent and shown as text (${size})`, await worker.waitText(/Is the <b>post<\/b> set in concrete\?/) && await worker.page.inputValue('#text') === '', (await worker.text()).slice(0, 500))
      const view = await open(customer, '/#customer', size)
      await view.waitText(/Read 1 new message/)
      await shows('the customer’s overview says there is a new message', view, size, /Read 1 new message/)
      await view.page.locator('#tabs a', { hasText: 'Messages' }).click()
      await view.waitText(/set in concrete/)
      await shows('the list shows who wrote and about which job', view, size, /Wren W\./, /Repair a garden fence/, /set in concrete/)
      await view.shot('messages')
      await view.page.locator('.chats a').click()
      await view.waitText(/Your message/)
      await write(view, 'Yes, it is.')
      await view.waitText(/Yes, it is\./)
      check(`the unread number is gone once it is read (${size})`, await view.page.waitForFunction(() => ![...document.querySelectorAll('.count')].length).then(() => true, () => false))
      check(`the answer appears for the worker without a refresh (${size})`, await worker.waitText(/Yes, it is\./))
      await write(worker, 'Call me on 0412 345 678')
      check(`a phone number is stopped, with the reason (${size})`, await worker.waitText(/Contact details can be exchanged once your job has been officially assigned/), (await worker.text()).slice(0, 600))
      check(`and what was typed is still there to change (${size})`, await worker.page.inputValue('#text') === 'Call me on 0412 345 678')
      await worker.shot('chat')
      check(`nobody received it (${size})`, (await q("select 1 from messages where message_text like '%0412%'")).length === 0)
      check(`a conversation fits the screen with no errors (${size})`, await worker.fits() && await view.fits() && !worker.problems.length && !view.problems.length, [worker.problems, view.problems])
      const other = await open(await user('Nosy Neighbour'), `/#chat/${job}/${person.id}`, size)
      check(`someone else cannot open the conversation (${size})`, !/concrete/.test(await other.text()), (await other.text()).slice(0, 300))
      const wrong = await open(customer, '/#chat/not-a-job', size)
      await shows('a broken link says so', wrong, size, /This conversation is not available/)
      const quoting = await open(person, '/#job/' + job, size)
      await quoting.page.fill('#amount', '110'); await quoting.page.fill('#message', 'Email wren@example.com for a better price'); await quoting.page.locator('[data-form=quote] [type=submit]').click()
      check(`a quote with an email address is stopped (${size})`, await quoting.waitText(/This looks like it includes an email address/) && !(await q('select 1 from quotes where job_id = $1', [job])).length)
      const posting = await open(customer, '/#post', size)
      eq(`only Queensland can be chosen, because other states are refused (${size})`, await posting.page.locator('#state option').allInnerTexts(), ['QLD'])
      await posting.page.fill('#title', 'Fix a squeaky gate'); await posting.page.selectOption('#cat', 'Handyman'); await posting.page.fill('#budget', '80'); await posting.page.fill('#suburb', 'Ipswich'); await posting.page.fill('#description', 'Text me on 0412 345 678 to arrange it')
      await posting.page.locator('[data-form=post] [type=submit]').click()
      check(`a job post with a phone number is not published (${size})`, await posting.waitText(/This looks like it includes a phone number/) && !(await q("select 1 from jobs where title = 'Fix a squeaky gate' and customer_id = $1", [customer.id])).length)
    }))
    const boss = await admin(), person = await user('Mal Member'), customer = await user('Cam Customer'), job = await openJob(customer, 5000)
    await rpc(person, 'send_message', { p_job: job, p_text: 'Ring 0498 765 432 tonight' })
    await shows('the administrator’s overview says something needs a look', await open(boss, '/admin.html'), 'computer', /messages or posts to review|message or posts to review/)
    const view = await open(boss, '/admin.html#moderation')
    await view.waitText(/0498 765 432/)
    await shows('messages to review', view, 'computer', /Mal Member/, /Phone number/, /Nobody received it/)
    await view.shot('admin-moderation')
    await view.page.locator('tr', { hasText: '0498' }).getByRole('button', { name: 'Decide' }).click()
    await view.page.selectOption('#how', 'warn'); await view.page.fill('#note', 'Please keep phone numbers out of messages.'); await view.page.locator('#modalcontent [type=submit]').click()
    check('a warning is saved', await view.waitText(/shown to them on every page until they read it/), (await view.text()).slice(0, 400))
    const warned = await open(person, '/#dashboard', 'phone')
    check('the member sees it', await warned.waitText(/Please keep phone numbers out of messages/))
    await warned.page.getByRole('button', { name: 'I have read this' }).click()
    check('until they say they have read it', await warned.page.waitForFunction(() => !/keep phone numbers out/.test(document.body.innerText)).then(() => true, () => false))
    await view.page.selectOption('#which', '2')
    await view.waitText(/Keeps happening|Take action/)
    await view.page.locator('tr', { hasText: 'Mal Member' }).getByRole('button', { name: 'Take action' }).click()
    await view.page.selectOption('#how', 'restrict'); await view.page.fill('#note', 'A short break'); await view.page.locator('#modalcontent [type=submit]').click()
    check('pausing their messages is saved', await view.waitText(/Their messages are paused/))
    const paused = await open(person, '/#chat/' + job, 'phone')
    check('and they can read but not write', await paused.waitText(/Sending messages is paused on your account/) && !(await paused.page.locator('[data-form=message]').count()) && await paused.fits())
    await view.page.evaluate(() => { location.hash = 'accounts' }); await view.page.locator(`[data-action="member"][data-id="${person.id}"]`).waitFor()
    await view.page.locator(`[data-action="member"][data-id="${person.id}"]`).click()
    check('the account’s details list every decision', await view.waitText(/Decisions about this member/) && /Warned[\s\S]*|Messages paused/.test(await view.text()) && /A short break/.test(await view.text()))
    eq('with no errors on any page', [view.problems, warned.problems, paused.problems], [[], [], []])
  },

  async adminSuspend() {
    const boss = await admin()
    let view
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
