// Sample data for previews. lib.js loads this file only on a preview address, never on the published website.
// It stands in for the database and the payment endpoints, so every screen can be opened and every step tried.
// Everything stays in this browser tab. It never contacts Supabase or Stripe, and proves nothing about real payments.
// The rules follow supabase/ and netlify/functions/. Those decide what really happens, and tests/ checks them.
import { IS_PREVIEW } from './config.js';
if (!IS_PREVIEW) throw new Error('Sample data is only for previews.');

const KEY = 'taskmate-sample-data-2';
const DAY = 864e5;
const at = days => new Date(Date.now() + days * DAY).toISOString();
const date = days => at(days).slice(0, 10);
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dollars = cents => '$' + (cents / 100).toLocaleString('en-AU', {minimumFractionDigits:cents % 100 ? 2 : 0});
/** Sent the way the database sends a problem it explains itself. */
const stop = message => { throw Object.assign(new Error(message), {code:'P0001'}); };

const FEES = [[0, 796], [5000, 1196], [10000, 1596], [15000, 2396], [20000, 3196], [25000, 3996], [30000, 4796]].map(([min_cents, fee_cents]) => ({min_cents, fee_cents}));
const TIERS = [['bronze','Bronze',0,0,1800], ['silver','Silver',100000,8500,1600], ['gold','Gold',300000,9200,1400], ['platinum','Platinum',600000,9700,1190]]
 .map(([code, name, min_earnings_cents, min_completion_bps, commission_bps], i) => ({rank:i + 1, code, name, min_earnings_cents, min_completion_bps, commission_bps}));
const [CASEY, ROBIN, JORDAN, MORGAN, ALEX] = [1, 2, 3, 4, 5].map(uid);
const PEOPLE = [[CASEY, 'Customer', '/#customer'], [ROBIN, 'Worker (Bronze)', '/#dashboard'], [JORDAN, 'Worker (paid Gold)', '/#dashboard'], [ALEX, 'Administrator', '/admin']];

// ---------------------------------------------------------------- the sample records
let state;
const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* Private browsing can block this. Changes then last until the page reloads. */ } };
const id = () => uid(state.next++);
const find = (list, value, message = 'We could not find that record.') => state[list].find(x => x.id === value) ?? stop(message);
const person = value => find('profiles', value);
const note = (b, event, details = {}, by = state.me) => b.payment.events.push({at:new Date().toISOString(), event, details, by});

function seed() {
 state = {me:null, next:100, profiles:[], jobs:[], quotes:[], bookings:[], reviews:[], disputes:[], subs:[], transfers:[], credentials:[], log:[], messages:[], flags:[], actions:[], pauses:{}};
 const profile = (value, display_name, role, more = {}) => state.profiles.push({id:value, display_name, role, email:display_name.split(' ')[0].toLowerCase() + '@example.com', phone:null, suburb:null, state:'QLD', headline:null, bio:null,
  experience:null, skills:[], service_areas:[], abn:null, avatar_path:null, portfolio_paths:[], suspended_at:null, created_at:at(-200), base_tier:1, payouts_ready:false, ...more});
 profile(CASEY, 'Casey Sample', 'both', {suburb:'Ipswich'});
 profile(ROBIN, 'Robin Sample', 'both', {suburb:'Ipswich', headline:'Fences, gardens and small repairs', bio:'Sample worker. I look after gardens, fences and small repairs around Ipswich.', experience:'Eight years of garden and handyman work.',
  skills:['Handyman','Gardening','Painting'], service_areas:['Ipswich','Brisbane'], payouts_ready:true});
 profile(JORDAN, 'Jordan Sample', 'both', {suburb:'Springfield', headline:'Careful cleaning and handyman work', bio:'Sample worker with the paid Gold membership. Home cleaning, moving help and repairs.', experience:'Twelve years running a small home services business.',
  skills:['Cleaning','Handyman','Moving'], service_areas:['Ipswich','Logan','Brisbane'], payouts_ready:true});
 profile(MORGAN, 'Morgan Sample', 'both', {suburb:'Toowoomba', headline:'Timber floors and painting', bio:'Sample worker who has earned the free Silver tier.', experience:'Floor sanding and painting since 2015.',
  skills:['Floor sanding','Painting'], service_areas:['Toowoomba','Lockyer Valley'], base_tier:2});
 profile(ALEX, 'Alex Sample', 'both', {suburb:'Brisbane'});
 const credential = (worker_id, kind, title, issuer, status) => state.credentials.push({id:id(), worker_id, kind, title, issuer, reference:null, expires_on:date(240), status, document_path:null, review_note:null, reviewed_at:null});
 credential(ROBIN, 'insurance', 'Public liability insurance, $10 million', 'Sample Insurer', 'added');
 credential(JORDAN, 'insurance', 'Public liability insurance, $20 million', 'Sample Insurer', 'seen');
 credential(JORDAN, 'certificate', 'First aid certificate', 'Sample Training', 'added');
 state.subs.push({id:id(), user_id:JORDAN, product:'worker_gold', plan_interval:'month', status:'active', paid_until:at(18), current_period_end:at(18), cancel_at_period_end:false, created_at:at(-12), amount_cents:17900});

 const job = (title, category, suburb, budget, days, description, ago = 3) => { const j = {id:id(), customer_id:CASEY, title, category, suburb, state:'QLD', budget_cents:budget, budget_flexible:true, preferred_date:date(days), description, status:'open', created_at:at(-ago), updated_at:at(-ago)}; state.jobs.push(j); return j; };
 const quote = (j, worker_id, amount_cents, message) => { const q = {id:id(), job_id:j.id, worker_id, amount_cents, message, status:'pending', created_at:at(-1)}; state.quotes.push(q); return q; };
 /** A finished step at a time, using the same code as the buttons, so the sample records follow the same rules. */
 const booked = (j, worker, amount, message, steps, ago) => {
  const q = quote(j, worker, amount, message);
  state.me = CASEY;
  const b = find('bookings', choose(q.id));
  pay(b);
  if (ago) b.payment.paid_at = at(-ago);
  for (const [who, step] of steps) { state.me = who; step(b); }
  if (b.completed_at && ago) b.completed_at = at(1 - ago);
  // Spreads the steps over the past days instead of all happening now.
  b.payment.events.forEach((e, i, all) => e.at = at(-(ago || 1) * (1 - i / (all.length + 1))));
  return b;
 };
 const work = who => [[who, b => RPC.respond_to_booking({p_booking:b.id, p_accept:true})], [who, b => RPC.start_booking({p_booking:b.id})], [who, b => RPC.mark_booking_done({p_booking:b.id})]];
 const confirm = [CASEY, b => { RPC.confirm_booking_done({p_booking:b.id}); settle(b); }];

 const clean = booked(job('Clean a two-bedroom unit', 'Cleaning', 'Springfield', 32000, -9, 'Full clean before handing back the keys.', 14), JORDAN, 32000, 'I can do this in one day and bring everything.', [...work(JORDAN), confirm], 11);
 for (const [who, comment] of [[CASEY, 'On time and very thorough.'], [JORDAN, 'Clear instructions and easy to deal with.']]) { state.me = who; RPC.leave_review({p_booking:clean.id, p_rating:5, p_comment:comment}); }
 const shelf = booked(job('Put up three shelves', 'Handyman', 'Ipswich', 15000, -16, 'Three timber shelves on a brick wall.', 20), ROBIN, 15000, 'Happy to help. I have the right drill for brick.', [...work(ROBIN), confirm], 18);
 state.me = CASEY; RPC.leave_review({p_booking:shelf.id, p_rating:4, p_comment:'Neat work and good value.'});
 const paint = booked(job('Paint a small bedroom', 'Painting', 'Ipswich', 40000, -3, 'Two coats on the walls. Paint is supplied.', 9), ROBIN, 40000, 'I can start this week.', work(ROBIN), 6);
 state.me = CASEY; RPC.open_dispute({p_booking:paint.id, p_reason:'Sample report: one wall only has a single coat.'});
 booked(job('Mow and edge a large lawn', 'Gardening', 'Ipswich', 12000, -1, 'Front and back lawn, about 600 square metres.', 6), ROBIN, 12000, 'I can bring my own mower and take the clippings away.', work(ROBIN), 4);
 booked(job('Move a couch across town', 'Moving', 'Ipswich', 18000, 3, 'One three-seat couch, ground floor at both ends.', 4), JORDAN, 18000, 'I have a van and a helper.', [], 1);
 job('Sand a timber floor', 'Floor sanding', 'Brisbane', 140000, 20, 'About 45 square metres of hardwood floor in an empty house.', 2);
 const fence = job('Repair a garden fence', 'Handyman', 'Ipswich', 25000, 7, 'Four palings are broken and one post leans. The fence is about 12 metres long.', 2);
 quote(fence, ROBIN, 24000, 'I can replace the palings and reset the post in half a day.');
 quote(fence, JORDAN, 26000, 'Includes new palings, a treated post and taking the old timber away.');
 const said = (from, to, text, days) => state.messages.push({id:id(), job_id:fence.id, from, to, text, unlocked:false, read:days < -1, at:at(days)});
 said(JORDAN, CASEY, 'Is the post set in concrete?', -1.4);
 said(CASEY, JORDAN, 'Yes, it is. I can add a photo.', -1.3);
 said(JORDAN, CASEY, 'Thanks. Then I will bring a breaker to lift the old footing.', -.2);
 state.me = ROBIN; blocked(CASEY, fence.id, 'message', 'Call me on 0400 000 000 and we can sort it out.', ['phone']);
 state.me = null; state.log = [];
}

