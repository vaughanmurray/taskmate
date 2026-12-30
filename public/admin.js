// The database and the server check administrator access on every request.
// This page only displays what they return.
import { $, api, closeModal, day, db, esc, formEnd, listen, money, openModal, percent, rpc, say, unavailable } from './lib.js';

const TABS = [['overview','Overview'],['accounts','Accounts'],['workers','Workers'],['bookings','Bookings'],['disputes','Disputes'],
 ['reviews','Reviews'],['documents','Worker documents'], ['payments','Job payments'],['payouts','Worker payouts'],['memberships','Memberships'],['membership_payments','Membership payments'],['settings','Settings'],['log','Activity log']];
let search = '', which = 0;
// These lists have their own database functions and a choice of what to show.
const VIEWS = {reviews:['admin_reviews', [['reported','Reported'],['hidden','Hidden'],['all','All reviews']]],
 documents:['admin_credentials', [['waiting','Waiting to be looked at'],['all','All details']]]};
const REASONS = {abusive:'Abusive', fraudulent:'Fake or dishonest', inappropriate:'Inappropriate', private_details:'Private details'};
// Document addresses are looked up here instead of being placed in the page.
let rowsShown = [];

const tag = (text, kind = '') => `<span class="tag ${kind}">${esc(text)}</span>`;
const words = text => { const t = String(text ?? '').replaceAll('_', ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
// What Stripe's words mean for the member.
const MEMBERSHIP = {active:['Active','green'], trialing:['Active','green'], past_due:['Payment overdue, Stripe is retrying','red'], unpaid:['Payment failed','red'],
 paused:['Paused','grey'], incomplete:['First payment not finished','grey'], incomplete_expired:['First payment never finished','grey'], canceled:['Ended','grey']};
const ENDED = ['canceled', 'incomplete_expired'], OVERDUE = ['past_due', 'unpaid', 'paused', 'incomplete'];
const membershipTag = m => tag(...(MEMBERSHIP[m.status] ?? [words(m.status), 'grey']));
const isPlus = m => m.product === 'customer_plus';
const plan = m => isPlus(m) ? 'Customer Plus, annual' : 'Gold, ' + (m.plan_interval === 'year' ? 'annual' : 'monthly');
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
  ['Memberships', r => r.memberships.map(m => `<div>${membershipTag(m)}<div class="meta">${plan(m)}. ${nextStep(m)}</div>${mode(m)}</div>`).join('') || 'None'],
  ['', r => button('askSuspend', r.suspended_at ? 'Restore' : 'Suspend', r, r.suspended_at ? 'secondary' : 'danger', `data-on="${r.suspended_at ? '' : '1'}" data-name="${esc(r.display_name)}"`)]
 ],
 workers:[
  ['Worker', r => `${esc(r.display_name)}${r.professional ? '<br>' + tag('★ Professional Gold', 'gold') : ''}`],
  ['Free tier', r => `${esc(r.tier)}${r.grace_ends_at ? `<div class="meta">Grace until ${day(r.grace_ends_at)}</div>` : ''}`], ['Commission', r => percent(r.commission_bps), 'num'],
  ['30-day earnings', r => money(r.earnings_cents), 'num'], ['Completion', r => `${percent(r.completion_bps)}<div class="meta">${r.completed_count} of ${r.eligible_count}</div>`, 'num'],
  ['Payouts', r => r.payouts_enabled ? tag('Ready', 'green') : tag('Not set up', 'grey')]
 ],
 bookings:[
  ['Job', r => esc(r.title)], ['Customer', r => esc(r.customer)], ['Worker', r => esc(r.worker)], ['Price', r => money(r.agreed_amount_cents), 'num'], ['Date', r => day(r.booking_date)],
  ['Stage', r => `${words(r.stage)}${r.cancel_reason ? `<div class="meta">By ${esc(r.cancelled_by)}: ${esc(words(r.cancel_reason))}</div>` : ''}`],
  ['Completion rate', r => ({completed:'Counts as completed',worker_fault:'Counts against worker',excluded:'Not counted'})[r.outcome] || '–'],
  ['', r => r.stage === 'cancelled' ? button('askOutcome', 'Change', r, 'secondary', `data-outcome="${esc(r.outcome)}"`) : '']
 ],
 disputes:[
  ['Job', r => `${esc(r.title)}<div class="meta">${money(r.agreed_amount_cents)} · Payment ${esc(r.payment_status || 'not started')}</div>`],
  ['People', r => `${esc(r.customer)} (customer)<br>${esc(r.worker)} (worker)`], ['Report', r => `<div class="pre">${esc(r.reason)}</div><div class="meta">From the ${esc(r.opened_by)}, ${day(r.created_at)}</div>`],
  ['Status', r => r.status === 'open' ? tag('Open', 'red') : `${tag('Resolved', 'green')}<div class="meta">${({completed:'Job completed',worker_fault:'Worker at fault',excluded:'No fault'})[r.resolution]}${r.resolution_note ? ': ' + esc(r.resolution_note) : ''}</div>`],
  ['', r => r.status === 'open' ? button('askResolve', 'Resolve', r, '', `data-booking="${esc(r.booking_id)}" data-paid="${r.payment_status === 'paid' ? '1' : ''}" data-job="${r.agreed_amount_cents}"`) : '']
 ],
 payments:[
  ['Date', r => day(r.transaction_date) + mode(r)],
  ['Job', r => `${esc(r.title)}<details><summary>IDs</summary><div class="meta">Job ${esc(r.job_id)}<br>Customer ${esc(r.customer_id)}<br>Worker ${esc(r.worker_id)}<br>Stripe ${esc(r.stripe_payment_intent_id || '–')}${(r.transfers || []).map(t => `<br>${t.kind === 'sent' ? 'Sent to worker' : 'Taken back from worker'} ${money(t.amount_cents)}, ${day(t.date)}: ${esc(t.id)}${t.payout_id ? ` in payout ${esc(t.payout_id)}` : ''}`).join('')}</div></details>`],
  ['People', r => `${esc(r.customer)} →<br>${esc(r.worker)}`], ['Customer pays', r => `${money(r.amount_cents + r.booking_fee_cents)}<div class="meta">${money(r.amount_cents)} job<br>${money(r.booking_fee_cents)} booking fee</div>`, 'num'],
  ['Commission', r => `${money(r.commission_cents)}<div class="meta">${percent(r.commission_rate_bps)}</div>`, 'num'], ['GST', r => money(r.gst_cents), 'num'],
  ['Worker share', r => `${money(r.worker_payout_cents)}${r.status === 'paid' ? `<div class="meta">${money(r.worker_sent_cents)} with worker</div>` : ''}`, 'num'], ['Stripe fee', r => `${money(r.stripe_fee_cents)}${r.dispute_fee_cents ? `<div class="meta">+ ${money(r.dispute_fee_cents)} dispute</div>` : ''}`, 'num'],
  ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : 'grey')}${r.refund_status !== 'none' ? tag(r.refund_status === 'partial' ? 'Part refunded' : 'Refunded', 'red') : ''}${r.is_fraudulent ? tag('Fraud', 'red') : ''}${r.refunded_cents ? `<div class="meta">${money(r.refunded_cents + r.booking_fee_refunded_cents)} refunded</div>` : ''}${r.dispute_status ? tag('Card dispute: ' + words(r.dispute_status), r.charge_disputed ? 'red' : 'grey') : ''}${r.attention ? `<div class="error">${esc(r.attention)}</div>` : ''}${r.failure_reason ? `<div class="${r.status === 'paid' ? 'error' : 'meta'}">${esc(r.failure_reason)}</div>` : ''}`],
  ['', r => (r.status === 'paid' && (!r.charge_disputed || r.dispute_status?.startsWith('warning_')) && r.amount_cents + r.booking_fee_cents > r.refunded_cents + r.booking_fee_refunded_cents ? button('askRefund', 'Refund', r, 'danger', `data-job="${r.amount_cents - r.refunded_cents}" data-fee="${r.booking_fee_cents - r.booking_fee_refunded_cents}" data-done="${r.refunded_cents + r.booking_fee_refunded_cents}"`) : '') + (r.status === 'paid' && r.failure_reason ? button('askSettled', 'Paid another way', r) : '') + button('askFraud', r.is_fraudulent ? 'Clear fraud flag' : 'Flag as fraud', r, 'secondary', `data-on="${r.is_fraudulent ? '' : '1'}"`)]
 ],
 payouts:[
  ['Created', r => day(r.created_at) + mode(r)], ['Worker', r => esc(r.worker)], ['Amount', r => money(r.amount_cents), 'num'],
  ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : r.status === 'failed' ? 'red' : 'grey')}${r.failure_reason ? `<div class="meta">${esc(r.failure_reason)}</div>` : ''}`],
  ['Arrives', r => day(r.arrival_date)], ['Jobs included', r => (r.jobs || []).map(esc).join('<br>') || '–'], ['Stripe', r => `<span class="meta">${esc(r.id)}<br>${esc(r.stripe_account_id)}</span>`]
 ],
 memberships:[
  ['Member', r => `${esc(r.display_name)}<div class="meta">${esc(r.email)}</div>${r.suspended ? SUSPENDED : ''}`], ['Plan', r => plan(r) + mode(r)], ['Status', membershipTag],
  ['Benefits', r => r.benefits_active ? tag('Active', 'green') : tag('Off', 'grey')], ['Paid until', r => day(r.paid_until) || '–'],
  ['Next', nextStep],
  ['', r => ENDED.includes(r.status) ? '' : OVERDUE.includes(r.status) ? button('askEndMembership', 'End now', r, 'danger', 'data-now="1"') : r.cancel_at_period_end ? '' : button('askEndMembership', 'Stop renewal', r, 'danger')]
 ],
 membership_payments:[
  ['Date', r => day(r.paid_at || r.created_at) + mode(r)], ['Member', r => esc(r.display_name)], ['Plan', plan], ['Type', r => r.is_renewal ? 'Renewal' : 'First payment'],
  ['Amount', r => money(r.amount_cents), 'num'], ['Status', r => `${tag(words(r.status), r.status === 'paid' ? 'green' : 'red')}${r.refunded_cents ? `<div class="meta">${money(r.refunded_cents)} refunded</div>` : ''}${r.failure_reason ? `<div class="meta">${esc(r.failure_reason)}</div>` : ''}`],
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
 log:[
  ['When', r => new Date(r.created_at).toLocaleString('en-AU')], ['Administrator', r => esc(r.admin)], ['Action', r => words(r.action)], ['Details', r => esc(Object.entries(r.details).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${words(k)}: ${v}`).join(', '))], ['Record', r => `<span class="meta">${esc(r.target_id)}</span>`]
 ]
};

async function overview(view) {
 const [o, m] = await Promise.all([rpc('admin_overview'), rpc('admin_money')]);
 view.innerHTML = `${o.settings.stripe_livemode ? '' : '<div class="warn">Money figures below are Stripe <strong>test</strong> payments. No real money has been taken.</div>'}
  <h2>People</h2><div class="grid4">${stat('Customers', o.customers)}${stat('Workers', o.workers)}${stat('Active workers', o.active_workers, 'Quoted or booked in 30 days')}${stat('Professional Gold', o.professional_members)}</div>
  <h2>Revenue</h2><div class="grid4">${stat('Membership revenue', money(o.membership_revenue_cents), 'After refunds')}${stat('Commission revenue', money(o.commission_revenue_cents), o.commission_gst_cents ? `Plus ${money(o.commission_gst_cents)} GST collected` : 'After refunds, before Stripe fees')}${stat('Refunds', money(o.refund_cents), `${o.refund_count} payment${o.refund_count === 1 ? '' : 's'}`)}${stat('Failed payments', o.failed_payments, 'Not yet paid')}</div>
  <h2>Job payments after costs</h2><div class="grid4">${stat('Commission and booking fees', money(m.commission_cents + m.booking_fee_cents), `${money(m.commission_cents)} commission, ${money(m.booking_fee_cents)} booking fees`)}${stat('Stripe card and dispute fees', money(m.stripe_fee_cents), 'Exact, from Stripe')}${stat('Worker payout costs', money(m.payout_cost_cents), 'Estimate. Stripe bills this monthly.')}${stat('What TaskMate keeps', money(m.net_cents), m.owed_back_cents ? `After ${money(m.owed_back_cents)} workers still owe back` : 'Before tax. Memberships are separate.')}</div>
  ${m.needs_attention ? `<div class="error">${m.needs_attention} job payment${m.needs_attention === 1 ? ' needs' : 's need'} your attention. Open Job payments to see why.</div>` : ''}
  <h2>Jobs</h2><div class="grid4">${stat('Open', o.open_jobs)}${stat('Completed', o.completed_jobs)}${stat('Cancelled', o.cancelled_jobs)}${stat('Open disputes', o.open_disputes)}</div>
  <h2>Memberships</h2><div class="grid4">${stat('Customer Plus', o.plus_members ?? 0, 'Active members')}${stat('Renewals due', o.renewals_due_30d, 'Next 30 days')}${stat('Renewals paid', o.renewals_paid_30d, 'Last 30 days')}${stat('Cancellations', o.membership_cancellations, 'Ended or not renewing')}</div>
  <h2>Achievement tiers</h2><div class="grid4">${o.tiers.map(t => stat(esc(t.name), t.workers, `${percent(t.commission_bps)} commission`)).join('')}</div>`;
}

async function settings(view) {
 const {settings:s} = await rpc('admin_overview');
 view.innerHTML = `<div class="panel"><h2>GST</h2><p>Commission percentages do not include GST. When this is on, GST is added on top of the commission for jobs completed from then on, and is recorded as already included in the booking fee. Turn it on only once TaskMate is registered for GST.</p>
   <form data-form="gst"><label class="check"><input type="checkbox" name="enabled" ${s.gst_enabled ? 'checked' : ''}> TaskMate is registered for GST</label><br>
   <label for="gstrate">GST rate (%)</label><input id="gstrate" name="rate" type="number" min="0" max="30" step="0.1" required value="${s.gst_rate_bps / 100}" style="max-width:140px">${formEnd('Save')}</form></div>
  <div class="panel"><h2>Customer booking fees</h2>${s.fixed_booking_fees ? `<ul>${s.booking_fees.map(f => `<li>Jobs from ${money(f.min_cents)}: ${money(f.fee_cents)}</li>`).join('')}</ul><p class="muted">Customer Plus members pay no booking fee.</p>` : `<p>${percent(s.booking_fee_bps)} of the job price, minimum ${money(s.booking_fee_min_cents)}. ${s.fixed_booking_fees === null ? 'The new fixed fees switch on by themselves within an hour of this website being published.' : 'The fixed fees are switched off.'}</p>`}</div>
  <div class="panel"><h2>Stripe</h2><div id="stripe"><p class="muted">Checking Stripe…</p></div></div>`;
 let html;
 try {
  const x = await api('admin/payments/status');
  const line = (good, text) => `<li>${good ? '✅' : '⚠️'} ${text}</li>`;
  html = `<ul style="list-style:none;padding:0">
   ${line(true, x.livemode ? '<strong>Live mode</strong>: real cards are charged.' : '<strong>Test mode</strong>: no real money is taken.')}
   ${line(true, `Stripe account: <strong>${esc(x.accountName || 'No name set')}</strong> (${esc(x.accountId)})`)}
   ${line(x.chargesEnabled, x.chargesEnabled ? 'Stripe has approved this account to take payments.' : 'Stripe has not approved this account for live payments. Finish your business details in Stripe.')}
   ${line(x.payoutsEnabled, x.payoutsEnabled ? 'Payouts to your bank are on.' : 'Payouts to your bank are not on yet.')}
   ${line(x.connectEnabled, x.connectEnabled ? 'Stripe Connect is on, so workers can set up payouts.' : 'Stripe Connect is not switched on. Workers cannot set up payouts yet.')}
   ${line(x.prices.length === 2, x.prices.length === 2 ? 'Professional Gold prices: ' + x.prices.map(p => `${money(p.amount)} per ${p.interval}`).join(' and ') + '.' : 'Professional Gold prices are created automatically at the first checkout.')}
   ${line(x.webhookUrl && !x.webhookMissing.length, !x.webhookUrl ? 'No webhook found in Stripe.' : x.webhookMissing.length ? `The webhook is missing these events: ${x.webhookMissing.map(esc).join(', ')}.` : `Webhook set up: ${esc(x.webhookUrl)}`)}
   ${line(x.webhookSecretSet, x.webhookSecretSet ? 'Webhook signing secret is set.' : 'Webhook signing secret is missing.')}
   ${line(x.lastEvent, x.lastEvent ? `Last confirmed message from Stripe: ${esc(x.lastEvent.event_type)}, ${new Date(x.lastEvent.created_at).toLocaleString('en-AU')}.` : 'No message from Stripe has arrived in this mode yet. The first payment will send one.')}
   ${x.otherProducts.length ? line(false, `Other active Stripe products, not used by TaskMate: ${x.otherProducts.map(esc).join(', ')}. Archive them in Stripe.`) : ''}</ul>
   ${x.livemode !== x.recordsLivemode ? `<div class="warn">Stripe is in ${x.livemode ? 'live' : 'test'} mode but TaskMate is counting ${x.recordsLivemode ? 'live' : 'test'} records, so payments are paused.</div><button class="btn" data-action="askMode" data-live="${x.livemode ? '1' : ''}">Switch TaskMate to ${x.livemode ? 'live' : 'test'} records</button>` : ''}`;
 } catch (error) { html = `<div class="error">${esc(error.message)}</div>`; }
 if ($('stripe')) $('stripe').innerHTML = html;
}

async function draw() {
 const page = TABS.some(t => t[0] === location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
 $('tabs').innerHTML = TABS.map(([id, name]) => `<a class="tab${id === page ? ' active' : ''}" style="text-decoration:none" href="#${id}">${name}</a>`).join('');
 const view = document.createElement('div'); view.id = 'view'; view.className = 'single'; view.innerHTML = '<p class="muted">Loading…</p>';
 $('view').replaceWith(view);
 try {
  if (page === 'overview') return await overview(view);
  if (page === 'settings') return await settings(view);
  view.innerHTML = `<div class="panel"><h2>${TABS.find(t => t[0] === page)[1]}</h2>${page === 'log' ? '' : `<label for="find">Search</label><input id="find" value="${esc(search)}" placeholder="Name, email or job">`}${VIEWS[page] ? `<label for="which">Show</label><select id="which">${VIEWS[page][1].map(([, name], i) => `<option value="${i}"${i === which ? ' selected' : ''}>${name}</option>`).join('')}</select>` : ''}<div id="list"><p class="muted">Loading…</p></div></div>`;
  await drawList(page);
 } catch (error) { view.innerHTML = `<div class="panel"><div class="error" role="alert">${esc(error.message)}</div></div>`; }
}
async function drawList(page) {
 const own = VIEWS[page];
 const find = kind => rpc('admin_list', {p_kind:kind, p_search:search});
 // Accounts and memberships are shown side by side, so a suspended member who could still be charged is easy to see.
 const [rows, others] = await Promise.all([own ? rpc(own[0], {p_view:own[1][which][0], p_search:search}) : find(page),
  page === 'accounts' ? find('memberships') : page === 'memberships' ? find('accounts') : []]);
 if (page === 'accounts') for (const row of rows) {
  const theirs = others.filter(m => m.user_id === row.id); // Newest first.
  row.memberships = [theirs.filter(isPlus), theirs.filter(m => !isPlus(m))].map(list => list.find(m => !ENDED.includes(m.status)) ?? list[0]).filter(Boolean);
 }
 if (page === 'memberships') for (const row of rows) row.suspended = Boolean(others.find(a => a.id === row.user_id)?.suspended_at);
 rowsShown = rows;
 if ($('list') && (location.hash.slice(1) === page)) $('list').innerHTML = table(LISTS[page], rows) + (rows.length === 200 ? '<p class="muted">Showing the first 200. Search to narrow this down.</p>' : '');
}

const form = (name, id, body, label, extra = '') => `<form data-form="${name}"><input type="hidden" name="id" value="${esc(id)}">${extra}${body}<label for="note">Note for the record</label><textarea id="note" name="note" rows="3" required maxlength="500"></textarea>${formEnd(label)}</form>`;
const on = d => `<input type="hidden" name="on" value="${d.on}">`;
/** Only says the money was sent when Stripe has said so. */
const refundResult = r => !r.cents ? 'The customer had already been refunded.' : r.confirmed
 ? `Stripe confirmed the refund of ${money(r.cents)}. Banks usually show it in 5 to 10 business days.`
 : `Stripe accepted the refund of ${money(r.cents)} but has not confirmed it yet. If the bank refuses it, that shows here under Job payments.`;
const done = async text => { closeModal(); await draw(); say(text); };

listen({
 closeModal,
 askSuspend: d => openModal(`<h2>${d.on ? 'Suspend' : 'Restore'} ${esc(d.name)}</h2><p>${d.on ? 'They cannot post, quote, book or buy while suspended. Nothing is deleted. If they pay for a membership, it stops renewing so their card is not charged again.' : 'They can use TaskMate again. A membership that was stopped stays stopped unless they turn it back on.'}</p>${form('suspend', d.id, '', d.on ? 'Suspend account' : 'Restore account', on(d))}`),
 askResolve: d => openModal(`<h2>Resolve dispute</h2>${form('resolve', d.id, `<label for="how">Decision</label><select id="how" name="how"><option value="completed">The job was completed. The customer pays.</option><option value="worker_fault">The worker is at fault. Counts against them.</option><option value="excluded">No one is at fault. Cancel without counting it.</option></select>${d.paid ? `<label for="money">The customer has already paid. Refund them?</label><select id="money" name="money" required><option value="">Choose…</option><option value="job">Yes, whatever is left of the ${money(d.job)} job price</option><option value="all">Yes, the job price and the booking fee</option><option value="none">No refund</option></select><p class="muted">The refund is sent first. If Stripe does not accept it, the dispute stays open so you can try again. For a part refund, choose “No refund” and use Job payments.</p>` : '<p class="muted">The customer has not paid for this job.</p>'}`, 'Resolve', `<input type="hidden" name="booking" value="${esc(d.booking)}">`)}`),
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
 askMode: d => openModal(`<h2>Switch to ${d.live ? 'live' : 'test'} records?</h2><p>Dashboards, tiers and memberships will count only ${d.live ? 'live' : 'test'} payments.</p><div class="formerror"></div><button class="btn" data-action="switchMode">Switch</button>`),
 switchMode: async () => { await api('admin/payments/use-current-mode'); await done('Payment mode updated.'); }
}, {
 refund: async f => { await api('admin/payments/refund-job', {paymentId:f.id, amountCents:Math.round(Number(f.back) * 100), includeBookingFee:Boolean(f.fee), alreadyRefundedCents:Number(f.done)}).then(async result => done(refundResult(result))); },
 settled: async f => { await api('admin/payments/refund-settled', {paymentId:f.id, note:f.note}); await done('Warning cleared and noted in the activity log.'); },
 gst: async f => { await rpc('admin_update_gst', {p_enabled:Boolean(f.enabled), p_rate_bps:Math.round(Number(f.rate) * 100)}); await done('GST settings saved.'); },
 suspend: async f => { await rpc('admin_set_suspended', {p_user:f.id, p_suspended:Boolean(f.on), p_note:f.note});
  if (!f.on) return done('Account restored.');
  let stopped;
  try { ({stopped} = await api('admin/payments/stop-renewals', {userId:f.id})); }
  catch (error) { await done(''); return say(`The account is suspended, but we could not check with Stripe that their membership is stopped: ${error.message} TaskMate tries again every hour. Check under Memberships.`, 'error'); }
  await done(stopped ? 'Account suspended. Stripe confirmed that they will not be charged for a membership again.' : 'Account suspended. They have no membership that could be charged.');
 },
 resolve: async f => {
  const back = f.money && f.money !== 'none' ? await api('admin/payments/refund-job', {bookingId:f.booking, includeBookingFee:f.money === 'all'}) : null;
  await rpc('admin_resolve_dispute', {p_dispute:f.id, p_resolution:f.how, p_note:f.note}); await done('Dispute resolved.' + (back ? ' ' + refundResult(back) : ''));
 },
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
 $('view').innerHTML = `<br><div class="panel"><h2>Administrators only</h2><p>${unavailable && !db ? esc(unavailable) : data.session ? 'This account does not have administrator access.' : 'Log in on the main site with an administrator account, then open this page again.'}</p><a class="btn" href="/#browse">Go to TaskMate</a></div>`;
}
