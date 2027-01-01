// A mail server and a file store on this computer, so emails and backups can be tested without sending or saving anything anywhere else.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { BlobsServer } from '@netlify/blobs/server'

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'taskmate-mail-'))
const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(folder, f))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
tls.setDefaultCACertificates([...tls.getCACertificates('default'), fs.readFileSync(cert, 'utf8')])

/** Everything that "arrived", oldest first. */
export const inbox = []
/** Set to a reply such as "550 No such user" to have one address, or the login, refused. */
export const refuse = { address: {}, login: null }
const decode = (text) => text.replace(/=\r\n/g, '').replace(/(=[0-9A-F]{2})+/g, (x) => Buffer.from(x.replaceAll('=', ''), 'hex').toString())
const words = (text) => text.replace(/=\?UTF-8\?Q\?(.*?)\?=\s*/gi, (_, x) => decode(x.replaceAll('_', ' '))).replace(/=\?UTF-8\?B\?(.*?)\?=\s*/gi, (_, x) => Buffer.from(x, 'base64').toString())

function talk(socket, secure) {
  let text = '', letter = null, to = ''
  const say = (line) => socket.write(line + '\r\n')
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    text += chunk
    for (;;) {
      const end = letter ? text.indexOf('\r\n.\r\n') : text.indexOf('\r\n')
      if (end < 0) return
      const line = text.slice(0, end); text = text.slice(end + (letter ? 5 : 2))
      if (letter) {
        const [head, ...body] = line.split('\r\n\r\n'), raw = body.join('\r\n\r\n')
        inbox.push({ to, subject: words(head.match(/^Subject: ((?:.|\r\n[ \t])*)/mi)[1].replace(/\r\n/g, '')), from: head.match(/^From: (.*)/mi)[1], head, body: decode(raw).replace(/(?:^|\r\n)((?:[A-Za-z0-9+/=]{60,}\r\n)+[A-Za-z0-9+/=]+)/g, (_, x) => Buffer.from(x, 'base64').toString()) })
        letter = null; say('250 OK'); continue
      }
      if (/^EHLO/i.test(line)) say(secure ? '250-localhost\r\n250 AUTH PLAIN' : '250-localhost\r\n250 STARTTLS')
      else if (/^STARTTLS/i.test(line)) {
        say('220 Ready'); socket.removeAllListeners('data')
        return talk(new tls.TLSSocket(socket, { isServer: true, key: fs.readFileSync(key), cert: fs.readFileSync(cert) }), true)
      } else if (/^AUTH/i.test(line)) say(!secure ? '530 Encrypt first' : refuse.login ?? '235 OK')
      else if (/^RCPT TO/i.test(line)) { to = line.match(/<(.*?)>/)[1]; say(refuse.address[to] ?? '250 OK') }
      else if (/^DATA/i.test(line)) { letter = true; say('354 Go on') }
      else if (/^QUIT/i.test(line)) { say('221 Bye'); socket.end() } else say('250 OK')
    }
  })
}
const server = net.createServer((socket) => { socket.write('220 localhost\r\n'); talk(socket, false) }).listen(0, '127.0.0.1')
await new Promise((done) => server.on('listening', done))
export const MAIL = { SMTP_HOST: 'localhost', SMTP_PORT: String(server.address().port), SMTP_USER: 'hello@taskmate.test', SMTP_PASS: 'made-up', ALERT_EMAIL: 'owner@taskmate.test' }

const blobs = new BlobsServer({ directory: path.join(folder, 'blobs'), token: 'local', debug: false })
const { port } = await blobs.start()
globalThis.netlifyBlobsContext = Buffer.from(JSON.stringify({ edgeURL: `http://127.0.0.1:${port}`, uncachedEdgeURL: `http://127.0.0.1:${port}`, siteID: 'test', token: 'local' })).toString('base64')
export const close = async () => { server.close(); await blobs.stop(); fs.rmSync(folder, { recursive: true, force: true }) }
