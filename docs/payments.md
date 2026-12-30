# Payments: from accepting a quote to paying the worker

## The journey

| Step | Who | What happens | Where the money is |
|---|---|---|---|
| 1 | Customer | Accepts a quote and pays the job price and one booking fee on Stripe's page | On its way to TaskMate |
| 2 | Stripe | Confirms the payment. Only now is the worker asked to accept. If the card is declined the booking stays unpaid | TaskMate's Stripe balance |
| 3 | Worker | Accepts, does the work and marks it as done. **This releases nothing** | TaskMate's Stripe balance |
| 4 | Customer | Checks the work and presses "Confirm and release payment" | TaskMate's Stripe balance |
| 5 | TaskMate | Checks every condition below, then asks Stripe for one transfer: the job price less commission | The worker's Stripe balance |
| 6 | Stripe | Pays the worker's bank | The worker's bank |

TaskMate keeps the commission and the booking fee, and pays Stripe's card fees out of them. There is no card surcharge and no fee for workers to be booked.

## Payment states

| State | How the database records it |
|---|---|
| Chosen, not paid | `payments.status = pending`, `bookings.awaiting_payment = true` |
| Card declined | The same, with `failure_reason` and `failed_at` |
| Paid and held | `status = paid`, `released_at` is empty, `worker_sent_cents = 0` |
| Released | `released_at` is set. This is TaskMate's decision, not proof that money moved |
| Sent to the worker | `worker_sent_cents` and a row in `worker_transfers`, copied from Stripe's own list of transfers |
| In the worker's bank | A row in `worker_payouts` with `status = paid` |
| Refund owed | `refund_due` is `job` or `all` |
| Refunded | `refunded_cents` and `booking_fee_refunded_cents`, copied from what Stripe says was refunded |
| Bank dispute | `charge_disputed` and `dispute_status` |

## What stops a release

`private.payout_block` has the full list: the customer has not confirmed, a problem is open, a refund is owed or finished, the bank is disputing the payment, a fraud flag, an administrator's hold, the worker's payout account is not ready, the amounts do not add up, or live payments are paused. `guard_payment` is a second check on the table itself. It refuses a release before the job is confirmed, even if the server asks for it.

Someone other than the customer can release a payment in only two cases, and both are written down with a reason:

- an administrator settles a reported problem in the worker's favour
- the customer has not answered for at least 7 days after the worker marked the job as done, no problem was reported, and an administrator confirms it for them

## Why nothing happens twice

- **Two clicks:** the release is recorded once, under a lock. Stripe also gets the same idempotency key both times, and repeats its first answer.
- **Repeated webhooks:** each message is signed by Stripe and handled once. Handling it again would find the payment already recorded.
- **The hourly check:** it lists the transfers Stripe already has for the payment before it asks for one.
- **A lost answer:** the next check finds the transfer that was made, and records it.
- **As a last limit:** each transfer is tied to its own customer payment (`source_transaction`), and Stripe refuses to send more than that payment.

## History

`payment_events` gets a line for every step, from triggers in the database: who was signed in, what changed, and Stripe's reference. Lines cannot be edited or deleted, and only administrators can read them, in Admin > Job payments > History. Administrators' own decisions and notes are also in Admin > Activity log.

## Stripe's rules (checked on 30 December 2026)

- TaskMate uses [separate charges and transfers](https://docs.stripe.com/connect/separate-charges-and-transfers), which Stripe supports in Australia. TaskMate and its workers must be in the same region, so workers need Australian Stripe accounts.
- TaskMate is the merchant of record. It pays Stripe's fees, refunds and chargebacks, even if a worker's share cannot be taken back.
- Money can be held for [up to 90 days](https://docs.stripe.com/connect/manual-payouts). Workers can only accept dates in the next 60 days, and Admin warns after 75.
- TaskMate's own payouts must stay **manual**. Automatic payouts would send customers' money to TaskMate's bank.
- Stripe does not provide escrow. The money is part of TaskMate's Stripe balance. It is not in a trust or a protected account, and the website says so.
- Stripe has a preview feature that keeps such money apart, [funds segregation](https://docs.stripe.com/connect/funds-segregation). Australia was not on its list.

Whether TaskMate needs a licence to hold customers' money this way is a legal question that these technical checks do not answer.
