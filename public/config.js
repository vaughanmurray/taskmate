// Supabase connection. The publishable key is safe in the browser.
// Never put an sb_secret_, service_role or Stripe secret key in this folder.
const LIVE = {url:'https://ytlycbkgzlckbsxqkkus.supabase.co', key:'sb_publishable_P8qsnIfryF-iuCNZv1giXw_J9b_WqJ3'};
// A separate test project for previews. While this is empty, previews use the sample data in demo.js and connect to no accounts.
// See "Previews" in README.md before filling it in.
const TEST = {url:'', key:''};

// Netlify puts "--" in the address of every preview, and never in the address of the published website.
export const IS_PREVIEW = location.hostname.includes('--') || ['localhost', '127.0.0.1'].includes(location.hostname);
export const {url:SUPABASE_URL, key:SUPABASE_KEY} = IS_PREVIEW ? TEST : LIVE;
