import type Stripe from 'stripe'
import { EVENTS } from './events.mts'

/** Everything Stripe needs before real customers can pay and workers can be paid. */
export async function readiness(stripe: Stripe, livemode: boolean) {
  const [account, hooks, connect, balance, payouts] = await Promise.all([
    stripe.accounts.retrieve(null as unknown as string),
    stripe.webhookEndpoints.list({ limit: 100 }),
    // Listing worker accounts only works once Connect is switched on for this Stripe account and mode.
    stripe.v2.core.accounts.list({ limit: 1 }).then(() => true, (error) => { console.error('Connect:', error.message); return false }),
    stripe.balance.retrieve(),
    stripe.balanceSettings.retrieve().catch((error) => { console.error('Payout schedule:', error.message); return null }),
  ])
  const aud = (list: { amount: number; currency: string }[]) => list.filter((b) => b.currency === 'aud').reduce((sum, b) => sum + b.amount, 0)
  const hook = hooks.data.find((h) => new URL(h.url).pathname === '/api/stripe/webhook' && h.status === 'enabled')
  const events = (hook?.enabled_events ?? []) as string[]
  return {
    livemode,
    accountId: account.id,
    accountName: account.settings?.dashboard.display_name || account.business_profile?.name || '',
    chargesEnabled: account.charges_enabled,
    payoutsEnabled: account.payouts_enabled,
    connectEnabled: connect,
    stillNeeded: [...new Set([...(account.requirements?.past_due ?? []), ...(account.requirements?.currently_due ?? [])])],
    // Automatic payouts would send customers' money for unfinished jobs to TaskMate's own bank account.
    payoutSchedule: payouts?.payments?.payouts?.schedule?.interval ?? account.settings?.payouts?.schedule?.interval ?? null,
    balanceCents: { available: aud(balance.available), pending: aud(balance.pending) },
    webhookUrl: hook?.url ?? null,
    webhookMissing: hook && !events.includes('*') ? EVENTS.filter((e) => !events.includes(e)) : [],
    webhookSecretSet: Boolean(Netlify.env.get('STRIPE_WEBHOOK_SECRET')),
  }
}

type Ready = Awaited<ReturnType<typeof readiness>>
export const whatIsMissing = (ready: Ready) => [
  !ready.chargesEnabled && 'Stripe has not approved this account to take payments',
  !ready.payoutsEnabled && 'Stripe has not turned on payouts to your bank',
  !ready.connectEnabled && 'Stripe Connect is not switched on in live mode',
  (!ready.webhookUrl || ready.webhookMissing.length > 0) && 'the live webhook is not complete',
  !ready.webhookSecretSet && 'the webhook signing secret is missing',
].filter(Boolean) as string[]
/** On top of that, customers' money must stay in Stripe until the job is done. */
export const missingForApproval = (ready: Ready) => [
  ...whatIsMissing(ready),
  ready.payoutSchedule !== 'manual' && 'payouts from Stripe to your own bank are not set to manual',
].filter(Boolean) as string[]
