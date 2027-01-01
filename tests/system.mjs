// Emails, alerts, backups and putting a backup back. Nothing leaves this computer, and no Stripe key is needed.
import './fake-stripe.mjs'
import crypto from 'node:crypto'
import pg from 'pg'
import { getStore } from '@netlify/blobs'
import { close, inbox, MAIL, refuse } from './fake-mail.mjs'
import { admin, API, atEnd, booking, call, check, context, env, eq, load, main, one, openJob, payment, q, refused, rpc, scheduled, server, SERVER, shelf, sql, TEMPLATE, user } from './lib.mjs'
import { restore, restoreFiles } from './restore-backup.mjs'

atEnd(close)
const status = getStore({ name: 'taskmate-status', consistency: 'strong' }), files = getStore({ name: 'database-backups', consistency: 'strong' })
/** Everything so far happened ten minutes ago, so it is old enough to be sent. */
async function later() {
  await q("set session_replication_role = replica; update quotes set created_at = created_at - interval '10 minutes'; update messages set created_at = created_at - interval '10 minutes'; update membership_payments set created_at = created_at - interval '10 minutes'; update payment_events set created_at = created_at - interval '10 minutes'; reset session_replication_role")
}
/** What the next run sends, as [who, subject]. */
async function sends() {
  const from = inbox.length
  await later(); await rewind(); await scheduled('send-notices')
  return inbox.slice(from)
}
// Rows are moved back in time, so the saved place has to move back with them.
async function rewind() {
  const at = await status.get('notices', { type: 'json' })
  for (const k of ['quotes', 'messages', 'memberships']) at[k] = (await one("select to_json($1::timestamptz - interval '10 minutes')#>>'{}' as t", [at[k]])).t
  await status.setJSON('notices', at)
}
const who = (list) => list.map((x) => [x.to, x.subject])

