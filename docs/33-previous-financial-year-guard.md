# 33. Previous financial year guard

Issue: [#62](https://github.com/Vr3n/crown-crm/issues/62)

## The rule

A manual voucher cannot be dated in a **previous financial year**. The current
financial year starts on the company's `fy_start_month` (April by default) in
the current year. For a December 2026 entry with an April start, the earliest
allowed date is **2026-04-01**.

The guard also refuses a date before the company's `books_begin_date` when that
is later than the FY start.

## Scope

- Applies to every manual voucher posted through `vouchers:post`:
  sales, purchases, credit/debit notes, receipts, payments, journals and contra.
- `vouchers:update` applies the same check, so a bill cannot be moved back into
  a previous FY.
- `vouchers:postOpening` is the exception. The opening-balance flow is dated on
  `books_begin_date` and is system-generated.
- The importer's **Move** action now posts the bill with **today's date in the
  current books**, not the old date. **Discard** leaves it out. This keeps the
  out-of-year flow usable without reopening a closed year.

## Backend

`numbering::financial_year_start(today, fy_start_month)` returns `YYYY-MM-01`.
`assert_current_fy` in `vouchers/mod.rs` compares the voucher date with that
start and with `books_begin_date`. It returns `PREVIOUS_FY_BLOCKED` with the
earliest allowed date in the message.

The check runs inside the posting transaction, before number allocation, so a
refused voucher does not consume a series number. `vouchers:update` runs it
before the target filing-period check.

## UI

The voucher date input has `min` set to the current FY start. If the user types
an earlier date, the footer shows “Bills dated before 01 Apr 2026 belong to a
previous financial year” and the post button is disabled.

## Importer

The out-of-year review copy now says **Move posts the bill with today's date in
the current books**. The moved bill's `date`, `dueDate` and `financialYear` are
recomputed from today; the original date remains visible in the out-of-year row
until the user chooses.

## Tests

- `src-tauri/tests/previous_fy.rs`: previous-FY sale refused, first day of the
  FY accepted, update refused, receipt refused, opening flow accepted.
- `src-tauri/src/numbering/mod.rs`: `financial_year_start` boundary tests.
- `tests/renderer/voucher-edit-reference.test.tsx`: date `min` and inline error.
- `tests/shared/excel-import.test.ts`: a moved bill gets today's date and the
  current FY.
- `tests/renderer/excel-import-page.test.tsx`: the Move action label and
  summary.
- `scripts/smoke-ui.mjs`: the release app refuses a previous-FY bill by code.

## Not in this change

- An owner override or permission to reopen a previous FY.
- The GST-return amendment path for a previous FY (covered by the credit-note
  outer limit, not this entry guard).
