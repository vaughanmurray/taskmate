import { SUPABASE_URL } from './config.js';
import { $, api, closeModal, day, db, demo, esc, formEnd, listen, money, ok, openModal, percent, rpc, say, today, unavailable } from './lib.js';

const CATEGORIES = ['Handyman','Cleaning','Gardening','Painting','Delivery','Floor sanding','Moving','Other'];
const NAME_NOTE = 'Your full name is private. Other people see only your first name and the first letter of your surname, like “Vaughan M.”';
/** Places a worker can tick instead of typing. The names match what customers search for. */
const REGIONS = ['Brisbane','Ipswich','Logan','Redlands','Moreton Bay','Gold Coast','Sunshine Coast','Toowoomba','Lockyer Valley','Scenic Rim','Gympie','Fraser Coast','Bundaberg','Rockhampton','Mackay','Townsville','Cairns','Mount Isa'];
const STATES = ['QLD','NSW','VIC','SA','WA','TAS','NT','ACT'];
const MAX_PHOTOS = 6;
// The date at the top of /terms. Change both together.
const TERMS_VERSION = '2026-12-30';

// The booking fees and lowest job price come from the database, so this page never has its own copy of the numbers.
let pricing = null;
/** The signed-in customer's Customer Plus membership. The database checks it again for every booking. */
let plus = null;
const loadPlus = async () => plus = user && isCustomer() ? await rpc('customer_plus') : null;
/** Every page that shows a price needs both. A membership that cannot be read only makes the estimate too high, so it never stops a page. */
const loadPricing = async () => {
 [pricing] = await Promise.all([pricing ?? rpc('pricing'), plus ?? loadPlus().catch(error => console.error(error))]);
};
const PLUS_PRICE = '$80';
// "fees" is the list of fixed fees. It is empty if they were switched off on purpose. The database then charges a percentage, so this must too.
const standardFee = cents => pricing.fees ? pricing.fees.findLast(f => cents >= f.min_cents).fee_cents
 : Math.max(pricing.booking_fee_min_cents, Math.round(cents * pricing.booking_fee_bps / 10000));
const bookingFee = cents => plus?.active ? 0 : standardFee(cents);
const feeRule = () => {
 if (!pricing.fees) return `${percent(pricing.booking_fee_bps)} of the job price, minimum ${money(pricing.booking_fee_min_cents)}`;
 const fees = pricing.fees.map(f => f.fee_cents); return `${money(Math.min(...fees))} to ${money(Math.max(...fees))}, depending on the job price`;
};
const feeTable = () => !pricing.fees ? `<p>The booking fee is ${feeRule()}.</p>` : `<div class="tablewrap"><table class="fees"><thead><tr><th>Job price</th><th class="num">Booking fee</th></tr></thead><tbody>${pricing.fees.map((f, i) => {
 const next = pricing.fees[i + 1]?.min_cents;
 return `<tr><td>${!next ? `${money(f.min_cents)} or more` : i ? `${money(f.min_cents)} to ${money(next - 1)}` : `Under ${money(next)}`}</td><td class="num">${money(f.fee_cents)}</td></tr>`;
}).join('')}</tbody></table></div>`;
/** The job price, booking fee and total, always shown together. "waived" is what Customer Plus saved. */
const priceLines = (job, fee, waived = 0) => `<dl class="sum"><div><dt>Job price</dt><dd>${money(job)}</dd></div>
 <div><dt>TaskMate booking fee${waived ? '<div class="meta">Free with Customer Plus</div>' : ''}</dt><dd>${waived ? `<s class="meta">${money(waived)}</s> ` : ''}${money(fee)}</dd></div>
 <div class="total"><dt>Total</dt><dd>${money(job + fee)}</dd></div></dl>`;
const CLOSED = '<div class="warn">Online payments are not open yet, so quotes cannot be booked today. You can still post jobs and collect quotes for free.</div>';

let user = null;
let profile = null;
let isAdmin = false;
/** Unread messages, warnings from TaskMate and any pause on sending messages. */
let notices = null;

const isWorker = () => ['worker','both'].includes(profile?.role);
// A membership in one of these states can still be charged. In the overdue ones Stripe may be retrying the card.
const OVERDUE = ['past_due','unpaid','paused'], CHARGING = ['active','trialing',...OVERDUE];
const isCustomer = () => ['customer','both'].includes(profile?.role);

// One account has two dashboards. This only decides what is on screen. The database decides what is allowed.
const DASHBOARDS = {
 customer:{home:'customer', name:'Customer Dashboard', on:isCustomer, access:'customer access',
  gains:['Post jobs for free and compare quotes','Hire workers and manage your bookings','Pay online and review each other']},
 worker:{home:'dashboard', name:'Worker Dashboard', on:isWorker, access:'worker access',
  gains:['Create a professional worker profile','Browse jobs and send quotes','Manage your bookings and get paid','Start at Bronze and earn lower commission for free']}
};
const PAGE_DASHBOARD = {customer:'customer', post:'customer', jobs:'customer', workers:'customer', payments:'customer', plus:'customer',
 dashboard:'worker', browse:'worker', quotes:'worker', membership:'worker'};
let mode = 'customer';
const home = () => DASHBOARDS[mode].home;
const modeKey = () => 'taskmate-dashboard-' + user.id;
function setMode(next) {
 mode = next;
 try { localStorage.setItem(modeKey(), next); } catch { /* Private browsing can block this. The switch still works. */ }
}
function startMode() {
 let saved = null;
 try { saved = localStorage.getItem(modeKey()); } catch { /* As above. */ }
 // Accounts with one kind of access open on that side. New accounts open on the side chosen at sign up.
 const first = profile?.role === 'both' ? user.user_metadata?.start : profile?.role;
 return [saved, first].find(x => Object.hasOwn(DASHBOARDS, x ?? '')) ?? 'customer';
}
// Checked first, so a mistyped or cut-off link says the page is not available instead of showing an error.
const isId = text => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text ?? '');
const options = (list, chosen) => list.map(x => `<option${x === chosen ? ' selected' : ''}>${esc(x)}</option>`).join('');
const list = text => [...new Set(String(text).split(',').map(x => x.trim()).filter(Boolean))].slice(0, 20);
const mediaUrl = path => `${SUPABASE_URL}/storage/v1/object/public/worker-media/${path.split('/').map(encodeURIComponent).join('/')}`;

// ---------------------------------------------------------------- registration and login
// Email links return here with any problem described in the URL.
const linkError = new URLSearchParams(location.hash.slice(1)).get('error_description');

const AUTH_ERRORS = {
 user_already_exists:'An account with this email already exists. Please log in instead. One account lets you hire and work.',
 email_exists:'An account with this email already exists. Please log in instead. One account lets you hire and work.',
 invalid_credentials:'Incorrect email or password.',
 email_not_confirmed:'Please confirm your email address first. Check your inbox for the confirmation link.',
 email_address_invalid:'That email address was not accepted. Please check it and try again.',
 validation_failed:'Please enter a valid email address.',
 email_address_not_authorized:'We cannot send an email to this address yet. Please email TaskMate support. The address is on our Contact page.',
 over_email_send_rate_limit:'Too many emails have been sent. Please wait a while and try again.',
 over_request_rate_limit:'Too many attempts. Please wait a few minutes and try again.',
 signup_disabled:'New registrations are currently turned off.',
 email_provider_disabled:'Email registration is currently turned off.',
 same_password:'Choose a password that is different from your old one.'
};
function authError(error) {
 if (AUTH_ERRORS[error?.code]) return new Error(AUTH_ERRORS[error.code]);
 if (error?.name === 'AuthRetryableFetchError' || error instanceof TypeError) {
  return new Error(error.status
   ? 'The TaskMate account service had a problem and could not finish. Please try again in a few minutes.'
   : 'We could not reach the TaskMate account service. Check your internet connection and try again.');
 }
 // Supabase explains some problems itself, such as which password rule failed.
 const text = error?.message;
 return new Error(text && text !== '{}' ? text : 'Something went wrong. Please try again.');
}

function showAuth(screen, start) {
 if (!db) {
  return openModal('<h2>Accounts are unavailable</h2><div class="error">' + unavailable + '</div>');
 }
 if (demo) return openModal(demo.picker());
 if (screen === 'resend') {
  return openModal(`<h2>Get a new confirmation link</h2>
   <form data-form="resend">
    <label for="authEmail">Email address you signed up with</label>
    <input id="authEmail" name="email" type="email" required autocomplete="email">
    ${formEnd('Send confirmation link')}
   </form>`);
 }
 if (screen === 'forgot') {
  return openModal(`<h2>Reset your password</h2>
   <form data-form="forgot">
    <label for="authEmail">Email address</label>
    <input id="authEmail" name="email" type="email" required autocomplete="email">
    ${formEnd('Send reset link')}
   </form>`);
 }
 const login = screen === 'login';
 openModal(`<h2>${login ? 'Login to TaskMate' : 'Create your account'}</h2>
  <form data-form="${login ? 'login' : 'register'}">
   ${login ? '' : `<p class="muted">One free account to hire workers and find work.</p>
   <fieldset><legend>What would you like to do first?</legend>
    <label class="check"><input type="radio" name="start" value="customer"${start === 'worker' ? '' : ' checked'}> Hire someone</label>
    <label class="check"><input type="radio" name="start" value="worker"${start === 'worker' ? ' checked' : ''}> Find work</label>
    <p class="meta">You can switch at any time.</p></fieldset>
   <label for="authName">Full name</label>
   <input id="authName" name="name" required autocomplete="name" maxlength="120" placeholder="First name and surname" aria-describedby="authNameNote">
   <p class="meta note" id="authNameNote">${NAME_NOTE}</p>`}
   <label for="authEmail">Email address</label>
   <input id="authEmail" name="email" type="email" required autocomplete="email">
   <label for="authPassword">Password</label>
   <input id="authPassword" name="password" type="password" required autocomplete="${login ? 'current-password' : 'new-password'}" ${login ? '' : 'minlength="8" placeholder="At least 8 characters"'}>
   ${login ? '' : `<label class="check" for="authTerms"><input id="authTerms" name="terms" type="checkbox" required>
    <span>I am 18 or over and agree to the <a href="/terms" target="_blank">Terms and Conditions</a>. I have read the <a href="/privacy" target="_blank">Privacy Policy</a>.</span></label>`}
   ${formEnd(login ? 'Login' : 'Create account')}
  </form>
  ${login ? '<p><button class="btn small secondary" data-action="auth" data-screen="forgot">Forgot your password?</button><button class="btn small secondary" data-action="auth" data-screen="resend">Resend confirmation email</button></p>' : ''}`);
}

async function loadAccount() {
 user = null; profile = null; isAdmin = false; plus = null; notices = null;
 if (!db) return;
 const {data} = await db.auth.getSession();
 if (!data.session) return;
 const found = data.session.user;
 let loaded = [null, false];
 try {
  loaded = await Promise.all([
   ok(db.from('profiles').select('*').eq('id', found.id).maybeSingle()),
   rpc('am_i_admin')
  ]);
 } catch (error) {
  say(error.message, 'error');
 }
 // Set together. An email link makes the page redraw while this is loading, and a half-loaded
 // account would open on, and remember, the wrong dashboard.
 user = found;
 [profile, isAdmin] = loaded;
 mode = startMode();
}

// ---------------------------------------------------------------- page frame
/** All a suspended member can do is see and stop what they are being charged for. */
async function suspendedPage(view) {
 const rows = await ok(db.from('professional_subscriptions').select('product, status, plan_interval, paid_until, current_period_end, cancel_at_period_end').eq('user_id', user.id).order('created_at', {ascending:false}));
 const panel = ([product, name]) => {
  const s = rows.find(x => x.product === product && CHARGING.includes(x.status));
  if (!s) return '';
  const plan = s.plan_interval === 'year' ? 'annual' : 'monthly';
  return `<div class="panel"><h2>Your ${name} membership</h2>${s.cancel_at_period_end
   ? `<div class="notice">Your ${plan} membership ends on ${day(s.paid_until ?? s.current_period_end)}. You will not be charged again.</div>`
   : `<div class="warn">${OVERDUE.includes(s.status) ? 'Your last payment did not go through, and Stripe may try your card again.' : `Your ${plan} membership is set to renew on ${day(s.current_period_end)}.`} You can cancel it here.</div>
    ${cancelMembershipButton(product, s)}`}</div>`;
 };
 view.innerHTML = `<div class="panel"><h2>Your account is suspended</h2><p>You cannot post, quote, book or buy at the moment. Nothing has been deleted. Please <a href="/contact">contact TaskMate support</a>.</p></div>
  ${[['worker_gold', 'Professional Gold'], ['customer_plus', 'Customer Plus']].map(panel).join('')}`;
}
const cancelMembershipButton = (product, s) => `<button class="btn danger" data-action="askCancelMembership" data-product="${product}" data-now="${OVERDUE.includes(s.status) ? '1' : ''}">Cancel membership</button>`;

const unread = side => notices?.['unread_' + side] ?? 0;
const unreadTag = n => n ? ` <span class="count">${n > 99 ? '99+' : n}<span class="sr"> unread</span></span>` : '';
const clock = value => new Date(value).toLocaleString('en-AU', {day:'numeric', month:'short', hour:'numeric', minute:'2-digit'});
const pausedText = until => `Sending messages is paused on your account until ${clock(until)}, because of messages that looked like they shared contact or payment details. You can still read messages. If this is a mistake, please <a href="/contact">contact TaskMate</a>.`;

/** Never holds up a page. A problem here only means the numbers are not shown. */
async function loadNotices() {
 if (!user) { $('notices').innerHTML = ''; return; }
 const asked = user;
 const found = await rpc('my_notices').catch(error => { console.error('Notices', error); return null; });
 if (!found || user !== asked) return;
 notices = found;
 $('notices').innerHTML = `${notices.warnings.map(w => `<div class="warn"><strong>A message from TaskMate, ${day(w.at)}</strong><p class="pre">${esc(w.note)}</p><button class="btn small" data-action="readWarning" data-id="${esc(w.id)}">I have read this</button></div>`).join('')}
  ${notices.paused_until ? `<div class="warn">${pausedText(notices.paused_until)}</div>` : ''}`;
 for (const x of document.querySelectorAll('[data-unread]')) x.innerHTML = unreadTag(unread(x.dataset.unread));
}

function drawFrame(page) {
 const at = page === 'chat' ? 'messages' : page;
 $('accountArea').innerHTML = user
  ? `<span>${esc(profile?.display_name || user.email)}</span>
     ${isAdmin ? '<a class="btn small secondary" href="/admin">Admin</a>' : ''}
     <button class="btn small secondary" data-action="logout">Logout</button>`
  : `<button class="btn" data-action="auth" data-screen="register">Sign Up</button>
     <button class="btn secondary" data-action="auth" data-screen="login">Login</button>`;
 $('home').href = '#' + (user ? home() : 'browse');
 $('switch').classList.toggle('hidden', !user);
 $('switch').innerHTML = Object.entries(DASHBOARDS).map(([id, d]) =>
  `<a href="#${d.home}"${id === mode ? ' aria-current="true"' : ''}><span>${d.name}${id === mode ? '' : `<span data-unread="${id}">${unreadTag(unread(id))}</span>`}</span></a>`).join('');
 const bookings = ['bookings/' + mode, 'Bookings'], messages = ['messages/' + mode, `Messages<span data-unread="${mode}">${unreadTag(unread(mode))}</span>`];
 const tabs = !user ? [['browse','Browse jobs'], ['workers','Find workers'], ['post','Post a job'], ['plus','Customer fees'], ['membership','Worker rates']]
  : mode === 'customer' ? [['customer','Overview'], ['post','Post a job'], ['jobs','My jobs'], bookings, messages, ['payments','Payments'], ['plus','Customer Plus'], ['workers','Find workers'], ['profile','Profile']]
  : [['dashboard','Overview'], ['browse','Browse jobs'], ['quotes','My quotes'], bookings, messages, ['membership','Membership'], ['profile', isWorker() ? 'Worker profile' : 'Profile']];
 $('tabs').innerHTML = tabs.map(([id, name]) =>
  `<a class="tab${id.split('/')[0] === at ? ' active' : ''}" ${id.split('/')[0] === at ? 'aria-current="page"' : ''} style="text-decoration:none" href="#${id}">${name}</a>`).join('');
 // On a phone the tabs scroll sideways, so bring the current one into view.
 const current = $('tabs').querySelector('.active');
 if (current) $('tabs').scrollLeft = current.offsetLeft - $('tabs').offsetLeft - 20;
 $('hero').classList.toggle('hidden', Boolean(user) || page !== 'browse');
}