// ---------------------------------------------------------------- messages
/** A few plain patterns. The real check in the database finds many more ways of hiding these. */
const LOOKS_LIKE = {phone:/(?:\+?61|0)[\s.-]?[2-478](?:[\s.-]?\d){8}/, email:/\S+@\S+\.\S+/, link:/https?:|www\.|\b[a-z0-9-]+\.com\b/i, bank:/\bbsb\b|pay\s?id|bank transfer|paypal/i};
const WHAT = {phone:'a phone number', email:'an email address', link:'a website link', bank:'bank or payment details'};
const wrong = (text, unlocked) => Object.keys(LOOKS_LIKE).filter(k => LOOKS_LIKE[k].test(text) && (!unlocked || k === 'bank') && !state.flags.some(f => f.sender_id === state.me && f.status === 'approved' && f.body === text));
const pausedUntil = user => state.pauses[user] > new Date().toISOString() ? state.pauses[user] : null;
const decide = (user_id, action, text, admin, more = {}) => state.actions.push({id:state.next++, user_id, action, note:text, until:null, created_at:new Date().toISOString(), seen_at:null, admin_id:admin, flag_id:null, ...more});
function blocked(to, job_id, source, body, reasons, unlocked) {
 const flag = {id:id(), sender_id:state.me, recipient_id:to, job_id, source, body, reasons, blocked:true, status:'open', created_at:new Date().toISOString(), reviewed_at:null, reviewed_by:null};
 state.flags.push(flag);
 const last = state.actions.findLast(a => a.user_id === state.me && ['lift','auto_restrict'].includes(a.action))?.created_at ?? '';
 const n = state.flags.filter(f => f.sender_id === state.me && f.blocked && !['approved','dismissed'].includes(f.status) && f.created_at > last).length;
 if (n >= 5) { state.pauses[state.me] = at(1); decide(state.me, 'auto_restrict', 'Five blocked attempts in 24 hours', null, {until:at(1), flag_id:flag.id}); }
 return {status:'blocked', reasons, attempts_left:Math.max(0, 5 - n), paused_until:n >= 5 ? at(1) : null, warning:(unlocked ? 'For everyone\'s protection, TaskMate requires payments and bookings to remain on the platform. Please pay and get paid through TaskMate.'
  : 'For everyone\'s protection, TaskMate requires communication and bookings to remain on the platform. Contact details can be exchanged once your job has been officially assigned.') + ` This looks like it includes ${reasons.map(r => WHAT[r]).join(', ')}. Please change it and send it again.`};
}
const assigned = (job, worker) => state.bookings.some(b => b.job_id === job && b.worker_id === worker && ['confirmed','in_progress','awaiting_confirmation','completed','disputed'].includes(b.stage));
function chatClosed(j, worker) {
 if (j.status === 'open' || assigned(j.id, worker) || state.bookings.some(b => b.job_id === j.id && b.worker_id === worker && ['awaiting_payment','pending'].includes(b.stage))) return null;
 return j.status === 'cancelled' ? 'This job was cancelled, so this conversation is closed.' : 'This job was given to another worker, so this conversation is closed.';
}
/** Who is on the other side, or a refusal. Customers can only write to workers who came to them. */
function pair(job, worker) {
 const j = find('jobs', job, 'This conversation is not available.'), customer = j.customer_id === me(), who = customer ? worker : state.me;
 const came = [...state.quotes, ...state.bookings].some(x => x.job_id === j.id && x.worker_id === who) || state.messages.some(m => m.job_id === j.id && m.from === who);
 if (!who || who === j.customer_id || (!came && (customer || j.status !== 'open'))) stop('This conversation is not available.');
 return {j, worker:who, other:customer ? who : j.customer_id, role:customer ? 'customer' : 'worker', open:assigned(j.id, who)};
}
const between = (job, a, b) => state.messages.filter(m => m.job_id === job && [m.from, m.to].includes(a) && [m.from, m.to].includes(b));
const shownText = (m, open) => m.from === state.me || open || !m.unlocked ? m.text : null;
function moderate(user, action, text, days, flag = null) {
 if (String(text ?? '').trim().length < 3) stop('Write a short note for the record.');
 if (user === state.me) stop('You cannot moderate your own account.');
 if (['suspend','restore'].includes(action)) stop('Accounts cannot be suspended in the sample preview.');
 if (action === 'restrict' && !(days >= 1 && days <= 90)) stop('Choose 1 to 90 days.');
 if (action === 'restrict') state.pauses[user] = at(days);
 if (action === 'lift') delete state.pauses[user];
 decide(user, action, text.trim(), state.me, {flag_id:flag, until:action === 'restrict' ? at(days) : null});
 record(action + '_member', user, {note:text});
}

// ---------------------------------------------------------------- rules shared by the steps
const me = () => state.me ?? stop('Please log in first.');
const adminOnly = () => state.me === ALEX || stop('Administrators only.');
const feeFor = cents => FEES.findLast(f => cents >= f.min_cents).fee_cents;
const subFor = (user, product) => state.subs.findLast(s => s.user_id === user && s.product === product) ?? null;
const hasSub = (user, product) => subFor(user, product)?.status === 'active';
const mine = value => { const b = find('bookings', value, 'We could not find that booking.'); return [b.customer_id, b.worker_id].includes(me()) ? b : stop('We could not find that booking.'); };
const asWorker = value => { const b = mine(value); return b.worker_id === state.me ? b : stop('Only the worker can do that.'); };
const asCustomer = value => { const b = mine(value); return b.customer_id === state.me ? b : stop('Only the customer can do that.'); };
const jobOf = b => find('jobs', b.job_id);
const quoteOf = b => find('quotes', b.quote_id);
const kept = p => 1 - p.refunded_cents / p.amount_cents;
/** The worker's share after any part refund. */
const share = p => p.worker_payout_cents - Math.round(p.worker_payout_cents * p.refunded_cents / p.amount_cents);
const theirs = worker => state.bookings.filter(b => b.worker_id === worker);

