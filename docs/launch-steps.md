# Launch steps for the owner

Do these in order. Each one names what you should see before going on. Nothing here happens by itself.

## 1. Approve update 6

**Do this first.** The website that is published today already needs it: without it, Jobs, Payout eligibility, Transfers, Reports and Settings in Admin do not open, and the hourly payment check fails. It was tested with today's website as well as with pull request #20, so the order is safe.

**The backup for it is ready.** `taskmate-database-2027-01-01T1530.zip` was taken from the live database on 1 January 2027 and restored to an empty one. All 133 tables matched. Update 6 was then run on that copy: it deleted nothing and changed no existing value. If somebody registers or posts a job before it is run, take a new one first.

Read `docs/update-6-review.md`. Then say that you approve it, and it is run for you with the safety check. Supabase then asks you to confirm, because of five old access rules that are removed. No records are. **Choose its own yes answer.** A typed answer does not count, and the update is then cancelled. To run it yourself instead, paste the whole of `supabase/needs-approval/6_run_this.sql` into Supabase > SQL Editor and press Run. It holds the approved file unchanged, with the comparison with the backup and the safety check around it. It says DONE, or it changes nothing at all. Run it only once.

- SHA-256 of the approved file: `d54bdd98a4fb5db80b77d8a4e7543506c050babe3e80a20880d7266901ca6ed7`
- The way back, until someone pays the new way: `supabase/needs-approval/undo/6_pay_first_undo.sql`

**You should see:** the five Admin pages open. Live payments are still off.

**Optional:** update 7 (`7_job_posting_limit.sql`) stops one account from posting more than 10 jobs a day. It is separate, and launch does not need it.

## 2. Publish this version

**The email account is ready.** `SMTP_USER` and `SMTP_PASS` were saved for production on 1 January 2027. They start working with the next publish. Previews hold a placeholder instead of the password, and the website's code refuses to send from a preview whatever its settings are.

**Publish by merging pull request #20,** once its "taskmate-8ege" deploy preview is green. Do not publish an older preview of this work: one of them was built without two packages it needs, and every payment function in it crashes. To check any address, run `node tests/deployed.mjs https://…`. After merging, run it on `https://taskmate-8ege.netlify.app`. It must say that every function starts.

Publishing opens nothing: customers still cannot book or pay. It starts the daily backup, alerts and emails.

**You should see:** in Admin > Settings, under "Emails, backups and alerts", the jobs turn to "worked", the last one the next morning. If update 6 has not been run, "Hourly payment check" shows a problem and you may get one email a day about it.

## 3. Check the emails

This is the controlled test of the Gmail login. It cannot be done earlier: only the published website can use the password.

Do not launch before this works: the public cannot register until Supabase can send them a confirmation email.

1. Admin > Settings > **Send me a test email**. It goes only to the address you log in with, and should arrive within a minute. If it does not, the page shows what Gmail said. "Invalid login" means the address and the app password are not from the same Google account.
2. Supabase > Authentication > Emails > SMTP Settings: turn on custom SMTP and use the same email account. For Gmail that is `smtp.gmail.com`, port `587`, the Gmail address, and the app password.
3. Supabase > Authentication > URL Configuration: the Site URL should be `https://taskmate-8ege.netlify.app`.
4. Register on the website with an email address that is not on your Supabase team. The confirmation email should arrive. Then log out, choose "Forgot password" and finish it.

Gmail allows about 500 emails a day. That is plenty to start with. Move to a sending service and your own domain as TaskMate grows.

## 4. Take a backup

Admin > Settings > **Back up now**. It should say how many rows, accounts, photos and documents were saved. Do this again before any later database change.

## 5. Legal and business

- Legal advice on holding customers' money until a job is done, and on [Australia's payment licensing changes](https://www.hsfkramer.com/insights/2026-03/reforming-the-regulation-of-payment-service-providers).
- The TaskMate business name. The website says its registration is pending.
- An accountant on [ATO reporting for platforms](https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/third-party-reporting/sharing-economy-reporting-regime/who-needs-to-report-under-the-serr). The next report is due on 31 January 2027.
- Insurance. Do not mention it on the website before you have it.

## 6. Watch the website from outside

Add `https://taskmate-8ege.netlify.app/api/health` to a free uptime monitor, checked every 5 minutes, with your email or phone for alerts. TaskMate cannot email you if Netlify or the email account itself is down.

## 7. Approve live payments

Admin > Settings > **Review and approve live payments**, type `APPROVE LIVE PAYMENTS` and a note. From then on real cards are charged. **Pause live payments** in the same place stops it again.

## 8. The controlled real payment and payout

Do this straight after step 7, before telling anyone TaskMate is open. Use a real job between two real people who are not you, because Stripe does not allow live payments with your own card as a test. The worker has to have finished setting up payouts.

| Step | Who | What you should see |
|---|---|---|
| 1. Post a job with a budget of $20 | Customer | |
| 2. Send a quote of $20 | Worker on the Bronze tier | The customer gets an email |
| 3. Accept and pay | Customer without Customer Plus | Stripe charges **$27.96**: $20.00 and a $7.96 booking fee |
| 4. Look at Admin > Job payments | You | $27.96 paid. Commission $3.60. Worker's share $16.40, **not sent yet** |
| 5. Accept the job, do it, mark it done | Worker | Nothing has been sent to the worker yet |
| 6. Confirm the work and release the payment | Customer | Admin > Transfers shows **$16.40**, once |
| 7. Wait for Stripe to clear the card payment, usually 2 to 7 days | | Admin > Bank payouts shows the payout as paid |
| 8. Ask the worker to check their bank | Worker | **$16.40 has arrived.** Only now is a payout proven |
| 9. Repeat steps 1 to 4 with a second job, then cancel it as the worker | Both | The customer is refunded **$27.96** and the worker gets nothing |
| 10. Open Admin > Reports for these dates | You | "All job payments add up", with nothing unaccounted for |

If any number is different, press **Pause live payments** and do not open to the public. Refunds keep working while payments are paused.
