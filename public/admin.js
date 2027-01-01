// The database and the server check administrator access on every request.
// This page only displays what they return.
import { $, api, BEHIND, closeModal, day, db, demo, esc, formEnd, listen, money, openModal, percent, rpc, say, unavailable } from './lib.js';

const TABS = [['overview','Overview'],['accounts','Accounts'],['workers','Workers'],['jobs','Jobs'],['bookings','Bookings'],['disputes','Disputes'],
 ['reviews','Reviews'],['moderation','Moderation'],['documents','Worker documents'],['payments','Job payments'],['waiting_payouts','Payout eligibility'],['transfers','Transfers'],['payouts','Bank payouts'],
 ['memberships','Memberships'],['membership_payments','Membership payments'],['reports','Reports'],['settings','Settings'],['log','Activity log']];
let search = '', which = 0;
// These lists have their own database functions and a choice of what to show.
const VIEWS = {reviews:['admin_reviews', [['reported','Reported'],['hidden','Hidden'],['all','All reviews']]],
 moderation:['admin_moderation', [['open','To review'],['all','Everything'],['people','People'],['history','Decisions']]],
 documents:['admin_credentials', [['waiting','Waiting to be looked at'],['all','All details']]]};
const REASONS = {abusive:'Abusive', fraudulent:'Fake or dishonest', inappropriate:'Inappropriate', private_details:'Private details'};
const FLAGS = {phone:'Phone number', email:'Email address', link:'Website link', social:'Social media or app', advertising:'Advertising', bank:'Payment details', bypass:'Paying or booking outside TaskMate', hidden:'Hidden contact details', cancelled_after_contact:'Cancelled after contact details were shared'};
const SOURCE = {message:'Message', quote:'Quote', job:'Job post', profile:'Profile', cancellation:'Cancelled booking'};
const DECISION = {approve:'Allowed', dismiss:'No action', warn:'Warned', restrict:'Messages paused', auto_restrict:'Messages paused automatically', lift:'Pause lifted', suspend:'Suspended', restore:'Restored'};
const when = value => value ? new Date(value).toLocaleString('en-AU', {day:'numeric', month:'short', year:'numeric', hour:'numeric', minute:'2-digit'}) : '';
// Document addresses are looked up here instead of being placed in the page.
let rowsShown = [];

