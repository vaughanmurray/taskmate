-- The server-only functions already refuse other callers. This removes their permission to call them at all.
-- It only affects functions created in the previous migration.
revoke execute on function
  public.svc_claim_event(text, text, boolean),
  public.svc_finish_event(text, text),
  public.svc_mark_job_paid(uuid, text, text, integer, integer, boolean),
  public.svc_job_payment_failed(uuid, text),
  public.svc_record_refund(text, integer),
  public.svc_charge_dispute(text, boolean),
  public.svc_sync_subscription(uuid, text, text, text, text, timestamptz, timestamptz, boolean, timestamptz, timestamptz, boolean),
  public.svc_membership_invoice(text, text, boolean, integer, text, timestamptz, timestamptz, boolean, text, text),
  public.svc_review_all_workers()
from public, anon, authenticated;

-- Administrator and account functions need a signed-in user.
revoke execute on function
  public.admin_overview(), public.admin_list(text, text), public.admin_set_suspended(uuid, boolean, text),
  public.admin_resolve_dispute(uuid, text, text), public.admin_set_cancellation_outcome(uuid, text, text),
  public.admin_flag_payment(uuid, boolean, text), public.admin_update_gst(boolean, integer), public.am_i_admin(),
  public.submit_quote(uuid, integer, text), public.withdraw_quote(uuid), public.job_quotes(uuid), public.my_quotes(),
  public.accept_quote(uuid), public.cancel_job(uuid), public.respond_to_booking(uuid, boolean, date),
  public.start_booking(uuid), public.mark_booking_done(uuid), public.confirm_booking_done(uuid),
  public.cancel_booking(uuid, text, text), public.open_dispute(uuid, text), public.my_bookings(), public.worker_dashboard()
from public, anon;
