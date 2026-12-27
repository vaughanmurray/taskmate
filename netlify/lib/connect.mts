import Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { HttpError, run } from './server.mts'

/** Reads the worker's payout account from Stripe and saves what Stripe says about it. */
export async function refreshAccount(stripe: Stripe, db: SupabaseClient, workerId: string, livemode: boolean) {
  const row = await run(
    db.from('stripe_accounts').select('stripe_account_id').eq('worker_id', workerId).eq('livemode', livemode).maybeSingle(),
  )
  if (!row) return null
  const account = await stripe.v2.core.accounts.retrieve(row.stripe_account_id, {
    include: ['configuration.recipient', 'requirements'],
  })
  const balance = account.configuration?.recipient?.capabilities?.stripe_balance
  const needs = (account.requirements?.entries ?? []).filter((entry) => entry.awaiting_action_from === 'user').length
  // "Ready" means Stripe accepts transfers to the worker and will pay them out to their bank.
  const ready = balance?.stripe_transfers?.status === 'active' && balance.payouts?.status === 'active'
  await run(
    db.from('stripe_accounts').update({
      charges_enabled: false, // Workers never charge cards themselves. TaskMate's checkout does.
      payouts_enabled: ready,
      details_submitted: needs === 0,
      updated_at: new Date().toISOString(),
    }).eq('worker_id', workerId).eq('livemode', livemode),
  )
  return { id: account.id, ready, needs }
}

export async function createAccount(stripe: Stripe, workerId: string, name: string, email: string | undefined) {
  const account = await stripe.v2.core.accounts.create(
    {
      contact_email: email,
      display_name: name,
      dashboard: 'express',
      identity: { country: 'AU' },
      defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      metadata: { taskmate_user_id: workerId },
    },
    { idempotencyKey: `taskmate-connect-${workerId}` },
  )
  return account.id
}

export async function onboardingLink(stripe: Stripe, account: string, origin: string) {
  const link = await stripe.v2.core.accountLinks.create({
    account,
    use_case: {
      type: 'account_onboarding',
      account_onboarding: {
        return_url: `${origin}/?payouts=return#dashboard`,
        refresh_url: `${origin}/?payouts=again#dashboard`,
      },
    },
  })
  return link.url
}

export function connectError(error: unknown): never {
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    console.error('Stripe Connect:', error.message)
    throw new HttpError(503, 'Worker payouts are not available yet. TaskMate still has to finish its Stripe Connect setup.')
  }
  throw error
}