const needLogin = (text, start = 'customer') => `<div class="panel"><h2>Log in to continue</h2><p>${esc(text)}</p>
 <button class="btn" data-action="auth" data-screen="login">Login</button>
 <button class="btn secondary" data-action="auth" data-screen="register" data-start="${start}">Sign Up</button></div>`;

const activateButton = (side, kind = '') => `<button class="btn ${kind}" data-action="activate" data-side="${side}">Activate ${DASHBOARDS[side].access}</button>`;
const activatePanel = side => `<div class="panel"><h2>Activate your ${DASHBOARDS[side].name}</h2>
 <p>It is free, and you keep this account, email address and password. Everything in your ${DASHBOARDS[side === 'worker' ? 'customer' : 'worker'].name} stays as it is.</p>
 <ul>${DASHBOARDS[side].gains.map(g => `<li>${g}</li>`).join('')}</ul>${activateButton(side)}</div>`;

const empty = (text, link = '') => `<div class="empty">${esc(text)}${link ? '<br><br>' + link : ''}</div>`;
const budget = job => `${money(job.budget_cents)}${job.budget_flexible ? '<div class="meta">flexible</div>' : ''}`;
const place = x => [x.suburb, x.state].filter(Boolean).map(esc).join(', ');

function avatar(w) {
 return w.avatar_path
  ? `<img class="avatar" src="${esc(mediaUrl(w.avatar_path))}" alt="">`
  : `<span class="avatar" aria-hidden="true">${esc((w.name || '?').slice(0, 1).toUpperCase())}</span>`;
}
function badges(w) {
 return `${w.professional ? '<span class="tag gold">★ Professional Gold</span>' : ''}
  ${w.professional && w.tier_rank < 3 ? '' : `<span class="tag">${esc(w.tier)} tier</span>`}
  ${w.review_count ? `<span class="tag green">★ ${esc(w.rating)} (${w.review_count})</span>` : '<span class="tag grey">No reviews yet</span>'}
  <span class="tag grey">${w.completed_jobs} job${w.completed_jobs === 1 ? '' : 's'} done</span>`;
}
function person(w) {
 return `<div class="person">${avatar(w)}<div>
  <h3>${esc(w.name)}</h3>
  <div class="meta">${place(w) || 'Location not given'}</div>
  ${w.headline ? `<div>${esc(w.headline)}</div>` : ''}${badges(w)}</div></div>`;
}

// ---------------------------------------------------------------- reviews and credentials
const stars = n => `<span class="stars" role="img" aria-label="${n} out of 5 stars">${'★'.repeat(n)}${'☆'.repeat(5 - n)}</span>`;
const starTag = x => x?.review_count ? `<span class="tag green">★ ${esc(x.rating)} (${count(x.review_count, 'review')})</span>` : '<span class="tag grey">No reviews yet</span>';
const reportLink = r => !user || r.mine ? '' : r.reported ? '<span class="meta">Reported to TaskMate</span>'
 : `<button class="link" data-action="askReportReview" data-id="${esc(r.id)}">Report this review</button>`;
const reviewItem = r => `<li class="review"><div>${stars(r.rating)} <span class="meta">${r.category ? esc(r.category) + ' · ' : ''}${day(r.date)}</span></div>
 ${r.comment ? `<p class="pre">${esc(r.comment)}</p>` : ''}${reportLink(r)}</li>`;
const reviewList = (reviews, none) => reviews.length ? `<ul class="plain">${reviews.map(reviewItem).join('')}</ul>` : `<p class="muted">${none}</p>`;

const KINDS = {licence:'Licence', insurance:'Insurance', qualification:'Qualification', certificate:'Certificate'};
const GROUPS = [['Qualifications and licences', ['licence','qualification']], ['Certificates and insurance', ['certificate','insurance']]];
const credentialItem = c => `<li><strong>${esc(c.title)}</strong> <span class="meta">${KINDS[c.kind]}${c.issuer ? ' · ' + esc(c.issuer) : ''}${c.expires_on ? ' · Valid to ' + day(c.expires_on) : ''}</span>
 ${c.seen ? '<span class="tag green">Document seen by TaskMate</span>' : '<span class="tag grey">Stated by the worker</span>'}</li>`;
const credentialNote = 'TaskMate does not confirm these with whoever issued them. “Document seen” means only that we have looked at a copy. Ask the worker for proof before work starts.';
/** What a customer needs to compare workers, shown on the quote itself. */
const quoteFacts = w => `<dl class="facts">
 <div><dt>Services</dt><dd>${w.skills.length ? w.skills.map(esc).join(', ') : 'Not given'}</dd></div>
 <div><dt>Experience</dt><dd class="pre">${w.experience ? esc(w.experience.length > 200 ? w.experience.slice(0, 200) + '…' : w.experience) : 'Not given'}</dd></div>
 ${GROUPS.map(([name, kinds]) => `<div><dt>${name}</dt><dd>${w.credentials.filter(c => kinds.includes(c.kind)).map(c => esc(c.title) + (c.seen ? ' (document seen)' : '')).join('<br>') || 'None listed'}</dd></div>`).join('')}</dl>`;

// ---------------------------------------------------------------- pages
const filters = {search:'', area:'', category:'', wsearch:'', warea:''};

async function drawJobs() {
 const jobs = await rpc('browse_jobs', {p_search:filters.search, p_area:filters.area, p_category:filters.category});
 if (!$('results')) return;
 $('results').innerHTML = jobs.length ? jobs.map(job => `<article class="job">
  <div class="jobtop"><div><h3>${esc(job.title)}</h3>
   <div class="meta">📍 ${place(job)} · ${job.preferred_date ? 'Needed ' + day(job.preferred_date) : 'Flexible date'}</div></div>
   <div class="price">${budget(job)}</div></div>
  <span class="tag">${esc(job.category)}</span>
  ${job.mine ? '<span class="tag green">Your job</span>' : ''}${job.quoted ? '<span class="tag green">You quoted</span>' : ''}
  ${job.description ? `<p>${esc(job.description.length > 220 ? job.description.slice(0, 220) + '…' : job.description)}</p>` : '<p class="muted">Log in to read the full description.</p>'}
  <div class="jobactions"><span class="meta">${job.quote_count} quote${job.quote_count === 1 ? '' : 's'} · Posted ${day(job.created_at)}</span>
   <a class="btn secondary" href="#job/${esc(job.id)}">${job.mine ? 'View quotes' : 'View / quote'}</a></div>
 </article>`).join('')
  : empty(filters.search || filters.area || filters.category ? 'No open jobs match your search.' : 'No open jobs yet. New jobs appear here as soon as they are posted.',
    user ? '' : '<a class="btn" href="#post">Post a job</a>');
}

async function drawWorkers() {
 const workers = await rpc('list_workers', {p_search:filters.wsearch, p_area:filters.warea});
 if (!$('results')) return;
 const card = w => `<article class="job">${person(w)}
  <p>${esc((w.bio || '').length > 180 ? w.bio.slice(0, 180) + '…' : w.bio)}</p>
  <div>${w.skills.slice(0, 6).map(s => `<span class="tag">${esc(s)}</span>`).join('')}</div>
  <div class="jobactions"><span class="meta">${w.service_areas.length ? 'Works in ' + esc(w.service_areas.slice(0, 4).join(', ')) : ''}</span>
  <a class="btn secondary" href="#worker/${esc(w.id)}">View profile</a></div></article>`;
 const featured = workers.filter(w => w.professional), others = workers.filter(w => !w.professional);
 $('results').innerHTML = workers.length
  ? (featured.length ? `<h3>Featured professionals</h3>${featured.map(card).join('')}` : '')
    + (others.length ? `${featured.length ? '<h3>All workers</h3>' : ''}${others.map(card).join('')}` : '')
  : empty(filters.wsearch || filters.warea ? 'No workers match your search.' : 'No worker profiles yet.');
}

async function jobPhotos(jobId) {
 const box = db.storage.from('job-photos');
 const files = await ok(box.list(jobId, {limit:MAX_PHOTOS}));
 if (!files.length) return '';
 const signed = await ok(box.createSignedUrls(files.map(f => `${jobId}/${f.name}`), 3600));
 return `<div class="photos">${signed.filter(s => s.signedUrl).map(s =>
  `<figure><a href="${esc(s.signedUrl)}" target="_blank" rel="noopener"><img src="${esc(s.signedUrl)}" alt="Job photo"></a></figure>`).join('')}</div>`;
}

const budgetNote = cents => cents >= pricing.min_job_cents
 ? `At this price you would pay ${money(cents + bookingFee(cents))} in total, ${plus?.active ? 'with no booking fee because you have Customer Plus' : `including a ${money(bookingFee(cents))} TaskMate booking fee`}.`
 : plus?.active ? 'You have Customer Plus, so you pay only the job price.' : `The total you pay is the job price plus a TaskMate booking fee: ${feeRule()}.`;
const jobForm = (job = {}) => `
 <div class="formgrid">
  <div class="field full"><label for="title">Job title *</label>
   <input id="title" name="title" required minlength="5" maxlength="120" value="${esc(job.title)}" placeholder="Repair a damaged fence"></div>
  <div class="field"><label for="cat">Category *</label>
   <select id="cat" name="category" required><option value="">Choose category</option>${options(CATEGORIES, job.category)}</select></div>
  <div class="field"><label for="budget">Budget (AUD) *</label>
   <input id="budget" name="budget" type="number" min="${pricing.min_job_cents / 100}" max="100000" step="1" required aria-describedby="budgettotal" value="${job.budget_cents ? job.budget_cents / 100 : ''}" placeholder="150">
   <label class="check"><input type="checkbox" name="flexible" ${job.budget_flexible ? 'checked' : ''}> This is only a guide. I am open to quotes.</label>
   <p class="meta" id="budgettotal" aria-live="polite">${budgetNote(job.budget_cents)}</p></div>
  <div class="field"><label for="suburb">Suburb *</label>
   <input id="suburb" name="suburb" required maxlength="100" value="${esc(job.suburb)}" placeholder="Ipswich"></div>
  <div class="field"><label for="state">State *</label><select id="state" name="state" aria-describedby="statenote"><option>QLD</option></select>
   <p class="meta note" id="statenote">Jobs are in Queensland only for now.</p></div>
  <div class="field"><label for="date">When needed?</label>
   <input id="date" name="date" type="date" min="${today()}" value="${esc(job.preferred_date)}"></div>
  ${job.id ? '' : `<div class="field"><label for="photos">Photos (up to ${MAX_PHOTOS})</label>
   <input id="photos" name="photos" type="file" accept="image/*" multiple></div>`}
  <div class="field full"><label for="description">Description *</label>
   <textarea id="description" name="description" rows="5" required minlength="10" maxlength="3000" placeholder="Explain the work...">${esc(job.description)}</textarea></div>
 </div>`;

const STEPS = [['awaiting_payment','Chosen'],['pending','Paid'],['confirmed','Accepted'],['in_progress','In progress'],['awaiting_confirmation','Done'],['completed','Confirmed']];

/** Where the worker's share is, in plain words. */
const paidOut = p => p.card_dispute ? 'The customer’s bank is disputing this payment, so your share is on hold until the bank decides.'
 : p.payout?.status === 'paid' ? `Your share reached your bank on ${day(p.payout.arrival_date)}.`
 : p.payout?.status === 'failed' ? 'Your bank did not accept the payout. Please check your bank details in Payouts.'
 : p.payout ? `Your share is on its way to your bank, due ${day(p.payout.arrival_date)}.`
 : p.sent_cents ? 'Your share is in your Stripe balance and goes to your bank automatically.'
 : p.released ? 'Your share is being sent to your Stripe balance.'
 : `TaskMate has the customer’s payment. ${p.payout_block ?? 'Your share is about to be sent'}.`;
/** Whether a customer's refund has been sent. */
const refundText = p => p.refund_due ? 'Your refund is being sent to your card.' : p.refunded_cents ? `${money(p.refunded_cents + (p.booking_fee_refunded_cents ?? 0))} was refunded.` : '';

/** A customer picks which worker to write to. A worker always writes to the customer. */
const chatLink = (job, worker) => `#chat/${esc(job)}${worker ? '/' + esc(worker) : ''}`;