function results(worker) {
 const list = theirs(worker), done = list.filter(b => b.stage === 'completed' && b.payment.refund_status !== 'refunded');
 const earnings_cents = done.filter(b => Date.parse(b.completed_at) > Date.now() - 30 * DAY && !b.payment.is_fraudulent).reduce((n, b) => n + b.payment.amount_cents - b.payment.refunded_cents, 0);
 const completed_count = list.filter(b => b.outcome === 'completed').length, eligible_count = completed_count + list.filter(b => b.outcome === 'worker_fault').length;
 const completion_bps = eligible_count ? Math.round(completed_count / eligible_count * 10000) : null;
 const earned = TIERS.findLast(t => earnings_cents >= t.min_earnings_cents && (completion_bps ?? 0) >= t.min_completion_bps).rank;
 return {tier_rank:Math.max(earned, person(worker).base_tier), tier_since:person(worker).created_at, grace_ends_at:null, earnings_cents, completion_bps, completed_count, eligible_count};
}
const rateFor = worker => Math.min(TIERS[results(worker).tier_rank - 1].commission_bps, hasSub(worker, 'worker_gold') ? 1400 : Infinity);
function setCommission(b) {
 const p = b.payment;
 p.commission_rate_bps = rateFor(b.worker_id);
 p.commission_cents = Math.round(p.amount_cents * p.commission_rate_bps / 10000);
 p.worker_payout_cents = p.amount_cents - p.commission_cents;
}
/** The order here is the order in private.payout_block. */
function payoutBlock(b) {
 const p = b.payment;
 return p.status !== 'paid' ? 'Waiting for the customer to pay' : p.refund_due ? 'A refund is on its way to the customer' : p.refund_status === 'refunded' ? 'Refunded to the customer'
  : b.stage === 'disputed' ? 'A reported problem is being reviewed' : b.stage === 'cancelled' ? 'The booking was cancelled' : b.stage === 'pending' ? 'Waiting for the worker to accept'
  : b.stage !== 'completed' ? 'Waiting for the customer to confirm the job is done' : p.is_fraudulent ? 'Flagged as fraud' : p.payout_hold ? 'On hold by TaskMate'
  : !person(b.worker_id).payouts_ready ? 'The worker has to finish their payout setup' : null;
}

function choose(quoteId, total) {
 const q = find('quotes', quoteId, 'Quote not found.'), j = find('jobs', q.job_id);
 if (j.customer_id !== me()) stop('Quote not found.');
 if (j.status !== 'open') stop('This job already has a booking.');
 if (q.status !== 'pending') stop('This quote is no longer available.');
 const full = feeFor(q.amount_cents), fee = hasSub(state.me, 'customer_plus') ? 0 : full;
 if (total != null && total !== q.amount_cents + fee) stop('The total has changed. Refresh the page to see the new price.');
 const b = {id:id(), job_id:j.id, quote_id:q.id, customer_id:j.customer_id, worker_id:q.worker_id, amount_cents:q.amount_cents, booking_fee_cents:fee, waived_cents:full - fee,
  date:[j.preferred_date ?? '', date(0)].sort().at(-1), stage:'awaiting_payment', cancelled_by:null, cancel_reason:null, outcome:null, completed_at:null, marked_done_at:null,
  payment:{id:id(), status:'pending', paid_at:null, amount_cents:q.amount_cents, booking_fee_cents:fee, refunded_cents:0, booking_fee_refunded_cents:0, refund_status:'none', refund_due:null, released_at:null, worker_sent_cents:0,
   stripe_fee_cents:0, payout_hold:null, is_fraudulent:false, reference:null, transfer_id:null, created_at:new Date().toISOString(), events:[]}};
 setCommission(b);
 state.bookings.push(b); q.status = 'accepted'; j.status = 'assigned';
 note(b, 'payment_requested', {job_cents:b.amount_cents, booking_fee_cents:fee});
 return b.id;
}
function pay(b) {
 const p = b.payment;
 if (p.status !== 'pending' || b.stage !== 'awaiting_payment') stop('This booking is not waiting for a payment.');
 // About what Stripe charges for an Australian card.
 Object.assign(p, {status:'paid', paid_at:new Date().toISOString(), reference:'sample_payment_' + state.next++, stripe_fee_cents:Math.round((p.amount_cents + p.booking_fee_cents) * .017) + 30});
 b.stage = 'pending';
 note(b, 'customer_paid', {paid_cents:p.amount_cents + p.booking_fee_cents, job_cents:p.amount_cents, booking_fee_cents:p.booking_fee_cents, commission_bps:p.commission_rate_bps, commission_cents:p.commission_cents, worker_share_cents:p.worker_payout_cents, payment:p.reference}, null);
}
function owe(b, what) {
 const p = b.payment;
 if (p.status === 'pending') { p.status = 'cancelled'; return; }
 if (p.status !== 'paid' || p.released_at) return;
 p.refund_due = what; note(b, 'refund_owed', {what});
}
function refund(b, job, fee) {
 const p = b.payment, before = p.worker_sent_cents;
 p.refunded_cents += job; p.booking_fee_refunded_cents += fee;
 p.refund_status = p.refunded_cents >= p.amount_cents ? 'refunded' : p.refunded_cents + p.booking_fee_refunded_cents ? 'partial' : 'none';
 if (job + fee) note(b, 'refunded', {cents:job + fee, total_refunded_cents:p.refunded_cents + p.booking_fee_refunded_cents}, null);
 if (before > share(p)) {
  const back = before - share(p), transfer = 'sample_transfer_' + state.next++;
  p.worker_sent_cents = share(p);
  state.transfers.push({id:transfer, booking_id:b.id, kind:'taken_back', amount_cents:back, created_at:new Date().toISOString()});
  note(b, 'taken_back_from_worker', {cents:back, transfer}, null);
 }
 return job + fee;
}
/** Sends what a decision calls for: a refund that is owed, or the worker's share once nothing stands in the way. */
function settle(b) {
 const p = b.payment;
 if (p.refund_due) {
  const all = p.refund_due === 'all'; p.refund_due = null;
  refund(b, p.amount_cents - p.refunded_cents, all ? p.booking_fee_cents - p.booking_fee_refunded_cents : 0);
  return {refunded:true};
 }
 const waiting = payoutBlock(b);
 if (waiting || p.released_at) return waiting ? {waiting} : {sentCents:p.worker_sent_cents};
 p.released_at = new Date().toISOString(); p.worker_sent_cents = share(p); p.transfer_id = 'sample_transfer_' + state.next++;
 state.transfers.push({id:p.transfer_id, booking_id:b.id, kind:'sent', amount_cents:p.worker_sent_cents, created_at:p.released_at});
 note(b, 'released', {worker_share_cents:p.worker_sent_cents}, null);
 note(b, 'sent_to_worker', {cents:p.worker_sent_cents, transfer:p.transfer_id}, null);
 return {sentCents:p.worker_sent_cents};
}
function finish(b, event) {
 setCommission(b); // The rate is set when the job is confirmed, and only then does this job count towards the next tier.
 Object.assign(b, {stage:'completed', outcome:'completed', completed_at:new Date().toISOString()});
 jobOf(b).status = 'completed'; note(b, event, {job_cents:b.amount_cents});
}
function reopen(b) {
 jobOf(b).status = 'open';
 for (const q of state.quotes) if (q.job_id === b.job_id && q.status === 'declined' && !state.bookings.some(x => x.quote_id === q.id)) q.status = 'pending';
}
function cancel(b, by, reason, outcome, stage = 'cancelled') {
 Object.assign(b, {stage, cancelled_by:by, cancel_reason:reason, outcome});
 note(b, 'booking_cancelled', {by, reason});
}

// ---------------------------------------------------------------- what the screens show
const shortName = p => { const [first, ...rest] = p.display_name.trim().split(/\s+/); return rest.length ? `${first} ${rest.at(-1)[0].toUpperCase()}.` : first; };
const visible = value => state.reviews.filter(r => r.about === value && r.status === 'visible').reverse();
const starsOf = value => { const list = visible(value); return {rating:list.length ? (list.reduce((n, r) => n + r.rating, 0) / list.length).toFixed(1) : null, review_count:list.length}; };
const reviewRow = r => ({id:r.id, rating:r.rating, comment:r.comment, hidden:r.status === 'hidden', date:r.created_at, category:jobOf(find('bookings', r.booking_id)).category, mine:r.by === state.me, reported:r.reports.some(t => t.by === state.me)});
function workerCard(value) {
 const p = person(value), rank = results(value).tier_rank, done = theirs(value).filter(b => b.stage === 'completed');
 return {...p, name:shortName(p), professional:hasSub(value, 'worker_gold'), tier_rank:rank, tier:TIERS[rank - 1].name, ...starsOf(value), completed_jobs:done.length,
  credentials:state.credentials.filter(c => c.worker_id === value && c.status !== 'declined').map(c => ({...c, seen:c.status === 'seen'}))};
}
const jobRow = j => ({...j, mine:j.customer_id === state.me, quoted:state.quotes.some(q => q.job_id === j.id && q.worker_id === state.me && q.status !== 'withdrawn'),
 quote_count:state.quotes.filter(q => q.job_id === j.id && q.status !== 'withdrawn').length, description:state.me ? j.description : null, customer:starsOf(j.customer_id)});
