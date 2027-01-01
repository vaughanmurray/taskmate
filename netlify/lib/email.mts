import nodemailer, { type Transporter } from 'nodemailer'

export const SITE = 'https://taskmate-8ege.netlify.app'

/** Previews and branch deploys. Unknown counts as published, so a missing value can never stop real payments. */
export const isPreview = () => (Netlify.context?.deploy?.context ?? 'production') !== 'production'

/** Any email account or sending service that gives a server name, a login and a password. Gmail is assumed if no server is named. */
function account() {
  // Whatever its settings hold, a preview can never write to anyone.
  if (isPreview()) return null
  // Google shows an app password in four groups, but the spaces are not part of it.
  const user = Netlify.env.get('SMTP_USER')?.trim(), host = Netlify.env.get('SMTP_HOST')?.trim() || 'smtp.gmail.com', typed = Netlify.env.get('SMTP_PASS')?.trim()
  const pass = host === 'smtp.gmail.com' ? typed?.replace(/\s/g, '') : typed
  if (!user || !pass) return null
  const from = Netlify.env.get('EMAIL_FROM') || user
  return { host, port: Number(Netlify.env.get('SMTP_PORT') || 587), user, pass, from, owner: Netlify.env.get('ALERT_EMAIL') || from }
}
export const emailReady = () => Boolean(account())

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** What people wrote never goes in as code, and a line break can never add a header. */
const oneLine = (text: string) => text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180)

export type Letter = { subject: string; lines: string[]; link?: [label: string, page: string] }
const FOOTER = 'TaskMate sent this because of activity on your account. Questions? Reply to this email.'

/** One connection for a whole run. Close it when done. */
export function mailbox() {
  const from = account()
  if (!from) return null
  // Port 465 is encrypted from the start. Any other, such as 587, has to switch to encryption before the login, or nothing is sent.
  const post: Transporter = nodemailer.createTransport({
    host: from.host, port: from.port, secure: from.port === 465, requireTLS: from.port !== 465, auth: { user: from.user, pass: from.pass },
    pool: true, maxConnections: 2, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10_000, disableFileAccess: true, disableUrlAccess: true,
  })
  const send = async (to: string, { subject, lines, link }: Letter) => {
    const address = link && `${SITE}/${link[1]}`
    await post.sendMail({
      from: { name: 'TaskMate', address: from.from }, to: { name: '', address: to }, subject: oneLine(subject),
      text: [...lines, ...(link ? [`${link[0]}: ${address}`] : []), '--', FOOTER].join('\n\n'),
      html: `<div style="font:16px/1.5 system-ui,sans-serif;color:#14233c;max-width:560px">${lines.map((l) => `<p>${escape(l)}</p>`).join('')}${
        link ? `<p><a href="${escape(address!)}" style="display:inline-block;background:#2676ff;color:#fff;padding:11px 18px;border-radius:9px;text-decoration:none;font-weight:700">${escape(link[0])}</a></p>` : ''
      }<p style="color:#5d6b80;font-size:13px">${FOOTER}</p></div>`,
    })
  }
  return { send, toOwner: (letter: Letter) => send(from.owner, letter), close: () => post.close() }
}

/** This one email was refused for good, so trying again cannot help. Anything else may be a passing problem with the sender, such as a daily limit. */
export const neverArrives = (error: unknown) => {
  const { command, responseCode, message } = error as { command?: string; responseCode?: number; message: string }
  return /^(Invalid recipient|No recipients)/.test(message) || (['RCPT TO', 'DATA'].includes(command ?? '') && (responseCode ?? 0) >= 500 && !/quota|limit|5\.4\.5/i.test(message))
}