function bookingCard(b) {
 const worker = b.role === 'worker', at = STEPS.findIndex(s => s[0] === b.stage), p = b.payment, id = `data-id="${esc(b.id)}"`;
 const act = (action, label, kind = '') => `<button class="btn small ${kind}" data-action="${action}" ${id}>${label}</button>`;
 const report = act('reportProblem', 'Report a problem', 'secondary'), cancel = act('askCancel', 'Cancel booking', 'danger');
 let text = '', buttons = '';
 if (b.stage === 'awaiting_payment') {
  text = worker ? 'The customer chose your quote. You can accept the job once they have paid.' : `Not booked yet. Pay ${money(b.total_cents)} now, and the worker is asked to accept once Stripe confirms your payment. The job opens to other workers again if it is not paid within a day.`;
  if (p?.failure_reason && !worker) text += ` The last payment did not go through: ${p.failure_reason}`;
  buttons = worker ? '' : act('askPay', `Review and pay ${money(b.total_cents)}`) + act('cancelUnpaid', 'Choose someone else', 'secondary');
 } else if (b.stage === 'pending') {
  text = worker ? 'The customer chose your quote and has paid. Accept the job to confirm it.' : 'Paid. Waiting for the worker to accept. If they decline, you get everything back.';
  buttons = worker ? `<button class="btn small" data-action="askAccept" ${id} data-date="${esc(b.date)}">Accept job</button>${act('declineJob', 'Decline', 'danger')}` : cancel;
 } else if (b.stage === 'confirmed') {
  text = `Booked for ${day(b.date)}.`; buttons = (worker ? act('startJob', 'Start job') : '') + report + cancel;
 } else if (b.stage === 'in_progress') {
  text = 'Work is under way.'; buttons = (worker ? act('markDone', 'Mark as done') + report + cancel : report);
 } else if (b.stage === 'awaiting_confirmation') {
  const paid = p?.status === 'paid'; // Bookings made on the earlier website are paid for afterwards.
  text = worker ? `Waiting for the customer to check the work and ${paid ? 'release your payment' : 'confirm the job is done'}.`
   : `The worker says this job is done. Please check the work. ${paid ? 'TaskMate keeps your payment until you release it, or until a reported problem is settled.' : 'You pay once you confirm.'}`;
  buttons = (worker ? '' : act('confirmDone', paid ? 'Confirm and release payment' : 'Confirm job is done')) + report;
 } else if (b.stage === 'disputed') {
  text = `A problem was reported. TaskMate is reviewing it${p?.status === 'paid' && !p.released ? ', and the worker is not paid until it is settled' : ''}.`;
 } else if (b.stage === 'cancelled') {
  text = `Cancelled by ${b.cancelled_by === 'admin' ? 'TaskMate' : b.cancelled_by === b.role ? 'you' : 'the ' + b.cancelled_by}.${p?.status === 'paid' && !worker ? ' ' + refundText(p) : ''}`;
  if (p?.status === 'paid' && !worker) buttons = act('receipt', 'View receipt', 'secondary');
 } else if (b.stage === 'completed') {
  if (p?.status === 'pending') {
   text = worker ? (b.worker_can_be_paid ? 'Waiting for the customer to pay.' : 'Set up payouts on your dashboard so the customer can pay you.')
    : b.worker_can_be_paid ? 'Job confirmed. Please pay for the work.' : 'Job confirmed. You can pay as soon as the worker finishes setting up their payouts.';
   if (p.failure_reason) text += ` The last payment did not go through: ${p.failure_reason}`;
   buttons = (worker || !b.worker_can_be_paid ? '' : act('askPay', `Review and pay ${money(b.total_cents)}`)) + report;
  } else if (p?.status === 'paid') {
   text = p.refund_status === 'refunded' ? (worker ? 'This job was refunded to the customer.' : refundText(p)) : `Paid ${day(p.paid_at)}.` + (p.refund_status === 'partial' ? ` ${money(p.refunded_cents)} was refunded.` : '');
   if (worker && p.refund_status !== 'refunded') text += ' ' + paidOut(p);
   buttons = (worker ? '' : act('receipt', 'View receipt', 'secondary')) + (b.can_review ? act('askReview', worker ? 'Review the customer' : 'Review the worker') : '') + report;
  }
 }
 return `<article class="job"><div class="jobtop"><div><h3>${esc(b.title)}</h3>
   <div class="meta">${worker ? 'Customer' : 'Worker'}: <a href="#${worker ? 'member/' + esc(b.customer_id) : 'worker/' + esc(b.worker_id)}">${esc(b.other_name)}</a>${b.other_stars.review_count ? ` ★ ${esc(b.other_stars.rating)} (${b.other_stars.review_count})` : ''} · ${esc(b.suburb)}
   ${b.other_phone ? ` · <a href="tel:${esc(b.other_phone.replace(/[^+\d]/g, ''))}">${esc(b.other_phone)}</a>` : ''}</div></div>
   <div class="price">${money(worker ? b.amount_cents : b.total_cents)}${worker ? '' : `<div class="meta">${money(b.amount_cents)} job + ${b.waived_cents ? 'no booking fee with Customer Plus' : money(b.booking_fee_cents) + ' booking fee'}</div>`}</div></div>
  ${at >= 0 ? `<ol class="steps">${STEPS.map((s, i) => `<li class="${i <= at ? 'done' : ''}">${s[1]}</li>`).join('')}</ol>` : ''}
  <p>${esc(text)}</p>
  ${worker && p?.net_cents != null && p.status !== 'cancelled' && b.stage !== 'cancelled' ? `<p class="meta">Commission ${percent(p.commission_rate_bps)}: ${money(p.commission_cents)}${p.gst_cents ? ` + GST ${money(p.gst_cents)}` : ''} · You receive ${money(p.net_cents)}</p>` : ''}
  ${b.my_review ? `<div class="review"><div class="meta">Your review of the ${worker ? 'customer' : 'worker'}${b.my_review.hidden ? ' · Hidden by TaskMate' : ''}</div>${stars(b.my_review.rating)}${b.my_review.comment ? `<p class="pre">${esc(b.my_review.comment)}</p>` : ''}</div>` : ''}
  ${b.their_review ? `<div class="review"><div class="meta">The ${worker ? 'customer' : 'worker'}’s review of you</div>${stars(b.their_review.rating)}${b.their_review.comment ? `<p class="pre">${esc(b.their_review.comment)}</p>` : ''}${reportLink(b.their_review)}</div>` : ''}
  <div>${buttons}${b.stage === 'cancelled' ? '' : `<a class="btn small secondary" href="${chatLink(b.job_id, worker ? null : b.worker_id)}">Message the ${worker ? 'customer' : 'worker'}</a>`}</div></article>`;
}

function tierCards(tiers, currentRank, label = 'Your tier') {
 return `<div class="grid4">${tiers.map(t => `<div class="box${t.rank === currentRank ? ' now' : ''}">
  <h3>${esc(t.name)}</h3><div class="big">${percent(t.commission_bps)}</div><div class="muted">commission</div>
  <p>${t.rank === 1 ? 'Where every worker starts.' : `Earn ${money(t.min_earnings_cents)}+ in 30 days and complete ${percent(t.min_completion_bps)}+ of accepted jobs.`}</p>
  <span class="tag green">Free to earn</span>${t.rank === currentRank ? ` <span class="tag">${label}</span>` : ''}</div>`).join('')}</div>`;
}

const JOB_LABEL = {open:'Open for quotes',assigned:'Worker chosen',in_progress:'In progress',completed:'Completed',cancelled:'Cancelled',disputed:'Problem reported'};
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const myJobs = () => ok(db.from('jobs').select('*, quotes(status)').eq('customer_id', user.id).order('created_at', {ascending:false}));
/** The job page never receives the customer's identity. */
const jobDetails = id => isId(id) ? rpc('job_details', {p_job:id}) : null;
const quotesWaiting = job => job.quotes.filter(q => q.status === 'pending').length;
const isPast = b => b.stage === 'cancelled' || (b.stage === 'completed' && b.payment?.status !== 'pending');
const jobCard = j => `<article class="job">
 <div class="jobtop"><div><h3>${esc(j.title)}</h3><div class="meta">📍 ${place(j)} · Posted ${day(j.created_at)}</div></div><div class="price">${budget(j)}</div></div>
 <span class="tag ${j.status === 'completed' ? 'green' : j.status === 'cancelled' ? 'grey' : j.status === 'disputed' ? 'red' : ''}">${JOB_LABEL[j.status]}</span>
 ${j.status === 'open' ? `<span class="tag green">${count(quotesWaiting(j), 'quote')}</span>` : ''}
 <div class="jobactions"><span></span><a class="btn secondary" href="#job/${esc(j.id)}">${j.status === 'open' ? 'Compare quotes' : 'View job'}</a></div></article>`;
const messageTask = side => unread(side) ? [[`Read ${count(unread(side), 'new message')}`, side === 'customer' ? 'From workers about your jobs' : 'From customers about their jobs', '#messages/' + side]] : [];
const taskPanel = tasks => tasks.length ? `<div class="panel"><h2>Needs your attention</h2><ul class="tasks">${tasks.map(([what, title, href]) =>
 `<li><a href="${esc(href)}"><strong>${esc(what)}</strong><span>${esc(title)}</span></a></li>`).join('')}</ul></div>` : '';