function bookingRow(b) {
 const p = b.payment, role = b.customer_id === state.me ? 'customer' : 'worker', other = role === 'customer' ? b.worker_id : b.customer_id, reviews = state.reviews.filter(r => r.booking_id === b.id);
 const my = reviews.find(r => r.by === state.me), other_review = reviews.find(r => r.about === state.me && r.status === 'visible');
 return {...b, role, title:jobOf(b).title, suburb:jobOf(b).suburb, total_cents:b.amount_cents + b.booking_fee_cents, other_name:shortName(person(other)), other_stars:starsOf(other), other_phone:null,
  worker_can_be_paid:person(b.worker_id).payouts_ready, can_review:b.stage === 'completed' && p.status === 'paid' && !my, my_review:my ? reviewRow(my) : null, their_review:other_review ? reviewRow(other_review) : null,
  payment:{...p, net_cents:p.worker_payout_cents, gst_cents:0, released:Boolean(p.released_at), sent_cents:p.worker_sent_cents, payout:null, card_dispute:false, failure_reason:null, receipt_url:null,
   payout_block:p.released_at ? null : payoutBlock(b)?.replace('Flagged as fraud', 'On hold by TaskMate') ?? null}};
}
const has = (text, ...fields) => !text || fields.flat().some(f => String(f ?? '').toLowerCase().includes(String(text).trim().toLowerCase()));
const total = (list, value) => Math.round(list.reduce((n, x) => n + value(x), 0));
const subPayments = s => s ? [{id:'pay-' + s.id, paid_at:s.created_at, created_at:s.created_at, plan_interval:s.plan_interval, status:'paid', period_end:s.paid_until, amount_cents:s.amount_cents}] : [];

function accounts() {
 const paid = state.bookings.filter(b => b.payment.status === 'paid'), p = paid.map(b => b.payment), released = p.filter(x => x.released_at);
 const commission = total(released, x => x.commission_cents * kept(x)), fees = total(p, x => x.booking_fee_cents), feeBack = total(p, x => x.booking_fee_refunded_cents), stripe = total(p, x => x.stripe_fee_cents);
 return {paid, p, released, commission, fees, feeBack, stripe, held:total(p.filter(x => !x.released_at), x => x.amount_cents - x.refunded_cents), sent:total(p, x => x.worker_sent_cents),
  gold:total(state.subs.filter(s => s.product === 'worker_gold'), s => s.amount_cents), plus:total(state.subs.filter(s => s.product === 'customer_plus'), s => s.amount_cents)};
}
const names = b => ({title:jobOf(b).title, customer:person(b.customer_id).display_name, worker:person(b.worker_id).display_name});
const memberRow = s => ({...s, display_name:person(s.user_id).display_name, email:person(s.user_id).email, benefits_active:s.status === 'active', livemode:false});
const LISTS = {
 accounts:() => state.profiles.map(p => ({...p, confirmed:true})),
 workers:() => state.profiles.filter(p => p.skills.length).map(p => ({...results(p.id), display_name:p.display_name, professional:hasSub(p.id, 'worker_gold'), tier:TIERS[results(p.id).tier_rank - 1].name, commission_bps:rateFor(p.id), payouts_enabled:p.payouts_ready})),
 jobs:() => state.jobs.map(j => ({...j, customer:person(j.customer_id).display_name, quotes:state.quotes.filter(q => q.job_id === j.id).length})).reverse(),
 bookings:() => state.bookings.map(b => ({...b, ...names(b), agreed_amount_cents:b.amount_cents, booking_fee_waived_cents:b.waived_cents, booking_date:b.date})).reverse(),
 disputes:() => state.disputes.map(d => { const b = find('bookings', d.booking_id), p = b.payment; return {...d, ...names(b), agreed_amount_cents:b.amount_cents, booking_fee_cents:b.booking_fee_cents, payment_status:p.status, worker_sent_cents:p.worker_sent_cents, refunded_cents:p.refunded_cents}; }).reverse(),
 payments:() => state.bookings.map(b => ({...b.payment, ...names(b), livemode:false, transaction_date:b.payment.paid_at ?? b.payment.created_at, job_id:b.job_id, customer_id:b.customer_id, worker_id:b.worker_id, stripe_payment_intent_id:b.payment.reference, gst_cents:0,
  platform_net_cents:Math.round(b.payment.commission_cents * kept(b.payment)) + b.payment.booking_fee_cents - b.payment.booking_fee_refunded_cents - b.payment.stripe_fee_cents, dispute_fee_cents:0,
  transfers:state.transfers.filter(t => t.booking_id === b.id).map(t => ({...t, date:t.created_at}))})).reverse(),
 waiting_payouts:() => state.bookings.filter(b => b.payment.status === 'paid' && !b.payment.released_at && b.payment.refund_status !== 'refunded').map(b => ({...b.payment, ...names(b), livemode:false, booking_id:b.id, owed_cents:share(b.payment), waiting_for:payoutBlock(b)})),
 transfers:() => state.transfers.map(t => ({...t, ...names(find('bookings', t.booking_id)), livemode:false})).reverse(),
 payouts:() => [],
 memberships:() => state.subs.map(memberRow).reverse(),
 membership_payments:() => state.subs.map(s => ({...memberRow(s), ...subPayments(s)[0], is_renewal:false, stripe_fee_cents:0, refunded_cents:0, stripe_invoice_id:'sample'})).reverse(),
 log:() => [...state.log].reverse()
};
const record = (action, target_id, details) => { if (String(details.note ?? '').trim().length < 3) stop('Write a short note for the record.'); state.log.push({created_at:new Date().toISOString(), admin:person(state.me).display_name, action, target_id, details}); };
const paymentOf = value => state.bookings.find(b => b.payment.id === value) ?? stop('Payment not found.');

