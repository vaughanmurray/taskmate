import type { Config } from '@netlify/functions'
import { database, endpoint, HttpError, protectLive, requireSameMode, requireWorker, run, stripeClient } from '../lib/server.mts'
import { syncPayouts } from '../lib/payments.mts'
import { connectError, createAccount, onboardingLink, refreshAccount } from '../lib/connect.mts'

export default endpoint(async (req, context) => {
  const db = database()
  const { stripe, livemode } = stripeClient()
  const { user, profile } = await requireWorker(req, db)
  await requireSameMode(db, livemode)
  const account = await refreshAccount(stripe, db, user.id, livemode)

  switch (context.params.action) {
    case 'status':
      if (account) await syncPayouts(stripe, db, user.id, account.id, livemode)
      return { started: Boolean(account), ready: account?.ready ?? false, needs: account?.needs ?? 0 }
    case 'start':
      try {
        let accountId = account?.id
        if (!accountId) {
          await protectLive(db, 'stripe_accounts', 'worker_id', user.id, livemode)
          accountId = await createAccount(stripe, user.id, profile.display_name, user.email)
          await run(db.from('stripe_accounts').upsert({
            worker_id: user.id, stripe_account_id: accountId, livemode,
            charges_enabled: false, payouts_enabled: false, details_submitted: false,
          }))
        }
        return { url: await onboardingLink(stripe, accountId, new URL(req.url).origin) }
      } catch (error) {
        connectError(error)
      }
    default:
      throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/payouts/:action', method: 'POST' }
