import type { SupabaseClient } from '@supabase/supabase-js'
import { mailbox, neverArrives, type Letter } from './email.mts'
import { run } from './server.mts'
import { alertOwner, read, write } from './status.mts'

/** How far each kind of news has been sent. Nothing from before the first run is ever emailed. */
type Reached = { quotes: string; messages: string; memberships: string; events: number | null }
/** Given a moment to settle, so a row still being saved is never skipped. */
const SETTLE = 60_000
/** A message someone is reading on the website right now needs no email. */
const UNREAD_FOR = 3 * 60_000
const LIMIT = 200

const money = (cents: number) => '$' + (cents / 100).toLocaleString('en-AU', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })
/** The same short name the website shows. Full names stay private. */
export function shortName(full: string | null) {
  const turned = full?.includes(',') ? full.split(',').slice(0, 2).reverse().join(' ') : full
  const words = (turned ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  if (!words.length || /@/.test(full ?? '') || /^taskmate member$/i.test(words.join(' '))) return 'A TaskMate member'
  return words.length === 1 ? words[0] : `${words[0]} ${words.at(-1)![0].toUpperCase()}.`
}

type Event = { id: number; event: string; details: Record<string, never>; payment: {
  booking_id: string; customer_id: string; worker_id: string; amount_cents: number; booking_fee_cents: number; booking: { cancel_reason: string | null; job: { title: string } } } }
const BOOKED: [string, string] = ['Open your bookings', '#bookings/customer'], WORK: [string, string] = ['Open your bookings', '#bookings/worker']

/** Who hears about a step of a booking, and in what words. */
export function lettersFor({ event, details, payment: p }: Event, names: { customer: string; worker: string }): { to: string; letter: Letter }[] {
  const { title } = p.booking.job, d = details as Record<string, string | number>
  const customer = (subject: string, ...lines: string[]) => ({ to: p.customer_id, letter: { subject, lines: [`Job: ${title}`, ...lines], link: BOOKED } })
  const worker = (subject: string, ...lines: string[]) => ({ to: p.worker_id, letter: { subject, lines: [`Job: ${title}`, ...lines], link: WORK } })
  switch (event) {
    case 'customer_paid':
      return [customer('We have your payment', `You paid ${money(p.amount_cents + p.booking_fee_cents)}: ${money(p.amount_cents)} for the job and ${money(p.booking_fee_cents)} booking fee.`, `TaskMate keeps it while the work is done. ${names.worker} has been asked to accept the job. If they decline, you get everything back.`),
        worker('You have a paid job to accept', `${names.customer} chose your quote and has paid. Accept the job to confirm it, or decline it if you cannot do it.`)]
    case 'worker_accepted': return [customer(`${names.worker} accepted your job`, 'Your booking is confirmed. You can now share contact details and arrange the work.')]
    case 'worker_marked_done': return [customer('Is the job done?', `${names.worker} says this job is done. Please check the work.`, 'If you are happy with it, confirm it and release the payment. If something is not right, report a problem and your payment stays with TaskMate.')]
    case 'sent_to_worker': return [worker(`${money(Number(d.cents))} is on its way to you`, `Your share of ${money(Number(d.cents))} is in your Stripe balance. Stripe sends it to your bank.`)]
    case 'refunded': return [customer(`You were refunded ${money(Number(d.cents))}`, `${money(Number(d.cents))} is going back to your card. Banks usually show it in 5 to 10 business days.`)]
    case 'booking_cancelled': {
      if (p.booking.cancel_reason === 'Not paid') return [] // The worker was never asked to do it.
      const by = d.by === 'customer' ? names.customer : d.by === 'worker' ? names.worker : 'TaskMate'
      return [...(d.by === 'customer' ? [] : [customer('Your booking was cancelled', `${by} cancelled this booking. Any refund you are owed is sent to your card, and we email you again when it is.`)]),
        ...(d.by === 'worker' ? [] : [worker('A booking was cancelled', `${by} cancelled this booking, so please do not do the work.`)])]
    }
    case 'problem_reported': {
      const lines = ['A problem was reported on this booking. TaskMate is looking into it. Money the worker has not been sent stays with TaskMate until it is settled.']
      return [customer('A problem was reported', ...lines), worker('A problem was reported', ...lines)]
    }
    case 'problem_settled': return [customer('The reported problem was settled', 'TaskMate has made a decision. Open your bookings to see it.'), worker('The reported problem was settled', 'TaskMate has made a decision. Open your bookings to see it.')]
    default: return []
  }
}
/** Steps the owner has to act on. */
const OWNER: Record<string, string> = { problem_reported: 'a problem was reported on a booking', bank_dispute: 'a customer’s bank is disputing a payment', needs_attention: 'money could not be moved', refund_failed: 'a refund failed' }

/** Emails everything that happened since last time. What could not be sent is tried again, unless the address itself is refused. */
export async function sendNotices(db: SupabaseClient, until = Date.now() + 18_000, now = Date.now()) {
  const at = (ago: number) => new Date(now - ago).toISOString()
  const before = await read<Reached>('notices')
  // Update 6 adds this table. Until it has been run there is nothing to read.
  const lastEvent = await db.from('payment_events').select('id').order('id', { ascending: false }).limit(1).maybeSingle()
  if (lastEvent.error && !['PGRST205', '42P01'].includes(lastEvent.error.code)) throw new Error(lastEvent.error.message)
  const hasEvents = !lastEvent.error
  const mail = before && mailbox()
  // The first run, or no email account yet: start from now, so old news is never sent in one go later.
  if (!before || !mail) {
    await write('notices', { quotes: at(0), messages: at(0), memberships: at(0), events: hasEvents ? lastEvent.data?.id ?? 0 : null } satisfies Reached)
    return 0
  }
  const reached = { ...before }

  const people = new Map<string, { name: string; email: string | null }>()
  const person = async (id: string) => {
    const known = people.get(id)
    if (known) return known
    const [profile, { data, error }] = await Promise.all([run(db.from('profiles').select('display_name, suspended_at').eq('id', id).maybeSingle()), db.auth.admin.getUserById(id)])
    if (error && error.status !== 404) throw new Error(error.message)
    // A closed account has no name or address any more.
    const found = { name: shortName(profile?.display_name ?? null), email: !profile || profile.suspended_at || !data.user?.email_confirmed_at ? null : data.user.email ?? null }
    people.set(id, found)
    return found
  }
  let sent = 0
  const tell = async (id: string, letter: Letter) => {
    const { email } = await person(id)
    if (!email) return
    try { await mail.send(email, letter); sent++ } catch (error) {
      if (!neverArrives(error)) throw error
      console.error('An address was refused', id, (error as Error).message)
    }
  }
  /** Oldest first, saving the place after each one, so a stop in the middle repeats at most one email. */
  const each = async <T,>(rows: T[], place: (row: T) => void, work: (row: T) => Promise<void>) => {
    for (const row of rows) {
      if (Date.now() > until) return
      await work(row); place(row); await write('notices', reached)
    }
  }

  try {
    const quotes = await run(db.from('quotes').select('created_at, status, amount_cents, worker_id, job:jobs!inner(id, title, customer_id, status)').gt('created_at', reached.quotes).lte('created_at', at(SETTLE)).order('created_at').limit(LIMIT)) as unknown as
      { created_at: string; status: string; amount_cents: number; worker_id: string; job: { id: string; title: string; customer_id: string; status: string } }[]
    await each(quotes, (x) => { reached.quotes = x.created_at }, async (x) => {
      if (x.status !== 'pending' || x.job.status !== 'open') return
      await tell(x.job.customer_id, { subject: `New quote: ${money(x.amount_cents)}`, lines: [`Job: ${x.job.title}`, `${(await person(x.worker_id)).name} quoted ${money(x.amount_cents)}. You see the total with any booking fee before you pay.`], link: ['Compare your quotes', '#job/' + x.job.id] })
    })

    type Message = { id: string; created_at: string; is_read: boolean; job_id: string; sender_id: string; receiver_id: string; job: { title: string; customer_id: string } }
    const messages = await run(db.from('messages').select('id, created_at, is_read, job_id, sender_id, receiver_id, job:jobs!inner(title, customer_id)').gt('created_at', reached.messages).lte('created_at', at(UNREAD_FOR)).order('created_at').limit(LIMIT)) as unknown as Message[]
    await each(messages, (x) => { reached.messages = x.created_at }, async (x) => {
      if (x.is_read) return
      // One email until they have read it, however many messages follow.
      const earlier = await run(db.from('messages').select('id').eq('job_id', x.job_id).eq('sender_id', x.sender_id).eq('receiver_id', x.receiver_id).eq('is_read', false).lt('created_at', x.created_at).limit(1))
      if (earlier.length) return
      // The words stay on the website, where they can be reviewed and hidden again.
      await tell(x.receiver_id, { subject: `New message from ${(await person(x.sender_id)).name}`, lines: [`You have a new message about “${x.job.title}”.`], link: ['Read and answer', `#chat/${x.job_id}${x.job.customer_id === x.receiver_id ? '/' + x.sender_id : ''}`] })
    })

    const failed = await run(db.from('membership_payments').select('created_at, user_id, amount_cents, status').gt('created_at', reached.memberships).lte('created_at', at(SETTLE)).order('created_at').limit(LIMIT))
    await each(failed, (x) => { reached.memberships = x.created_at }, async (x) => {
      if (x.status === 'failed') await tell(x.user_id, { subject: 'Your TaskMate membership payment did not go through', lines: [`We could not take ${money(x.amount_cents)} for your membership. Stripe may try your card again.`, 'Update your card to keep your membership, or cancel it if you no longer want it.'], link: ['Open TaskMate', ''] })
    })

    if (hasEvents) {
      const events = await run(db.from('payment_events').select('id, event, details, payment:payments!inner(booking_id, customer_id, worker_id, amount_cents, booking_fee_cents, booking:bookings!inner(cancel_reason, job:jobs!inner(title)))')
        .gt('id', reached.events ?? 0).lte('created_at', at(SETTLE)).order('id').limit(LIMIT)) as unknown as Event[]
      // The first time this table is seen, its lines are the history of older payments, not news.
      if (reached.events === null) { reached.events = lastEvent.data?.id ?? 0; await write('notices', reached) }
      else await each(events, (x) => { reached.events = x.id }, async (x) => {
        for (const { to, letter } of lettersFor(x, { customer: (await person(x.payment.customer_id)).name, worker: (await person(x.payment.worker_id)).name })) await tell(to, letter)
        if (OWNER[x.event]) await alertOwner('event/' + x.id, OWNER[x.event], [`Job: ${x.payment.booking.job.title}`, ...Object.entries(x.details).map(([k, v]) => `${k}: ${v}`)], x.event === 'problem_reported' ? 'admin#disputes' : 'admin#payments')
      })
    }
  } finally { mail.close() }
  return sent
}
