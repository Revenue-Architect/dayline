-- Finance (ADR-044, amended 2026-11-29): a payment is voided with a reason, never deleted, so the record of
-- what was received stays; totals count only live payments. Taken from KaizenOS's invoice lifecycle.
alter table finance_payments add column voided_at timestamptz;
alter table finance_payments add column void_reason text;
alter table finance_payments add constraint finance_payments_void_reason check (voided_at is null or void_reason is not null);
