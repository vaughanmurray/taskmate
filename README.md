# TaskMate MVP — Build 1.0

A small, browser-run marketplace prototype for validating the TaskMate user experience.

## Run it

1. Extract the ZIP.
2. Open `index.html` in a modern browser.
3. Try Browse jobs, Post a job, and My demo jobs.
4. Demo jobs are stored in that browser's localStorage only.

No installation, paid service, login, server, or API key is required for this prototype.

## Included

- Responsive TaskMate marketplace landing page.
- Sample job listings and category/area filters.
- Job posting form with browser-local persistence.
- Demo quote interaction.
- Supabase SQL schema draft for profiles, jobs, quotes and reviews.

## Not included / not production-ready

- Real customer or worker accounts.
- Cross-device or shared job listings.
- Live messaging or notifications.
- Identity, licence or police checks.
- Payment processing, escrow or payouts.
- Production security policies and moderation.

Do not accept real jobs or money through this prototype.

## Recommended production architecture

- Web: Next.js + TypeScript.
- Mobile: Expo / React Native (reuse TypeScript domain logic).
- Backend: Supabase Auth, Postgres, Storage and Realtime.
- Payments: evaluate Stripe Connect for Australian marketplace use; confirm account eligibility, fees, connected-account onboarding, refunds, disputes and payout obligations before implementation.
- Hosting: Vercel for web; Supabase for backend.
- Source ownership: create repositories in an account controlled by the business owner; enable MFA; retain local backups; never share secret keys.

## Suggested implementation order

1. Register domain and create private GitHub repository owned by the business.
2. Create Supabase development project and configure Auth.
3. Implement profile onboarding and database policies.
4. Implement jobs, image upload, search and location filters.
5. Implement quotes, assignment and job lifecycle.
6. Implement messaging and notifications.
7. Add payment provider only after its Australian marketplace model and legal treatment are checked.
8. Add reviews, admin/moderation tools, audit logs and support workflows.
9. Security test, accessibility test and closed pilot in Ipswich/Brisbane.
10. Prepare web launch, then app-store releases.

## Ownership checklist

- Domain registered in owner's legal/business name.
- GitHub organization/repository controlled by owner.
- Supabase, hosting, email and payment-provider accounts controlled by owner.
- MFA and recovery codes secured.
- Written IP assignment from any contractor.
- Secrets stored in environment variables, never committed to Git.
- Privacy policy, terms, cancellation/refund rules and support process reviewed before public launch.
