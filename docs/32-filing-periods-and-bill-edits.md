# 32. Filing periods, bill edits and reference bills

Issue: [#61](https://github.com/Vr3n/crown-crm/issues/61)

## The policy

A posted sales or purchase bill is editable **in place** until the **10th of the
following month**. Everything except the invoice number can change. On the 11th
the period locks; a correction is a **new bill that references the original**.
The original keeps its id, number, lines and history.

The dashboard has a **GST filing queue** with separate sales and purchase lists.
It shows the bills that will lock, their due date and totals. Marking a period
filed snapshots the bills into an immutable batch and locks them immediately.
A credit note is **optional**: a user may choose to post one, but the default
correction is the reference bill.

The 10th is a product policy. GSTR-1 is statutorily due on the 11th (monthly) or
13th (quarterly); a credit note has an outer limit of 30 November after the FY
of supply, or the annual return date if earlier (CGST s.34(2)).

## Schema (migration 0007)

- `filing_periods`: one calendar month per company, with `period_start`,
  `period_end`, `due_date` (the 10th of the next month), `status`
  (`OPEN` / `LOCKED` / `FILED`), `filed_at`, `filed_by`.
- `vouchers.filing_period_id`, `filing_status` (`PENDING` / `FILED`),
  `reported_at`, `reference_voucher_id`, `reference_kind`, `version`.
- `voucher_versions`: the pre-edit snapshot, version number, actor and reason.
- `filing_batch_items`: the snapshot of every bill in a filed period, with
  `reversed_at`/`reversed_by` for an audited reopen.
- Existing bills are backfilled into periods. A period whose due date has
  passed is stored as `LOCKED`; the effective status also checks the date so a
  stale `OPEN` row cannot be edited after the 10th.

## Editing a bill

`vouchers:update` accepts the same payload as `vouchers:post` plus `id`:

1. The voucher must be a posted `SALES` or `PURCHASE` bill.
2. The current period must be open, and the bill must not be `FILED`.
3. The invoice number in the payload, if present, must equal the stored number.
4. The target date must be in an open period, so an edit cannot move a bill into
   a locked month.
5. Allocations must be reversed first.
6. The old state is written to `voucher_versions`; the old item, ledger, stock
   and allocation rows are replaced and the new rows are written in the same
   transaction. The voucher id, number, series, FY and reference links stay.

The UI opens the existing form at `/sales/:id/edit` or `/purchases/:id/edit`.
The invoice number is shown as fixed, the party, lines and totals are prefilled,
and the banner names the last editable date.

## Reference bill

`vouchers:post` accepts `referenceVoucherId`. The original must be posted and
already outside its edit window. The new bill gets its own number and its own
filing period; `reference_kind` is `REFERENCE`, or `CREDIT_NOTE`/`DEBIT_NOTE`
when the user chooses the optional note. The original detail lists the bills that
reference it. A reference bill against an open bill is refused: edit the open
bill instead.

## Filing queue

`filing:queue` returns periods with their sales/purchase bills and totals.
`filing:markFiled` takes `{ periodId, requestId }`; it snapshots every posted
bill, sets `filing_status = FILED`, records `reported_at`, sets the period to
`FILED` and writes an audit row. A replay returns the stored response.
`filing:unmarkFiled` reverses the batch rows (it does not delete them), restores
the bills to `PENDING`, and returns the period to `OPEN` or `LOCKED` based on its
due date.

The dashboard's **Mark period filed** button files every bill in the period. The
sales and purchase tabs are views of the same period, not separate filings.

## Guardrails

- Application guard plus SQLite transaction ordering; `BEGIN IMMEDIATE` is
  already used by `Ctx::with_tx`.
- `version` on the voucher is available for an optimistic check; the edit path
  also re-reads the period inside the transaction.
- Cancelling a posted sales/purchase bill follows the same lock: after the
  period closes, cancellation returns `EDIT_WINDOW_CLOSED`; after filing it
  returns `FILED_VOUCHER`.
- Errors: `EDIT_WINDOW_CLOSED` and `FILED_VOUCHER` are in the shared catalog.

## Tests

- `src-tauri/tests/filing_flow.rs` covers: post in the open month, edit in
  place (same id/number, version bump, totals), invoice-number immutability,
  locked-month edit refusal, reference bill creation and link, refusal to
  reference an open bill, optional credit note link, queue sales/purchase
  separation, period filing, filed edit refusal, replay and reopen.
- `src-tauri/src/filing/mod.rs` unit tests cover the 10th-of-next-month
  boundary, including December and January.
- Renderer tests cover the detail actions, the edit/reference prefill and the
  filing queue mark/unmark actions.

## Not in this change

- GSTR-1/3B filing, IRN/e-invoice, GSTR-2B/IMS reconciliation.
- Purchase-side ITC matching and the previous-FY entry guard (issue #62).
- Per-bill filing; the v1 flag is period-level.