// ---------------------------------------------------------------- the database's functions
const RPC = {
 pricing:() => ({fees:FEES, min_job_cents:2000, payments_open:true}),
 payments_are_live:() => null,
 am_i_admin:() => state.me === ALEX,
 customer_plus() { const s = subFor(me(), 'customer_plus'); return {active:hasSub(state.me, 'customer_plus'), subscription:s, payments:subPayments(s),
  saved_cents:total(state.bookings.filter(b => b.customer_id === state.me && b.payment.status === 'paid' && b.payment.refund_status !== 'refunded'), b => b.waived_cents)}; },
 browse_jobs:a => state.jobs.filter(j => j.status === 'open' && has(a.p_search, j.title, j.description, j.category) && has(a.p_area, j.suburb) && (!a.p_category || j.category === a.p_category)).reverse().map(jobRow),
 list_workers:a => state.profiles.filter(p => p.bio && p.skills.length && has(a.p_search, p.display_name.split(' ')[0], p.headline, p.skills) && has(a.p_area, p.suburb, p.service_areas)).map(p => workerCard(p.id)).sort((x, y) => y.professional - x.professional),
 job_details(a) { me(); const j = state.jobs.find(x => x.id === a.p_job); return j && (j.customer_id === state.me || j.status === 'open' || state.quotes.some(q => q.job_id === j.id && q.worker_id === state.me)) ? jobRow(j) : null; },
 worker_profile(a) {
  const p = state.profiles.find(x => x.id === a.p_worker);
  if (!p?.bio || !p.skills.length) return null;
  const done = theirs(p.id).filter(b => b.stage === 'completed').reverse();
  return {...workerCard(p.id), reviews:visible(p.id).map(reviewRow), history:done.slice(0, 20).map(b => ({category:jobOf(b).category, date:b.completed_at, rating:state.reviews.find(r => r.booking_id === b.id && r.about === p.id && r.status === 'visible')?.rating ?? null}))};
 },
 customer_profile(a) {
  const p = state.profiles.find(x => x.id === a.p_customer);
  if (!p || (p.id !== me() && !state.bookings.some(b => b.customer_id === p.id && b.worker_id === state.me))) return null;
  return {id:p.id, name:shortName(p), avatar_path:null, member_since:p.created_at, ...starsOf(p.id), completed_jobs:state.bookings.filter(b => b.customer_id === p.id && b.stage === 'completed').length, reviews:visible(p.id).map(reviewRow)};
 },
 my_bookings:() => state.bookings.filter(b => b.customer_id === me() || (b.worker_id === state.me && b.cancel_reason !== 'Not paid')).map(bookingRow).reverse(),
 job_quotes(a) {
  const j = find('jobs', a.p_job); if (j.customer_id !== me()) stop('Job not found.');
  return state.quotes.filter(q => q.job_id === j.id && q.status !== 'withdrawn').map(q => ({...q, standard_fee_cents:feeFor(q.amount_cents), booking_fee_cents:hasSub(state.me, 'customer_plus') ? 0 : feeFor(q.amount_cents), worker:workerCard(q.worker_id), can_book:person(q.worker_id).payouts_ready}))
   .sort((x, y) => y.worker.professional - x.worker.professional);
 },
 worker_dashboard() {
  const list = theirs(me()).map(b => b.payment), released = list.filter(p => p.released_at), s = subFor(state.me, 'worker_gold');
  return {tier:results(state.me), tiers:TIERS, commission_bps:rateFor(state.me), professional:hasSub(state.me, 'worker_gold'), gst_enabled:false, completion_window_days:90, overdue_days:14, history:[], subscription:s, membership_payments:subPayments(s),
   totals:{paid_cents:total(released, p => p.amount_cents - p.refunded_cents), commission_cents:total(released, p => p.commission_cents * kept(p)), gst_cents:0,
    held_cents:total(list.filter(p => p.status === 'paid' && !p.released_at && !p.refund_due), share), waiting_cents:total(list.filter(p => p.status === 'pending'), p => p.amount_cents)}};
 },
 my_quotes:() => state.quotes.filter(q => q.worker_id === me()).map(q => { const j = find('jobs', q.job_id); return {...q, job_title:j.title, suburb:j.suburb, job_status:j.status}; }).reverse(),
 my_credentials:() => state.credentials.filter(c => c.worker_id === me()).map(c => ({...c, expired:Boolean(c.expires_on && c.expires_on < date(0))})),
 save_credential(a) {
  let c = a.p_id ? state.credentials.find(x => x.id === a.p_id && x.worker_id === me()) ?? stop('We could not find that detail.') : null;
  if (!c) { c = {id:id(), worker_id:me(), document_path:null}; state.credentials.push(c); }
  Object.assign(c, {kind:a.p_kind, title:a.p_title.trim(), issuer:a.p_issuer.trim() || null, reference:a.p_reference.trim() || null, expires_on:a.p_expires, status:'added', review_note:null});
  return null;
 },
 remove_credential(a) { state.credentials = state.credentials.filter(c => c.id !== a.p_id || c.worker_id !== me()); return null; },

 submit_quote(a) {
  const j = find('jobs', a.p_job, 'This job is no longer available.');
  if (j.status !== 'open') stop('This job is no longer open.');
  if (j.customer_id === me()) stop('You cannot quote on your own job.');
  if (!(a.p_amount_cents >= 2000)) stop('The lowest price is $20.');
  const old = state.quotes.find(q => q.job_id === j.id && q.worker_id === state.me);
  if (old?.status === 'declined') stop('The customer declined your quote on this job.');
  if (old) Object.assign(old, {amount_cents:a.p_amount_cents, message:a.p_message, status:'pending'});
  else state.quotes.push({id:id(), job_id:j.id, worker_id:state.me, amount_cents:a.p_amount_cents, message:a.p_message, status:'pending', created_at:new Date().toISOString()});
 },
 send_quote(a) {
  const j = find('jobs', a.p_job, 'This job is no longer available.'), reasons = wrong(a.p_message);
  if (reasons.length) return blocked(j.customer_id, j.id, 'quote', a.p_message.trim(), reasons);
  RPC.submit_quote(a); return {status:'sent'};
 },
 check_public_text(a) {
  for (const text of a.p_fields) { const reasons = wrong(text); if (reasons.length) return blocked(null, a.p_job ?? null, a.p_source, text, reasons); }
  return {status:'ok'};
 },
 send_message(a) {
  const text = String(a.p_text ?? '').trim(), {j, worker, other, open} = pair(a.p_job, a.p_worker), closed = chatClosed(j, worker);
  if (!text || text.length > 2000) stop('Write a message of up to 2,000 characters.');
  if (closed) stop(closed);
  if (pausedUntil(state.me)) return {status:'paused', until:pausedUntil(state.me)};
  const reasons = wrong(text, open);
  if (reasons.length) return blocked(other, j.id, 'message', text, reasons, open);
  const m = {id:id(), job_id:j.id, from:state.me, to:other, text, unlocked:open, read:false, at:new Date().toISOString()};
  state.messages.push(m); return {status:'sent', id:m.id};
 },
 conversation(a) {
  const {j, worker, other, role, open} = pair(a.p_job, a.p_worker), list = between(j.id, state.me, other);
  for (const m of list) if (m.to === state.me) m.read = true;
  return {job_id:j.id, title:j.title, worker_id:worker, role, other_name:shortName(person(other)), unlocked:open, closed:chatClosed(j, worker), paused_until:pausedUntil(state.me), contact:open ? {} : null,
   messages:list.map(m => ({id:m.id, mine:m.from === state.me, at:m.at, text:shownText(m, open)}))};
 },
 my_conversations() {
  const seen = new Map();
  for (const m of state.messages) if ([m.from, m.to].includes(me())) { const other = m.from === state.me ? m.to : m.from; seen.set(m.job_id + other, {job:find('jobs', m.job_id), other}); }
  return [...seen.values()].map(({job:j, other}) => {
   const list = between(j.id, state.me, other), last = list.at(-1), role = j.customer_id === state.me ? 'customer' : 'worker', worker_id = role === 'customer' ? other : state.me, open = assigned(j.id, worker_id);
   return {job_id:j.id, title:j.title, worker_id, role, other_name:shortName(person(other)), unread:list.filter(m => m.to === state.me && !m.read).length, at:last.at, unlocked:open, last:shownText(last, open)?.slice(0, 140) ?? null, last_mine:last.from === state.me};
  }).sort((a, b) => b.at.localeCompare(a.at));
 },
 my_notices() {
  const mineNow = state.messages.filter(m => m.to === state.me && !m.read), customer = mineNow.filter(m => find('jobs', m.job_id).customer_id === state.me).length;
  return {unread_customer:customer, unread_worker:mineNow.length - customer, suspended:false, paused_until:pausedUntil(state.me), warnings:state.actions.filter(a => a.user_id === state.me && a.action === 'warn' && !a.seen_at).map(a => ({id:a.id, note:a.note, at:a.created_at}))};
 },
 read_warning(a) { const w = state.actions.find(x => x.id === a.p_id && x.user_id === me()); if (w) w.seen_at = new Date().toISOString(); },
 withdraw_quote(a) { const q = find('quotes', a.p_quote); if (q.worker_id !== me() || q.status !== 'pending') stop('This quote can no longer be withdrawn.'); q.status = 'withdrawn'; },
 cancel_job(a) {
  const j = find('jobs', a.p_job); if (j.customer_id !== me() || j.status !== 'open') stop('This job can no longer be cancelled.');
  j.status = 'cancelled'; for (const q of state.quotes) if (q.job_id === j.id && q.status === 'pending') q.status = 'declined';
 },
 choose_quote:a => choose(a.p_quote, a.p_total_cents),
 respond_to_booking(a) {
  const b = asWorker(a.p_booking); if (b.stage !== 'pending') stop('This job is no longer waiting for your answer.');
  if (!a.p_accept) { cancel(b, 'worker', 'Declined before accepting', 'excluded'); quoteOf(b).status = 'withdrawn'; owe(b, 'all'); return reopen(b); }
  if (a.p_date && (a.p_date < date(-1) || a.p_date > date(60))) stop('Choose a date in the next 60 days.');
  b.stage = 'confirmed'; b.date = a.p_date ?? b.date; note(b, 'worker_accepted');
  for (const q of state.quotes) if (q.job_id === b.job_id && q.status === 'pending') q.status = 'declined';
 },
 start_booking(a) { const b = asWorker(a.p_booking); if (b.stage !== 'confirmed') stop('This job cannot be started.'); b.stage = jobOf(b).status = 'in_progress'; note(b, 'work_started'); },
 mark_booking_done(a) { const b = asWorker(a.p_booking); if (b.stage !== 'in_progress') stop('Start the job first.'); b.stage = 'awaiting_confirmation'; b.marked_done_at = new Date().toISOString(); note(b, 'worker_marked_done'); },
 confirm_booking_done(a) { const b = asCustomer(a.p_booking); if (b.stage !== 'awaiting_confirmation') stop('This job is not waiting to be confirmed.'); finish(b, 'customer_authorised_release'); },
 cancel_booking(a) {
  const b = mine(a.p_booking), by = b.worker_id === state.me ? 'worker' : 'customer';
  if (b.stage === 'awaiting_payment' && by === 'customer') { cancel(b, by, 'Not paid', 'excluded'); b.payment.status = 'cancelled'; quoteOf(b).status = 'pending'; jobOf(b).status = 'open'; return; }
  if (!['pending','confirmed','in_progress'].includes(b.stage)) stop('This booking can no longer be cancelled. Report a problem instead.');
  if (by === 'customer' && b.stage === 'in_progress') stop('Work has started, so this cannot be cancelled here. Choose “Report a problem” and TaskMate will work out a fair refund.');
  const fault = b.stage !== 'pending' && (by === 'worker' || a.p_reason_code === 'worker_unavailable'), again = b.stage === 'pending' || fault;
  cancel(b, by, a.p_reason_code + (a.p_note?.trim() ? ': ' + a.p_note.trim() : ''), fault ? 'worker_fault' : 'excluded');
  quoteOf(b).status = by === 'worker' ? 'withdrawn' : 'declined';
  // The booking fee is kept only when a worker had accepted and the customer then changed their mind.
  owe(b, again ? 'all' : 'job');
  if (again) reopen(b); else jobOf(b).status = 'cancelled';
 },
 open_dispute(a) {
  const b = mine(a.p_booking); if (!['confirmed','in_progress','awaiting_confirmation','completed'].includes(b.stage)) stop('A problem cannot be reported on this booking.');
  state.disputes.push({id:id(), booking_id:b.id, reason:a.p_reason, opened_by:b.customer_id === state.me ? 'customer' : 'worker', created_at:new Date().toISOString(), status:'open', resolution:null, resolution_note:null});
  b.stage = jobOf(b).status = 'disputed'; note(b, 'problem_reported');
 },
 leave_review(a) {
  const b = mine(a.p_booking); if (!bookingRow(b).can_review) stop('You cannot review this booking.');
  state.reviews.push({id:id(), booking_id:b.id, by:state.me, about:state.me === b.customer_id ? b.worker_id : b.customer_id, rating:a.p_rating, comment:a.p_comment?.trim() || null, status:'visible', created_at:new Date().toISOString(), reports:[], decisions:[]});
 },
 report_review(a) { find('reviews', a.p_review).reports.push({by:me(), reason:a.p_reason, details:a.p_details, status:'open', date:new Date().toISOString()}); },

 admin_overview() {
  adminOnly(); const x = accounts(), jobs = status => state.jobs.filter(j => j.status === status).length, refunded = x.p.filter(p => p.refunded_cents + p.booking_fee_refunded_cents);
  const count = product => new Set(state.subs.filter(s => s.product === product && s.status === 'active').map(s => s.user_id)).size, workers = LISTS.workers();
  return {settings:{stripe_livemode:false, gst_enabled:false, gst_rate_bps:1000}, fees:FEES, customers:new Set(state.jobs.map(j => j.customer_id)).size, workers:workers.length, active_workers:new Set(state.quotes.map(q => q.worker_id)).size,
   professional_members:count('worker_gold'), plus_members:count('customer_plus'), membership_revenue_cents:x.gold + x.plus, plus_revenue_cents:x.plus, commission_revenue_cents:x.commission, commission_gst_cents:0,
   refund_cents:total(refunded, p => p.refunded_cents + p.booking_fee_refunded_cents), refund_count:refunded.length, failed_payments:0, open_jobs:jobs('open'), completed_jobs:jobs('completed'), cancelled_jobs:jobs('cancelled'), open_disputes:state.disputes.filter(d => d.status === 'open').length,
   renewals_due_30d:state.subs.filter(s => s.status === 'active' && !s.cancel_at_period_end && Date.parse(s.current_period_end) < Date.now() + 30 * DAY).length, renewals_paid_30d:0, membership_cancellations:state.subs.filter(s => s.cancel_at_period_end).length,
   tiers:TIERS.map(t => ({name:t.name, commission_bps:t.commission_bps, workers:workers.filter(w => w.tier_rank === t.rank).length}))};
 },
 admin_money() { adminOnly(); const x = accounts(); return {commission_cents:x.commission, booking_fee_cents:x.fees - x.feeBack, stripe_fee_cents:x.stripe, payout_cost_cents:0, net_cents:x.commission + x.fees - x.feeBack - x.stripe, owed_back_cents:0, held_cents:x.held, needs_attention:0}; },
 admin_list(a) { adminOnly(); return LISTS[a.p_kind]().filter(r => has(a.p_search, r.title, r.display_name, r.email, r.customer, r.worker)); },
 admin_payment_history(a) {
  adminOnly(); const b = paymentOf(a.p_payment), who = value => !value ? 'TaskMate and Stripe, automatically' : `${person(value).display_name} (${value === b.customer_id ? 'customer' : value === b.worker_id ? 'worker' : 'administrator'})`;
  return b.payment.events.map(e => ({...e, details:Object.fromEntries(Object.entries(e.details).filter(([, v]) => v != null)), by:who(e.by)}));
 },
 admin_hold_payout(a) { adminOnly(); const b = paymentOf(a.p_payment); if (b.payment.released_at) stop('The worker has already been paid.'); record(a.p_hold ? 'hold_payout' : 'lift_hold', a.p_payment, {note:a.p_note}); b.payment.payout_hold = a.p_hold ? a.p_note : null; note(b, a.p_hold ? 'put_on_hold' : 'hold_lifted', {note:a.p_hold ? a.p_note : null}); },
 admin_flag_payment(a) { adminOnly(); const b = paymentOf(a.p_payment); record(a.p_fraud ? 'flag_fraud' : 'clear_fraud', a.p_payment, {note:a.p_note}); b.payment.is_fraudulent = a.p_fraud; note(b, a.p_fraud ? 'flagged_as_fraud' : 'fraud_flag_cleared'); },
 admin_resolve_dispute(a) {
  adminOnly(); const d = find('disputes', a.p_dispute), b = find('bookings', d.booking_id); if (d.status !== 'open') stop('This dispute is already resolved.');
  record('resolve_dispute', d.id, {resolution:a.p_resolution, note:a.p_note});
  Object.assign(d, {status:'resolved', resolution:a.p_resolution, resolution_note:a.p_note});
  if (a.p_resolution === 'completed') return finish(b, 'problem_settled');
  note(b, 'problem_settled');
  Object.assign(b, {stage:'cancelled', cancelled_by:'admin', cancel_reason:'Dispute resolved', outcome:a.p_resolution}); jobOf(b).status = 'cancelled';
  owe(b, a.p_resolution === 'worker_fault' ? 'all' : 'job');
 },
 admin_confirm_done(a) { adminOnly(); const b = find('bookings', a.p_booking); record('confirm_done', b.id, {note:a.p_note}); finish(b, 'administrator_confirmed_done'); },
 admin_set_cancellation_outcome(a) { adminOnly(); record('change_outcome', a.p_booking, {outcome:a.p_outcome, note:a.p_note}); find('bookings', a.p_booking).outcome = a.p_outcome; },
 admin_reviews(a) {
  adminOnly();
  return state.reviews.filter(r => a.p_view === 'all' || (a.p_view === 'hidden' ? r.status === 'hidden' : r.reports.some(t => t.status === 'open'))).map(r => { const b = find('bookings', r.booking_id);
   return {...r, ...names(b), reviewer:person(r.by).display_name, reviewer_role:r.by === b.customer_id ? 'customer' : 'worker', reviewee:person(r.about).display_name, agreed_amount_cents:b.amount_cents, stage:b.stage, completed_at:b.completed_at, reports:r.reports.map(t => ({...t, by:person(t.by).display_name}))}; })
   .filter(r => has(a.p_search, r.title, r.reviewer, r.reviewee)).reverse();
 },
 admin_moderate_review(a) {
  adminOnly(); const r = find('reviews', a.p_review); record(a.p_action + '_review', r.id, {note:a.p_note});
  if (a.p_action !== 'keep') r.status = a.p_action === 'hide' ? 'hidden' : 'visible';
  if (a.p_action !== 'restore') for (const t of r.reports) t.status = 'closed';
  r.decisions.push({date:new Date().toISOString(), action:a.p_action, note:a.p_note});
 },
 admin_moderation(a) {
  adminOnly();
  const count = (user, test) => state.flags.filter(f => f.sender_id === user && !['approved','dismissed'].includes(f.status) && test(f)).length, warned = user => state.actions.filter(x => x.user_id === user && x.action === 'warn').length;
  if (a.p_view === 'people') return state.profiles.filter(p => count(p.id, () => true) || warned(p.id)).map(p => ({id:p.id, display_name:p.display_name, email:p.email, suspended:false, warnings:warned(p.id), blocked_30d:count(p.id, f => f.blocked), payment_attempts:count(p.id, f => f.reasons.includes('bank')),
   cancelled_after_contact:0, last_at:state.flags.findLast(f => f.sender_id === p.id)?.created_at ?? null, paused_until:pausedUntil(p.id), repeat_offender:count(p.id, f => f.blocked) >= 3 || warned(p.id) >= 2})).filter(p => has(a.p_search, p.display_name, p.email));
  if (a.p_view === 'history') return state.actions.map(x => ({...x, member:person(x.user_id).display_name, admin:x.admin_id ? person(x.admin_id).display_name : null, reasons:state.flags.find(f => f.id === x.flag_id)?.reasons ?? null})).filter(x => has(a.p_search, x.member, x.note)).reverse();
  return state.flags.filter(f => a.p_view === 'all' || f.status === 'open').map(f => ({...f, sender:person(f.sender_id).display_name, sender_email:person(f.sender_id).email, sender_role:f.job_id ? find('jobs', f.job_id).customer_id === f.sender_id ? 'customer' : 'worker' : null,
   recipient:f.recipient_id ? person(f.recipient_id).display_name : null, job:f.job_id ? find('jobs', f.job_id).title : null, suspended:false, paused_until:pausedUntil(f.sender_id), warnings:warned(f.sender_id), blocked_30d:count(f.sender_id, x => x.blocked),
   reviewed_by:f.reviewed_by ? person(f.reviewed_by).display_name : null, actions:state.actions.filter(x => x.flag_id === f.id).map(x => ({action:x.action, note:x.note}))})).filter(f => has(a.p_search, f.sender, f.recipient, f.job, f.body)).reverse();
 },
 admin_review_flag(a) {
  adminOnly(); const f = find('flags', a.p_flag); if (f.status !== 'open') stop('This item has already been reviewed.');
  if (['approve','dismiss'].includes(a.p_action)) { record(a.p_action + '_flagged_text', f.id, {note:a.p_note}); decide(f.sender_id, a.p_action, a.p_note, state.me, {flag_id:f.id}); }
  else moderate(f.sender_id, a.p_action, a.p_note, a.p_days, f.id);
  if (a.p_action === 'approve' && f.source === 'message') state.messages.push({id:id(), job_id:f.job_id, from:f.sender_id, to:f.recipient_id, text:f.body, unlocked:false, read:false, at:new Date().toISOString()});
  Object.assign(f, {status:{approve:'approved', dismiss:'dismissed'}[a.p_action] ?? 'actioned', reviewed_by:state.me, reviewed_at:new Date().toISOString()});
 },
 admin_moderate_member(a) { adminOnly(); moderate(a.p_user, a.p_action, a.p_note, a.p_days); },
 admin_member(a) {
  adminOnly(); const p = person(a.p_user);
  return {id:p.id, name:p.display_name, email:p.email, phone:p.phone, suburb:p.suburb, state:p.state, business_name:null, abn:p.abn, joined:p.created_at, suspended:false, paused_until:pausedUntil(p.id), payouts_ready:p.payouts_ready,
   history:state.actions.filter(x => x.user_id === p.id).map(x => ({action:x.action, note:x.note, at:x.created_at, until:x.until, admin:x.admin_id ? person(x.admin_id).display_name : null})).reverse()};
 },
 admin_credentials(a) { adminOnly(); return state.credentials.filter(c => a.p_view === 'all' || (c.document_path && c.status === 'added')).map(c => ({...c, worker:person(c.worker_id).display_name})).filter(c => has(a.p_search, c.title, c.worker)); },
 admin_reconciliation(a) {
  adminOnly();
  const day = value => new Date(value).toLocaleDateString('en-CA', {timeZone:'Australia/Brisbane'}), within = value => value && day(value) >= a.p_from && day(value) <= a.p_to;
  const all = state.bookings, subs = state.subs; let x;
  try { state.bookings = all.filter(b => within(b.payment.paid_at)); state.subs = subs.filter(s => within(s.created_at)); x = accounts(); } finally { state.bookings = all; state.subs = subs; }
  const job = total(x.p, p => p.amount_cents), back = total(x.p, p => p.refunded_cents), earned = total(x.released, share);
  return {livemode:false, payments:x.p.length, customers_paid_cents:job + x.fees, job_cents:job, booking_fee_cents:x.fees, job_refunded_cents:back, booking_fee_refunded_cents:x.feeBack, commission_cents:x.commission, gst_cents:0, worker_earned_cents:earned, worker_sent_cents:x.sent,
   held_cents:x.held, with_bank_cents:0, stripe_fee_cents:x.stripe, dispute_fee_cents:0, gold_cents:x.gold, plus_cents:x.plus, membership_refunded_cents:0, membership_stripe_fee_cents:0, platform_cents:x.commission + x.fees - x.feeBack + x.gold + x.plus - x.stripe,
   difference_cents:job + x.fees - back - x.feeBack - x.commission - earned - x.held - (x.fees - x.feeBack), problems:[]};
 }
};

