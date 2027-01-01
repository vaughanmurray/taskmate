import { IS_PREVIEW, SUPABASE_URL, SUPABASE_KEY } from './config.js';

export const $ = id => document.getElementById(id);

export function esc(value) {
 return String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
 }[c]));
}

export const money = cents => (Number(cents || 0) / 100).toLocaleString('en-AU', {
 style:'currency', currency:'AUD', minimumFractionDigits: cents % 100 ? 2 : 0
});
export const percent = bps => bps == null ? '–' : (bps / 100).toLocaleString('en-AU', {maximumFractionDigits:1}) + '%';
export const day = value => value
 ? new Date(value.length === 10 ? value + 'T00:00:00' : value).toLocaleDateString('en-AU', {day:'numeric',month:'short',year:'numeric'})
 : '';
export const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

let client = null;
try {
 if (SUPABASE_URL) client = window.supabase?.createClient(SUPABASE_URL, SUPABASE_KEY) ?? null;
} catch (error) {
 console.error('Supabase could not start:', error);
}
// Previews are kept away from customers' accounts, so they get sample data to click through. The published website never loads it.
export const demo = IS_PREVIEW && !SUPABASE_URL ? await import('./demo.js').catch(error => { console.error('Sample data could not start:', error); return null; }) : null;
export const db = demo?.db ?? client;
/** Why there are no accounts to talk to. Only used when db is null. */
export const unavailable = IS_PREVIEW && !SUPABASE_URL
 ? 'This is a preview of TaskMate. To protect real customers it is not connected to any accounts, jobs or payments.'
 : 'The account service did not load. Refresh the page and try again.';

/** The website was published before the database update it needs. */
export const BEHIND = 'This part of TaskMate is waiting for a database update. Nothing is lost. Please try again later.';

/** Unwraps a Supabase reply and turns problems into errors with a readable message. */
export async function ok(query) {
 if (!db) throw new Error(unavailable);
 const {data, error} = await query;
 if (error) {
  if (error.code === 'P0001') throw new Error(error.message);
  if (/fetch/i.test(error.message)) throw new Error('We could not reach TaskMate. Check your internet connection and try again.');
  if (error.code === '42501') throw new Error('You do not have permission to do that.');
  if (error.code === '23514') throw new Error('One of the fields is too short, too long or not valid. Please check the form.');
  console.error(error);
  if (error.code === 'PGRST202') throw new Error(BEHIND);
  throw new Error(error.statusCode ? error.message : 'Something went wrong. Please try again.');
 }
 return data;
}
export const rpc = (name, args) => ok(db?.rpc(name, args));

/** Calls one of TaskMate's own payment endpoints as the signed-in user. */
export async function api(path, body = {}) {
 if (!db) throw new Error(unavailable);
 if (demo) return demo.api(path, body);
 const {data} = await db.auth.getSession();
 let response;
 try {
  response = await fetch('/api/' + path, {
   method:'POST',
   headers:{'Content-Type':'application/json', Authorization:'Bearer ' + (data.session?.access_token ?? '')},
   body:JSON.stringify(body)
  });
 } catch {
  throw new Error('We could not reach TaskMate. Check your internet connection and try again.');
 }
 if (response.status === 429) throw new Error('Too many attempts. Please wait a minute and try again.');
 const result = await response.json().catch(() => ({}));
 if (!response.ok) throw new Error(result.error || 'Something went wrong. Please try again.');
 return result;
}

export function openModal(html) {
 $('modalcontent').innerHTML = html;
 $('modal').classList.remove('hidden');
 $('modal').querySelector('input:not([disabled]),select,textarea,button.btn')?.focus();
}
export function closeModal() {
 $('modal').classList.add('hidden');
 $('modalcontent').innerHTML = '';
}
export function say(text, kind = 'notice') {
 $('banner').innerHTML = text ? `<div class="${kind}">${esc(text)}</div>` : '';
}

/** Buttons use data-action and forms use data-form, so the pages need no inline scripts. */
export function listen(actions, forms) {
 const runSafely = async (fn, element, box) => {
  if (element.disabled) return;
  element.disabled = true;
  if (box) box.innerHTML = '';
  try {
   await fn();
  } catch (error) {
   if (box) box.innerHTML = `<div class="error" role="alert">${esc(error.message)}</div>`;
   else { say(error.message, 'error'); $('banner').scrollIntoView({block:'center'}); }
  } finally {
   element.disabled = false;
  }
 };
 document.addEventListener('click', event => {
  if (event.target === $('modal')) return closeModal();
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const box = button.closest('#modalcontent')?.querySelector('.formerror');
  runSafely(() => actions[button.dataset.action](button.dataset, button), button, box);
 });
 document.addEventListener('submit', event => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector('[type=submit]');
  runSafely(() => forms[form.dataset.form](Object.fromEntries(new FormData(form)), form), button, form.querySelector('.formerror'));
 });
 document.addEventListener('keydown', event => { if (event.key === 'Escape') closeModal(); });
}

export const formEnd = label => `<div class="formerror" aria-live="polite"></div><button class="btn" type="submit">${label}</button>`;
