import type { Config } from '@netlify/functions'
import { backup, backupFiles, backups } from '../lib/backup.mts'
import { emailReady, mailbox } from '../lib/email.mts'
import { database, endpoint, HttpError, requireAdmin, run } from '../lib/server.mts'
import { health } from '../lib/status.mts'

/** Email, backups and scheduled jobs, for Admin > Settings. Separate from payments, so it works even while Stripe is not set up. */
export default endpoint(async (req, context) => {
  const db = database()
  const { user } = await requireAdmin(req, db)
  const log = (action: string, details: object) => run(db.from('admin_audit_log').insert({ admin_id: user.id, action, target_id: null, details }))

  switch (context.params.action) {
    case 'status': {
      const [jobs, saved] = await Promise.all([health(), backups()])
      return { emailReady: emailReady(), jobs, lastBackup: saved[0] ?? null, backups: saved.length }
    }
    // Goes only to the administrator who pressed the button.
    case 'test-email': {
      const mail = mailbox()
      if (!mail) throw new HttpError(409, 'No email account is connected yet, so TaskMate cannot send emails.')
      try {
        await mail.send(user.email!, { subject: 'TaskMate can send emails', lines: ['This is a test from Admin. Members are emailed about quotes, messages, bookings and payments from this address.'], link: ['Open Admin', 'admin#settings'] })
      } catch (error) {
        console.error('Test email', error)
        throw new HttpError(502, `The email was not sent. The email service said: ${(error as Error).message.slice(0, 200)}`)
      } finally { mail.close() }
      return { to: user.email }
    }
    case 'backup': {
      const until = Date.now() + 20_000
      const made = { ...(await backup()), ...(await backupFiles(() => Date.now() < until)) }
      await log('backup_made', { name: made.name, rows: made.rows, accounts: made.users, files: made.files - made.waiting })
      return made
    }
    default: throw new HttpError(404, 'Not found.')
  }
})

export const config: Config = { path: '/api/admin/system/:action', method: 'POST' }
