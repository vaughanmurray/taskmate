// Fills in Stripe's own test checkout page in a browser.
import { chromium } from 'playwright'

let browser
export const closeBrowser = () => browser?.close()

export async function payCheckout(url, card = '4242424242424242', expectDecline = false) {
  if (!/^https:\/\/checkout\.stripe\.com\/[a-z]\/pay\/cs_test_/.test(url)) throw new Error('This is not a Stripe test checkout. Nothing was paid.')
  browser ??= await chromium.launch()
  const page = await browser.newPage({ locale: 'en-AU' })
  page.setDefaultTimeout(30_000)
  await page.route('https://www.example.com/**', (route) => route.fulfill({ body: 'back at TaskMate' }))
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    let form
    for (let i = 0; i < 120 && !form; i++) {
      for (const frame of page.frames()) if (await frame.locator('#payment-numberInput').count().catch(() => 0)) form = frame
      if (!form) await page.waitForTimeout(300)
    }
    if (!form) throw new Error('The card form did not appear')
    const text = await page.locator('body').innerText()
    const email = form.locator('#paymentForm-emailInput')
    if (await email.isVisible().catch(() => false) && await email.isEditable() && !await email.inputValue()) await email.fill('test@example.com')
    await form.fill('#payment-numberInput', card)
    await form.fill('#payment-expiryInput', '12 / 34')
    await form.fill('#payment-cvcInput', '123')
    await form.fill('#payment-nameInput', 'Test Person')
    await form.selectOption('#payment-countryInput', 'AU').catch(() => {})
    const postcode = form.locator('#payment-postalCodeInput')
    if (await postcode.isVisible().catch(() => false)) await postcode.fill('4000')
    await form.locator('[data-testid="payment-form-submit-button"]').click()
    if (expectDecline) {
      for (let i = 0; i < 100; i++) {
        for (const frame of page.frames()) if (/declined|insufficient/i.test(await frame.locator('body').innerText().catch(() => ''))) return { text, declined: true }
        await page.waitForTimeout(300)
      }
      throw new Error('No decline was shown')
    }
    await page.waitForURL((u) => !String(u).includes('checkout.stripe.com'), { timeout: 45_000, waitUntil: 'commit' })
    return { text, url: page.url() }
  } finally { await page.close() }
}
