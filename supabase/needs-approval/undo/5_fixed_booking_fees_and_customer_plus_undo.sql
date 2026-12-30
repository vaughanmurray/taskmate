-- Goes back to the old booking fee of 3%, minimum $2, for new bookings. The website shows it straight away.
-- Bookings already made keep the fee the customer agreed to. Customer Plus stays, because people may have paid for it.
-- The new website does not switch the fixed fees back on after this. To do that, run the same line with true.
update public.platform_settings set fixed_booking_fees = false, updated_at = now();