/** One line about this customer's membership, or nothing if they have never had one. */
function plusStatus() {
 const s = plus?.subscription;
 if (!s) return '';
 if (['past_due','unpaid'].includes(s.status)) return `<div class="error">Your Customer Plus renewal did not go through${plus.active ? '. Update your card to keep booking without a fee.' : ', so new bookings have the normal booking fee. Update your card to turn it back on.'}</div>`;
 if (plus.active) return `<div class="notice"><strong>Customer Plus is active.</strong> ${s.cancel_at_period_end ? `It ends on ${day(s.paid_until)} and will not renew.` : `It renews on ${day(s.current_period_end)} for ${PLUS_PRICE}.`}</div>`;
 if (CHARGING.includes(s.status)) return '<div class="warn">Stripe is confirming your payment. Customer Plus starts as soon as it is confirmed.</div>';
 return s.paid_until ? '<div class="warn">Your Customer Plus membership has ended. New bookings have the normal booking fee.</div>' : '';
}
const membershipPayments = list => `<div class="tablewrap"><table><thead><tr><th>Date</th><th>Plan</th><th>Status</th><th>Covers until</th><th class="num">Amount</th><th></th></tr></thead><tbody>${
 list.map(p => `<tr><td>${day(p.paid_at || p.created_at)}</td><td>${p.plan_interval === 'year' ? 'Annual' : 'Monthly'}</td><td>${{paid:'Paid',failed:'Failed',refunded:'Refunded',disputed:'Disputed'}[p.status] || 'Pending'}${p.failure_reason ? `<div class="meta">${esc(p.failure_reason)}</div>` : ''}</td><td>${day(p.period_end)}</td><td class="num">${money(p.amount_cents)}</td><td>${/^https:\/\//.test(p.invoice_url || '') ? `<a href="${esc(p.invoice_url)}" target="_blank" rel="noopener">Invoice</a>` : ''}</td></tr>`).join('')}</tbody></table></div>`;

/** Each service opens the workers who offer it. */
const categoryLinks = () => `<div class="chips" role="group" aria-label="Services">${CATEGORIES.filter(c => c !== 'Other').map(c => `<button class="chip" data-action="pickService" data-name="${esc(c)}"${filters.wsearch === c ? ' aria-pressed="true"' : ''}>${esc(c)}</button>`).join('')}</div>`;

// A phone number shared on a booking that was later cancelled is not shown any more.
const HIDDEN_TEXT = '<em class="muted">Hidden, because this booking ended.</em>';
const threadHtml = c => c.messages.length ? c.messages.map(m => `<div class="bubble${m.mine ? ' mine' : ''}"><p class="pre">${m.text == null ? HIDDEN_TEXT : esc(m.text)}</p><div class="meta">${m.mine ? 'You' : esc(c.other_name)}, ${clock(m.at)}</div></div>`).join('')
 : '<p class="muted">No messages yet.</p>';
let refreshChat = null;
/** What happened to text TaskMate checks. It is refused with the reason, and what was typed stays in the form. */
function accepted(r) {
 if (r.status === 'paused' || r.paused_until) throw new Error(`${r.warning ? r.warning + ' ' : ''}Sending messages is paused on your account until ${clock(r.until ?? r.paused_until)}.`);
 if (r.status === 'blocked') throw new Error(r.warning + (r.attempts_left < 3 ? ` If this happens ${count(r.attempts_left, 'more time')}, sending messages is paused for a day.` : ''));
 return r;
}
const checkPublic = async (source, fields, job = null) => accepted(await rpc('check_public_text', {p_source:source, p_fields:fields.filter(Boolean), p_job:job}));

const pages = {
 async browse(view) {
  view.innerHTML = `<div class="layout" style="padding-bottom:0"><div class="panel">
    ${user ? '' : `<h2>What do you need done?</h2>${categoryLinks()}`}
    <h2>Jobs near you</h2>
    <div class="formgrid">
     <div class="field"><label for="search">Search jobs</label><input id="search" data-filter="search" value="${esc(filters.search)}" placeholder="Search jobs or skills..."></div>
     <div class="field"><label for="area">Area</label><input id="area" data-filter="area" value="${esc(filters.area)}" placeholder="Suburb"></div>
     <div class="field"><label for="fcat">Category</label><select id="fcat" data-filter="category"><option value="">All categories</option>${options(CATEGORIES, filters.category)}</select></div>
    </div><div id="results" class="jobs"><p class="muted">Loading jobs…</p></div></div>
   <aside class="side"><h3>How TaskMate works</h3><ol><li>Customers post a job for free.</li><li>Workers send quotes.</li><li>The customer accepts a quote and pays online.</li>
    <li>The customer confirms the work is done, and TaskMate sends the worker their share.</li><li>The customer and the worker review each other.</li></ol>
    <p class="muted">Customers pay the job price plus a TaskMate booking fee: ${feeRule()}. You always see the total before you pay. <a href="#plus">See the booking fees</a></p>
    <p><a href="#membership">See worker commission rates</a></p></aside></div>`;
  await drawJobs();
 },

 async workers(view) {
  view.innerHTML = `<div class="panel"><h2>Find workers</h2>${categoryLinks()}<div class="formgrid">
    <div class="field"><label for="wsearch">Service or name</label><input id="wsearch" data-filter="wsearch" value="${esc(filters.wsearch)}" placeholder="Cleaning"></div>
    <div class="field"><label for="warea">Area</label><input id="warea" data-filter="warea" value="${esc(filters.warea)}" placeholder="Suburb"></div></div>
   <div id="results" class="jobs"><p class="muted">Loading workers…</p></div></div>`;
  await drawWorkers();
 },

 async worker(view, id) {
  const w = isId(id) ? await rpc('worker_profile', {p_worker:id}) : null;
  view.innerHTML = !w ? `<div class="panel">${empty('This worker profile is not available.')}</div>` : `<div class="panel">
   ${person(w)}<p class="pre">${esc(w.bio || 'No description yet.')}</p>
   <h3>Skills and services</h3>${w.skills.length ? w.skills.map(s => `<span class="tag">${esc(s)}</span>`).join('') : '<p class="muted">None listed.</p>'}
   ${w.service_areas.length ? `<h3>Service areas</h3>${w.service_areas.map(s => `<span class="tag grey">${esc(s)}</span>`).join('')}` : ''}
   <h3>Work experience</h3>${w.experience ? `<p class="pre">${esc(w.experience)}</p>` : '<p class="muted">None listed.</p>'}
   ${GROUPS.map(([name, kinds]) => { const own = w.credentials.filter(c => kinds.includes(c.kind));
    return `<h3>${name}</h3>${own.length ? `<ul class="plain">${own.map(credentialItem).join('')}</ul>` : '<p class="muted">None listed.</p>'}`; }).join('')}
   ${w.credentials.length ? `<p class="meta">${credentialNote}</p>` : ''}
   ${w.portfolio_paths.length ? `<h3>Portfolio</h3><div class="photos">${w.portfolio_paths.map(p => `<figure><a href="${esc(mediaUrl(p))}" target="_blank" rel="noopener"><img src="${esc(mediaUrl(p))}" alt="Portfolio photo"></a></figure>`).join('')}</div>` : ''}
   <h3>Completed jobs (${w.completed_jobs})</h3>${w.history.length ? `<ul class="plain">${w.history.map(h => `<li><strong>${esc(h.category)}</strong> <span class="meta">${day(h.date)}</span> ${h.rating ? stars(h.rating) : '<span class="meta">Not rated</span>'}</li>`).join('')}</ul>${w.completed_jobs > w.history.length ? '<p class="meta">Showing the latest 20.</p>' : ''}` : '<p class="muted">No completed jobs on TaskMate yet.</p>'}
   <h3>Reviews from customers</h3>${reviewList(w.reviews, 'No reviews yet.')}
   </div>`;
 },

 /** A customer's reviews. Only that customer, and workers they have booked, can open it. */
 async member(view, id) {
  if (!user) return view.innerHTML = needLogin('Log in to see this profile.');
  const c = isId(id) ? await rpc('customer_profile', {p_customer:id}) : null;
  view.innerHTML = !c ? `<div class="panel">${empty('This customer profile is not available.')}</div>` : `<div class="panel">
   <div class="person">${avatar(c)}<div><h3>${esc(c.name)}</h3><div class="meta">Customer · Joined ${day(c.member_since)}</div>
    ${starTag(c)}<span class="tag grey">${count(c.completed_jobs, 'job')} completed</span></div></div>
   <h3>Reviews from workers</h3>${reviewList(c.reviews, 'No reviews yet.')}</div>`;
 },

 async post(view) {
  if (!user) return view.innerHTML = needLogin('Create a free account to post a job.');
  if (!isCustomer()) return view.innerHTML = activatePanel('customer');
  await loadPlus();
  view.innerHTML = `<div class="panel"><h2>Post a job</h2>
   <p>Posting is free. You pay only when you accept a quote.</p>
   <p class="muted">Anyone can see the title, suburb, budget and date. Only signed-in members can see the description and photos. Workers see only your first name and the first letter of your surname, and only if they message you or you book them. Leave out your street address, phone number and email address.</p>
   <form data-form="post">${jobForm()}${formEnd('Publish job')}</form></div>`;
 },

 async jobs(view) {
  if (!user) return view.innerHTML = needLogin('Log in to see your jobs.');
  if (!isCustomer()) return view.innerHTML = activatePanel('customer');
  const jobs = await myJobs();
  view.innerHTML = `<div class="panel"><div class="heading"><h2>My jobs</h2><a class="btn" href="#post">＋ Post a job</a></div><div class="jobs">${
   jobs.length ? jobs.map(jobCard).join('') : empty('You have not posted any jobs yet.')}</div></div>`;
 },

 async customer(view) {
  if (!user) return view.innerHTML = needLogin('Log in to open your Customer Dashboard.');
  if (!isCustomer()) return view.innerHTML = activatePanel('customer');
  const [jobs, all] = await Promise.all([myJobs(), rpc('my_bookings'), loadPlus(), noticed]);
  const bookings = all.filter(b => b.role === 'customer'), open = jobs.filter(j => j.status === 'open'), link = '#bookings/customer';
  const tasks = [
   ...messageTask('customer'),
   ...open.filter(quotesWaiting).map(j => [`Compare ${count(quotesWaiting(j), 'quote')}`, j.title, '#job/' + j.id]),
   ...bookings.filter(b => b.stage === 'awaiting_confirmation').map(b => ['Check the work, then release the payment', b.title, link]),
   ...bookings.filter(b => ['awaiting_payment','completed'].includes(b.stage) && b.payment?.status === 'pending').map(b => [`Pay ${money(b.total_cents)}`, b.title, link]),
   ...bookings.filter(b => b.can_review).map(b => ['Review the worker', b.title, link])
  ];
  const box = (label, value, href) => `<a class="box" href="${href}"><span class="muted">${label}</span><span class="big">${value}</span></a>`;
  view.innerHTML = `<div class="grid3 stats">${box('Open jobs', open.length, '#jobs')}${box('Quotes to compare', open.reduce((n, j) => n + quotesWaiting(j), 0), '#jobs')}${box('Current bookings', bookings.filter(b => !isPast(b)).length, link)}</div>
   ${taskPanel(tasks)}
   <div class="panel"><div class="heading"><h2>Customer Plus</h2><a class="btn secondary" href="#plus">${plus.active ? 'Manage membership' : 'See how it works'}</a></div>${plusStatus() || `<p>Pay no TaskMate booking fees for a year. ${PLUS_PRICE} AUD.</p>`}</div>
   <div class="panel"><div class="heading"><h2>Recent jobs</h2><div><a class="btn" href="#post">＋ Post a job</a><a class="btn secondary" href="#workers">Find workers</a></div></div>
    <div class="jobs">${jobs.length ? jobs.slice(0, 3).map(jobCard).join('') : empty('You have not posted any jobs yet. Post one and workers can start sending quotes.')}</div>
    ${jobs.length > 3 ? '<p><a href="#jobs">See all my jobs</a></p>' : ''}</div>`;
 },

 async job(view, id) {
  if (!user) return view.innerHTML = needLogin('Create a free account to read the full job and send a quote.', 'worker');
  const job = await jobDetails(id);
  if (!job) return view.innerHTML = `<div class="panel">${empty('This job is no longer available.', '<a class="btn" href="#browse">Browse jobs</a>')}</div>`;
  const mine = job.mine;
  // Your own job belongs to the customer side, and anyone else's job to the worker side.
  if (view.isConnected && mode !== (mine ? 'customer' : 'worker')) { setMode(mine ? 'customer' : 'worker'); drawFrame('job'); }
  const [photos, quotes, ownQuotes] = await Promise.all([
   jobPhotos(id).catch(() => ''),
   mine ? rpc('job_quotes', {p_job:id}) : [],
   !mine && isWorker() ? ok(db.from('quotes').select('*').eq('job_id', id).eq('worker_id', user.id)) : []
  ]);
  const own = ownQuotes[0];
  let side = '';
  if (mine) {
   side = `<div class="panel"><h2>Quotes</h2>${job.status === 'open' && !pricing.payments_open ? CLOSED : ''}<div class="jobs">${quotes.length ? quotes.map(q => `<article class="job">
     <div class="jobtop">${person(q.worker)}<div class="price">${money(q.amount_cents + q.booking_fee_cents)}<div class="meta">total</div></div></div>
     <p class="meta">${money(q.amount_cents)} job price + ${q.booking_fee_cents < q.standard_fee_cents ? `no booking fee. Customer Plus saves you ${money(q.standard_fee_cents)}` : `${money(q.booking_fee_cents)} TaskMate booking fee`}</p>
     <p>${esc(q.message)}</p>${quoteFacts(q.worker)}<div class="jobactions"><a href="#worker/${esc(q.worker.id)}">Full profile, job history and reviews</a> <a href="${chatLink(id, q.worker.id)}">Message ${esc(q.worker.name)}</a>
     ${job.status === 'open' && q.status === 'pending' ? !pricing.payments_open ? '' : !q.can_book ? '<span class="meta">You can book this worker once they finish setting up how they get paid.</span>'
      : `<button class="btn" data-action="askAcceptQuote" data-id="${esc(q.id)}" data-price="${q.amount_cents}" data-fee="${q.booking_fee_cents}" data-waived="${q.standard_fee_cents - q.booking_fee_cents}" data-name="${esc(q.worker.name)}">Accept quote</button>`
      : `<span class="tag ${q.status === 'accepted' ? 'green' : 'grey'}">${q.status === 'accepted' ? 'Accepted' : q.status === 'declined' ? 'Not chosen' : 'Pending'}</span>`}</div></article>`).join('')
     : empty('No quotes yet. Workers can see your job now.')}</div></div>`;
  } else if (job.status === 'open' && isWorker()) {
   side = own?.status === 'declined' ? '<div class="panel"><p>The customer declined your quote on this job.</p></div>' : `<div class="panel"><h2>${own?.status === 'pending' ? 'Change your quote' : 'Send a quote'}</h2>
    <form data-form="quote"><input type="hidden" name="job" value="${esc(id)}">
     <label for="amount">Your total price (AUD) *</label><input id="amount" name="amount" type="number" min="${pricing.min_job_cents / 100}" max="100000" step="0.01" required value="${own?.status === 'pending' ? own.amount_cents / 100 : ''}">
     <p class="meta" id="quotenet" aria-live="polite"></p>
     <label for="message">Message to the customer *</label><textarea id="message" name="message" rows="4" required minlength="5" maxlength="1500">${esc(own?.status === 'pending' ? own.message : '')}</textarea>
     <p class="meta">Your exact rate is set when the customer confirms the job is done. <a href="#membership">See commission rates</a></p>
     ${formEnd(own?.status === 'pending' ? 'Update quote' : 'Send quote')}</form>
     ${own?.status === 'pending' ? `<button class="btn small danger" data-action="withdrawQuote" data-id="${esc(own.id)}">Withdraw quote</button>` : ''}</div>`;
  } else if (job.status === 'open') {
   side = `<div class="panel"><h2>Want to quote on this job?</h2><p>Activate worker access on this account. It is free and nothing else changes.</p>${activateButton('worker')}</div>`;
  }
  view.innerHTML = `<div class="panel"><div class="jobtop"><h2 style="margin-top:0">${esc(job.title)}</h2><div class="price">${budget(job)}</div></div>
   <div class="meta">📍 ${place(job)} · ${job.preferred_date ? 'Needed ' + day(job.preferred_date) : 'Flexible date'} · Posted ${day(job.created_at)}</div>
   <span class="tag">${esc(job.category)}</span>${mine ? '' : `<div class="meta posted">Customer’s reviews from workers: ${starTag(job.customer)}</div>`}<p class="pre">${esc(job.description)}</p>${photos}
   ${mine && job.status === 'open' ? `<button class="btn small secondary" data-action="editJob" data-id="${esc(id)}">Edit job</button>
    <button class="btn small secondary" data-action="addPhotos" data-id="${esc(id)}">Add photos</button>
    <button class="btn small danger" data-action="askCancelJob" data-id="${esc(id)}">Cancel job</button>` : ''}
   ${mine && !['open','cancelled'].includes(job.status) ? '<a class="btn" href="#bookings/customer">View booking</a>' : ''}
   ${!mine && isWorker() && (job.status === 'open' || own?.status === 'accepted') ? `<a class="btn small secondary" href="${chatLink(id)}">${own ? 'Message the customer' : 'Ask the customer a question'}</a>` : ''}</div>${side}`;
  if ($('amount')) { quoteRate = (await rpc('worker_dashboard')).commission_bps; showQuoteNet(); }
 },

 async quotes(view) {
  if (!user) return view.innerHTML = needLogin('Log in to see your quotes.', 'worker');
  if (!isWorker()) return view.innerHTML = activatePanel('worker');
  const quotes = await rpc('my_quotes');
  const LABEL = {pending:['Waiting for customer',''],accepted:['Accepted','green'],declined:['Not chosen','grey'],withdrawn:['Withdrawn','grey']};
  view.innerHTML = `<div class="panel"><h2>My quotes</h2><div class="jobs">${quotes.length ? quotes.map(q => `<article class="job">
   <div class="jobtop"><div><h3>${esc(q.job_title)}</h3><div class="meta">📍 ${esc(q.suburb)} · Sent ${day(q.created_at)}</div></div><div class="price">${money(q.amount_cents)}</div></div>
   <span class="tag ${LABEL[q.status][1]}">${LABEL[q.status][0]}</span><p>${esc(q.message)}</p>
   ${['declined','withdrawn'].includes(q.status) && q.job_status !== 'open' ? '' : `<a class="btn small secondary" href="${q.status === 'accepted' ? '#bookings/worker' : '#job/' + esc(q.job_id)}">${q.status === 'accepted' ? 'View booking' : 'View job'}</a>`}</article>`).join('')
   : empty('You have not sent any quotes yet.', '<a class="btn" href="#browse">Browse jobs</a>')}</div></div>`;
 },

 async bookings(view) {
  if (!user) return view.innerHTML = needLogin('Log in to see your bookings.');
  const side = mode, other = side === 'worker' ? 'customer' : 'worker', all = await rpc('my_bookings');
  const mine = all.filter(b => b.role === side), now = mine.filter(b => !isPast(b)), old = mine.filter(isPast);
  const elsewhere = all.filter(b => b.role === other && !isPast(b)).length;
  view.innerHTML = `${elsewhere ? `<p class="muted">You also have ${count(elsewhere, 'current booking')} in your <a href="#bookings/${other}">${DASHBOARDS[other].name}</a>.</p>` : ''}
   <div class="panel"><h2>${side === 'worker' ? 'Jobs you are booked for' : 'Workers you have booked'}</h2><div class="jobs">${now.length ? now.map(bookingCard).join('') : empty('No current bookings.')}</div></div>
   ${old.length ? `<div class="panel"><h2>History</h2><div class="jobs">${old.map(bookingCard).join('')}</div></div>` : ''}`;
 },

 async messages(view) {
  if (!user) return view.innerHTML = needLogin('Log in to see your messages.');
  const side = mode, other = side === 'worker' ? 'customer' : 'worker', all = await rpc('my_conversations');
  const mine = all.filter(c => c.role === side), elsewhere = all.filter(c => c.role === other).reduce((n, c) => n + c.unread, 0);
  view.innerHTML = `${elsewhere ? `<p class="muted">You also have ${count(elsewhere, 'new message')} in your <a href="#messages/${other}">${DASHBOARDS[other].name}</a>.</p>` : ''}
   <div class="panel"><h2>Messages</h2>${mine.length ? `<ul class="chats">${mine.map(c => `<li><a href="${chatLink(c.job_id, side === 'customer' ? c.worker_id : null)}"${c.unread ? ' class="new"' : ''}>
     <span class="chathead"><strong>${esc(c.other_name)}${unreadTag(c.unread)}</strong><span class="meta">${clock(c.at)}</span></span>
     <span class="meta">${esc(c.title)}</span><span class="last">${c.last == null ? HIDDEN_TEXT : (c.last_mine ? 'You: ' : '') + esc(c.last)}</span></a></li>`).join('')}</ul>`
    : empty(side === 'customer' ? 'No messages yet. Workers who quote or ask about your jobs show up here.' : 'No messages yet. Open a job to ask the customer a question.', side === 'customer' ? '<a class="btn" href="#jobs">My jobs</a>' : '<a class="btn" href="#browse">Browse jobs</a>')}</div>`;
 },

 /** One job, one customer and one worker. */
 async chat(view, job, worker) {
  if (!user) return view.innerHTML = needLogin('Log in to read this conversation.');
  const load = () => rpc('conversation', {p_job:job, p_worker:worker ?? null});
  const c = isId(job) && (!worker || isId(worker)) ? await load() : null;
  if (!c) return view.innerHTML = `<div class="panel">${empty('This conversation is not available.')}</div>`;
  if (view.isConnected && mode !== c.role) { setMode(c.role); drawFrame('chat'); }
  const rules = c.unlocked ? 'You can share contact details now that this job is booked. Keep payments on TaskMate, so that refunds and help with problems still apply.'
   : 'Keep phone numbers, email addresses, links and payment details out of messages until the job is booked. Messages are checked for these automatically.';
  view.innerHTML = `<div class="panel"><p><a href="#messages/${c.role}">← All messages</a></p>
   <h2>${c.role === 'customer' ? `<a href="#worker/${esc(c.worker_id)}">${esc(c.other_name)}</a>` : esc(c.other_name)}</h2><p class="meta">About <a href="#job/${esc(c.job_id)}">${esc(c.title)}</a></p>
   ${c.contact && (c.contact.phone || c.contact.business_name) ? `<div class="notice">${c.contact.business_name ? `<strong>${esc(c.contact.business_name)}</strong> ` : ''}${c.contact.phone ? `Phone: <a href="tel:${esc(c.contact.phone.replace(/[^+\d]/g, ''))}">${esc(c.contact.phone)}</a>` : ''}</div>` : ''}
   <div id="thread" class="thread" tabindex="0" role="log" aria-label="Messages with ${esc(c.other_name)}">${threadHtml(c)}</div>
   ${c.closed ? `<div class="warn">${esc(c.closed)}</div>` : c.paused_until ? `<div class="warn">${pausedText(c.paused_until)}</div>` : `<form data-form="message"><input type="hidden" name="job" value="${esc(c.job_id)}"><input type="hidden" name="worker" value="${c.role === 'customer' ? esc(c.worker_id) : ''}">
    <label for="text">Your message</label><textarea id="text" name="text" rows="3" required maxlength="2000" aria-describedby="textnote"></textarea><p class="meta note" id="textnote">${rules}</p>${formEnd('Send message')}</form>`}</div>`;
  const thread = $('thread'), bottom = () => { thread.scrollTop = thread.scrollHeight; };
  bottom();
  loadNotices(); // Opening it marks it as read.
  // New messages appear while it is open. This stops as soon as another page is opened.
  let shown = c.messages.at(-1)?.id, state = c.closed + '|' + c.paused_until + '|' + c.unlocked, running = null;
  const look = async () => {
   try {
    const now = await load();
    if (!thread.isConnected || now.messages.at(-1)?.id === shown && state === now.closed + '|' + now.paused_until + '|' + now.unlocked) return;
    // Booked, cancelled or paused meanwhile, which changes what can be sent. What is being typed is kept.
    if (state !== now.closed + '|' + now.paused_until + '|' + now.unlocked) { const typed = $('text')?.value; await draw(); if (typed && $('text')) $('text').value = typed; return; }
    shown = now.messages.at(-1)?.id; thread.innerHTML = threadHtml(now); bottom();
   } catch (error) { console.error('Conversation', error); } finally { running = null; }
  };
  const timer = setInterval(() => {
   if (!thread.isConnected) return clearInterval(timer);
   if (!document.hidden) running ??= look();
  }, 10000);
  // After sending, one that was already on its way may have left too early to include the new message.
  refreshChat = async () => { await running; await (running ??= look()); };
 },

 /** Everything this customer has paid, for jobs and for Customer Plus. */
 async payments(view) {
  if (!user) return view.innerHTML = needLogin('Log in to see your payments.');
  if (!isCustomer()) return view.innerHTML = activatePanel('customer');
  const [all] = await Promise.all([rpc('my_bookings'), loadPlus()]);
  const paid = all.filter(b => b.role === 'customer' && b.payment?.status === 'paid').sort((a, b) => b.payment.paid_at.localeCompare(a.payment.paid_at));
  view.innerHTML = `<div class="panel"><h2>Payments for jobs</h2>${paid.length ? `<div class="tablewrap"><table><thead><tr><th>Date</th><th>Job</th><th class="num">Job price</th><th class="num">Booking fee</th><th class="num">Total</th><th>Status</th><th></th></tr></thead><tbody>${paid.map(b =>
   `<tr><td>${day(b.payment.paid_at)}</td><td>${esc(b.title)}<div class="meta">${esc(b.other_name)}</div></td><td class="num">${money(b.amount_cents)}</td><td class="num">${b.waived_cents ? '$0<div class="meta">Customer Plus</div>' : money(b.booking_fee_cents)}</td><td class="num">${money(b.total_cents)}</td><td>${refundText(b.payment) || 'Paid'}</td><td><button class="btn small secondary" data-action="receipt" data-id="${esc(b.id)}">Receipt</button></td></tr>`).join('')}</tbody></table></div>` : empty('You have not paid for any jobs yet.')}</div>
   ${plus.payments.length ? `<div class="panel"><h2>Customer Plus payments</h2>${membershipPayments(plus.payments)}</div>` : ''}`;
 },

 /** Booking fees for everyone, and the yearly membership that removes them. */
 async plus(view) {
  await loadPlus();
  const s = plus?.subscription, live = s && CHARGING.includes(s.status), member = Boolean(user && isCustomer());
  view.innerHTML = `<section class="pro"><span class="tag gold">OPTIONAL MEMBERSHIP FOR CUSTOMERS</span><h2>TaskMate Customer Plus</h2>
    <p>Pay no TaskMate booking fees for a whole year.</p>
    <ul><li>$0 booking fee on every job you book while you are a member</li><li>As many bookings as you like</li><li>Cancel at any time and keep it until the end of the year you paid for</li></ul>
    ${plusStatus()}
    ${plus?.saved_cents ? `<p>You have saved <strong>${money(plus.saved_cents)}</strong> in booking fees.</p>` : ''}
    ${live ? '' : `<div class="price-switch"><div class="option"><div class="big">${PLUS_PRICE}</div><div>AUD per year</div><p class="muted">Renews every year until you cancel.</p>${member ? pricing.payments_open ? '<button class="btn" data-action="askJoinPlus">Join Customer Plus</button>' : '<p>Memberships can be bought once online payments open.</p>' : ''}</div></div>`}
    ${live ? `<button class="btn secondary" data-action="updateCard" data-product="customer_plus">Update card or see invoices</button>${s.cancel_at_period_end ? '<button class="btn secondary" data-action="resumeMembership" data-product="customer_plus">Keep my membership</button>' : cancelMembershipButton('customer_plus', s)}` : ''}
    ${!user ? '<button class="btn" data-action="auth" data-screen="register" data-start="customer">Create a free account</button>' : !member ? activateButton('customer') : ''}
    <p class="muted">You still pay the worker’s job price. Customer Plus is separate from the worker membership, TaskMate Professional – Gold, and does not change what workers pay.</p></section>
   <div class="panel"><h2>Booking fees without Customer Plus</h2><p>Creating an account and posting jobs is free. You pay one booking fee when you accept a quote and book a worker.</p>${feeTable()}
    <p class="muted">The fee pays for TaskMate’s service: finding and comparing workers, managing the booking and help if something goes wrong. It is not a charge for using a card.</p></div>
   ${plus?.payments.length ? `<div class="panel"><h2>Customer Plus payments</h2>${membershipPayments(plus.payments)}</div>` : ''}
   <div class="panel"><h2>How Customer Plus works</h2><ul><li>The fee is set when you pay for a booking. Jobs you paid for before joining keep the fee you paid.</li><li>If your membership ends, jobs you have already paid for stay free of a booking fee. New bookings have the normal fee.</li><li>It is for customers. It does not change the commission a worker pays.</li></ul></div>`;
 },

 async dashboard(view) {
  if (!user) return view.innerHTML = needLogin('Log in to open your Worker Dashboard.', 'worker');
  if (!isWorker()) return view.innerHTML = activatePanel('worker');
  const [d, bookings] = await Promise.all([rpc('worker_dashboard'), rpc('my_bookings'), noticed]);
  const t = d.tier, tier = d.tiers.find(x => x.rank === t.tier_rank), next = d.tiers.find(x => x.commission_bps < d.commission_bps);
  // The paid membership keeps the Gold rate when the free tier alone would cost more. It never changes the free tier.
  const kept = d.professional && tier.commission_bps > d.commission_bps;
  const tierName = rank => esc(d.tiers.find(x => x.rank === rank)?.name);
  const paid = bookings.filter(b => b.role === 'worker' && b.stage !== 'cancelled' && b.payment && b.payment.status !== 'cancelled');
  const waiting = bookings.filter(b => b.role === 'worker' && b.stage === 'pending');
  const listed = profile.bio && profile.skills.length;
  const bar = (value, goal) => `<div class="bar"><i style="width:${Math.min(100, goal ? value / goal * 100 : 100)}%"></i></div>`;
  const EVENT = {started:'Started at', upgraded:'Moved up to', downgraded:'Moved to', grace_started:'Grace period started. Current results match', grace_cleared:'Grace period ended. Kept'};
  view.innerHTML = `
   ${listed ? '' : `<div class="panel"><h2>Create your worker profile</h2><p>Add your services and a short description. Customers can then find you in Find workers.</p><a class="btn" href="#profile">Create worker profile</a><a class="btn secondary" href="#browse">Browse jobs</a></div>`}
   ${taskPanel([...messageTask('worker'), ...waiting.map(b => ['Accept or decline this job', b.title, '#bookings/worker']),
    ...bookings.filter(b => b.role === 'worker' && b.can_review).map(b => ['Review the customer', b.title, '#bookings/worker'])])}
   ${t.grace_ends_at ? `<div class="warn"><strong>Your ${esc(tier.name)} tier is protected until ${day(t.grace_ends_at)}.</strong> Your recent results are below the ${esc(tier.name)} requirements. Meet them again by then to keep your tier.</div>` : ''}
   ${t.grace_ends_at ? `<p>${kept ? `Your membership keeps your commission at ${percent(d.commission_bps)} either way.`
    : d.professional ? 'If you do not meet them in time, your membership keeps you on Gold at 14%.' : 'If you do not meet them in time, you move to the free tier your results match.'}</p>` : ''}
   <div class="grid3" style="margin-bottom:18px">
    <div class="box now"><div class="muted">Your commission rate</div><div class="big">${percent(d.commission_bps)}</div>
     <div>${kept ? 'Protected by your Gold membership' : `${esc(tier.name)} tier rate`}${d.gst_enabled ? ' + GST' : ''}</div></div>
    <div class="box"><div class="muted">${kept ? 'Your level' : 'Your free tier'}</div><div class="big">${kept ? 'Gold' : esc(tier.name)}</div>
     <div>${kept ? `From your paid membership. Free tier earned: ${esc(tier.name)}` : `Since ${day(t.tier_since)}`}</div>${d.professional ? '<span class="tag gold">★ Professional Gold member</span>' : ''}</div>
    <div class="box"><div class="muted">Paid jobs, last 30 days</div><div class="big">${money(t.earnings_cents)}</div>
     <div>Completion rate: ${percent(t.completion_bps)}</div></div></div>
   <div class="panel"><h2>${next ? `Your progress to ${esc(next.name)}` : 'You are at the top tier'}</h2>
    ${next ? `<div class="grid2"><div><strong>Earnings</strong>${bar(t.earnings_cents, next.min_earnings_cents)}
      <div class="meta">${money(t.earnings_cents)} of ${money(next.min_earnings_cents)}${t.earnings_cents < next.min_earnings_cents ? ` · ${money(next.min_earnings_cents - t.earnings_cents)} to go` : ' · Met'}</div></div>
     <div><strong>Completion rate</strong>${bar(t.completion_bps || 0, next.min_completion_bps)}
      <div class="meta">${percent(t.completion_bps)} of ${percent(next.min_completion_bps)} needed${(t.completion_bps || 0) >= next.min_completion_bps ? ' · Met' : ''}</div></div></div>
     <p>Reach both to move to ${percent(next.commission_bps)} commission. It is automatic and free.${kept ? ` If your membership ends, you pay the rate of the free tier you have earned, which is ${esc(tier.name)} at ${percent(tier.commission_bps)} today.` : ''}</p>` : `<p>Keep your results up to stay on ${percent(tier.commission_bps)}.</p>`}
    <details><summary>How this is worked out</summary><ul>
     <li>Earnings are the full price of jobs that customers paid for and confirmed as done in the last 30 days. Refunded, disputed and fraudulent payments do not count.</li>
     <li>Completion rate covers jobs you accepted over the last ${d.completion_window_days} days: ${t.completed_count} completed out of ${t.eligible_count}.</li>
     <li>Counted against you: cancelling a job you accepted, a customer cancelling because you were unavailable, a dispute decided against you, and work left unfinished more than ${d.overdue_days} days after the booked date.</li>
     <li>Not counted: declining a job before you accept it, a customer changing their mind, and open disputes.</li>
     <li>If your results drop, you keep your tier for a 30-day grace period. We check again when it ends.</li>
     <li>A paid Gold membership is separate from the free Gold tier. While it is paid, your commission is never more than 14%.</li></ul></details>
    ${d.history.length ? `<details><summary>Tier history</summary><ul>${d.history.map(h => `<li>${day(h.created_at)}: ${h.protected ? `${tierName(h.from_rank)} tier ended. Your membership kept you on Gold at 14%. Free tier:` : EVENT[h.event]} ${tierName(h.to_rank)}</li>`).join('')}</ul></details>` : ''}</div>
   <div class="panel"><h2>Payouts</h2><div id="payouts"><p class="muted">Checking your payout account…</p></div></div>
   <div class="panel"><h2>Earnings and commission</h2><div class="grid3">
     <div><div class="muted">Finished jobs</div><div class="big">${money(d.totals.paid_cents)}</div></div>
     <div><div class="muted">Commission${d.gst_enabled || d.totals.gst_cents ? ' + GST' : ''}</div><div class="big">${money(d.totals.commission_cents + d.totals.gst_cents)}</div></div>
     <div><div class="muted">Your share</div><div class="big">${money(d.totals.paid_cents - d.totals.commission_cents - d.totals.gst_cents)}</div></div></div>
    ${d.totals.held_cents ? `<p><strong>${money(d.totals.held_cents)}</strong> more is paid by customers and is yours once each job is confirmed as done.</p>` : ''}
    ${d.totals.waiting_cents ? `<p>${money(d.totals.waiting_cents)} more is waiting for customers to pay.</p>` : ''}
    ${paid.length ? `<div class="tablewrap"><table><thead><tr><th>Job</th><th>Status</th><th class="num">Price</th><th class="num">Rate</th><th class="num">Commission</th>${paid.some(b => b.payment.gst_cents) ? '<th class="num">GST</th>' : ''}<th class="num">You receive</th></tr></thead><tbody>${
     paid.map(b => `<tr><td>${esc(b.title)}<div class="meta">${b.completed_at ? 'Done ' + day(b.completed_at) : 'Not finished'}</div></td><td>${b.payment.refund_status === 'refunded' ? 'Refunded' : b.payment.status === 'paid' ? `Paid<div class="meta">${paidOut(b.payment)}</div>${b.payment.transfer_id ? `<div class="meta">Transfer ${esc(b.payment.transfer_id)}</div>` : ''}` : 'Waiting for payment'}</td><td class="num">${money(b.amount_cents)}</td><td class="num">${percent(b.payment.commission_rate_bps)}</td><td class="num">${money(b.payment.commission_cents)}</td>${paid.some(x => x.payment.gst_cents) ? `<td class="num">${money(b.payment.gst_cents)}</td>` : ''}<td class="num">${money(b.payment.net_cents)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Booked and completed jobs appear here.</p>'}</div>`;
  drawPayouts();
 },

 async membership(view) {
  const [tiers, d] = await Promise.all([ok(db.from('achievement_tiers').select('*').order('rank')), user && isWorker() ? rpc('worker_dashboard') : null]);
  const s = d?.subscription, live = s && CHARGING.includes(s.status);
  const status = !live ? '' : s.status === 'past_due' || s.status === 'unpaid'
   ? `<div class="error">Your last membership payment did not go through. Update your card to keep your benefits.</div>`
   : d.professional ? `<div class="notice"><strong>Your membership is active.</strong> ${s.cancel_at_period_end ? `It ends on ${day(s.paid_until)} and will not renew.` : `It renews on ${day(s.current_period_end)}.`}</div>`
   : '<div class="warn">Stripe is confirming your payment. Benefits start as soon as it is confirmed.</div>';
  const buy = (interval, price, per, note) => `<div class="option"><div class="big">${price}</div><div>${per}</div><p class="muted">${note}</p>
    ${live ? '' : user && isWorker() ? !pricing.payments_open ? '<p>Memberships can be bought once online payments open.</p>' : `<button class="btn" data-action="askJoin" data-interval="${interval}">Choose ${interval === 'month' ? 'monthly' : 'annual'}</button>` : ''}</div>`;
  view.innerHTML = `<div class="panel"><h2>Four tiers, all free to earn</h2>
    <p>Every worker starts at Bronze. Do good work and your commission drops automatically. You never need to buy anything to move up.</p>${tierCards(tiers, d?.tier.tier_rank, d?.professional ? 'Your free tier' : undefined)}</div>
   <section class="pro"><span class="tag gold">OPTIONAL MEMBERSHIP</span><h2>TaskMate Professional – Gold</h2>
    <p>For workers who want to stand out from day one. You can earn every tier without it.</p>
    <ul><li>14% commission straight away, or 11.9% once you earn Platinum</li><li>A gold Professional badge on your profile and quotes</li><li>Featured listing in Find workers, above other workers</li><li>Your quotes are listed first for customers</li><li>Up to 12 portfolio photos on your profile instead of 4</li></ul>
    ${status}
    <h3>Your 14% rate is protected</h3>
    <p>You can still earn Platinum for free and pay 11.9%. If you later stop meeting the Platinum requirements and the 30-day grace period ends, you go back to Gold at 14%. You do not drop to Bronze at 18% while your membership is paid.</p>
    <p class="muted">This paid membership is not the free Gold tier, which any worker can earn. If your membership ends, you pay the rate of the free tier you have earned.</p>
    <div class="price-switch">${buy('month', '$179', 'AUD per month', 'Renews every month until you cancel.')}${buy('year', '$1,790', 'AUD per year', 'Renews every year. Saves $358 on 12 monthly payments.')}</div>
    ${live ? `<button class="btn secondary" data-action="updateCard" data-product="worker_gold">Update card or see invoices</button>
      ${s.cancel_at_period_end ? '<button class="btn secondary" data-action="resumeMembership" data-product="worker_gold">Keep my membership</button>' : cancelMembershipButton('worker_gold', s)}` : ''}
    ${!user ? '<button class="btn" data-action="auth" data-screen="register" data-start="worker">Create a free account</button>' : !isWorker() ? `<p class="muted">Activate worker access on this account to join.</p>${activateButton('worker')}` : ''}</section>
   ${d?.membership_payments.length ? `<div class="panel"><h2>Membership payments</h2>${membershipPayments(d.membership_payments)}</div>` : ''}
   <div class="panel"><h2>How commission works</h2><ul><li>Commission comes out of the job price before your share is sent. No job, no fee. TaskMate pays the card processing cost.</li><li>Customers pay when they book you. TaskMate keeps the payment, and sends your share after they confirm the job is done and release it.</li><li>If more than one rate applies to you, you always get the lowest. Rates are never added together.</li><li>If your results drop below your tier, you have 30 days to recover before it changes.</li><li>Commission rates do not include GST. Any GST is shown separately.</li><li>If you cancel Professional, you keep its benefits until the end of the time you paid for, and you keep any tier you earned.</li></ul></div>`;
 },

 async profile(view) {
  if (!user) return view.innerHTML = needLogin('Log in to edit your profile.');
  const p = profile, worker = mode === 'worker' && isWorker();
  const pro = worker ? (await rpc('worker_dashboard')).professional : false;
  const field = (name, label, attrs = '') => `<div class="field"><label for="p-${name}">${label}</label><input id="p-${name}" name="${name}" value="${esc(p[name])}" ${attrs}></div>`;
  view.innerHTML = `<div class="panel"><h2>${worker ? 'Your worker profile' : 'Your profile'}</h2><form data-form="profile"><div class="formgrid">
    <div class="field"><label for="p-display_name">Full name *</label><input id="p-display_name" name="display_name" value="${esc(p.display_name)}" required maxlength="120" autocomplete="name" aria-describedby="p-namenote"><p class="meta note" id="p-namenote">${NAME_NOTE}</p></div>
    ${field('phone', 'Phone (shared only with people you have a booking with)', 'type="tel" maxlength="30" autocomplete="tel"')}
    ${field('suburb', 'Suburb', 'maxlength="100"')}
    <div class="field"><label for="p-state">State</label><select id="p-state" name="state">${options(STATES, p.state)}</select></div>
    ${worker ? `<div class="field full"><h3>Your work</h3><p class="muted">Add your services and a description to appear in Find workers. This part is public, so leave out your full name, phone number and street address.</p></div>
     <div class="field full"><label for="p-headline">Headline</label><input id="p-headline" name="headline" maxlength="120" value="${esc(p.headline)}" placeholder="Reliable gardener with 10 years' experience"></div>
     <div class="field full"><label for="p-bio">About you and your work</label><textarea id="p-bio" name="bio" rows="5" maxlength="2000">${esc(p.bio)}</textarea></div>
     <div class="field full"><label for="p-experience">Work experience</label><textarea id="p-experience" name="experience" rows="4" maxlength="2000" placeholder="Years in the trade, the kinds of jobs you have done, and past roles">${esc(p.experience)}</textarea></div>
     ${ticks('services', 'Services you offer', CATEGORIES.filter(c => c !== 'Other'), p.skills)}
     <div class="field full"><label for="p-skills">Other skills and services, separated by commas</label><input id="p-skills" name="skills" value="${esc(others(p.skills, CATEGORIES))}" placeholder="Tiling, Lawn mowing"></div>
     ${ticks('regions', 'Where in Queensland you work', REGIONS, p.service_areas)}
     <div class="field full"><label for="p-areas">Suburbs or other areas, separated by commas</label><input id="p-areas" name="service_areas" value="${esc(others(p.service_areas, REGIONS))}" placeholder="Springfield, Goodna"><p class="meta">You can list 20 areas in total. Customers find you by the area they type.</p></div>
     ${field('abn', 'ABN (optional and private)', 'inputmode="numeric" maxlength="14" placeholder="11 digits"')}` : ''}
   </div>${formEnd('Save profile')}</form></div>
   ${worker ? `<div class="panel"><h2>Qualifications, licences and insurance</h2><p class="muted">Add only what applies to your work. Customers see the name, issuer and expiry date. Your licence or policy number and any document stay private to you and TaskMate administrators.</p><div id="credentials"><p class="muted">Loading…</p></div></div>` : ''}
   <div class="panel"><h2>Account access</h2><p class="muted">One login covers both. Your name, phone number and location are shared.</p>
    ${Object.entries(DASHBOARDS).map(([side, d]) => `<div class="access"><strong>${d.name}</strong>${d.on() ? '<span class="tag green">Active</span>' : activateButton(side, 'small')}</div>`).join('')}</div>
   <div class="panel" id="login"><h2>Email and password</h2><p class="muted">You log in with <strong>${esc(user.email)}</strong>.</p>
    <button class="btn secondary" data-action="askPassword">Change password</button><button class="btn secondary" data-action="askEmail">Change email</button>
    <p class="muted">Want to close your account? <a href="/contact">Ask TaskMate support</a>. We finish any bookings and payments with you first.</p></div>
   ${worker ? `<div class="panel"><h2>Photos</h2><h3>Profile photo</h3><div class="person">${avatar({...p, name:p.display_name})}<div><label for="avatarfile">Choose a photo</label><input id="avatarfile" type="file" accept="image/*" data-upload="avatar"></div></div>
    <h3>Portfolio</h3><p class="muted">Show your past work. ${pro ? 'You can show up to 12 photos.' : 'Customers see your first 4 photos. Professional members can show 12.'}</p>
    <div class="photos">${p.portfolio_paths.map(path => `<figure><img src="${esc(mediaUrl(path))}" alt="Portfolio photo"><button data-action="removePhoto" data-path="${esc(path)}" aria-label="Remove photo">✕</button></figure>`).join('')}</div>
    ${p.portfolio_paths.length < 12 ? '<label for="portfoliofile">Add photos</label><input id="portfoliofile" type="file" accept="image/*" multiple data-upload="portfolio">' : ''}
    <p><a href="#worker/${esc(user.id)}">See your public profile</a></p></div>`
    : `<div class="panel"><h2>Reviews from workers</h2><p class="muted">Workers you book can see these. Your star rating also appears on jobs you post, without your name.</p><a class="btn secondary" href="#member/${esc(user.id)}">See your reviews</a></div>`}`;
  if (worker) await drawCredentials();
 }
};

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
/** Tick boxes for the usual answers. Anything else stays in the text box next to them. */
const ticks = (name, label, choices, chosen) => `<fieldset class="field full ticks"><legend>${label}</legend>${choices.map(c =>
 `<label class="check"><input type="checkbox" name="${name}" value="${esc(c)}"${chosen.some(x => same(x, c)) ? ' checked' : ''}> ${esc(c)}</label>`).join('')}</fieldset>`;
const others = (chosen, choices) => chosen.filter(x => !choices.some(c => c !== 'Other' && same(x, c))).join(', ');
const ticked = (form, name) => [...form.querySelectorAll(`[name=${name}]:checked`)].map(x => x.value);

let credentials = [];
/** Redraws only this list, so anything half-typed in the profile form above stays. */
async function drawCredentials() {
 credentials = await rpc('my_credentials');
 if (!$('credentials')) return;
 const STATE = {added:c => c.document_path ? ['Document waiting to be looked at', ''] : ['No document added', 'grey'], seen:() => ['Document seen by TaskMate', 'green'], declined:() => ['Not shown to customers', 'red']};
 $('credentials').innerHTML = `${credentials.length ? `<ul class="plain">${credentials.map(c => {
  const [text, kind] = c.expired ? ['Expired, not shown to customers', 'red'] : STATE[c.status](c), id = `data-id="${esc(c.id)}"`;
  return `<li><strong>${esc(c.title)}</strong> <span class="meta">${KINDS[c.kind]}${c.issuer ? ' · ' + esc(c.issuer) : ''}${c.expires_on ? ' · Valid to ' + day(c.expires_on) : ''}${c.reference ? ' · No. ' + esc(c.reference) + ' (private)' : ''}</span>
   <div><span class="tag ${kind}">${text}</span></div>${c.review_note ? `<p class="warn">${esc(c.review_note)}</p>` : ''}
   <div class="rowbuttons">${c.document_path ? `<button class="btn small secondary" data-action="openDocument" ${id}>View document</button>` : ''}<button class="btn small secondary" data-action="editCredential" ${id}>Edit</button><button class="btn small danger" data-action="askRemoveCredential" ${id}>Remove</button></div></li>`; }).join('')}</ul>` : '<p class="muted">Nothing added yet.</p>'}
  <button class="btn" data-action="editCredential">Add a qualification, licence or insurance</button>`;
}
function credentialForm(c = {}) {
 openModal(`<h2>${c.id ? 'Edit' : 'Add'} detail</h2><form data-form="credential"><input type="hidden" name="id" value="${esc(c.id)}">
  <label for="ckind">Type *</label><select id="ckind" name="kind" required><option value="">Choose</option>${Object.entries(KINDS).map(([k, name]) => `<option value="${k}"${k === c.kind ? ' selected' : ''}>${name}</option>`).join('')}</select>
  <label for="ctitle">Name *</label><input id="ctitle" name="title" required minlength="3" maxlength="120" value="${esc(c.title)}" placeholder="Public liability insurance, $10 million">
  <label for="cissuer">Issued by</label><input id="cissuer" name="issuer" maxlength="120" value="${esc(c.issuer)}" placeholder="QBCC, TAFE Queensland or your insurer">
  <label for="cexpires">Expiry date</label><input id="cexpires" name="expires" type="date" value="${esc(c.expires_on)}">
  <label for="cref">Licence or policy number (private)</label><input id="cref" name="reference" maxlength="60" value="${esc(c.reference)}" autocomplete="off">
  <label for="cfile">${c.document_path ? 'Replace the document' : 'Document'} (private, photo or PDF)</label><input id="cfile" name="file" type="file" accept="image/*,application/pdf">
  ${c.id && c.status !== 'added' ? '<p class="muted">Saving a change means TaskMate needs to look at the document again.</p>' : ''}${formEnd('Save')}</form>`);
}
const findCredential = id => {
 const c = credentials.find(x => x.id === id);
 if (!c) throw new Error('We could not find that detail. Refresh the page and try again.');
 return c;
};
/** Photos are shrunk first, which also removes hidden data such as where they were taken. */
async function uploadDocument(file) {
 const pdf = file.type === 'application/pdf';
 if (pdf && file.size > 5242880) throw new Error('Choose a PDF smaller than 5 MB.');
 const path = `${user.id}/${crypto.randomUUID()}.${pdf ? 'pdf' : 'jpg'}`;
 await ok(db.storage.from('worker-documents').upload(path, pdf ? file : await shrink(file), {contentType:pdf ? 'application/pdf' : 'image/jpeg'}));
 return path;
}

async function drawPayouts() {
 let html;
 try {
  const s = await api('payouts/status');
  html = s.ready ? '<div class="notice">Your payout account is ready. Your share of each job goes to it once the customer confirms the job is done, and Stripe then sends it to your bank.</div><button class="btn small secondary" data-action="startPayouts">Update payout details</button>'
   : `<p>${s.started ? 'Stripe still needs some details before you can be paid.' : 'Customers pay online through Stripe when they book you. They cannot book you until you set up a payout account.'}</p>
      <button class="btn" data-action="startPayouts">${s.started ? 'Finish payout setup' : 'Set up payouts'}</button><p class="muted">Stripe checks your identity and bank details. TaskMate does not see them.</p>`;
 } catch (error) { html = `<div class="error">${esc(error.message)}</div>`; }
 const STATUS = {paid:'Sent', in_transit:'On its way', pending:'On its way', failed:'Failed', canceled:'Cancelled'};
 const payouts = await ok(db.from('worker_payouts').select('*').order('created_at', {ascending:false}).limit(20)).catch(() => []);
 if (payouts.length) html += `<h3>Payments to your bank</h3><div class="tablewrap"><table><thead><tr><th>Arrives</th><th>Status</th><th class="num">Amount</th><th>Reference</th></tr></thead><tbody>${
  payouts.map(p => `<tr><td>${day(p.arrival_date)}</td><td>${STATUS[p.status] || esc(p.status)}${p.failure_reason ? `<div class="meta">${esc(p.failure_reason)}</div>` : ''}${p.livemode ? '' : ' <span class="tag grey">Test</span>'}</td><td class="num">${money(p.amount_cents)}</td><td class="meta">${esc(p.id)}</td></tr>`).join('')}</tbody></table></div>`;
 if ($('payouts')) $('payouts').innerHTML = html;
}

// ---------------------------------------------------------------- photos
/** Shrinks a photo in the browser. This also removes hidden data such as where it was taken. */
async function shrink(file) {
 let image;
 try { image = await createImageBitmap(file); } catch { throw new Error(`"${file.name}" could not be read. Use a JPG, PNG or WebP photo.`); }
 const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
 const canvas = document.createElement('canvas');
 canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
 const pen = canvas.getContext('2d');
 pen.fillStyle = '#fff'; pen.fillRect(0, 0, canvas.width, canvas.height);
 pen.drawImage(image, 0, 0, canvas.width, canvas.height);
 return new Promise(done => canvas.toBlob(done, 'image/jpeg', .85));
}
async function upload(bucket, folder, files) {
 const paths = [];
 for (const file of files) {
  const path = `${folder}/${crypto.randomUUID()}.jpg`;
  await ok(db.storage.from(bucket).upload(path, await shrink(file), {contentType:'image/jpeg'}));
  paths.push(path);
 }
 return paths;
}
/** Deletes photos that are no longer shown. The profile is already saved, so a problem here is only logged. */
async function discard(paths, bucket = 'worker-media') {
 const {error} = await db.storage.from(bucket).remove(paths);
 if (error) console.error('Old file not deleted:', error);
}
async function saveProfile(changes) {
 profile = await ok(db.from('profiles').update({...changes, updated_at:new Date().toISOString()}).eq('id', user.id).select().single());
}

// ---------------------------------------------------------------- buttons and forms
let quoteRate = null;
function showQuoteNet() {
 const amount = Math.round(Number($('amount')?.value) * 100);
 if ($('quotenet')) $('quotenet').textContent = amount > 0 && quoteRate
  ? `At your ${percent(quoteRate)} commission you would receive about ${money(amount - Math.round(amount * quoteRate / 10000))}, before any GST on the commission.` : '';
}
const change = (name, message, args = d => ({p_booking:d.id})) => async d => {
 await rpc(name, args(d)); closeModal(); await draw(); say(message);
};
const findBooking = async id => {
 const booking = (await rpc('my_bookings')).find(b => b.id === id);
 if (!booking) throw new Error('We could not find that booking.');
 return booking;
};
function showReceipt(b, heading) {
 const p = b.payment, back = p.refunded_cents + p.booking_fee_refunded_cents, note = p.refund_due ? 'Your refund is being sent to your card.' : back ? `${money(back)} has been refunded.` : '';
 openModal(`<h2>${heading}</h2><p>${esc(b.title)}<br><span class="muted">Worker: ${esc(b.other_name)} · Paid ${day(p.paid_at)}</span></p>${priceLines(b.amount_cents, b.booking_fee_cents, b.waived_cents)}
  ${note ? `<p><strong>${note}</strong></p>` : ''}<p class="meta">Payment reference: ${esc(p.reference)}</p>
  ${/^https:\/\//.test(p.receipt_url || '') ? `<a class="btn secondary" href="${esc(p.receipt_url)}" target="_blank" rel="noopener">Open Stripe receipt</a>` : ''}
  <button class="btn" data-action="closeModal">Done</button>`);
}
/** Shown each time before a customer pays for a job. */
const payNotes = `<ul class="meta"><li>You pay the full amount now on Stripe’s secure page, in Australian dollars. TaskMate never sees your card number.</li>
 <li>TaskMate keeps your payment while the work is done. The worker is sent their share only after you confirm the job is done and release the payment, or after a reported problem is settled.</li>
 <li>If the worker declines or cancels, you get everything back. If you change your mind after they accept, you get the job price back but not the booking fee.</li>
 <li>There is no extra charge for using a card. See the <a href="/refunds" target="_blank">Refund Policy</a>.</li></ul>`;
/** Starts a refund or a worker's payment straight away. If this does not get through, the hourly check does it. */
const settle = id => api('jobs/settle', {bookingId:id}).catch(error => console.error('Settle', error));
const go = async path => { location.href = (await api(...path)).url; };

const actions = {
 closeModal,
 readWarning: async d => { await rpc('read_warning', {p_id:Number(d.id)}); await loadNotices(); },
 auth: d => showAuth(d.screen, d.start),
 // Turns on the second side of the signed-in account. It updates that one profile and never makes a new account.
 async activate(d) {
  if (!profile) throw new Error('Your profile did not load. Refresh the page and try again.');
  await saveProfile({role:'both'});
  setMode(d.side); await draw();
  say(`Your ${DASHBOARDS[d.side].name} is active. Use the switch at the top to move between dashboards.`);
 },
 async logout() {
  const {error} = await db.auth.signOut();
  if (error) throw authError(error);
  await loadAccount();
  await visit('browse', 'You have logged out.');
 },
 async pickService(d) {
  filters.wsearch = filters.wsearch === d.name ? '' : d.name;
  if (location.hash === '#workers') await draw(); else location.hash = 'workers';
 },
 askAcceptQuote: d => openModal(`<h2>Accept and pay</h2><p>Book ${esc(d.name)} for this job.</p>${priceLines(Number(d.price), Number(d.fee), Number(d.waived))}
  ${payNotes}${Number(d.fee) ? `<p class="meta">Booking often? <a href="#plus">Customer Plus</a> is ${PLUS_PRICE} a year with no booking fees.</p>` : ''}
  <div class="formerror"></div><button class="btn" data-action="acceptQuote" data-id="${esc(d.id)}" data-total="${Number(d.price) + Number(d.fee)}">Accept and pay ${money(Number(d.price) + Number(d.fee))}</button>`),
 async acceptQuote(d) {
  const id = await rpc('choose_quote', {p_quote:d.id, p_total_cents:Number(d.total)});
  // The quote is chosen now. If the payment page does not open, the booking shows how to pay.
  try { await go(['jobs/pay', {bookingId:id, totalCents:Number(d.total)}]); }
  catch (error) { await visit('bookings/customer', `Your quote is chosen, but the payment page did not open: ${error.message}`); }
 },
 withdrawQuote: change('withdraw_quote', 'Your quote was withdrawn.', d => ({p_quote:d.id})),
 async editJob(d) {
  const job = await ok(db.from('jobs').select('*').eq('id', d.id).single());
  openModal(`<h2>Edit job</h2><form data-form="editJob"><input type="hidden" name="id" value="${esc(d.id)}">${jobForm(job)}${formEnd('Save changes')}</form>`);
 },
 addPhotos: d => openModal(`<h2>Add photos</h2><form data-form="addPhotos"><input type="hidden" name="id" value="${esc(d.id)}"><label for="morephotos">Photos (up to ${MAX_PHOTOS} per job)</label><input id="morephotos" name="photos" type="file" accept="image/*" multiple required>${formEnd('Upload')}</form>`),
 askCancelJob: d => openModal(`<h2>Cancel this job?</h2><p>Workers will no longer see it and all quotes will be declined.</p><div class="formerror"></div><button class="btn danger" data-action="cancelJob" data-id="${esc(d.id)}">Cancel job</button>`),
 cancelJob: change('cancel_job', 'Your job was cancelled.', d => ({p_job:d.id})),
 askAccept: d => openModal(`<h2>Accept this job</h2><form data-form="acceptJob"><input type="hidden" name="id" value="${esc(d.id)}"><label for="bookdate">Date you will do the work</label><input id="bookdate" name="date" type="date" required min="${today()}" max="${new Date(Date.now() + 59 * 864e5).toISOString().slice(0, 10)}" value="${esc(d.date > today() ? d.date : today())}"><p class="muted">Once you accept, cancelling counts against your completion rate.</p>${formEnd('Accept job')}</form>`),
 async declineJob(d) { await rpc('respond_to_booking', {p_booking:d.id, p_accept:false}); await settle(d.id); await draw(); say('You declined the job, and the customer is being refunded. This does not affect your completion rate.'); },
 async cancelUnpaid(d) { await rpc('cancel_booking', {p_booking:d.id, p_reason_code:'not_paid'}); await settle(d.id); await draw(); say('Your job is open again and you can choose another quote. You have not been charged.'); },
 startJob: change('start_booking', 'Job started.'),
 markDone: change('mark_booking_done', 'Marked as done. The customer has been asked to check the work and release your payment.'),
 async confirmDone(d) {
  const b = await findBooking(d.id), paid = b.payment?.status === 'paid';
  openModal(`<h2>${paid ? 'Release the payment?' : 'Is the job done?'}</h2><p>${esc(b.title)}<br><span class="muted">Worker: ${esc(b.other_name)}</span></p>${paid
   ? `<p>By pressing the button below you confirm that this job has been completed to your satisfaction, and you authorise TaskMate to release your <strong>${money(b.amount_cents - b.payment.refunded_cents)}</strong> job payment. TaskMate keeps its commission and sends the rest to the worker.</p>`
   : '<p>Confirm only when you are happy with the work. You then pay for the job.</p>'}
   <p class="muted">If something is not right, close this and choose “Report a problem” instead.${paid ? ' Your payment then stays with TaskMate until the problem is settled.' : ''}</p>
   <div class="formerror"></div><button class="btn" data-action="confirmDoneNow" data-id="${esc(d.id)}">${paid ? 'Confirm and release payment' : 'Yes, the job is done'}</button>`);
 },
 async confirmDoneNow(d) { await rpc('confirm_booking_done', {p_booking:d.id}); await settle(d.id); closeModal(); await draw(); say('Thanks for confirming. You can review the worker now.'); },
 async askPay(d) {
  const b = await findBooking(d.id);
  openModal(`<h2>Review and pay</h2><p>${esc(b.title)}<br><span class="muted">Worker: ${esc(b.other_name)}</span></p>${priceLines(b.amount_cents, b.booking_fee_cents, b.waived_cents)}
   ${b.stage === 'completed' ? '<p class="muted">You pay on Stripe’s secure page in Australian dollars. TaskMate never sees your card number.</p>' : payNotes}<div class="formerror"></div>
   <button class="btn" data-action="payJob" data-id="${esc(b.id)}" data-total="${b.total_cents}">Continue to pay ${money(b.total_cents)}</button>`);
 },
 async receipt(d) { showReceipt(await findBooking(d.id), 'Your receipt'); },
 payJob: d => go(['jobs/pay', {bookingId:d.id, totalCents:Number(d.total)}]),
 async askCancel(d) {
  const b = await findBooking(d.id), customer = b.role === 'customer', paid = b.payment?.status === 'paid';
  const back = !paid ? '' : !customer ? 'The customer gets a full refund.' + (b.stage === 'pending' ? '' : ' Cancelling counts against your completion rate.')
   : b.stage === 'pending' ? `You get all ${money(b.total_cents)} back.`
   : `You get the ${money(b.amount_cents)} job price back.${b.booking_fee_cents ? ` The ${money(b.booking_fee_cents)} booking fee is returned too if the worker did not turn up or cannot do the job. It is not returned if your plans changed.` : ''}`;
  openModal(`<h2>Cancel booking</h2><p>${back}</p><form data-form="cancelBooking"><input type="hidden" name="id" value="${esc(d.id)}"><label for="reason">Reason</label><select id="reason" name="reason">${customer
   ? '<option value="plans_changed">My plans changed</option><option value="worker_unavailable">The worker did not turn up or cannot do it</option>' : '<option value="cannot_do_it">I cannot do this job</option>'}<option value="other">Another reason</option></select><label for="note">Details (optional)</label><textarea id="note" name="note" rows="3" maxlength="800"></textarea>${formEnd('Cancel booking')}</form>`);
 },
 reportProblem: d => openModal(`<h2>Report a problem</h2><p>TaskMate will review what happened. The booking is paused until then, and money the worker has not been sent stays with TaskMate.</p><form data-form="dispute"><input type="hidden" name="id" value="${esc(d.id)}"><label for="why">What went wrong? *</label><textarea id="why" name="reason" rows="5" required minlength="10" maxlength="2000"></textarea>${formEnd('Send report')}</form>`),
 async askReview(d) {
  const b = await findBooking(d.id), about = b.role === 'worker' ? 'customer' : 'worker';
  openModal(`<h2>Review the ${about}</h2><p>${esc(b.title)}<br><span class="muted">${esc(b.other_name)}</span></p><form data-form="review"><input type="hidden" name="id" value="${esc(b.id)}">
   <label for="rating">Star rating *</label><select id="rating" name="rating" required><option value="">Choose a rating</option><option value="5">★★★★★ Excellent</option><option value="4">★★★★ Good</option><option value="3">★★★ Okay</option><option value="2">★★ Poor</option><option value="1">★ Very poor</option></select>
   <label for="comment">Written feedback</label><textarea id="comment" name="comment" rows="4" maxlength="1000"></textarea>
   <p class="muted">${about === 'worker' ? 'Anyone can read this on the worker’s profile. Your name is not shown, but the worker will know it is from you.' : 'The customer and workers they book can read this. Other workers see only the star rating.'} Leave out full names, addresses and contact details. You can review each booking once and cannot change it later.</p>${formEnd('Post review')}</form>`);
 },
 askReportReview: d => openModal(`<h2>Report this review</h2><p>A TaskMate administrator will look at it. A review is not removed only because someone disagrees with it.</p><form data-form="reportReview"><input type="hidden" name="id" value="${esc(d.id)}">
  <label for="rwhy">What is wrong? *</label><select id="rwhy" name="reason" required><option value="">Choose</option><option value="abusive">It is abusive or threatening</option><option value="fraudulent">It is fake or dishonest</option><option value="inappropriate">It is inappropriate or not about the job</option><option value="private_details">It shares private details</option></select>
  <label for="rdetails">Details</label><textarea id="rdetails" name="details" rows="4" maxlength="1000"></textarea>${formEnd('Send report')}</form>`),
 askPassword: () => demo ? say(NO_LOGIN, 'warn') : openModal(`<h2>Change your password</h2><form data-form="password"><label for="current">Current password</label><input id="current" name="current" type="password" required autocomplete="current-password">
  <label for="newpass">New password</label><input id="newpass" name="password" type="password" required minlength="8" autocomplete="new-password"><p class="meta note">At least 8 characters. Do not reuse one from another website.</p>${formEnd('Save password')}</form>`),
 askEmail: () => demo ? say(NO_LOGIN, 'warn') : openModal(`<h2>Change your email</h2><form data-form="email"><label for="newemail">New email</label><input id="newemail" name="email" type="email" required maxlength="254" autocomplete="email">
  <label for="current">Your password</label><input id="current" name="current" type="password" required autocomplete="current-password">${formEnd('Send the link')}</form>`),
 editCredential: d => credentialForm(d.id ? findCredential(d.id) : {}),
 async openDocument(d) {
  const {signedUrl} = await ok(db.storage.from('worker-documents').createSignedUrl(findCredential(d.id).document_path, 300));
  openModal(`<h2>Your document</h2><p>This private link works for five minutes.</p><a class="btn" href="${esc(signedUrl)}" target="_blank" rel="noopener">Open document</a>`);
 },
 askRemoveCredential: d => openModal(`<h2>Remove this detail?</h2><p>${esc(findCredential(d.id).title)} and its document will be deleted.</p><div class="formerror"></div><button class="btn danger" data-action="removeCredential" data-id="${esc(d.id)}">Remove</button>`),
 async removeCredential(d) {
  const path = await rpc('remove_credential', {p_id:d.id});
  if (path) await discard([path], 'worker-documents');
  closeModal(); await drawCredentials(); say('Removed from your profile.');
 },
 askJoin: d => openModal(`<h2>Join TaskMate Professional</h2><p>${d.interval === 'month' ? '<strong>$179 AUD per month</strong>, charged now and every month' : '<strong>$1,790 AUD per year</strong>, charged now and every year'} until you cancel. You can cancel at any time on this page.</p><p class="muted">Membership is optional. All four tiers stay free to earn without it.</p><p class="muted">By continuing you agree to the <a href="/terms" target="_blank">Terms</a> and <a href="/refunds" target="_blank">Refund Policy</a>.</p><div class="formerror"></div><button class="btn" data-action="join" data-interval="${esc(d.interval)}">Continue to secure checkout</button>`),
 join: d => go(['membership/checkout', {interval:d.interval}]),
 askJoinPlus: () => openModal(`<h2>Join Customer Plus</h2><p><strong>${PLUS_PRICE} AUD per year</strong>, charged now and every year until you cancel. You can cancel at any time on this page.</p><p>You pay no TaskMate booking fees on jobs you book while you are a member. You still pay the job price.</p><p class="muted">Bookings you have already paid for do not change.</p><p class="muted">By continuing you agree to the <a href="/terms" target="_blank">Terms</a> and <a href="/refunds" target="_blank">Refund Policy</a>.</p><div class="formerror"></div><button class="btn" data-action="joinPlus">Continue to secure checkout</button>`),
 joinPlus: () => go(['membership/checkout', {product:'customer_plus', interval:'year'}]),
 updateCard: d => go(['membership/card', {product:d.product}]),
 askCancelMembership(d) {
  const customer = d.product === 'customer_plus', after = customer ? 'New bookings then have the normal booking fee. Bookings you already made do not change.' : 'After that you go back to your earned tier.';
  openModal(`<h2>Cancel ${customer ? 'Customer Plus' : 'Professional'}?</h2><p>${d.now ? `Your last payment did not go through, so your membership ends today. Stripe stops trying your card and you will not be charged again. ${customer ? 'New bookings have the normal booking fee.' : 'You keep your earned tier.'}`
   : `You keep all benefits until the end of the time you have paid for, and you will not be charged again. ${after}`}</p><div class="formerror"></div><button class="btn danger" data-action="cancelMembership" data-product="${esc(d.product)}">Cancel membership</button>`);
 },
 async cancelMembership(d) { const {ended} = await api('membership/cancel', {product:d.product}); closeModal(); await draw(); say(ended ? 'Your membership has ended. Your card will not be charged again.' : 'Your membership will not renew. Your card will not be charged again.'); },
 async resumeMembership(d) { await api('membership/resume', {product:d.product}); await draw(); say('Your membership will keep renewing.'); },
 startPayouts: () => go(['payouts/start']),
 async removePhoto(d) { await saveProfile({portfolio_paths:profile.portfolio_paths.filter(p => p !== d.path)}); await discard([d.path]); await draw(); }
};

const jobFields = f => ({
 title:f.title.trim(), description:f.description.trim(), category:f.category, suburb:f.suburb.trim(), state:f.state,
 budget_cents:Math.round(Number(f.budget) * 100), budget_flexible:Boolean(f.flexible), preferred_date:f.date || null
});
const picked = form => [...(form.querySelector('[name=photos]')?.files ?? [])];

/** Refuses a password that is already in a public list of stolen ones. Only the first 5 of 40 characters of its fingerprint are sent, so nobody can tell which password it is. */
async function safePassword(password) {
 const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password)))].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
 const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 3000);
 const list = await fetch('https://api.pwnedpasswords.com/range/' + hash.slice(0, 5), {headers:{'Add-Padding':'true'}, signal:stop.signal}).then(r => r.ok ? r.text() : '').catch(() => '');
 clearTimeout(timer);
 // If the list cannot be reached, nobody is kept out because of it.
 if (new RegExp(`^${hash.slice(5)}:[1-9]`, 'm').test(list)) throw new Error('This password has appeared in a data leak on another website, so it is not safe to use. Please choose a different one.');
}
/** Someone who finds an unlocked phone must not be able to take the account. */
async function sureItsYou(password) {
 const {error} = await db.auth.signInWithPassword({email:user.email, password});
 if (error) throw error.code === 'invalid_credentials' ? new Error('Your current password is not correct.') : authError(error);
}