await main({
  /** A whole job, with every email it should cause and none it should not. */
  async notices() {
    const customer = await user('Cara Customer'), person = await user('Example, Wendy'), old = await openJob(customer, 2000)
    await q("insert into stripe_accounts (worker_id, stripe_account_id, payouts_enabled, details_submitted, livemode) values ($1, 'acct_local', true, true, false)", [person.id])
    await rpc(person, 'send_quote', { p_job: old, p_amount_cents: 2000, p_message: 'Sent before emails were switched on' })
    await later(); await scheduled('send-notices')
    Object.assign(env, MAIL)
    await scheduled('send-notices')
    eq('news from before emails were switched on is never sent', inbox.length, 0)

    const job = await openJob(customer, 2000)
    await rpc(person, 'send_quote', { p_job: job, p_amount_cents: 2000, p_message: 'I can do this on Friday' })
    await scheduled('send-notices')
    eq('a quote sent a second ago waits for the next run', inbox.length, 0)
    let got = await sends()
    eq('a new quote is emailed to the customer', who(got), [[customer.email, 'New quote: $20']])
    check('with a short name, the job and a link, and no full name or email', /Wendy E\. quoted \$20/.test(got[0].body) && got[0].body.includes('#job/' + job) && !/Example|@example/.test(got[0].body), got[0].body)
    check('it comes from TaskMate’s own address', /TaskMate.*hello@taskmate\.test/.test(got[0].from), got[0].from)
    eq('the same news is not sent twice', who(await sends()), [])

    await rpc(person, 'send_message', { p_job: job, p_text: 'Is the gate wide enough for my trailer?' })
    await rpc(person, 'send_message', { p_job: job, p_text: 'And is there any parking?' })
    got = await sends()
    eq('two messages in a row make one email', who(got), [[customer.email, 'New message from Wendy E.']])
    check('the words of the message stay on the website', !/trailer|parking/.test(got[0].body) && got[0].body.includes(`#chat/${job}/${person.id}`), got[0].body)
    await rpc(person, 'send_message', { p_job: job, p_text: 'I am free from nine' })
    eq('no more emails until they have read it', who(await sends()), [])
    await q('update messages set is_read = true')
    await rpc(person, 'send_message', { p_job: job, p_text: 'See you then' }); await q('update messages set is_read = true')
    eq('a message that was already read is not emailed', who(await sends()), [])
    await rpc(customer, 'send_message', { p_job: job, p_text: 'Yes, it is three metres', p_worker: person.id })
    got = await sends()
    eq('the worker is told about an answer', who(got), [[person.email, 'New message from Cara C.']])
    check('and the link opens that conversation', got[0].body.includes('#chat/' + job) && !got[0].body.includes(`#chat/${job}/`), got[0].body)

    const quote = (await one('select id from quotes where job_id = $1', [job])).id
    const fee = (await rpc(customer, 'job_quotes', { p_job: job }))[0].booking_fee_cents
    const id = await rpc(customer, 'choose_quote', { p_quote: quote, p_total_cents: 2000 + fee }), b = { id }
    eq('choosing a quote without paying emails nobody', who(await sends()), [])
    await server('svc_record_job_payment', { p_payment: (await payment(b)).id, p_intent: 'pi_local', p_charge: 'ch_local', p_amount: 2000 + fee, p_fee: 100, p_transfer: null, p_receipt: null, p_livemode: false })
    got = await sends()
    eq('paying tells both sides', who(got), [[customer.email, 'We have your payment'], [person.email, 'You have a paid job to accept']])
    check('the customer sees exactly what they paid', /\$27\.96: \$20 for the job and \$7\.96 booking fee/.test(got[0].body), got[0].body)
    await rpc(person, 'respond_to_booking', { p_booking: id, p_accept: true })
    eq('accepting tells the customer', who(await sends()), [[customer.email, 'Wendy E. accepted your job']])
    await rpc(person, 'start_booking', { p_booking: id }); await rpc(person, 'mark_booking_done', { p_booking: id })
    eq('finishing asks the customer to check the work', who(await sends()), [[customer.email, 'Is the job done?']])
    await rpc(customer, 'confirm_booking_done', { p_booking: id })
    await q("insert into worker_transfers (id, payment_id, worker_id, kind, amount_cents, stripe_transfer_id, livemode, created_at) values ('tr_local', $1, $2, 'sent', 1640, 'tr_local', false, now())", [(await payment(b)).id, person.id])
    got = await sends()
    eq('the worker is told when their share is sent', who(got), [[person.email, '$16.40 is on its way to you']])

    const two = await booking(customer, person, 5000, 'confirmed')
    await sends()
    await rpc(person, 'cancel_booking', { p_booking: two.id, p_reason_code: (await one("select pg_get_functiondef('public.cancel_booking(uuid,text,text)'::regprocedure) d")).d.match(/'(unavailable|too_far|other|changed_mind)'/)?.[1] ?? 'other', p_note: 'My ute broke down' })
    got = await sends()
    eq('a worker cancelling tells only the customer', who(got), [[customer.email, 'Your booking was cancelled']])
    check('without repeating what the worker wrote', !/ute/.test(got[0].body), got[0].body)
    await q('update payments set refunded_cents = amount_cents, booking_fee_refunded_cents = booking_fee_cents where booking_id = $1', [two.id])
    eq('and again when the refund is sent', who(await sends()), [[customer.email, 'You were refunded $61.96']])

    const three = await booking(customer, person, 5000, 'confirmed')
    await sends()
    await rpc(customer, 'open_dispute', { p_booking: three.id, p_reason: 'The fence was left half finished' })
    got = await sends()
    eq('a reported problem tells both sides and the owner', who(got).sort(), [[customer.email, 'A problem was reported'], [person.email, 'A problem was reported'], ['owner@taskmate.test', 'TaskMate needs attention: a problem was reported on a booking']].sort())

    await q("insert into membership_payments (user_id, stripe_invoice_id, amount_cents, status, livemode) values ($1, 'in_local', 17900, 'failed', false)", [person.id])
    eq('a failed membership payment tells the member', who(await sends()), [[person.email, 'Your TaskMate membership payment did not go through']])

    const nasty = await user('Nasty\r\nBcc: everyone@example.com <b>'), third = await openJob(customer, 2000)
    await q(`update jobs set title = 'Fence <img src=x onerror=alert(1)>' where id = $1`, [third])
    await rpc(nasty, 'send_message', { p_job: third, p_text: 'Hello there' }); got = await sends()
    check('a name or title with code in it stays plain text', got.length === 1 && !/^Bcc/mi.test(got[0].head) && /&#60;img/.test(got[0].body) && !/<img/.test(got[0].body.split('<div')[1]), got[0])

    await q("update profiles set suspended_at = now() where id = $1", [customer.id]); await q('update messages set is_read = true')
    await rpc(person, 'send_quote', { p_job: third, p_amount_cents: 2500, p_message: 'I can help with this' })
    eq('a suspended member is not emailed', who(await sends()), [])
    await q("update profiles set suspended_at = null where id = $1", [customer.id])

    const fourth = await openJob(customer, 2000), fifth = await openJob(customer, 2000)
    await rpc(person, 'send_quote', { p_job: fourth, p_amount_cents: 3000, p_message: 'I can help with this' })
    refuse.login = '535 Wrong password'
    eq('if the email account stops working nothing is sent', who(await sends()), [])
    check('and the check-up page says so', (await (await load('health'))()).status === 503)
    refuse.login = null
    const before = inbox.length; await scheduled('send-notices')
    eq('the email goes out once it works again', who(inbox.slice(before)), [[customer.email, 'New quote: $30']])
    refuse.address[customer.email] = '550 No such user'
    await rpc(person, 'send_quote', { p_job: fifth, p_amount_cents: 3100, p_message: 'I can help with this' })
    await rpc(customer, 'send_message', { p_job: fifth, p_text: 'Could you come on Monday?', p_worker: person.id })
    eq('one address that no longer exists does not stop the rest', who(await sends()), [[person.email, 'New message from Cara C.']])

    context.deploy.context = 'deploy-preview'; const url = env.SUPABASE_URL; env.SUPABASE_URL = 'https://ytlycbkgzlckbsxqkkus.supabase.co'
    const quiet = inbox.length; await (await load('send-notices'))(new Request('https://x.test/'), { site: { id: 'another-project' } })
    eq('another project built from the same files sends nothing', inbox.length, quiet)
    context.deploy.context = 'production'; env.SUPABASE_URL = url
  },

  /** Before update 6 there is no payment history table. Emails must work without it, and not send its old lines later. */
  async noticesBeforeUpdate() {
    Object.assign(env, MAIL)
    const customer = await user('Cara Customer'), person = await user('Wendy Worker'), b = await booking(customer, person, 2000, 'confirmed')
    await q('alter table payment_events rename to hidden_events; notify pgrst, \'reload schema\''); await new Promise((r) => setTimeout(r, 1500))
    await scheduled('send-notices')
    await rpc(person, 'send_message', { p_job: b.job, p_text: 'I will be there at nine' })
    const messagesOnly = async () => { const from = inbox.length; await q("set session_replication_role = replica; update messages set created_at = created_at - interval '10 minutes'; reset session_replication_role"); await rewind(); await scheduled('send-notices'); return who(inbox.slice(from)) }
    eq('messages are emailed without update 6', await messagesOnly(), [[customer.email, 'New message from Wendy W.']])
    await q('alter table hidden_events rename to payment_events; notify pgrst, \'reload schema\''); await new Promise((r) => setTimeout(r, 1500))
    eq('the history that update 6 writes is not sent as news', who(await sends()), [])
    await rpc(person, 'start_booking', { p_booking: b.id }); await rpc(person, 'mark_booking_done', { p_booking: b.id })
    eq('what happens after it is', who(await sends()), [[customer.email, 'Is the job done?']])
  },

  /** What the owner hears when something breaks, and how an outside monitor can tell. */
  async alerts() {
    const health = async () => { const a = await (await load('health'))(); return [a.status, await a.json()] }
    eq('before anything has run, the check-up page is not happy', (await health())[0], 503)
    Object.assign(env, MAIL)
    for (const job of ['send-notices', 'review-tiers', 'daily-backup', 'check-payments']) await scheduled(job)
    const [http, body] = await health()
    eq('once every job has worked it is', [http, body.ok, body.jobs.length, inbox.length], [200, true, 4, 0])
    eq('it shows nothing but the names of the jobs', Object.keys(body.jobs[0]), ['job', 'ok'])

    await q('alter function svc_review_all_workers() rename to hidden_review; notify pgrst, \'reload schema\''); await new Promise((r) => setTimeout(r, 1500))
    await scheduled('review-tiers'); await scheduled('review-tiers')
    eq('a job that fails emails the owner once, not every time', who(inbox), [['owner@taskmate.test', 'TaskMate needs attention: The daily worker review had a problem']])
    eq('and the check-up page shows which one', [(await health())[0], (await health())[1].jobs.filter((x) => !x.ok).map((x) => x.job)], [503, ['tier-review']])
    await q('alter function hidden_review() rename to svc_review_all_workers; notify pgrst, \'reload schema\''); await new Promise((r) => setTimeout(r, 1500))
    await scheduled('review-tiers')
    eq('it clears by itself', (await health())[0], 200)

    await status.setJSON('beat/daily-backup', { at: new Date(Date.now() - 31 * 3_600_000).toISOString(), ok: true })
    await scheduled('send-notices')
    eq('a job that stopped running is noticed', [inbox.at(-1).subject, (await health())[0]], ['TaskMate needs attention: a scheduled job has stopped', 503])

    const person = await user('Wendy Worker'), boss = await admin(), from = inbox.length
    await q("alter table stripe_accounts rename to hidden_accounts; notify pgrst, 'reload schema'"); await new Promise((r) => setTimeout(r, 1500))
    const waiting = []
    const answer = await (await load('payouts'))(new Request('https://www.example.com/api/payouts/status', { method: 'POST', headers: { authorization: 'Bearer ' + person.token }, body: '{}' }), { params: { action: 'status' }, waitUntil: (p) => waiting.push(p) })
    await Promise.all(waiting)
    eq('a broken page emails the owner, and the person only sees a friendly message', [answer.status, (await answer.json()).error, inbox.slice(from).map((x) => x.subject)], [500, 'Something went wrong. Please try again.', ['TaskMate needs attention: something broke on the website']])
    await q("alter table hidden_accounts rename to stripe_accounts; notify pgrst, 'reload schema'"); await new Promise((r) => setTimeout(r, 1500))

    for (const action of ['status', 'test-email', 'backup']) eq(`only an administrator can use ${action}`, [(await call('admin-system', null, {}, action)).http, (await call('admin-system', person, {}, action)).http], [401, 403])
    const now = await call('admin-system', boss, {}, 'status')
    eq('Admin shows email, jobs and backups', [now.emailReady, now.jobs.length, now.backups], [true, 4, 1])
    eq('the test email goes to the administrator who asked', [(await call('admin-system', boss, {}, 'test-email')).to, inbox.at(-1).to], [boss.email, boss.email])
    refuse.login = '535 Wrong password'
    const wrong = await call('admin-system', boss, {}, 'test-email')
    check('a wrong email password is explained without showing it', wrong.http === 502 && /535/.test(wrong.error) && !wrong.error.includes('made-up'), wrong)
    refuse.login = null; delete env.SMTP_PASS
    eq('with no email account Admin says so', (await call('admin-system', boss, {}, 'test-email')).http, 409)
  },

  /** A backup that fails is noticed the same night, and never costs an older one. */
  async backupFails() {
    Object.assign(env, MAIL)
    const reload = async (change) => { await q(`${change}; notify pgrst, 'reload schema'`); await new Promise((r) => setTimeout(r, 1500)) }
    const health = async () => { const a = await (await load('health'))(); return [a.status, (await a.json()).jobs.find((x) => x.job === 'daily-backup').ok] }
    const kept = async () => (await files.list({ prefix: 'daily/' })).blobs.length
    await user('Cara Customer')
    for (let day = 40; day < 50; day++) await files.set(`daily/${new Date(Date.now() - day * 86_400_000).toISOString().slice(0, 16).replace(':', '')}.json.gz`, 'old')
    for (const job of ['send-notices', 'review-tiers', 'check-payments']) await scheduled(job)

    await reload('alter table payments rename to hidden_payments'); await scheduled('daily-backup')
    eq('a backup without the payments fails, and the owner is emailed', who(inbox), [['owner@taskmate.test', 'TaskMate needs attention: The daily backup had a problem']])
    check('the email says what was wrong, and holds no customer details', /payments is missing from the backup/.test(inbox[0].body) && !/Cara|@example/.test(inbox[0].body), inbox[0].body)
    eq('the check-up page turns red', await health(), [503, false])
    eq('nothing was saved and no old backup was deleted', await kept(), 10)
    await reload('alter table hidden_payments rename to payments')

    await status.delete('alert/daily-backup'); const from = inbox.length
    await reload('revoke select on messages from service_role'); await scheduled('daily-backup')
    eq('the same if one table cannot be read', [inbox.slice(from).map((x) => x.subject), await kept()], [['TaskMate needs attention: The daily backup had a problem'], 10])
    await reload('grant select on messages to service_role')

    await scheduled('daily-backup')
    eq('the next good night clears it, and then the old ones go', [await health(), await kept()], [[200, true], 7])
    const later = inbox.length; env.SUPABASE_URL = 'http://127.0.0.1:9'; await status.delete('alert/daily-backup'); await scheduled('daily-backup')
    eq('the owner also hears when the database cannot be reached at all', inbox.slice(later).map((x) => x.subject), ['TaskMate needs attention: The daily backup had a problem'])
  },

  /** Photos and documents: copied once, kept a while after they are deleted, and put back in a new project. */
  async backupOfFiles() {
    Object.assign(env, MAIL)
    const boss = await admin(), put = (name, text, at = '2027-01-01T00:00:00Z') => shelf.set(name, { body: Buffer.from(text), type: 'image/jpeg', at })
    const copies = async () => (await files.list({ prefix: 'files/' })).blobs.map((x) => x.key.slice(6)).filter((x) => x !== 'index.json').sort()
    for (let n = 0; n < 1203; n++) put(`job-photos/u${n % 3}/job-${n % 50}/${n}.jpg`, 'photo ' + n)
    put('worker-documents/w1/Insurance é.pdf', 'private'); put('worker-media/w1/a.jpg', 'first')
    const first = await call('admin-system', boss, {}, 'backup')
    eq('every photo and document is copied, in every folder', [first.http, first.files, first.copied, first.waiting, (await copies()).length], [200, 1205, 1205, 0, 1205])
    eq('exactly as it is', [await files.get('files/worker-documents/w1/Insurance é.pdf'), await files.get('files/job-photos/u2/job-2/1202.jpg')], ['private', 'photo 1202'])
    put('worker-media/w1/a.jpg', 'changed', '2027-01-02T00:00:00Z')
    const second = await call('admin-system', boss, {}, 'backup')
    eq('the next time, only what changed is copied', [second.copied, await files.get('files/worker-media/w1/a.jpg')], [1, 'changed'])

    const { backupFiles } = await import(`${process.env.TEST_SITE ?? '..'}/netlify/lib/backup.mts`), inDays = (n) => Date.now() + n * 86_400_000
    put('worker-media/w1/b.jpg', 'late'); shelf.delete('worker-documents/w1/Insurance é.pdf')
    eq('what does not fit in the time waits', await backupFiles(() => false), { files: 1205, copied: 0, waiting: 1 })
    shelf.get('worker-media/w1/b.jpg').broken = true
    await scheduled('daily-backup')
    eq('the owner is told when one cannot be copied', [inbox.at(-1)?.subject, /1 photos or documents are not in the backup/.test(inbox.at(-1)?.body)], ['TaskMate needs attention: The daily backup had a problem', true])
    shelf.get('worker-media/w1/b.jpg').broken = false
    await backupFiles(() => true, inDays(30))
    check('a deleted document is still in the backup after 30 days', (await copies()).includes('worker-documents/w1/Insurance é.pdf'))

    const before = new Map([...shelf].map(([k, x]) => [k, x.body.toString()])), store = { get: (...x) => files.get(...x) }
    await refused('the live project is refused', () => restoreFiles(store, 'https://ytlycbkgzlckbsxqkkus.supabase.co', 'x'), /live project/)
    shelf.clear()
    eq('after a loss, they are all put back', await restoreFiles(store, API, env.SUPABASE_SERVICE_ROLE_KEY), 1205)
    eq('each in its place, and the deleted one stays deleted', [...shelf].filter(([k, x]) => before.get(k) !== x.body.toString()).length + Math.abs(before.size - shelf.size), 0)
    await backupFiles(() => true, inDays(36))
    check('a deleted document leaves the backup after 35 days', !(await copies()).includes('worker-documents/w1/Insurance é.pdf') && (await copies()).length === 1205)
  },

  /** A preview has the real website's code, so it must be unable to write to anyone, even if somebody gives it a real email password. */
  async previewsNeverEmail() {
    Object.assign(env, MAIL)
    const customer = await user('Cara Customer'), person = await user('Wendy Worker'), boss = await admin()
    await booking(customer, person, 2000, 'confirmed')
    for (const where of ['deploy-preview', 'branch-deploy', 'dev']) {
      context.deploy.context = where
      for (const job of ['send-notices', 'daily-backup', 'check-payments', 'review-tiers']) await scheduled(job)
      const asked = await call('admin-system', boss, {}, 'test-email')
      eq(`nothing is sent from ${where}`, [inbox.length, asked.http], [0, 409])
    }
    context.deploy.context = 'production'
    eq('the published website can', [(await call('admin-system', boss, {}, 'test-email')).http, inbox.length], [200, 1])
  },

  /** A backup is made, the database is "lost", and everything comes back in a new one. */
  async backups() {
    const customer = await user('Cara Customer'), person = await user("Wendy O'Brien “ü”"), boss = await admin()
    const b = await booking(customer, person, 2000, 'confirmed')
    await booking(customer, person, 5000, 'completed')
    await rpc(customer, 'send_message', { p_job: b.job, p_text: 'Line one\nLine two \\ "quoted" 😀', p_worker: person.id })
    await q(`insert into stripe_events (id, event_type, livemode, processed) select 'evt_many_' || g, 'x', false, true from generate_series(1, 2345) g`)
    for (const day of [3, 20, 34, 36, 50, 51, 52, 53, 54]) await files.set(`daily/${new Date(Date.now() - day * 86_400_000).toISOString().slice(0, 16).replace(':', '')}.json.gz`, 'old')
    await files.set('made-by-hand.zip', 'keep me')
    await scheduled('daily-backup')
    const names = (await files.list()).blobs.map((x) => x.key)
    check('files made by hand are never removed', names.includes('made-by-hand.zip'), names)
    eq('backups older than 35 days go, but seven always stay', names.filter((x) => x.startsWith('daily/')).length, 7)
    const made = await call('admin-system', boss, {}, 'backup')
    check('Admin can make one at any moment', made.http === 200 && made.rows > 2345 && made.users === 3, made)
    eq('and it is written in the activity log', (await one("select count(*)::int n from admin_audit_log where action = 'backup_made'")).n, 1)

    const file = Buffer.from(await files.get(made.name, { type: 'arrayBuffer' }))
    const saved = JSON.parse((await import('node:zlib')).gunzipSync(file))
    const real = (await q("select relname as n from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1")).map((x) => x.n)
    eq('every table is in it', Object.keys(saved.tables).sort(), [...real].sort())
    check('no password is in it', !/encrypted_password|made-up/.test(JSON.stringify(saved)))

    const name = 't_restored_' + crypto.randomBytes(4).toString('hex'), root = new pg.Client(SERVER + 'postgres')
    await root.connect(); await root.query(`create database ${name} template ${TEMPLATE}`)
    const fresh = new pg.Pool({ connectionString: SERVER + name, max: 2 }); fresh.on('error', () => {})
    atEnd(async () => { await fresh.end(); await root.query(`drop database if exists ${name} with (force)`); await root.end() })
    // The columns a real Supabase project has for accounts.
    await fresh.query(`alter table auth.users add instance_id uuid, add aud varchar, add role varchar, add encrypted_password varchar, add confirmation_token varchar, add recovery_token varchar, add email_change varchar, add email_change_token_new varchar,
      add raw_app_meta_data jsonb, add updated_at timestamptz, add confirmed_at timestamptz generated always as (email_confirmed_at) stored, add is_sso_user boolean not null, add is_anonymous boolean not null;
      create table auth.identities (id uuid primary key default gen_random_uuid(), provider_id text not null, user_id uuid not null references auth.users, identity_data jsonb not null, provider text not null, created_at timestamptz, updated_at timestamptz, email text generated always as (lower(identity_data->>'email')) stored)`)
    await refused('the live database is refused', () => restore(file, 'postgres://postgres:x@db.ytlycbkgzlckbsxqkkus.supabase.co:5432/postgres'), /live database/)
    await refused('a database that is in use is refused', () => restore(file, sql.options.connectionString), /already has accounts/)
    await restore(file, SERVER + name)
    const everything = async (db) => { const out = {}; for (const t of real) out[t] = (await db.query(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from public."${t}" x`)).rows[0].h; return out }
    const [then, now] = [await everything(sql), await everything(fresh)]
    eq('every row of every table came back exactly the same, apart from the log line about the backup itself', real.filter((t) => then[t] !== now[t]), ['admin_audit_log'])
    eq('every account came back, ready for a new password', (await fresh.query('select count(*)::int n, count(*) filter (where u.encrypted_password = \'\' and i.email = u.email)::int ok from auth.users u join auth.identities i on i.user_id = u.id')).rows[0], { n: 3, ok: 3 })
    await fresh.query(`insert into public.payment_events (payment_id, event) select id, 'test' from public.payments limit 1`)
    check('new rows can be added afterwards', true)
    await refused('and the history is still locked', () => fresh.query('delete from public.payment_events where true'), /cannot be changed/)
    await refused('putting it back twice is refused', () => restore(file, SERVER + name), /already has accounts/)
  },
})