// ---------------------------------------------------------------- the payment endpoints
const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
/** Stands in for a page on Stripe's website. There is nowhere to type a card number, so nobody can enter a real one. */
const stripePage = (title, lines, yes) => new Promise(done => {
 const box = document.createElement('div');
 box.className = 'modal'; box.id = 'samplepage'; box.style.zIndex = 60;
 box.innerHTML = `<div class="modalbox" role="dialog" aria-modal="true" aria-label="${escape(title)}"><span class="tag">SAMPLE, NOT STRIPE</span><h2>${escape(title)}</h2>${lines.map(l => `<p>${escape(l)}</p>`).join('')}<button class="btn" data-answer="1">${escape(yes)}</button><button class="btn secondary" data-answer="">Go back</button></div>`;
 box.addEventListener('click', event => { const button = event.target.closest('[data-answer]'); if (!button) return; box.remove(); done(Boolean(button.dataset.answer)); });
 document.body.append(box); box.querySelector('button').focus();
});
const PLANS = {month:[17900, 30], year:[179000, 365], plus:[8000, 365]};
const API = {
 async 'jobs/pay'(a) {
  const b = asCustomer(a.bookingId), sum = b.amount_cents + b.booking_fee_cents;
  if (b.stage !== 'awaiting_payment') stop('This booking is not waiting for a payment.');
  if (a.totalCents !== sum) stop('The total has changed. Refresh the page to see the new price.');
  save(); // The quote stays chosen if this page is closed.
  if (!await stripePage(`Pay ${dollars(sum)}`, ['On the real website this is Stripe’s secure card page. No card is asked for or charged here.', `${dollars(b.amount_cents)} job price and ${dollars(b.booking_fee_cents)} booking fee, paid in full now.`], 'Pretend to pay')) return {url:'/?payment=cancelled#bookings/customer'};
  pay(b); return {url:`/?payment=success&booking=${b.id}#bookings/customer`};
 },
 'jobs/confirm':a => ({status:asCustomer(a.bookingId).payment.status}),
 'jobs/settle':a => settle(mine(a.bookingId)),
 'payouts/status':() => ({ready:person(me()).payouts_ready, started:false}),
 async 'payouts/start'() {
  me();
  if (await stripePage('Set up payouts', ['On the real website Stripe asks for identity and bank details here. Nothing is asked for in this preview.'], 'Pretend to finish')) person(state.me).payouts_ready = true;
  return {url:'/?payouts=return#dashboard'};
 },
 async 'membership/checkout'(a) {
  const plus = a.product === 'customer_plus', product = plus ? 'customer_plus' : 'worker_gold', [amount_cents, days] = PLANS[plus ? 'plus' : a.interval], page = plus ? 'plus' : 'membership';
  if (hasSub(me(), product)) stop('You already have this membership.');
  if (!await stripePage(`Pay ${dollars(amount_cents)} per ${a.interval}`, ['On the real website this is Stripe’s secure card page. No card is asked for or charged here.'], 'Pretend to pay')) return {url:`/?membership=cancelled#${page}`};
  state.subs.push({id:id(), user_id:state.me, product, plan_interval:a.interval, status:'active', paid_until:at(days), current_period_end:at(days), cancel_at_period_end:false, created_at:new Date().toISOString(), amount_cents});
  return {url:`/?membership=success#${page}`};
 },
 'membership/confirm':() => ({}),
 'membership/cancel'(a) { subFor(me(), a.product).cancel_at_period_end = true; return {ended:false}; },
 'membership/resume'(a) { subFor(me(), a.product).cancel_at_period_end = false; return {}; },
 'admin/payments/settle'(a) { adminOnly(); return settle(find('bookings', a.bookingId)); },
 'admin/payments/refund-job'(a) {
  adminOnly(); const b = a.bookingId ? find('bookings', a.bookingId) : paymentOf(a.paymentId), p = b.payment, left = p.amount_cents - p.refunded_cents, cents = a.amountCents ?? left;
  if (cents < 0 || cents > left) stop(`You can refund up to ${dollars(left)} of the job price.`);
  if (a.alreadyRefundedCents != null && a.paymentId && a.alreadyRefundedCents !== p.refunded_cents + p.booking_fee_refunded_cents) stop('This payment changed. Refresh the page and try again.');
  return {cents:refund(b, cents, a.includeBookingFee ? p.booking_fee_cents - p.booking_fee_refunded_cents : 0), confirmed:true};
 },
 'admin/payments/cancel-membership'(a) { adminOnly(); find('subs', a.subscriptionId).cancel_at_period_end = true; return {ended:false}; }
};
const MISSING = 'This part needs the real website, so it is not in the sample preview.';
export async function api(path, body) {
 if (!Object.hasOwn(API, path)) throw new Error(MISSING);
 try { return structuredClone(await API[path](body)); } finally { save(); }
}