const forms = {
 async message(f, form) {
  accepted(await rpc('send_message', {p_job:f.job, p_text:f.text, p_worker:f.worker || null}));
  form.reset(); await refreshChat?.(); $('text')?.focus();
 },
 async login(f) {
  const {error} = await db.auth.signInWithPassword({email:f.email.trim(), password:f.password});
  if (error) throw authError(error);
  await loadAccount(); closeModal();
  const page = location.hash.slice(1);
  await visit(page && page !== 'browse' ? page : home(), 'Welcome back to TaskMate!');
 },
 async register(f, form) {
  if (!f.name.trim()) throw new Error('Please enter your name.');
  await safePassword(f.password);
  const {data, error} = await db.auth.signUp({email:f.email.trim(), password:f.password, options:{
   emailRedirectTo:location.origin + '/', data:{full_name:f.name.trim(), role:'both', start:f.start, terms_version:TERMS_VERSION}
  }});
  if (error) throw authError(error);
  // Supabase reports an already registered email this way instead of as an error.
  if (data.user?.identities?.length === 0) throw new Error(AUTH_ERRORS.user_already_exists);
  if (data.session) { await loadAccount(); closeModal(); return visit(home(), 'Your account is ready. Welcome to TaskMate!'); }
  form.outerHTML = `<div class="notice" role="status">Your account has been created. We sent a confirmation link to ${esc(f.email)}. Open it to finish signing up.</div>
   <p>Nothing after a few minutes? Check your spam folder first.</p><button class="btn small secondary" data-action="auth" data-screen="resend">Send it again</button>`;
 },
 async resend(f, form) {
  const {error} = await db.auth.resend({type:'signup', email:f.email.trim(), options:{emailRedirectTo:location.origin + '/'}});
  if (error) throw authError(error);
  form.outerHTML = '<div class="notice" role="status">If that email is waiting to be confirmed, a new link is on its way. Please check your spam folder too.</div>';
 },
 async forgot(f, form) {
  const {error} = await db.auth.resetPasswordForEmail(f.email.trim(), {redirectTo:location.origin + '/'});
  if (error) throw authError(error);
  form.outerHTML = '<div class="notice" role="status">If that email has a TaskMate account, a reset link is on its way.</div>';
 },
 async newPassword(f) {
  await safePassword(f.password);
  const {error} = await db.auth.updateUser({password:f.password});
  if (error) throw authError(error);
  closeModal(); say('Your password has been changed.');
 },
 async password(f) {
  await sureItsYou(f.current); await forms.newPassword(f);
 },
 async email(f) {
  const email = f.email.trim();
  if (email.toLowerCase() === user.email.toLowerCase()) throw new Error('That is already your email.');
  await sureItsYou(f.current);
  const {error} = await db.auth.updateUser({email}, {emailRedirectTo:location.origin + '/'});
  if (error) throw authError(error);
  closeModal(); say(`We sent a link to ${email}. Your email changes once you open it. You may also get a link at ${user.email}, and then you need to open both.`);
 },
 async post(f, form) {
  const files = picked(form);
  if (files.length > MAX_PHOTOS) throw new Error(`Choose up to ${MAX_PHOTOS} photos.`);
  await checkPublic('job', [f.title, f.description, f.suburb]);
  const job = await ok(db.from('jobs').insert(jobFields(f)).select('id').single());
  let note = 'Your job is live. Workers can send quotes now.';
  try { await upload('job-photos', job.id, files); } catch (error) { note = `Your job is live, but a photo was not added: ${error.message}`; }
  await visit('job/' + job.id, note);
 },
 async editJob(f) { await checkPublic('job', [f.title, f.description, f.suburb], f.id); await ok(db.from('jobs').update({...jobFields(f), updated_at:new Date().toISOString()}).eq('id', f.id).select('id').single()); closeModal(); await draw(); say('Your job was updated.'); },
 async addPhotos(f, form) {
  const files = picked(form), have = (await ok(db.storage.from('job-photos').list(f.id))).length;
  if (files.length + have > MAX_PHOTOS) throw new Error(`A job can have ${MAX_PHOTOS} photos. You can add ${Math.max(0, MAX_PHOTOS - have)} more.`);
  await upload('job-photos', f.id, files); closeModal(); await draw();
 },
 async quote(f) { accepted(await rpc('send_quote', {p_job:f.job, p_amount_cents:Math.round(Number(f.amount) * 100), p_message:f.message})); await draw(); say('Your quote was sent.'); },
 async acceptJob(f) { await rpc('respond_to_booking', {p_booking:f.id, p_accept:true, p_date:f.date}); closeModal(); await draw(); say('Job accepted.'); },
 async cancelBooking(f) { await rpc('cancel_booking', {p_booking:f.id, p_reason_code:f.reason, p_note:f.note}); await settle(f.id); closeModal(); await draw(); say('The booking was cancelled.'); },
 async dispute(f) { await rpc('open_dispute', {p_booking:f.id, p_reason:f.reason}); closeModal(); await draw(); say('Your report was sent to TaskMate.'); },
 async review(f) { await rpc('leave_review', {p_booking:f.id, p_rating:Number(f.rating), p_comment:f.comment}); closeModal(); await draw(); say('Thanks for your review.'); },
 async reportReview(f) { await rpc('report_review', {p_review:f.id, p_reason:f.reason, p_details:f.details}); closeModal(); await draw(); say('Your report was sent to TaskMate.'); },
 async credential(f, form) {
  const file = form.querySelector('[name=file]').files[0], path = file ? await uploadDocument(file) : null;
  let old;
  try {
   old = await rpc('save_credential', {p_id:f.id || null, p_kind:f.kind, p_title:f.title, p_issuer:f.issuer, p_reference:f.reference, p_expires:f.expires || null, p_document:path});
  } catch (error) { if (path) await discard([path], 'worker-documents'); throw error; }
  if (old) await discard([old], 'worker-documents');
  closeModal(); await drawCredentials(); say('Saved to your profile.');
 },
 async profile(f, form) {
  const text = v => v?.trim() || null;
  const changes = {display_name:f.display_name.trim(), phone:text(f.phone), suburb:text(f.suburb), state:f.state};
  if (!changes.display_name) throw new Error('Please enter your name.');
  if ('bio' in f) {
   const abn = f.abn.replace(/\s/g, '');
   if (abn && !/^\d{11}$/.test(abn)) throw new Error('An ABN has 11 digits.');
   const skills = list([...ticked(form, 'services'), f.skills].join(',')), areas = list([...ticked(form, 'regions'), f.service_areas].join(','));
   Object.assign(changes, {headline:text(f.headline), bio:text(f.bio), experience:text(f.experience), skills, service_areas:areas, abn:abn || null});
  }
  const shown = [changes.headline, changes.bio, changes.experience, changes.suburb, changes.skills?.join(', '), changes.service_areas?.join(', ')];
  if (shown.some(Boolean)) await checkPublic('profile', shown);
  await saveProfile(changes); await draw(); say('Your profile was saved.');
 }
};
listen(actions, forms);

