// Runs every test, several at once, each in its own process and database. See docs/database.md for what it needs.
//   node run.mjs            everything
//   node run.mjs jobs       one file       node run.mjs jobs:refunds   one scenario
//   --before-approval       the database exactly as it is live, without the files in supabase/needs-approval
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { build, runFiles, WAITING } from './build-db.mjs'

const here = import.meta.dirname
const SERVER = process.env.TEST_POSTGRES ?? 'postgres://postgres@127.0.0.1:54321/'
const words = process.argv.slice(2), before = words.includes('--before-approval'), chosen = words.filter((w) => !w.startsWith('--'))

const root = new pg.Client(SERVER + 'postgres')
await root.connect()
for (const name of ['taskmate_live', 'taskmate_next']) await root.query(`drop database if exists ${name} with (force)`)
await root.query('create database taskmate_live')
await build(SERVER + 'taskmate_live', { waiting: false, quiet: true })
await root.query('create database taskmate_next template taskmate_live')
await runFiles(SERVER + 'taskmate_next', WAITING)
await root.end()

const all = ['database', 'plus', 'membership', 'jobs', 'screens'].flatMap((file) =>
  [...fs.readFileSync(path.join(here, file + '.mjs'), 'utf8').matchAll(/^  async (\w+)\(/gm)].map(([, name]) => ({ file, name })))
const jobs = all.filter(({ file, name }) => !chosen.length || chosen.some((c) => c === file || c === `${file}:${name}`))
const failures = []
let passed = 0, next = 0
const began = Date.now()
const lane = async () => {
  while (next < jobs.length) {
    const { file, name } = jobs[next++], started = Date.now()
    const output = await new Promise((done) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', file + '.mjs', name], { cwd: here, env: { ...process.env, TEST_TEMPLATE: before ? 'taskmate_live' : 'taskmate_next' } })
      let text = ''
      const stop = setTimeout(() => { text += '\nFAIL stopped after 6 minutes'; child.kill('SIGKILL') }, 360_000)
      child.stdout.on('data', (d) => { text += d }); child.stderr.on('data', (d) => { text += d })
      child.on('close', () => { clearTimeout(stop); done(text) })
    })
    const [, good, bad] = output.match(/RESULT (\d+) (\d+)/) ?? [0, 0, 1]
    passed += Number(good)
    if (Number(bad)) failures.push(`${file}:${name}`)
    console.log(`\n== ${file}:${name}  ${good} passed, ${bad} failed, ${((Date.now() - started) / 1000).toFixed(0)}s`)
    console.log(output.split('\n').filter((l) => Number(bad) || process.env.SHOW ? l.trim() : /^INFO/.test(l)).join('\n').slice(0, 6000))
  }
}
await Promise.all(Array.from({ length: Number(process.env.LANES ?? 6) }, lane))
console.log(`\n${passed} checks passed. ${failures.length ? 'FAILED: ' + failures.join(', ') : 'Nothing failed.'} (${before ? 'database as it is live' : 'with the waiting database changes'}, ${((Date.now() - began) / 1000).toFixed(0)}s)`)
process.exit(failures.length ? 1 : 0)
