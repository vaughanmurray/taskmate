// The commission rate when a grace period ends, before and after the migration gold_membership_protection.
// Uses its own throwaway database, which it changes itself. Run "node run.mjs database" once first, then:
//   node --experimental-transform-types --no-warnings grace.mjs timing
import fs from 'node:fs'
import { admin, booking, eq, main, one, payment, q, rpc, sql, user } from './lib.mjs'

const file = (name) => fs.readFileSync(new URL(`../supabase/${name}.sql`, import.meta.url), 'utf8')
const UNDO = 'needs-approval/undo/4_gold_membership_protection_undo'
const functions = async () => (await q("select oid::regprocedure::text as name, md5(prosrc) as body from pg_proc where pronamespace in ('public'::regnamespace, 'private'::regnamespace) order by 1"))

await main({
  async timing() {
    const customer = await user('Casey Customer'), member = await user('Gold Memberworker'), free = await user('Free Plainworker'), ada = await admin()
    await q(`insert into professional_subscriptions (user_id, stripe_subscription_id, stripe_customer_id, plan_interval, status, paid_until, livemode)
      values ($1::uuid, 'sub_local_' || ($1::uuid)::text, 'cus_local', 'month', 'active', now() + interval '10 days', false)`, [member.id])
    const platinum = (person, ends) => q(`insert into worker_tiers (worker_id, tier_rank, last_reviewed_at, grace_started_at, grace_ends_at) values ($1, 4, now(), now() - interval '30 days', now() + $2::interval)
      on conflict (worker_id) do update set tier_rank = 4, grace_started_at = excluded.grace_started_at, grace_ends_at = excluded.grace_ends_at`, [person.id, ends])
    const charged = async (person) => (await payment(await booking(customer, person, 10000))).commission_rate_bps

    await sql.query(file(UNDO)) // It is live now, so take it out first.
    const before = await functions()
    await platinum(member, '-1 hour')
    eq('without the change, the first job after the grace period keeps the old rate', await charged(member), 1190)

    await sql.query(file('migrations/20261229230600_gold_membership_protection'))
    for (const [name, person, after] of [['paid Gold member', member, 1400], ['non-member', free, 1800]]) {
      await platinum(person, '1 hour')
      eq(`${name}: Platinum rate during the grace period`, await charged(person), 1190)
      await platinum(person, '-1 hour')
      eq(`${name}: right rate as soon as the grace period ends`, await charged(person), after)
      eq(`${name}: and on the next job`, await charged(person), after)
      eq(`${name}: history says if the membership protected the rate`,
        (await one("select protected from tier_history where worker_id = $1 and event = 'downgraded' order by id desc limit 1", [person.id])).protected, person === member)
      // The grace period ends while a dispute is open, then an administrator completes the job.
      await platinum(person, '1 hour')
      const disputed = await booking(customer, person, 10000, 'awaiting')
      await rpc(customer, 'open_dispute', { p_booking: disputed.id, p_reason: 'Not finished as agreed' })
      await platinum(person, '-1 hour')
      const { id } = await one('select id from disputes where booking_id = $1', [disputed.id])
      await rpc(ada, 'admin_resolve_dispute', { p_dispute: id, p_resolution: 'completed', p_note: 'Finished' })
      eq(`${name}: right rate when a dispute is resolved after the grace period`, (await payment(disputed)).commission_rate_bps, after)
    }

    await sql.query(file(UNDO))
    eq('the undo file puts every function back exactly', await functions(), before)
  },
})