let typing;
document.addEventListener('input', event => {
 if (event.target.id === 'amount') showQuoteNet();
 if (event.target.id === 'budget') $('budgettotal').textContent = budgetNote(Math.round(Number(event.target.value) * 100));
 const name = event.target.dataset.filter;
 if (!name) return;
 filters[name] = event.target.value.trim();
 clearTimeout(typing);
 typing = setTimeout(() => (name.startsWith('w') ? drawWorkers() : drawJobs()).catch(e => say(e.message, 'error')), 300);
});
document.addEventListener('change', async event => {
 const kind = event.target.dataset.upload, files = [...(event.target.files ?? [])];
 if (!kind || !files.length) return;
 event.target.disabled = true; say('Uploading…');
 try {
  if (kind === 'avatar') {
   const old = profile.avatar_path;
   await saveProfile({avatar_path:(await upload('worker-media', user.id, files.slice(0, 1)))[0]});
   if (old) await discard([old]);
  }
  else {
   if (files.length + profile.portfolio_paths.length > 12) throw new Error('You can have up to 12 portfolio photos.');
   await saveProfile({portfolio_paths:[...profile.portfolio_paths, ...await upload('worker-media', user.id, files)]});
  }
  await draw(); say('Photo saved.');
 } catch (error) { say(error.message, 'error'); event.target.disabled = false; event.target.value = ''; }
});

