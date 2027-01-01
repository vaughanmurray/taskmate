// Supabase connection. The publishable key is safe in the browser.
// Never put an sb_secret_, service_role or Stripe secret key in this folder.
const LIVE = {url:'https://ytlycbkgzlckbsxqkkus.supabase.co', key:'sb_publishable_P8qsnIfryF-iuCNZv1giXw_J9b_WqJ3'};
// A separate test project for previews. While this is empty, previews use the sample data in demo.js and connect to no accounts.
// See "Previews" in README.md before filling it in.
const TEST = {url:'', key:''};

// Netlify puts "--" in the address of every preview, and never in the address of the published website.
export const IS_PREVIEW = location.hostname.includes('--') || ['localhost', '127.0.0.1'].includes(location.hostname);
export const {url:SUPABASE_URL, key:SUPABASE_KEY} = IS_PREVIEW ? TEST : LIVE;

// Browsers can block storage when a preview is shown inside another page, such as the Netlify dashboard, or in a private window.
// The sample data would then be lost at every step. The name of the tab is never blocked and lasts as long, so it is used instead.
if (IS_PREVIEW) {
 try { void sessionStorage.length; } catch {
  const MARK = 'taskmate-preview:', all = () => { try { return JSON.parse(window.name.startsWith(MARK) ? window.name.slice(MARK.length) : '{}'); } catch { return {}; } };
  Object.defineProperty(window, 'sessionStorage', {configurable:true, value:{
   getItem:key => all()[key] ?? null,
   setItem:(key, text) => { window.name = MARK + JSON.stringify({...all(), [key]:String(text)}); }
  }});
 }
}