// ---------------------------------------------------------------- the parts of the Supabase library the pages use
const answer = async run => {
 const before = JSON.stringify(state); // Like the database, a step that is refused changes nothing.
 try { const data = structuredClone(run() ?? null); save(); return {data, error:null}; }
 catch (error) { state = JSON.parse(before); if (error.code !== 'P0001') console.error(error); return {data:null, error}; }
};
const TABLES = {profiles:() => state.profiles, jobs:() => state.jobs.map(j => ({...j, quotes:state.quotes.filter(q => q.job_id === j.id).map(q => ({status:q.status}))})), quotes:() => state.quotes,
 professional_subscriptions:() => state.subs, achievement_tiers:() => TIERS, worker_payouts:() => []};
function from(table) {
 const where = []; let change = null, added = null, one = false, sort = null, most = Infinity;
 const run = () => {
  if (added) {
   const row = {id:id(), customer_id:me(), status:'open', created_at:new Date().toISOString(), ...added};
   state[table].push(row); return one ? row : [row];
  }
  const match = r => where.every(([k, v]) => r[k] === v);
  if (change) for (const r of state[table].filter(match)) { if (![r.id, r.customer_id].includes(me())) stop('You do not have permission to do that.'); Object.assign(r, change); }
  let rows = TABLES[table]().filter(match);
  if (sort) rows = [...rows].sort((a, b) => (a[sort[0]] < b[sort[0]] ? -1 : a[sort[0]] > b[sort[0]] ? 1 : 0) * (sort[1] ? 1 : -1));
  return one ? rows[0] ?? null : rows.slice(0, most);
 };
 const query = {select:() => query, eq:(k, v) => { where.push([k, v]); return query; }, order:(k, o) => { sort = [k, o?.ascending !== false]; return query; }, limit:n => { most = n; return query; },
  insert:row => { added = row; return query; }, update:row => { change = row; return query; }, single:() => { one = true; return query; }, maybeSingle:() => { one = true; return query; },
  then:(done, failed) => answer(run).then(done, failed)};
 return query;
}
const noFiles = async () => ({data:null, error:{code:'P0001', message:'Photos and documents cannot be added in the sample preview.'}});
export const db = {
 from,
 rpc:(name, args = {}) => answer(() => Object.hasOwn(RPC, name) ? RPC[name](args) : stop(MISSING)),
 storage:{from:() => ({list:async () => ({data:[], error:null}), remove:async () => ({data:[], error:null}), upload:noFiles, createSignedUrl:noFiles, createSignedUrls:noFiles})},
 auth:{
  async getSession() { const p = state.profiles.find(x => x.id === state.me); return {data:{session:p ? {access_token:'', user:{id:p.id, email:p.email, user_metadata:{}}} : null}}; },
  onAuthStateChange() {},
  async signOut() { state.me = null; save(); bar(); return {error:null}; }
 }
};