// ---------------------------------------------------------------- start
/** The latest count of unread messages, for the pages that list what needs attention. */
let noticed = null;
async function draw() {
 const [page, id, more] = location.hash.slice(1).split('/');
 const name = Object.hasOwn(pages, page) ? page : user ? home() : 'browse', scroll = scrollY;
 const side = ['bookings', 'messages'].includes(name) ? id : PAGE_DASHBOARD[name];
 if (user && Object.hasOwn(DASHBOARDS, side ?? '')) setMode(side);
 drawFrame(name);
 noticed = loadNotices();
 // Each draw gets its own element, so a slow page can never overwrite a newer one.
 const view = document.createElement('div');
 view.id = 'view'; view.className = 'single'; view.innerHTML = '<p class="muted">Loading…</p>';
 $('view').replaceWith(view);
 // Every price needs these numbers, so nothing is drawn without them.
 try { if (profile?.suspended_at) await suspendedPage(view); else { await loadPricing(); await pages[name](view, id, more); } } catch (error) {
  view.innerHTML = `<div class="panel"><div class="error" role="alert">${esc(error.message)}</div></div>`;
 }
 scrollTo(0, scroll);
}

// Moves to another page and shows a message once it has loaded.
let arriving = '';
async function visit(page, message) {
 if (location.hash === '#' + page) { await draw(); return say(message); }
 arriving = message; location.hash = page;
}
window.addEventListener('hashchange', async () => { closeModal(); say(arriving); arriving = ''; await draw(); scrollTo(0, 0); });

