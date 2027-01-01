// Checks a real deployed address: the pages are these files, and every server function starts. It logs in as nobody and changes nothing.
//   node deployed.mjs https://deploy-preview-20--taskmate-8ege.netlify.app
// The other tests run the code from this folder, so they cannot notice a deploy that was built without a package it needs.
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..'), site = (process.argv[2] ?? '').replace(/\/$/, '')
if (!/^https:\/\//.test(site)) throw new Error('Give the address to check.')
const preview = new URL(site).hostname.includes('--')
let good = 0, bad = 0
const check = (what, ok, detail = '') => { if (ok) good++; else bad++; console.log(ok ? 'PASS' : 'FAIL', what, ok ? '' : String(detail).slice(0, 300)) }
const get = async (page, options) => { const r = await fetch(site + page, { redirect: 'manual', signal: AbortSignal.timeout(25_000), ...options }); return { status: r.status, text: await r.text(), headers: r.headers } }

// Netlify puts its own rule on previews, so that they can be shown in its dashboard.
const rules = fs.readFileSync(path.join(root, 'netlify.toml'), 'utf8').match(/Content-Security-Policy = '''(.+?)'''/)[1]
const files = fs.readdirSync(path.join(root, 'public')).filter((f) => /\.(js|css)$/.test(f))
const pages = ['/', '/admin', '/terms', '/privacy', '/refunds', '/contact']
const functions = fs.readdirSync(path.join(root, 'netlify/functions')).map((f) => [f.replace('.mts', ''), fs.readFileSync(path.join(root, 'netlify/functions', f), 'utf8').match(/path: '([^']+)'/)?.[1]]).filter(([, p]) => p)
await Promise.all([
  ...files.map(async (f) => { const r = await get('/' + f); check(`${f} is the file in this folder`, r.status === 200 && r.text === fs.readFileSync(path.join(root, 'public', f), 'utf8'), r.status) }),
  ...pages.map(async (p) => { const r = await get(p); check(`${p} opens, with its security headers`, r.status === 200 && (preview || rules === r.headers.get('content-security-policy')) && r.headers.get('x-content-type-options') === 'nosniff', `${r.status} ${r.headers.get('content-security-policy')}`) }),
  get('/no-such-page').then((r) => check('a page that does not exist says so', r.status === 404, r.status)),
  ...functions.map(async ([name, where]) => {
    const r = await get(where.replace(':action', 'status'), name === 'health' ? {} : { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    const started = !/errorType|ERR_MODULE|<html/i.test(r.text)
    // Nobody is logged in, and a preview is not connected to anything. Both are refused in words the function itself wrote.
    const answers = name === 'health' ? [200, 503] : name === 'stripe-webhook' ? [400] : preview ? [503] : [401]
    check(`${name} starts and refuses strangers`, started && answers.includes(r.status), `${r.status} ${r.text}`)
  }),
])
console.log(`RESULT ${good} ${bad}`)
process.exit(bad ? 1 : 0)