// ---------------------------------------------------------------- the strip at the top of every page
const choices = kind => PEOPLE.map(([who, label]) => `<button class="btn ${kind}" data-sample="${who}"${state.me === who ? ' aria-pressed="true"' : ''}>${label}</button>`).join('');
/** Shown instead of the login and sign up forms, so nobody types a real password into a preview. */
export const picker = () => `<h2>Choose who to be</h2><p>This preview has sample people instead of real accounts. No email address or password is needed.</p><p>${choices('')}</p>`;
let strip = null;
function bar() {
 if (!strip) { strip = document.createElement('div'); strip.id = 'samplebar'; strip.className = 'testmode samplebar'; document.body.prepend(strip); }
 strip.innerHTML = `<div><strong>Preview with sample data.</strong> No real people, jobs or money. Look around as:</div><div>${choices('small secondary')}<button class="btn small secondary" data-sample="reset">Start again</button></div>`;
}
document.addEventListener('click', event => {
 const button = event.target.closest('[data-sample]');
 if (!button) return;
 const who = PEOPLE.find(p => p[0] === button.dataset.sample), go = who?.[2] ?? '/';
 if (who) state.me = who[0]; else seed();
 save();
 // A new part after "#" alone does not load the page again, so that is asked for separately.
 const same = go.includes('#') && location.pathname === '/' && !location.search;
 location.href = go;
 if (same) location.reload();
});

try { state = JSON.parse(sessionStorage.getItem(KEY)); } catch { /* Start fresh. */ }
if (!state?.profiles) { seed(); save(); }
bar();
