// Previews use sample data and must never reach the customer database. The published website must never use sample data.
// Needs only a browser: node preview.mjs   (SHOTS=folder saves pictures)
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'

const ROOT = path.join(import.meta.dirname, '..'), PUBLIC = path.join(ROOT, 'public')
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' }
const SIZES = { computer: { width: 1280, height: 900 }, phone: { width: 390, height: 844 } }
// The real security rules, so a script they would block is blocked here too.
const RULES = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8').match(/Content-Security-Policy = '''(.+?)'''/)[1]
const PREVIEW = 'deploy-preview-9--taskmate-8ege.netlify.app', AGENT = 'agent-abc--taskmate-8ege.netlify.app'

let good = 0, bad = 0
const check = (what, ok, detail) => { if (ok) { good++; console.log('ok', what) } else { bad++; console.log('FAIL', what, detail === undefined ? '' : JSON.stringify(detail).slice(0, 900)) } }

const browser = await chromium.launch()
async function open(host, address, size = 'computer', context = null) {
  const page = await (context ?? await browser.newContext({ viewport: SIZES[size], locale: 'en-AU', isMobile: size === 'phone', hasTouch: size === 'phone' })).newPage()
  page.setDefaultTimeout(8000)
  const problems = [], outside = [], loaded = []
  page.on('pageerror', (e) => problems.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.host !== host) { outside.push(url.host); return route.abort() }
    loaded.push(url.pathname)
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: { error: 'No server here' } })
    const file = PUBLIC + (url.pathname === '/' ? '/index.html' : url.pathname.includes('.') ? url.pathname : url.pathname + '.html')
    return route.fulfill({ body: fs.readFileSync(file), contentType: TYPES[path.extname(file)], headers: { 'content-security-policy': RULES } })
  })
  await page.goto(`https://${host}${address}`)
  const text = () => page.locator('body').innerText()
  const sees = async (what, ...patterns) => {
    for (const p of patterns) await page.waitForFunction(([s, f]) => new RegExp(s, f).test(document.body.innerText), [p.source, p.flags], { timeout: 6000 }).catch(() => {})
    const now = await text(), missing = patterns.filter((p) => !p.test(now)).map(String)
    const fits = await page.evaluate((width) => document.documentElement.scrollWidth <= width + 1, SIZES[size].width)
    check(`${what} (${size})`, !missing.length && !problems.length && fits, { missing, problems, fits, text: missing.length ? now.slice(0, 600) : '' })
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${what.replace(/\W+/g, '-').slice(0, 60)}-${size}.png` })
  }
  const go = (hash) => page.evaluate((h) => { location.hash = h }, hash)
  const as = async (name) => { await Promise.all([page.waitForEvent('load'), page.locator('#samplebar button', { hasText: name }).click()]) }
  const card = (title) => page.locator('article.job', { hasText: title })
  return { page, problems, outside, loaded, text, sees, go, as, card, press: (name, inside = page) => inside.getByRole('button', { name, exact: true }).click() }
}
const quiet = (what, v) => {
  check(`${what}: nothing outside this address was contacted`, !v.outside.length, v.outside)
  check(`${what}: none of the real payment endpoints were called`, !v.loaded.some((p) => p.startsWith('/api/')), v.loaded)
}

const tests = {
  /** One job from quote to payout, as each person in turn. */
  async payThenRelease() {
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const v = await open(PREVIEW, '/', size), JOB = 'Repair a garden fence'
      await v.sees('the home page shows sample jobs and says so', /Preview with sample data/, /No real people, jobs or money/, /Repair a garden fence/, /Sign Up/)
      await v.press('Login')
      await v.sees('logging in offers sample people, not a password form', /Choose who to be/, /No email address or password/)
      check(`there is nowhere to type a password (${size})`, await v.page.locator('input[type=password]').count() === 0)
      await v.page.keyboard.press('Escape')
      await v.as('Customer')
      await v.sees('customer dashboard', /Compare 2 quotes/, /Check the work, then release the payment/)
      await v.card(JOB).getByRole('link').first().click()
      await v.sees('quotes to compare', /Robin S\./, /Jordan S\./, /\$271\.96/, /\$240 job price \+ \$31\.96 TaskMate booking fee/)
      await v.press('Accept quote', v.card('Robin S.'))
      await v.sees('accept and pay shows the full amount first', /Job price/, /Total/, /Accept and pay \$271\.96/, /only after you confirm/)
      await v.press('Accept and pay $271.96')
      await v.sees('the stand-in for Stripe', /Sample, not Stripe/i, /No card is asked for or charged/)
      await v.press('Go back')
      await v.sees('leaving without paying books nothing', /You have not been charged/, /Not booked yet/)
      await v.press('Review and pay $271.96')
      await v.press('Continue to pay $271.96')
      await v.press('Pretend to pay')
      await v.sees('paid up front', /Payment confirmed/, /Your receipt|Payment reference/, /\$271\.96/)
      await v.press('Done')
      await v.sees('waiting for the worker', /Paid\. Waiting for the worker to accept/)

      await v.as('Worker (Bronze)'); await v.go('bookings/worker')
      await v.sees('the worker sees 18% commission', /has paid\. Accept the job/, /Commission 18%: \$43\.20/, /You receive \$196\.80/)
      await v.press('Accept job', v.card(JOB)); await v.press('Accept job', v.page.locator('#modal'))
      await v.press('Start job', v.card(JOB)); await v.press('Mark as done', v.card(JOB))
      await v.sees('marking it done releases nothing', /Waiting for the customer to check the work and release your payment/)
      check(`the worker has no release button (${size})`, !/Confirm and release/.test(await v.text()))
      await v.go('dashboard')
      await v.sees('the worker’s money is still held', /more is paid by customers and is yours once each job is confirmed/, /TaskMate has the customer’s payment/)

      await v.as('Administrator'); await v.go('waiting_payouts')
      await v.sees('the administrator sees it held', /Repair a garden fence/, /Waiting for the customer to confirm the job is done/)

      await v.as('Customer'); await v.go('bookings/customer')
      await v.press('Confirm and release payment', v.card(JOB))
      await v.sees('the customer authorises the release', /completed to your satisfaction/, /authorise TaskMate to release your \$240/)
      await v.press('Confirm and release payment', v.page.locator('#modal'))
      await v.sees('released', /Thanks for confirming/)

      await v.as('Worker (Bronze)'); await v.go('bookings/worker')
      await v.sees('the worker’s share was sent', /Your share is in your Stripe balance/)
      await v.as('Administrator'); await v.go('payments')
      await v.press('History', v.page.locator('tr', { hasText: JOB }))
      await v.sees('every step is in the history', /Customer paid/, /Worker accepted/, /Worker marked done/, /Customer authorised release/, /Sent to worker/, /\$196\.80/)
      quiet(size, v)
    }))
  },

  async everyPage() {
    const visit = async (who, pages, size, host) => {
      const v = await open(host, '/', size)
      if (who) await v.as(who)
      for (const [address, ...patterns] of pages) { await v.go(address); await v.sees(`${who ?? 'visitor'} ${address}`, ...patterns) }
      quiet(`${who ?? 'visitor'} ${size}`, v)
    }
    const customer = [['customer', /Open jobs/], ['jobs', /Sand a timber floor/], ['post', /Publish job/], ['bookings/customer', /Mow and edge/, /A problem was reported/], ['messages/customer', /Jordan S\./, /old footing/], ['payments', /\$367\.96/, /Receipt/], ['plus', /Join Customer Plus/], ['workers', /Featured professionals/, /Jordan S\./], ['profile', /Your profile/]]
    const worker = [['dashboard', /18%/, /Bronze/, /Your payout account is ready/], ['browse', /Sand a timber floor/], ['quotes', /My quotes/, /Mow and edge/], ['bookings/worker', /Mow and edge/], ['membership', /\$179/, /11\.9%/], ['profile', /Public liability/]]
    const admin = [['overview', /TaskMate is holding/, /test/], ['accounts', /Casey Sample/], ['workers', /Jordan Sample/], ['jobs', /Paint a small bedroom/], ['bookings', /Move a couch/], ['disputes', /single coat/, /Resolve/], ['reviews', /Nothing to show/], ['moderation', /Robin Sample/, /Nobody received it/], ['documents', /Nothing to show/],
      ['payments', /Clean a two-bedroom unit/], ['waiting_payouts', /A reported problem is being reviewed/], ['transfers', /Sent to worker/], ['payouts', /Nothing to show/], ['memberships', /Worker Gold|Professional/i], ['membership_payments', /\$179/], ['reports', /job payments add up/], ['log', /Nothing to show/], ['settings', /not in the sample preview/]]
    await Promise.all(['computer', 'phone'].flatMap((size, i) => [[null, [['browse', /Sand a timber floor/], ['workers', /Morgan S\./], ['plus', /\$47\.96/], ['membership', /18%/], ['post', /Log in to continue/]]], ['Customer', customer], ['Worker (Bronze)', worker], ['Worker (paid Gold)', [['dashboard', /14%/, /Protected by your Gold membership/]]], ['Administrator', admin]]
      .map(([who, pages]) => visit(who, pages, size, [PREVIEW, AGENT][i]))))
  },

  async otherOutcomes() {
    await Promise.all([
      (async () => { // A decision on a reported problem refunds the customer in full.
        const v = await open(PREVIEW, '/admin')
        await v.sees('the administrator page explains how to look around', /Choose Administrator at the top/)
        await v.as('Administrator'); await v.go('disputes'); await v.press('Resolve')
        await v.page.selectOption('#how', 'worker_fault'); await v.page.fill('#note', 'Sample decision')
        await v.press('Resolve', v.page.locator('#modal'))
        await v.sees('dispute refunded', /Dispute resolved\. The refund was sent to the customer/)
        await v.as('Customer'); await v.go('bookings/customer')
        await v.sees('the customer sees the full refund', /\$447\.96 was refunded/)
        await v.as('Administrator'); await v.go('reports')
        await v.sees('the report still adds up', /job payments add up/)
        quiet('dispute', v)
      })(),
      (async () => { // A worker who declines, and a customer who then books without a fee.
        const v = await open(AGENT, '/')
        await v.as('Worker (paid Gold)'); await v.go('bookings/worker'); await v.press('Decline')
        await v.sees('declining refunds the customer', /the customer is being refunded/)
        await v.as('Customer'); await v.go('bookings/customer')
        await v.sees('everything comes back, booking fee included', /\$203\.96 was refunded/)
        await v.go('plus'); await v.press('Join Customer Plus'); await v.press('Continue to secure checkout'); await v.press('Pretend to pay')
        await v.sees('Customer Plus starts', /You now pay no TaskMate booking fees/, /Customer Plus is active/)
        await v.go('jobs'); await v.card('Repair a garden fence').getByRole('link').first().click()
        await v.sees('no booking fee for members', /no booking fee\. Customer Plus saves you \$31\.96/)
        await v.press('Start again')
        await v.sees('starting again', /Sign Up/)
        await v.as('Customer'); await v.go('plus')
        await v.sees('the sample data is back to the start', /Join Customer Plus/)
        quiet('decline', v)
      })(),
      (async () => { // A new job, quoted on by a worker.
        const v = await open(PREVIEW, '/')
        await v.as('Customer'); await v.go('post')
        await v.page.fill('#title', 'Hang two large mirrors'); await v.page.selectOption('#cat', 'Handyman'); await v.page.fill('#budget', '90'); await v.page.fill('#suburb', 'Ipswich'); await v.page.fill('#description', 'Two mirrors on plaster walls.')
        await v.press('Publish job')
        await v.sees('job posted', /Your job is live/, /No quotes yet/)
        await v.as('Worker (Bronze)'); await v.go('browse'); await v.card('Hang two large mirrors').getByRole('link').click()
        await v.page.fill('#amount', '95'); await v.page.fill('#message', 'I can do this on Friday.'); await v.press('Send quote')
        await v.sees('quote sent', /Your quote was sent/, /Change your quote/)
        await v.as('Customer'); await v.go('jobs'); await v.card('Hang two large mirrors').getByRole('link').first().click()
        await v.sees('the customer sees the new quote', /I can do this on Friday/, /\$106\.96/)
        quiet('new job', v)
      })(),
    ])
  },

  /** Asking a question, an answer, a phone number that is stopped, and the administrator's decision. */
  async messages() {
    await Promise.all(['computer', 'phone'].map(async (size) => {
      const v = await open(PREVIEW, '/', size), JOB = 'Repair a garden fence', write = async (text) => { await v.page.fill('#text', text); await v.press('Send message') }
      await v.as('Worker (Bronze)'); await v.go('browse'); await v.card(JOB).getByRole('link').click()
      await v.page.getByRole('link', { name: 'Message the customer' }).click()
      await write('Can I park beside the fence?')
      await v.sees('a message is sent', /Can I park beside the fence\?/)
      await write('Ring me on 0412 345 678')
      await v.sees('a phone number is stopped', /This looks like it includes a phone number/)
      await v.as('Customer')
      await v.sees('the customer is told about new messages', /Read 2 new messages/)
      await v.go('messages/customer'); await v.page.locator('.chats a', { hasText: 'Robin S.' }).click()
      await v.sees('and reads it', /Can I park beside the fence\?/)
      await write('Yes, on the grass.')
      await v.sees('and answers', /Yes, on the grass\./)
      await v.as('Administrator'); await v.go('moderation')
      await v.press('Decide', v.page.locator('tr', { hasText: '0412' })); await v.page.selectOption('#how', 'warn'); await v.page.fill('#note', 'Sample warning'); await v.press('Save decision')
      await v.sees('the administrator warns the worker', /shown to them on every page until they read it/)
      await v.as('Worker (Bronze)')
      await v.sees('who sees the warning', /Sample warning/)
      await v.press('I have read this')
      await v.go('messages/worker')
      await v.sees('and the answer', /Yes, on the grass\./)
      check(`the warning is gone (${size})`, !/Sample warning/.test(await v.text()))
      quiet('messages ' + size, v)
    }))
  },

  /** Netlify shows previews inside another page, where browsers can refuse storage. The sample choices must still be kept between pages. */
  async blockedStorage() {
    const context = await browser.newContext({ viewport: SIZES.computer })
    await context.addInitScript(() => { if (location.hostname.includes('--')) for (const name of ['sessionStorage', 'localStorage']) Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('Access is denied', 'SecurityError') } }) })
    const v = await open(PREVIEW, '/', 'computer', context)
    await v.sees('with storage refused the preview still opens', /Preview with sample data/, /Repair a garden fence/)
    await v.as('Customer')
    await v.sees('and remembers who was chosen', /Compare 2 quotes/)
    await v.as('Administrator')
    await v.sees('also on the administrator page', /TaskMate is holding/)
    quiet('storage refused', v)
    await context.close()
  },

  async publishedWebsite() {
    for (const host of ['taskmate-8ege.netlify.app', 'taskmate.example']) for (const address of ['/', '/admin']) {
      const v = await open(host, address)
      await v.page.waitForTimeout(1500)
      check(`${host}${address} never loads sample data`, !v.loaded.includes('/demo.js') && !/sample/i.test(await v.text()), v.loaded)
      if (address === '/') check(`${host} still connects to the real database`, v.outside.includes('ytlycbkgzlckbsxqkkus.supabase.co'), v.outside)
      await v.page.goto(`https://${host}/`)
      check(`${host} refuses the sample file even when asked for it`, await v.page.evaluate(() => import('/demo.js').then(() => false, () => true)))
    }
  },
}

const chosen = process.argv.slice(2)
await Promise.all(Object.entries(tests).filter(([name]) => !chosen.length || chosen.includes(name)).map(async ([name, run]) => {
  try { await run() } catch (error) { check(`${name} finished`, false, error.message) }
}))
await browser.close()
console.log(`RESULT ${good} ${bad}`)
process.exit(bad ? 1 : 0)