const tag = (text, kind = '') => `<span class="tag ${kind}">${esc(text)}</span>`;
const words = text => { const t = String(text ?? '').replaceAll('_', ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
// What Stripe's words mean for the member.
const MEMBERSHIP = {active:['Active','green'], trialing:['Active','green'], past_due:['Payment overdue, Stripe is retrying','red'], unpaid:['Payment failed','red'],
 paused:['Paused','grey'], incomplete:['First payment not finished','grey'], incomplete_expired:['First payment never finished','grey'], canceled:['Ended','grey']};
const ENDED = ['canceled', 'incomplete_expired'], OVERDUE = ['past_due', 'unpaid', 'paused', 'incomplete'];
const membershipTag = m => tag(...(MEMBERSHIP[m.status] ?? [words(m.status), 'grey']));
const plan = m => m.plan_interval === 'year' ? 'Annual' : 'Monthly';
const PRODUCT = {worker_gold:'Worker Gold', customer_plus:'Customer Plus'};
const nextStep = m => ENDED.includes(m.status) ? `Ended ${day(m.canceled_at)}` : OVERDUE.includes(m.status) ? 'Stripe may still charge the card' : m.cancel_at_period_end ? `Ends ${day(m.current_period_end)}, will not be charged again` : `Renews ${day(m.current_period_end)}`;
const SUSPENDED = tag('Account suspended', 'red');
const mode = row => row.livemode === false ? ' ' + tag('Test', 'grey') : '';
const button = (action, label, row, kind = 'secondary', extra = '') => `<button class="btn small ${kind}" data-action="${action}" data-id="${esc(row.id)}" ${extra}>${label}</button>`;
const stat = (label, value, note = '') => `<div class="box"><div class="muted">${label}</div><div class="big">${value}</div>${note ? `<div class="meta">${note}</div>` : ''}</div>`;

function table(columns, rows) {
 if (!rows.length) return '<div class="empty">Nothing to show.</div>';
 return `<div class="tablewrap"><table><thead><tr>${columns.map(c => `<th class="${c[2] || ''}">${c[0]}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(r => `<tr>${columns.map(c => `<td class="${c[2] || ''}">${c[1](r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

const LISTS = {
 accounts:[
  ['Name', r => `${esc(r.display_name)}<div class="meta">${esc(r.email)}</div>`], ['Type', r => ({customer:'Customer',worker:'Worker',both:'Customer and worker'})[r.role]],
  ['Phone', r => esc(r.phone || '–')], ['Suburb', r => esc(r.suburb || '–')], ['Joined', r => day(r.created_at)],
  ['Status', r => r.suspended_at ? tag('Suspended', 'red') : r.confirmed ? tag('Active', 'green') : tag('Email not confirmed', 'grey')],
  ['Memberships', r => r.memberships.map(m => `<strong>${PRODUCT[m.product]}</strong> ${membershipTag(m)}<div class="meta">${plan(m)}. ${nextStep(m)}</div>${mode(m)}`).join('') || 'None'],
  ['', r => button('askSuspend', r.suspended_at ? 'Restore' : 'Suspend', r, r.suspended_at ? 'secondary' : 'danger', `data-on="${r.suspended_at ? '' : '1'}" data-name="${esc(r.display_name)}"`) + button('member', 'Details', r)]
 ],
 workers:[
  ['Worker', r => `${esc(r.display_name)}${r.professional ? '<br>' + tag('★ Professional Gold', 'gold') : ''}`],
  ['Free tier', r => `${esc(r.tier)}${r.grace_ends_at ? `<div class="meta">Grace until ${day(r.grace_ends_at)}</div>` : ''}`], ['Commission', r => percent(r.commission_bps), 'num'],
  ['30-day earnings', r => money(r.earnings_cents), 'num'], ['Completion', r => `${percent(r.completion_bps)}<div class="meta">${r.completed_count} of ${r.eligible_count}</div>`, 'num'],
  ['Payouts', r => r.payouts_enabled ? tag('Ready', 'green') : tag('Not set up', 'grey')]
 ],
 jobs:[
  ['Posted', r => day(r.created_at)], ['Job', r => `${esc(r.title)}<div class="meta">${esc(r.id)}</div>`], ['Category', r => esc(r.category)], ['Suburb', r => esc(r.suburb)], ['Customer', r => esc(r.customer)],
  ['Budget', r => money(r.budget_cents), 'num'], ['Quotes', r => r.quotes, 'num'], ['Status', r => tag(words(r.status), r.status === 'completed' ? 'green' : r.status === 'disputed' ? 'red' : 'grey')]
 ],
 waiting_payouts:[
  ['Paid', r => day(r.paid_at) + mode(r)], ['Job', r => `${esc(r.title)}<div class="meta">${esc(r.customer)} → ${esc(r.worker)}</div>`],
  ['Job price', r => `${money(r.amount_cents)}${r.refunded_cents ? `<div class="meta">${money(r.refunded_cents)} refunded</div>` : ''}`, 'num'], ['Commission', r => `${money(r.commission_cents)}<div class="meta">${percent(r.commission_rate_bps)}</div>`, 'num'],
  ['Worker gets', r => money(r.owed_cents), 'num'],
  ['Waiting for', r => `${r.waiting_for ? esc(r.waiting_for) : tag('Ready to send', 'green')}${r.payout_hold ? `<div class="meta">Your note: ${esc(r.payout_hold)}</div>` : ''}${r.attention ? `<div class="error">${esc(r.attention)}</div>` : ''}${Date.now() - Date.parse(r.paid_at) > 75 * 864e5 ? '<div class="error">Held for more than 75 days. Stripe allows 90. Settle this now.</div>' : ''}`],
  ['', r => (r.waiting_for && !r.refund_due ? '' : button('settle', r.refund_due ? 'Send refund now' : 'Send now', r, '', `data-booking="${esc(r.booking_id)}"`)) + button('askHold', r.payout_hold ? 'Lift hold' : 'Hold', r, 'secondary', `data-on="${r.payout_hold ? '' : '1'}"`) + button('history', 'History', r)]
 ],
 transfers:[
  ['Date', r => day(r.created_at) + mode(r)], ['Job', r => esc(r.title)], ['Worker', r => esc(r.worker)], ['Type', r => r.kind === 'sent' ? tag('Sent to worker', 'green') : tag('Taken back', 'red')],
  ['Amount', r => money(r.amount_cents), 'num'], ['Bank payout', r => esc(r.payout_id || 'Not yet')], ['Stripe', r => `<span class="meta">${esc(r.id)}</span>`]
 ],
 bookings:[
  ['Job', r => esc(r.title)], ['Customer', r => esc(r.customer)], ['Worker', r => esc(r.worker)], ['Price', r => money(r.agreed_amount_cents), 'num'],
  ['Booking fee', r => `${money(r.booking_fee_cents)}${r.booking_fee_waived_cents ? `<div class="meta">${money(r.booking_fee_waived_cents)} waived, Customer Plus</div>` : ''}`, 'num'], ['Date', r => day(r.booking_date)],
  ['Stage', r => `${words(r.stage)}${r.cancel_reason ? `<div class="meta">By ${esc(r.cancelled_by)}: ${esc(words(r.cancel_reason))}</div>` : ''}`],
  ['Completion rate', r => ({completed:'Counts as completed',worker_fault:'Counts against worker',excluded:'Not counted'})[r.outcome] || '–'],
  ['', r => r.stage === 'awaiting_confirmation' && Date.now() - Date.parse(r.marked_done_at) > 7 * 864e5 ? button('askConfirmDone', 'Confirm for customer', r) : r.stage === 'cancelled' ? button('askOutcome', 'Change', r, 'secondary', `data-outcome="${esc(r.outcome)}"`) : '']
 ],
 disputes:[
  ['Job', r => `${esc(r.title)}<div class="meta">${money(r.agreed_amount_cents)} · Payment ${esc(r.payment_status || 'not started')}</div>`],
  ['People', r => `${esc(r.customer)} (customer)<br>${esc(r.worker)} (worker)`], ['Report', r => `<div class="pre">${esc(r.reason)}</div><div class="meta">From the ${esc(r.opened_by)}, ${day(r.created_at)}</div>`],
  ['Status', r => r.status === 'open' ? tag('Open', 'red') : `${tag('Resolved', 'green')}<div class="meta">${({completed:'Job completed',worker_fault:'Worker at fault',excluded:'No fault'})[r.resolution]}${r.resolution_note ? ': ' + esc(r.resolution_note) : ''}</div>`],
  ['', r => r.status === 'open' ? button('askResolve', 'Resolve', r, '', `data-booking="${esc(r.booking_id)}" data-paid="${r.payment_status !== 'paid' ? '' : r.worker_sent_cents ? 'sent' : 'held'}" data-job="${r.agreed_amount_cents - r.refunded_cents}" data-fee="${r.booking_fee_cents}" data-refunded="${r.refunded_cents}"`) : '']
 ],
 payments:[
  ['Date', r => day(r.transaction_date) + mode(r)],
  ['Job', r => `${esc(r.title)}<details><summary>IDs</summary><div class="meta">Job ${esc(r.job_id)}<br>Customer ${esc(r.customer_id)}<br>Worker ${esc(r.worker_id)}<br>Stripe ${esc(r.stripe_payment_intent_id || '–')}${(r.transfers || []).map(t => `<br>${t.kind === 'sent' ? 'Sent to worker' : 'Taken back from worker'} ${money(t.amount_cents)}, ${day(t.date)}: ${esc(t.id)}${t.payout_id ? ` in payout ${esc(t.payout_id)}` : ''}`).join('')}</div></details>`],
  ['People', r => `${esc(r.customer)} →<br>${esc(r.worker)}`], ['Customer pays', r => `${money(r.amount_cents + r.booking_fee_cents)}<div class="meta">${money(r.amount_cents)} job<br>${money(r.booking_fee_cents)} booking fee</div>`, 'num'],
  ['Commission', r => `${money(r.commission_cents)}<div class="meta">${percent(r.commission_rate_bps)}</div>`, 'num'], ['GST', r => money(r.gst_cents), 'num'],
  ['Worker share', r => `${money(r.worker_payout_cents)}${r.status === 'paid' ? `<div class="meta">${money(r.worker_sent_cents)} with worker${r.released_at ? '' : '<br>Not released'}</div>` : ''}`, 'num'], ['TaskMate net', r => r.status === 'paid' ? money(r.platform_net_cents - r.dispute_fee_cents) : '–', 'num'], ['Stripe fee', r => `${money(r.stripe_fee_cents)}${r.dispute_fee_cents ? `<div class="meta">+ ${money(r.dispute_fee_cents)} dispute</div>` : ''}`, 'num'],
  ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : 'grey')}${r.refund_status !== 'none' ? tag(r.refund_status === 'partial' ? 'Part refunded' : 'Refunded', 'red') : ''}${r.is_fraudulent ? tag('Fraud', 'red') : ''}${r.refunded_cents ? `<div class="meta">${money(r.refunded_cents + r.booking_fee_refunded_cents)} refunded</div>` : ''}${r.dispute_status ? tag('Card dispute: ' + words(r.dispute_status), r.charge_disputed ? 'red' : 'grey') : ''}${r.refund_due ? tag('Refund being sent', 'red') : ''}${r.attention ? `<div class="error">${esc(r.attention)}</div>` : ''}${r.failure_reason ? `<div class="${r.status === 'paid' ? 'error' : 'meta'}">${esc(r.failure_reason)}</div>` : ''}`],
  ['', r => (r.status === 'paid' && (!r.charge_disputed || r.dispute_status?.startsWith('warning_')) && r.amount_cents + r.booking_fee_cents > r.refunded_cents + r.booking_fee_refunded_cents ? button('askRefund', 'Refund', r, 'danger', `data-job="${r.amount_cents - r.refunded_cents}" data-fee="${r.booking_fee_cents - r.booking_fee_refunded_cents}" data-done="${r.refunded_cents + r.booking_fee_refunded_cents}"`) : '') + (r.status === 'paid' && r.failure_reason ? button('askSettled', 'Paid another way', r) : '') + button('askFraud', r.is_fraudulent ? 'Clear fraud flag' : 'Flag as fraud', r, 'secondary', `data-on="${r.is_fraudulent ? '' : '1'}"`) + button('history', 'History', r)]
 ],
 payouts:[
  ['Created', r => day(r.created_at) + mode(r)], ['Worker', r => esc(r.worker)], ['Amount', r => money(r.amount_cents), 'num'],
  ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : r.status === 'failed' ? 'red' : 'grey')}${r.failure_reason ? `<div class="meta">${esc(r.failure_reason)}</div>` : ''}`],
  ['Arrives', r => day(r.arrival_date)], ['Jobs included', r => (r.jobs || []).map(esc).join('<br>') || '–'], ['Stripe', r => `<span class="meta">${esc(r.id)}<br>${esc(r.stripe_account_id)}</span>`]
 ],
 memberships:[
  ['Member', r => `${esc(r.display_name)}<div class="meta">${esc(r.email)}</div>${r.suspended ? SUSPENDED : ''}`], ['Membership', r => `<strong>${PRODUCT[r.product]}</strong><div class="meta">${plan(r)}</div>${mode(r)}`], ['Status', membershipTag],
  ['Benefits', r => r.benefits_active ? tag('Active', 'green') : tag('Off', 'grey')], ['Paid until', r => day(r.paid_until) || '–'],
  ['Next', nextStep],
  ['', r => ENDED.includes(r.status) ? '' : OVERDUE.includes(r.status) ? button('askEndMembership', 'End now', r, 'danger', 'data-now="1"') : r.cancel_at_period_end ? '' : button('askEndMembership', 'Stop renewal', r, 'danger')]
 ],
 membership_payments:[
  ['Date', r => day(r.paid_at || r.created_at) + mode(r)], ['Member', r => esc(r.display_name)], ['Membership', r => `${PRODUCT[r.product]}<div class="meta">${plan(r)}</div>`], ['Type', r => r.is_renewal ? 'Renewal' : 'First payment'],
  ['Amount', r => `${money(r.amount_cents)}${r.stripe_fee_cents ? `<div class="meta">Stripe fee ${money(r.stripe_fee_cents)}</div>` : ''}`, 'num'], ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : 'red')}${r.refunded_cents ? `<div class="meta">${money(r.refunded_cents)} refunded</div>` : ''}${r.failure_reason ? `<div class="meta">${esc(r.failure_reason)}</div>` : ''}`],
  ['Covers until', r => day(r.period_end)], ['Stripe invoice', r => esc(r.stripe_invoice_id)]
 ],
 reviews:[
  ['Review', r => `<strong>${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</strong><div class="pre">${esc(r.comment || 'No written feedback')}</div><div class="meta">${day(r.created_at)}</div>`],
  ['People', r => `By ${esc(r.reviewer)} (${esc(r.reviewer_role)})<br>About ${esc(r.reviewee)}`],
  ['Booking', r => `${esc(r.title)}<div class="meta">${money(r.agreed_amount_cents)} · ${words(r.stage)} ${day(r.completed_at)}<br>${esc(r.booking_id)}</div>`],
  ['Reports', r => r.reports.map(t => `<div>${tag(REASONS[t.reason], t.status === 'open' ? 'red' : 'grey')} ${esc(t.details || '')}<div class="meta">${esc(t.by)}, ${day(t.date)} · ${words(t.status)}</div></div>`).join('') || '–'],
  ['Status', r => `${r.status === 'hidden' ? tag('Hidden', 'red') : tag('Visible', 'green')}${r.decisions.map(d => `<div class="meta">${day(d.date)}: ${words(d.action)}. ${esc(d.note)}</div>`).join('')}`],
  ['', r => r.status === 'hidden' ? button('askReview', 'Show again', r, 'secondary', 'data-do="restore"') : button('askReview', 'Hide', r, 'danger', 'data-do="hide"') + (r.reports.some(t => t.status === 'open') ? button('askReview', 'Keep and close reports', r, 'secondary', 'data-do="keep"') : '')]
 ],
 documents:[
  ['Worker', r => esc(r.worker)], ['Detail', r => `<strong>${esc(r.title)}</strong><div class="meta">${words(r.kind)}${r.issuer ? ' · ' + esc(r.issuer) : ''}</div>`], ['Number', r => esc(r.reference || '–')], ['Valid to', r => day(r.expires_on) || '–'],
  ['Status', r => `${r.status === 'seen' ? tag('Seen', 'green') : r.status === 'declined' ? tag('Declined', 'red') : tag(r.document_path ? 'Waiting' : 'No document', 'grey')}${r.reviewed_by ? `<div class="meta">${esc(r.reviewed_by)}, ${day(r.reviewed_at)}</div>` : ''}${r.review_note ? `<div class="meta">${esc(r.review_note)}</div>` : ''}`],
  ['', r => r.document_path ? button('askDocument', 'Look at document', r) : '']
 ],
 // Text that was stopped, or let through and noted. Each choice under "Show" has its own columns.
 moderation:[
  ['When', r => when(r.created_at)], ['From', r => `${esc(r.sender)}<div class="meta">${esc(r.sender_email)}${r.sender_role ? '<br>' + words(r.sender_role) : ''}</div>${r.suspended ? SUSPENDED : ''}${r.paused_until ? tag('Messages paused', 'red') : ''}`],
  ['What was written', r => `<div class="pre">${esc(r.body)}</div><div class="meta">${SOURCE[r.source] ?? esc(words(r.source))}${r.recipient ? ' to ' + esc(r.recipient) : ''}${r.job ? ' · ' + esc(r.job) : ''}</div>`],
  ['Why', r => `${r.reasons.map(x => tag(FLAGS[x] ?? words(x), 'grey')).join(' ')}<div class="meta">${r.source === 'cancellation' ? 'For your information' : r.blocked ? 'Stopped. Nobody received it.' : 'Sent, and noted'}</div>`],
  ['Record', r => `${r.blocked_30d} stopped in 30 days<br>${r.warnings} warning${r.warnings === 1 ? '' : 's'}`],
  ['Status', r => r.status === 'open' ? tag('Open', 'red') : `${tag(({approved:'Allowed', dismissed:'No action', actioned:'Acted on'})[r.status] ?? words(r.status), 'green')}<div class="meta">${esc(r.reviewed_by)}, ${day(r.reviewed_at)}</div>${(r.actions ?? []).map(a => `<div class="meta">${DECISION[a.action]}: ${esc(a.note)}</div>`).join('')}`],
  ['', r => r.status === 'open' ? button('askFlag', 'Decide', r, '', `data-deliver="${r.blocked && r.source === 'message' ? 1 : ''}" data-blocked="${r.blocked ? 1 : ''}" data-name="${esc(r.sender)}" data-user="${esc(r.sender_id)}"`) : '']
 ],
 moderation_people:[
  ['Member', r => `${esc(r.display_name)}<div class="meta">${esc(r.email)}</div>${r.repeat_offender ? tag('Keeps happening', 'red') : ''}`], ['Stopped, 30 days', r => r.blocked_30d, 'num'], ['About paying elsewhere', r => r.payment_attempts, 'num'],
  ['Cancelled after contact', r => r.cancelled_after_contact, 'num'], ['Warnings', r => r.warnings, 'num'], ['Last', r => day(r.last_at)],
  ['Status', r => r.suspended ? SUSPENDED : r.paused_until ? `${tag('Messages paused', 'red')}<div class="meta">Until ${when(r.paused_until)}</div>` : tag('Active', 'green')],
  ['', r => button('askMember', 'Take action', r, 'secondary', `data-name="${esc(r.display_name)}" data-paused="${r.paused_until ? 1 : ''}" data-suspended="${r.suspended ? 1 : ''}"`) + button('member', 'Details', r)]
 ],
 moderation_history:[
  ['When', r => when(r.created_at)], ['Member', r => esc(r.member)], ['Decision', r => `${tag(DECISION[r.action] ?? words(r.action), ['approve', 'dismiss', 'lift', 'restore'].includes(r.action) ? 'green' : 'red')}${r.until ? `<div class="meta">Until ${when(r.until)}</div>` : ''}${r.action === 'warn' ? `<div class="meta">${r.seen_at ? 'Read ' + day(r.seen_at) : 'Not read yet'}</div>` : ''}`],
  ['Note', r => esc(r.note)], ['About', r => (r.reasons ?? []).map(x => tag(FLAGS[x] ?? words(x), 'grey')).join(' ') || '–'], ['By', r => esc(r.admin || 'TaskMate, automatically')]
 ],
 log:[
  ['When', r => new Date(r.created_at).toLocaleString('en-AU')], ['Administrator', r => esc(r.admin)], ['Action', r => words(r.action)], ['Details', r => esc(Object.entries(r.details).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${words(k)}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', '))], ['Record', r => `<span class="meta">${esc(r.target_id)}</span>`]
 ]
};

async function overview(view) {
 const [o, m, flags] = await Promise.all([rpc('admin_overview'), rpc('admin_money'), rpc('admin_moderation', {p_view:'open', p_search:''})]);
 view.innerHTML = `${o.settings.stripe_livemode ? '' : '<div class="warn">Money figures below are Stripe <strong>test</strong> payments. No real money has been taken.</div>'}
  ${flags.length ? `<div class="warn"><strong>${flags.length === 200 ? '200 or more' : flags.length} message${flags.length === 1 ? '' : 's'} or posts to review.</strong> <a href="#moderation">Look at them</a></div>` : ''}
  <h2>People</h2><div class="grid4">${stat('Customers', o.customers)}${stat('Workers', o.workers)}${stat('Active workers', o.active_workers, 'Quoted or booked in 30 days')}${stat('Paying members', o.professional_members + o.plus_members, `${o.professional_members} worker Gold, ${o.plus_members} Customer Plus`)}</div>
  <h2>Revenue</h2><div class="grid4">${stat('Membership revenue', money(o.membership_revenue_cents), `After refunds. ${money(o.membership_revenue_cents - o.plus_revenue_cents)} worker Gold, ${money(o.plus_revenue_cents)} Customer Plus`)}${stat('Commission revenue', money(o.commission_revenue_cents), o.commission_gst_cents ? `Plus ${money(o.commission_gst_cents)} GST collected` : 'Finished jobs only, after refunds and before Stripe fees')}${stat('Refunds', money(o.refund_cents), `${o.refund_count} payment${o.refund_count === 1 ? '' : 's'}`)}${stat('Failed payments', o.failed_payments, 'Not yet paid')}</div>
  ${m.held_cents ? `<div class="notice">TaskMate is holding <strong>${money(m.held_cents)}</strong> that customers paid for jobs that are not finished. It is not TaskMate’s money to spend. <a href="#waiting_payouts">See what each one is waiting for</a></div>` : ''}
  <h2>Job payments after costs</h2><div class="grid4">${stat('Commission and booking fees', money(m.commission_cents + m.booking_fee_cents), `${money(m.commission_cents)} commission, ${money(m.booking_fee_cents)} booking fees`)}${stat('Stripe card and dispute fees', money(m.stripe_fee_cents), 'Exact, from Stripe')}${stat('Worker payout costs', money(m.payout_cost_cents), 'Estimate. Stripe bills this monthly.')}${stat('What TaskMate keeps', money(m.net_cents), m.owed_back_cents ? `After ${money(m.owed_back_cents)} workers still owe back` : 'Before tax. Memberships are separate.')}</div>
  ${m.needs_attention ? `<div class="error">${m.needs_attention} job payment${m.needs_attention === 1 ? ' needs' : 's need'} your attention. Open Job payments and Payout eligibility to see why.</div>` : ''}
  <h2>Jobs</h2><div class="grid4">${stat('Open', o.open_jobs)}${stat('Completed', o.completed_jobs)}${stat('Cancelled', o.cancelled_jobs)}${stat('Open disputes', o.open_disputes)}</div>
  <h2>Memberships</h2><div class="grid3">${stat('Renewals due', o.renewals_due_30d, 'Next 30 days')}${stat('Renewals paid', o.renewals_paid_30d, 'Last 30 days')}${stat('Cancellations', o.membership_cancellations, 'Ended or not renewing')}</div>
  <h2>Achievement tiers</h2><div class="grid4">${o.tiers.map(t => stat(esc(t.name), t.workers, `${percent(t.commission_bps)} commission`)).join('')}</div>`;
}

async function settings(view) {
 const {settings:s, fees} = await rpc('admin_overview');
 if (!fees) throw new Error(BEHIND);
 view.innerHTML = `<div class="panel"><h2>Live payments</h2><div id="live"><p class="muted">Checking…</p></div></div>
  <div class="panel"><h2>Customer booking fees</h2><p>One fee for each range of job prices. A change applies to quotes accepted from then on. Bookings already made keep their fee. Customer Plus members pay no booking fee.</p>
   ${s.fixed_booking_fees === false ? `<div class="warn">The fixed fees are switched off, so customers are charged ${percent(s.booking_fee_bps)} of the job price, minimum ${money(s.booking_fee_min_cents)}. The fees below apply once they are switched on again.</div>` : ''}
   <form data-form="fees"><div class="tablewrap"><table class="fees"><thead><tr><th>Job price from ($)</th><th>Booking fee ($)</th></tr></thead><tbody>${[...fees, {}].map((f, i) =>
    `<tr><td><input name="from" type="number" min="0" max="100000" step="1" aria-label="Job price from, row ${i + 1}" value="${f.min_cents == null ? '' : f.min_cents / 100}"></td><td><input name="fee" type="number" min="0" max="200" step="0.01" aria-label="Booking fee, row ${i + 1}" value="${f.fee_cents == null ? '' : f.fee_cents / 100}"></td></tr>`).join('')}</tbody></table></div>
    <p class="muted">Clear both boxes in a row to remove it. Use the empty row to add one. The prices on the Terms page are written separately and must be changed to match.</p><label for="feenote">Note for the record</label><input id="feenote" name="note" required minlength="3" maxlength="500">${formEnd('Save booking fees')}</form></div>
  <div class="panel"><h2>GST</h2><p>Commission percentages do not include GST. When this is on, GST is added on top of the commission for jobs completed from then on, and is recorded as already included in the booking fee. Turn it on only once TaskMate is registered for GST.</p>
   <form data-form="gst"><label class="check"><input type="checkbox" name="enabled" ${s.gst_enabled ? 'checked' : ''}> TaskMate is registered for GST</label><br>
   <label for="gstrate">GST rate (%)</label><input id="gstrate" name="rate" type="number" min="0" max="30" step="0.1" required value="${s.gst_rate_bps / 100}" style="max-width:140px">${formEnd('Save')}</form></div>
  <div class="panel"><h2>Emails, backups and alerts</h2><div id="system"><p class="muted">Checking…</p></div></div>
  <div class="panel"><h2>Stripe</h2><div id="stripe"><p class="muted">Checking Stripe…</p></div></div>`;
 drawSystem();
 let html, live = '<div class="warn">We could not ask Stripe whether it is ready.</div>';
 try {
  const x = await api('admin/payments/status');
  live = liveSwitch(x);
  const line = (good, text) => `<li>${good ? '✅' : '⚠️'} ${text}</li>`;
  html = `<ul style="list-style:none;padding:0">
   ${line(true, x.livemode ? '<strong>Live mode</strong>: real cards are charged.' : '<strong>Test mode</strong>: no real money is taken.')}
   ${line(true, `Stripe account: <strong>${esc(x.accountName || 'No name set')}</strong> (${esc(x.accountId)})`)}
   ${line(x.chargesEnabled, x.chargesEnabled ? 'Stripe has approved this account to take payments.' : 'Stripe has not approved this account for live payments. Finish your business details in Stripe.')}
   ${line(x.payoutsEnabled, x.payoutsEnabled ? 'Payouts to your bank are on.' : 'Payouts to your bank are not on yet.')}
   ${x.stillNeeded.length ? line(false, `Stripe still needs: ${x.stillNeeded.map(esc).join(', ')}.`) : ''}
   ${line(x.payoutSchedule === 'manual', x.payoutSchedule === 'manual' ? 'Payouts to your own bank are manual, so customers’ money for unfinished jobs stays in Stripe.' : `Payouts to your own bank are ${esc(x.payoutSchedule || 'automatic')}. They must be manual before going live. Otherwise Stripe sends you money that belongs to customers and workers.`)}
   ${line(true, `Stripe balance: ${money(x.balanceCents.available)} available, ${money(x.balanceCents.pending)} on its way.`)}
   ${line(x.connectEnabled, x.connectEnabled ? 'Stripe Connect is on, so workers can set up payouts.' : 'Stripe Connect is not switched on. Workers cannot set up payouts yet.')}
   ${line(x.prices.length === 3, x.prices.length ? 'Membership prices: ' + x.prices.map(p => `${/customer_plus/.test(p.key) ? 'Customer Plus' : 'Worker Gold'} ${money(p.amount)} per ${p.interval}`).join(', ') + '.' + (x.prices.length < 3 ? ' The rest are created at their first checkout.' : '') : 'Membership prices are created automatically at the first checkout.')}
   ${line(x.webhookUrl && !x.webhookMissing.length, !x.webhookUrl ? 'No webhook found in Stripe.' : x.webhookMissing.length ? `The webhook is missing these events: ${x.webhookMissing.map(esc).join(', ')}.` : `Webhook set up: ${esc(x.webhookUrl)}`)}
   ${line(x.webhookSecretSet, x.webhookSecretSet ? 'Webhook signing secret is set.' : 'Webhook signing secret is missing.')}
   ${line(x.lastEvent, x.lastEvent ? `Last confirmed message from Stripe: ${esc(x.lastEvent.event_type)}, ${new Date(x.lastEvent.created_at).toLocaleString('en-AU')}.` : 'No message from Stripe has arrived in this mode yet. The first payment will send one.')}
   ${x.otherProducts.length ? line(false, `Other active Stripe products, not used by TaskMate: ${x.otherProducts.map(esc).join(', ')}. Archive them in Stripe.`) : ''}</ul>
   ${x.livemode !== x.recordsLivemode ? `<div class="warn">Stripe is in ${x.livemode ? 'live' : 'test'} mode but TaskMate is counting ${x.recordsLivemode ? 'live' : 'test'} records, so payments are paused.</div><button class="btn" data-action="askMode" data-live="${x.livemode ? '1' : ''}">Switch TaskMate to ${x.livemode ? 'live' : 'test'} records</button>` : ''}`;
 } catch (error) { html = `<div class="error">${esc(error.message)}</div>`; }
 if ($('stripe')) { $('stripe').innerHTML = html; $('live').innerHTML = live; }
}

const JOB = {'hourly-check':'Hourly payment check', notices:'Sending emails', 'daily-backup':'Daily backup', 'tier-review':'Daily worker review'};
async function drawSystem() {
 const html = await api('admin/system/status').then(x => `<ul class="plain">
   <li>${x.emailReady ? '✅ An email account is connected.' : '⚠️ <strong>No email account is connected</strong>, so members get no emails about their jobs and you get no alerts.'}</li>
   ${x.jobs.map(j => `<li>${j.ok ? '✅' : '⚠️'} ${JOB[j.job]}: ${!j.lastRun ? 'has not run yet' : `${j.late ? 'stopped. It last ran' : j.ok ? 'worked' : 'had a problem'} ${when(j.lastRun)}`}.</li>`).join('')}
   <li>${x.lastBackup ? `✅ ${x.backups} daily backup${x.backups === 1 ? '' : 's'} kept. Newest: ${when(x.lastBackup.replace(/^daily\/(.{13})(..).*/, '$1:$2Z'))}.` : '⚠️ No backup has been made yet.'}</li></ul>
   ${x.emailReady ? '<button class="btn secondary" data-action="testEmail">Send me a test email</button>' : ''}<button class="btn secondary" data-action="backupNow">Back up now</button>`,
  error => `<div class="error">${esc(error.message)}</div>`);
 if ($('system')) $('system').innerHTML = html;
}

/** The lock on real money. Only an administrator can open it, and only when every check passes. */
const liveSwitch = x => x.approvedAt
 ? `<div class="notice"><strong>Live payments were approved on ${day(x.approvedAt)}.</strong></div><p>Pausing stops new checkouts and new payments to workers. Refunds and cancellations keep working.</p><button class="btn danger" data-action="askLive">Pause live payments</button>`
 : `<div class="warn"><strong>Live payments are off.</strong> No real card can be charged and no worker can be sent real money.</div>${!x.livemode ? '<p>TaskMate is using Stripe’s test key, so there is nothing to approve yet.</p>'
  : x.missingForApproval.length ? `<p>Before they can be approved:</p><ul>${x.missingForApproval.map(m => `<li>${esc(m)}</li>`).join('')}</ul>` : '<p>Stripe has passed every check. Live payments stay off until an administrator approves them here.</p><button class="btn" data-action="askLive" data-on="1">Review and approve live payments</button>'}`;

const REPORT = [['Customers paid for jobs', 'customers_paid_cents', 'Job prices and booking fees'], ['Job prices', 'job_cents'], ['Booking fees', 'booking_fee_cents'], ['Refunded job prices', 'job_refunded_cents'], ['Refunded booking fees', 'booking_fee_refunded_cents'],
 ['Commission earned', 'commission_cents', 'Finished jobs only'], ['GST on commission', 'gst_cents'], ['Workers earned', 'worker_earned_cents'], ['Sent to workers', 'worker_sent_cents', 'Should match the line above'], ['Held for unfinished jobs', 'held_cents'], ['With a customer’s bank', 'with_bank_cents', 'Card disputes, open or lost'],
 ['Stripe card fees on jobs', 'stripe_fee_cents'], ['Stripe dispute fees', 'dispute_fee_cents'], ['Worker Gold memberships', 'gold_cents'], ['Customer Plus memberships', 'plus_cents'], ['Membership refunds and lost disputes', 'membership_refunded_cents'], ['Stripe fees on memberships', 'membership_stripe_fee_cents'],
 ['TaskMate keeps', 'platform_cents', 'Commission, booking fees and memberships, less refunds and Stripe fees. Before tax and Stripe’s monthly Connect fees.'], ['Not accounted for', 'difference_cents', 'Should be $0']];
let period = null, report = null;
async function reports(view) {
 const now = new Date().toLocaleDateString('en-CA', {timeZone:'Australia/Brisbane'}); // The report uses Brisbane dates.
 period ??= {from:now.slice(0, 8) + '01', to:now};
 report = await rpc('admin_reconciliation', {p_from:period.from, p_to:period.to});
 view.innerHTML = `<div class="panel"><h2>Reports</h2>${report.livemode ? '' : '<div class="warn">These are Stripe <strong>test</strong> payments.</div>'}
   <form data-form="period"><div class="formgrid"><div class="field"><label for="from">From</label><input id="from" name="from" type="date" required value="${period.from}"></div><div class="field"><label for="to">To</label><input id="to" name="to" type="date" required value="${period.to}"></div></div>${formEnd('Show')}</form>
   <p class="muted">Payments made in these dates (Brisbane time), as they stand now.</p>
   ${report.problems.length || report.difference_cents ? `<div class="error"><strong>Look into these:</strong><ul>${report.difference_cents ? `<li>${money(report.difference_cents)} is not accounted for</li>` : ''}${report.problems.map(p => `<li>${esc(p.title)}, paid ${day(p.paid_at)}: ${esc(p.what)}</li>`).join('')}</ul></div>` : `<div class="notice">All ${report.payments} job payments add up.</div>`}
   ${table([['', r => `<strong>${r[0]}</strong>${r[2] ? `<div class="meta">${r[2]}</div>` : ''}`], ['Amount', r => money(report[r[1]]), 'num']], REPORT)}
   <button class="btn secondary" data-action="csv">Download as a spreadsheet (CSV)</button></div>`;
}

async function draw() {
 const page = TABS.some(t => t[0] === location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
 $('tabs').innerHTML = TABS.map(([id, name]) => `<a class="tab${id === page ? ' active' : ''}" style="text-decoration:none" href="#${id}">${name}</a>`).join('');
 const view = document.createElement('div'); view.id = 'view'; view.className = 'single'; view.innerHTML = '<p class="muted">Loading…</p>';
 $('view').replaceWith(view);
 try {
  if (page === 'overview') return await overview(view);
  if (page === 'settings') return await settings(view);
  if (page === 'reports') return await reports(view);
  view.innerHTML = `<div class="panel"><h2>${TABS.find(t => t[0] === page)[1]}</h2>${page === 'log' ? '' : `<label for="find">Search</label><input id="find" value="${esc(search)}" placeholder="Name, email or job">`}${VIEWS[page] ? `<label for="which">Show</label><select id="which">${VIEWS[page][1].map(([, name], i) => `<option value="${i}"${i === which ? ' selected' : ''}>${name}</option>`).join('')}</select>` : ''}<div id="list"><p class="muted">Loading…</p></div></div>`;
  await drawList(page);
 } catch (error) { view.innerHTML = `<div class="panel"><div class="error" role="alert">${esc(error.message === 'Unknown list.' ? BEHIND : error.message)}</div></div>`; }
}
async function drawList(page) {
 const own = VIEWS[page];
 const find = kind => rpc('admin_list', {p_kind:kind, p_search:search});
 // Accounts and memberships are shown side by side, so a suspended member who could still be charged is easy to see.
 const [rows, others] = await Promise.all([own ? rpc(own[0], {p_view:own[1][which][0], p_search:search}) : find(page),
  page === 'accounts' ? find('memberships') : page === 'memberships' ? find('accounts') : []]);
 if (page === 'accounts') for (const row of rows) {
  const theirs = others.filter(m => m.user_id === row.id); // Newest first.
  row.memberships = Object.keys(PRODUCT).map(p => theirs.filter(m => m.product === p)).map(list => list.find(m => !ENDED.includes(m.status)) ?? list[0]).filter(Boolean);
 }
 if (page === 'memberships') for (const row of rows) row.suspended = Boolean(others.find(a => a.id === row.user_id)?.suspended_at);
 rowsShown = rows;
 if ($('list') && (location.hash.slice(1) === page)) $('list').innerHTML = table(own && LISTS[`${page}_${own[1][which][0]}`] || LISTS[page], rows) + (rows.length === 200 ? '<p class="muted">Showing the first 200. Search to narrow this down.</p>' : '');
}

const form = (name, id, body, label, extra = '') => `<form data-form="${name}"><input type="hidden" name="id" value="${esc(id)}">${extra}${body}<label for="note">Note for the record</label><textarea id="note" name="note" rows="3" required maxlength="500"></textarea>${formEnd(label)}</form>`;
const on = d => `<input type="hidden" name="on" value="${d.on}">`;
/** Only says the money was sent when Stripe has said so. */
const refundResult = r => !r.cents ? 'The customer had already been refunded.' : r.confirmed
 ? `Stripe confirmed the refund of ${money(r.cents)}. Banks usually show it in 5 to 10 business days.`
 : `Stripe accepted the refund of ${money(r.cents)} but has not confirmed it yet. If the bank refuses it, that shows here under Job payments.`;
/** What happened to the money after a decision, only as far as Stripe has confirmed it. */
const settled = r => r.sentCents ? `${money(r.sentCents)} was sent to the worker.` : r.waiting ? `The worker has not been sent anything: ${r.waiting}.`.replace('..', '.') : r.refundDue ? 'The refund has not gone through yet. TaskMate tries again every hour.' : 'The refund was sent to the customer.';
const done = async text => { closeModal(); await draw(); say(text); };
/** A suspended member must not be charged again for a membership they cannot use. */
async function afterSuspend(userId) {
 let stopped;
 try { ({stopped} = await api('admin/payments/stop-renewals', {userId})); }
 catch (error) { await done(''); return say(`The account is suspended, but we could not check with Stripe that their membership is stopped: ${error.message} TaskMate tries again every hour. Check under Memberships.`, 'error'); }
 await done(stopped ? 'Account suspended. Stripe confirmed that their membership will not be charged again.' : 'Account suspended. They have no membership that could be charged.');
}
const actionForm = (name, id, options, extra = '') => `<form data-form="${name}"><input type="hidden" name="id" value="${esc(id)}">${extra}<label for="how">Decision</label><select id="how" name="how" required><option value="">Choose</option>${options.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}</select>
 <label for="days">Days, if you pause their messages (1 to 90)</label><input id="days" name="days" type="number" min="1" max="90" step="1" required value="3">
 <label for="note">Note</label><textarea id="note" name="note" rows="3" required minlength="3" maxlength="500" aria-describedby="notehelp"></textarea><p class="meta note" id="notehelp">If you warn them, they see this note on every page until they say they have read it. Otherwise only administrators see it.</p>${formEnd('Save decision')}</form>`;
const ACT = [['warn','Warn them. They see your note.'], ['restrict','Pause their messages'], ['suspend','Suspend their account']];
const DECIDED = {approve:'Allowed.', dismiss:'Closed without action.', warn:'The warning is shown to them on every page until they read it.', restrict:'Their messages are paused.', lift:'They can send messages again.', restore:'Account restored.'};

listen({
 closeModal,
 askSuspend: d => openModal(`<h2>${d.on ? 'Suspend' : 'Restore'} ${esc(d.name)}</h2><p>${d.on ? 'They cannot post, quote, book or buy while suspended. Nothing is deleted. If they pay for a membership, it stops renewing so their card is not charged again.' : 'They can use TaskMate again. A membership that was stopped stays stopped unless they turn it back on.'}</p>${form('suspend', d.id, '', d.on ? 'Suspend account' : 'Restore account', on(d))}`),
 askFlag: d => openModal(`<h2>Decide what to do</h2><p>Written by ${esc(d.name)}.</p>${actionForm('flag', d.id, [['approve', d.deliver ? 'It is fine. Deliver the message.' : d.blocked ? 'It is fine. Let them post this text.' : 'It is fine'], ['dismiss','Close it without action'], ...ACT], `<input type="hidden" name="user" value="${esc(d.user)}">`)}`),
 askMember: d => openModal(`<h2>${esc(d.name)}</h2>${actionForm('moderate', d.id, [...ACT.filter(x => x[0] !== 'suspend' || !d.suspended), ...(d.paused ? [['lift','Let them send messages again']] : []), ...(d.suspended ? [['restore','Restore their account']] : [])])}`),
 async member(d) {
  const m = await rpc('admin_member', {p_user:d.id}), line = (name, value) => `<div><dt>${name}</dt><dd>${value || '–'}</dd></div>`;
  openModal(`<h2>${esc(m.name)}</h2><p class="muted">Private. For administrators only.</p><dl class="facts">${line('Email', esc(m.email))}${line('Phone', esc(m.phone))}${line('Suburb', esc([m.suburb, m.state].filter(Boolean).join(', ')))}${line('Joined', day(m.joined))}${line('ABN', esc(m.abn))}${line('Business name', esc(m.business_name))}${line('Payout account', m.payouts_ready ? 'Ready' : 'Not set up')}${line('Status', m.suspended ? 'Suspended' : m.paused_until ? 'Messages paused until ' + when(m.paused_until) : 'Active')}</dl>
   <h3>Decisions about this member</h3>${m.history.length ? `<ul class="plain">${m.history.map(h => `<li><strong>${esc(DECISION[h.action] ?? words(h.action))}</strong> <span class="meta">${when(h.at)}, ${esc(h.admin || 'automatically')}</span><p>${esc(h.note)}</p></li>`).join('')}</ul>` : '<p class="muted">None.</p>'}`);
 },
 askResolve: d => openModal(`<h2>Resolve dispute</h2>${form('resolve', d.id, d.paid === 'held'
  ? `<p>The worker has not been sent anything. Your decision sends the money straight away.</p><label for="how">Decision</label><select id="how" name="how"><option value="completed">The job was done. Send the worker their share.</option><option value="worker_fault">The worker is at fault. Refund everything, ${money(Number(d.job) + Number(d.fee))}.</option><option value="excluded">No one is at fault. Refund the ${money(d.job)} job price.</option></select>
    <label for="part">If the job was only partly done, refund this much of the job price first (AUD)</label><input id="part" name="part" type="number" min="0" max="${d.job / 100}" step="0.01" value="0"><p class="muted">Used only with the first choice. The worker gets their share of the rest.</p>`
  : `<label for="how">Decision</label><select id="how" name="how"><option value="completed">The job was completed. The customer pays.</option><option value="worker_fault">The worker is at fault. Counts against them.</option><option value="excluded">No one is at fault. Cancel without counting it.</option></select>${d.paid ? `<label for="money">The worker has already been paid. Refund the customer?</label><select id="money" name="money" required><option value="">Choose…</option><option value="job">Yes, whatever is left of the job price, ${money(d.job)}</option><option value="all">Yes, the job price and the booking fee</option><option value="none">No refund</option></select><p class="muted">The refund is sent first, and the worker’s part is taken back. If Stripe does not accept it, the dispute stays open so you can try again. For a part refund, choose “No refund” and use Job payments.</p>` : '<p class="muted">The customer has not paid for this job.</p>'}`, 'Resolve', `<input type="hidden" name="booking" value="${esc(d.booking)}"><input type="hidden" name="paid" value="${esc(d.paid)}"><input type="hidden" name="refunded" value="${Number(d.refunded)}">`)}`),
 settle: async d => { await done(settled(await api('admin/payments/settle', {bookingId:d.booking}))); },
 async history(d) {
  const detail = ([k, v]) => `${k === 'cents' ? 'Amount' : k === 'gst_cents' ? 'GST' : words(k.replace(/_cents$/, '').replace(/_bps$/, ' rate'))}: ${k.endsWith('cents') ? money(v) : k.endsWith('bps') ? percent(v) : v}`;
  openModal(`<h2>Payment history</h2><p class="muted">Every step, oldest first. Nobody can change this.</p>${table([['When', r => new Date(r.at).toLocaleString('en-AU')],
   ['What happened', r => `<strong>${esc(words(r.event))}</strong><div class="meta">${esc(Object.entries(r.details).map(detail).join(' · '))}</div>`], ['By', r => esc(r.by)]], await rpc('admin_payment_history', {p_payment:d.id}))}`);
 },
 askHold: d => openModal(`<h2>${d.on ? 'Hold this payout' : 'Lift this hold'}</h2><p>${d.on ? 'The worker is not sent their share until you lift the hold, even if the job is confirmed. They see “On hold by TaskMate” but not your note.' : 'The worker is sent their share within the hour if everything else is ready.'}</p>${form('hold', d.id, '', d.on ? 'Hold payout' : 'Lift hold', on(d))}`),
 askConfirmDone: d => openModal(`<h2>Confirm this job for the customer?</h2><p>Use this only when the worker finished at least 7 days ago, the customer has not reported a problem, and they do not answer you. The worker is then sent their share.</p>${form('confirmDone', d.id, '', 'Confirm the job is done')}`),
 askLive: d => openModal(d.on ? `<h2>Approve live payments?</h2><p>From then on, real customers’ cards can be charged for jobs and memberships, and real money is sent to workers.</p>${form('live', '', '<label for="words">Type APPROVE LIVE PAYMENTS</label><input id="words" name="words" required autocomplete="off">', 'Approve live payments', on(d))}`
  : `<h2>Pause live payments?</h2><p>No new checkouts open and no worker is sent money until you approve it again.</p>${form('live', '', '', 'Pause live payments', on(d))}`),
 csv() {
  const cell = text => `"${String(text).replaceAll('"', '""')}"`;
  const rows = [['TaskMate report', `${period.from} to ${period.to}`, report.livemode ? 'Live' : 'Test'], ...REPORT.map(([name, key]) => [name, (report[key] / 100).toFixed(2)]), ...report.problems.map(p => ['Problem', p.id, p.what])];
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([rows.map(row => row.map(cell).join(',')).join('\r\n')], {type:'text/csv'}));
  link.download = `taskmate-report-${period.from}-to-${period.to}.csv`; link.click(); URL.revokeObjectURL(link.href);
 },
 askOutcome: d => openModal(`<h2>Change how this counts</h2>${form('outcome', d.id, `<label for="how">Completion rate</label><select id="how" name="how"><option value="excluded"${d.outcome === 'excluded' ? ' selected' : ''}>Not counted</option><option value="worker_fault"${d.outcome === 'worker_fault' ? ' selected' : ''}>Counts against the worker</option></select>`, 'Save')}`),
 askFraud: d => openModal(`<h2>${d.on ? 'Flag as fraud' : 'Clear fraud flag'}</h2><p>${d.on ? 'This payment stops counting towards the worker’s tier straight away, with no grace period.' : 'This payment counts towards the worker’s tier again.'}</p>${form('fraud', d.id, '', 'Save', on(d))}`),
 askRefund: d => openModal(`<h2>Refund the customer</h2><p>The worker’s share and TaskMate’s commission go back in the same proportion. This cannot be undone.</p><form data-form="refund"><input type="hidden" name="id" value="${esc(d.id)}"><input type="hidden" name="done" value="${Number(d.done)}">
  <label for="back">Job price to refund (AUD), up to ${money(d.job)}</label><input id="back" name="back" type="number" min="0" max="${d.job / 100}" step="0.01" required value="${d.job / 100}">
  ${Number(d.fee) ? `<label class="check"><input type="checkbox" name="fee"> Also return the ${money(d.fee)} booking fee</label><p class="muted">Return it if TaskMate made a mistake or the law requires it. Stripe keeps its card fee on every refund, so TaskMate pays that itself when the booking fee is returned.</p>` : ''}${formEnd('Send refund')}</form>`),
 askSettled: d => openModal(`<h2>The customer was paid another way</h2><p>Use this after you have paid the customer yourself, for example by bank transfer. It clears the warning. No money moves. If the worker should give back their share, reverse their transfer in Stripe.</p>${form('settled', d.id, '', 'Clear the warning')}`),
 askReview: d => openModal(`<h2>${{hide:'Hide this review', restore:'Show this review again', keep:'Keep this review'}[d.do]}</h2><p>${{hide:'It stops showing on the profile and in the star rating. The record is kept and can be shown again.', restore:'It shows on the profile and counts in the star rating again.', keep:'It stays on the profile and the open reports are closed.'}[d.do]}</p>${form('moderateReview', d.id, '', 'Save', `<input type="hidden" name="do" value="${esc(d.do)}">`)}`),
 async askDocument(d) {
  const row = rowsShown.find(x => x.id === d.id), {data:link, error} = await db.storage.from('worker-documents').createSignedUrl(row.document_path, 300);
  if (error) throw new Error('The document could not be opened. Refresh the page and try again.');
  openModal(`<h2>${esc(row.title)}</h2><p>${esc(row.worker)}${row.reference ? `<br><span class="muted">Number: ${esc(row.reference)}</span>` : ''}</p><p><a class="btn secondary" href="${esc(link.signedUrl)}" target="_blank" rel="noopener">Open document</a></p><p class="muted">This private link works for five minutes.</p>
   ${form('document', row.id, '<label for="how">Decision</label><select id="how" name="how"><option value="seen">It matches. Show “Document seen by TaskMate”.</option><option value="declined">It does not match. Hide this detail and tell the worker why.</option></select><p class="muted">If you decline it, the worker sees your note.</p>', 'Save', `<input type="hidden" name="path" value="${esc(row.document_path)}">`)}`);
 },
 askEndMembership: d => openModal(`<h2>${d.now ? 'End this membership now?' : 'Stop this membership renewing?'}</h2><p>${d.now ? 'The last payment did not go through, so there is no paid time left. Stripe stops trying the card and the unpaid bill is cancelled.' : 'The member keeps their benefits until the end of the time they paid for, and is not charged again.'}</p><div class="formerror"></div><button class="btn danger" data-action="endMembership" data-id="${esc(d.id)}">${d.now ? 'End membership' : 'Stop renewal'}</button>`),
 endMembership: async d => { const {ended} = await api('admin/payments/cancel-membership', {subscriptionId:d.id}); await done(ended ? 'The membership has ended and the card will not be charged again.' : 'Stripe confirmed that this membership will not renew.'); },
 async testEmail() { say(`A test email is on its way to ${(await api('admin/system/test-email')).to}. Check the spam folder too.`); },
 async backupNow() { const x = await api('admin/system/backup'); await drawSystem(); say(`Backed up ${x.rows} rows and ${x.users} account${x.users === 1 ? '' : 's'}. ${x.files - x.waiting} of ${x.files} photos and documents are in the backup.`); },
 askMode: d => openModal(`<h2>Switch to ${d.live ? 'live' : 'test'} records?</h2><p>Dashboards, tiers and memberships will count only ${d.live ? 'live' : 'test'} payments.</p><div class="formerror"></div><button class="btn" data-action="switchMode">Switch</button>`),
 switchMode: async () => { await api('admin/payments/use-current-mode'); await done('Payment mode updated.'); }
}, {
 refund: async f => { await api('admin/payments/refund-job', {paymentId:f.id, amountCents:Math.round(Number(f.back) * 100), includeBookingFee:Boolean(f.fee), alreadyRefundedCents:Number(f.done)}).then(async result => done(refundResult(result))); },
 settled: async f => { await api('admin/payments/refund-settled', {paymentId:f.id, note:f.note}); await done('Warning cleared and noted in the activity log.'); },
 gst: async f => { await rpc('admin_update_gst', {p_enabled:Boolean(f.enabled), p_rate_bps:Math.round(Number(f.rate) * 100)}); await done('GST settings saved.'); },
 suspend: async f => { await rpc('admin_set_suspended', {p_user:f.id, p_suspended:Boolean(f.on), p_note:f.note});
  if (!f.on) return done('Account restored.');
  await afterSuspend(f.id);
 },
 flag: async f => { await rpc('admin_review_flag', {p_flag:f.id, p_action:f.how, p_note:f.note, p_days:Number(f.days)}); if (f.how === 'suspend') return afterSuspend(f.user); await done(DECIDED[f.how]); },
 moderate: async f => { await rpc('admin_moderate_member', {p_user:f.id, p_action:f.how, p_note:f.note, p_days:Number(f.days)}); if (f.how === 'suspend') return afterSuspend(f.id); await done(DECIDED[f.how]); },
 resolve: async f => {
  const part = f.paid === 'held' && f.how === 'completed' ? Math.round(Number(f.part || 0) * 100) : 0;
  const back = part ? await api('admin/payments/refund-job', {bookingId:f.booking, amountCents:part, alreadyRefundedCents:Number(f.refunded)})
   : f.money && f.money !== 'none' ? await api('admin/payments/refund-job', {bookingId:f.booking, includeBookingFee:f.money === 'all'}) : null;
  await rpc('admin_resolve_dispute', {p_dispute:f.id, p_resolution:f.how, p_note:f.note});
  // The decision is saved. If this does not get through, the hourly check sends the money.
  const sent = f.paid === 'held' ? await api('admin/payments/settle', {bookingId:f.booking}).then(settled, error => `The money has not moved yet: ${error.message} TaskMate tries again every hour.`) : '';
  await done(['Dispute resolved.', back && refundResult(back), sent].filter(Boolean).join(' '));
 },
 hold: async f => { await rpc('admin_hold_payout', {p_payment:f.id, p_hold:Boolean(f.on), p_note:f.note}); await done(f.on ? 'The payout is on hold.' : 'The hold is lifted. The worker is sent their share within the hour if everything else is ready.'); },
 confirmDone: async f => { await rpc('admin_confirm_done', {p_booking:f.id, p_note:f.note}); await done('Job confirmed. ' + settled(await api('admin/payments/settle', {bookingId:f.id}))); },
 fees: async (f, form) => {
  const values = name => [...form.querySelectorAll(`[name=${name}]`)].map(x => x.value), from = values('from'), fee = values('fee');
  if (from.some((x, i) => (x === '') !== (fee[i] === ''))) throw new Error('Fill in both boxes in a row, or clear both.');
  const rows = from.map((x, i) => ({min_cents:Math.round(Number(x) * 100), fee_cents:Math.round(Number(fee[i]) * 100)})).filter((_, i) => from[i] !== '');
  await rpc('admin_set_booking_fees', {p_fees:rows, p_note:f.note}); await done('Booking fees saved. They apply to quotes accepted from now on.');
 },
 live: async f => { await api('admin/payments/' + (f.on ? 'approve-live' : 'pause-live'), {words:f.words, note:f.note}); await done(f.on ? 'Live payments are approved.' : 'Live payments are paused.'); },
 period: async f => { period = {from:f.from, to:f.to}; await draw(); },
 outcome: async f => { await rpc('admin_set_cancellation_outcome', {p_booking:f.id, p_outcome:f.how, p_note:f.note}); await done('Booking updated.'); },
 moderateReview: async f => { await rpc('admin_moderate_review', {p_review:f.id, p_action:f.do, p_note:f.note}); await done('Review updated.'); },
 document: async f => { await rpc('admin_check_credential', {p_id:f.id, p_seen:f.how === 'seen', p_document:f.path, p_note:f.note}); await done('Decision saved.'); },
 fraud: async f => { await rpc('admin_flag_payment', {p_payment:f.id, p_fraud:Boolean(f.on), p_note:f.note}); await done('Payment updated.'); }
});

let typing;
document.addEventListener('input', event => {
 if (event.target.id !== 'find') return;
 search = event.target.value.trim(); clearTimeout(typing);
 typing = setTimeout(() => drawList(location.hash.slice(1)).catch(e => say(e.message, 'error')), 300);
});
document.addEventListener('change', event => {
 if (event.target.id !== 'which') return;
 which = Number(event.target.value);
 drawList(location.hash.slice(1)).catch(e => say(e.message, 'error'));
});
window.addEventListener('hashchange', () => { search = ''; which = 0; say(''); closeModal(); draw(); });

const {data} = db ? await db.auth.getSession() : {data:{}};
let allowed = false;
try { allowed = Boolean(data.session) && await rpc('am_i_admin'); } catch { /* shown below */ }
if (allowed) await draw();
else {
 $('tabs').remove();
 $('view').innerHTML = `<br><div class="panel"><h2>Administrators only</h2><p>${!db ? esc(unavailable) : demo ? 'Choose Administrator at the top of this page to look around.' : data.session ? 'This account does not have administrator access.' : 'Log in on the main site with an administrator account, then open this page again.'}</p><a class="btn" href="/#browse">Go to TaskMate</a></div>`;
}