/** After checkout, wait for Stripe's confirmed message. Coming back here never activates anything itself. */
async function afterCheckout() {
 const query = new URLSearchParams(location.search);
 const [membership, payment] = [query.get('membership'), query.get('payment')];
 if (!location.search) return;
 history.replaceState(null, '', location.pathname + location.hash);
 if (membership === 'cancelled' || payment === 'cancelled') return say('Checkout was closed. You have not been charged.');
 if (membership !== 'success' && payment !== 'success') return;
 say('Thanks. Waiting for Stripe to confirm your payment…');
 const id = query.get('booking'), forPlus = location.hash === '#plus';
 for (let i = 0; i < 15 && user; i++) {
  if (membership) {
   if (i % 3 === 0) await api('membership/confirm', {product:forPlus ? 'customer_plus' : 'worker_gold'}).catch(error => console.error(error));
   if (forPlus) {
    if ((await loadPlus()).active) { await draw(); return say('Payment confirmed. You now pay no TaskMate booking fees.'); }
    await new Promise(r => setTimeout(r, 2000));
    continue;
   }
   if ((await rpc('worker_dashboard')).professional) { await draw(); return say('Payment confirmed. Welcome to TaskMate Professional!'); }
  } else {
   // Asks our server, which asks Stripe. The address in the browser is never proof of payment.
   const {status} = await api('jobs/confirm', {bookingId:id}).catch(error => { console.error(error); return {}; });
   if (status === 'paid') { await draw(); say('Payment confirmed. The worker has been asked to accept the job.'); return showReceipt(await findBooking(id), 'Payment confirmed'); }
   if (status === 'cancelled') { await draw(); return say('This job was cancelled, so your payment is being returned to your card.', 'warn'); }
  }
  await new Promise(r => setTimeout(r, 2000));
 }
 say('Stripe has not confirmed your payment yet. This page updates once it does, so please check back soon.', 'warn');
}

const NO_LOGIN = 'Sample people have no email or password to change.';
let recovering = false;
db?.auth.onAuthStateChange(event => {
 if (event === 'PASSWORD_RECOVERY') {
  recovering = true;
  setTimeout(() => openModal(`<h2>Choose a new password</h2><form data-form="newPassword"><label for="newpass">New password</label><input id="newpass" name="password" type="password" required minlength="8" autocomplete="new-password">${formEnd('Save password')}</form>`));
 }
 if (event === 'SIGNED_OUT' && user) setTimeout(async () => { await loadAccount(); await draw(); });
});
await loadAccount();
// Clear sign-in details that an email link leaves in the address.
const linkNews = /^#message=/.test(location.hash) ? new URLSearchParams(location.hash.slice(1)).get('message') : '';
if (linkNews || /access_token|error_description/.test(location.hash)) history.replaceState(null, '', location.pathname);
await draw();
// Changing an email can need a link from the old address as well as the new one. This is the first of the two.
if (linkNews) say('That link worked. To finish changing your email, open the link we sent to your other address too.');
if (linkError && !recovering) openModal(`<h2>That link did not work</h2><div class="error">${esc(linkError)}</div><p>Links can be used once and expire. If you have already confirmed your email, just log in.</p>
 <button class="btn" data-action="auth" data-screen="login">Login</button>
 <button class="btn secondary" data-action="auth" data-screen="resend">New confirmation link</button>
 <button class="btn secondary" data-action="auth" data-screen="forgot">New password link</button>`);
if (!db) { $('testmode').textContent = unavailable; $('testmode').classList.remove('hidden'); }
else {
 rpc('payments_are_live').then(live => $('testmode').classList.toggle('hidden', live !== false)).catch(() => {});
 afterCheckout().catch(error => say(error.message, 'error'));
}
