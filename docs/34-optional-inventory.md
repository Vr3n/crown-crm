# Optional inventory

Crown Books does not force a stock ledger on a business that only wants bills.
The company picks a stock policy once, during first-run setup, and every posting
follows it.

## The setup question

The first-run screen asks **Inventory** with two answers:

| Choice | Stored as | What it means |
| --- | --- | --- |
| Track stock | `TRACKED` | Purchases add to Inventory; sales take stock out and post cost of goods sold. |
| Bills only | `NONE` | Bills still carry items, quantities and GST, but no stock movement and no COGS. Goods purchases debit Purchases. |

The answer is required. It is written to `companies.inventory_mode` in the same
transaction that creates the company, the owner and the chart of accounts.
Existing companies and older callers that omit the field default to `TRACKED`,
so the migration cannot change how the current books behave.

The company profile shows the chosen mode read-only. Changing it after setup is
deliberately not exposed yet; it needs the audited transition flow described
below.

## Data model

Migration `0008_inventory_mode.sql` adds one column:

```sql
ALTER TABLE companies ADD COLUMN inventory_mode TEXT NOT NULL DEFAULT 'TRACKED'
  CHECK (inventory_mode IN ('TRACKED', 'NONE'));
```

No other table changes. Stock history stays where it is; the mode decides what
new postings do.

## Posting rules

The posting engine reads `companies.inventory_mode` once per voucher and treats
`NONE` like a service line for stock purposes:

| Document | `TRACKED` | `NONE` |
| --- | --- | --- |
| Purchase, goods line | Debit Inventory, stock in | Debit Purchases, no stock row |
| Purchase, service line | Debit Purchases | Debit Purchases |
| Sales, goods line | Credit Sales, debit COGS / credit Inventory, stock out | Credit Sales only, no COGS, no stock row |
| Credit note, goods line | Sales return, stock in, reverse COGS | Sales return only |
| Debit note, goods line | Purchase return, stock out | Purchase return only |
| Opening balances | Opening stock posts Inventory and stock | Opening stock is skipped |

GST, round off, numbering, filing periods, the 10th-of-the-month edit window and
the previous-financial-year guard are unchanged. A `NONE` bill is still a full
tax document.

The opening-balance flow reads the same mode, so a bills-only company cannot
accidentally create an opening stock layer.

## What is deferred

The mode is currently fixed at setup. The next slice of issue #63 adds the
audited transition flow:

- **Opt out** with an explicit stock treatment: freeze the Inventory balance,
  reclassify it, or carry it. Freezing is the safe default and must be labelled
  as "not maintained from <date>".
- **Opt in** with an opening stock count and valuation, posted as one balanced
  adjustment. No backfill of old bills.
- A voucher-level or line-level mode snapshot so an in-place edit after a later
  toggle cannot reinterpret an old bill.
- Per-item `tracks_inventory` for mixed goods/service catalogues.
- Item, dashboard and stock-report surfaces that hide or label stock when the
  mode is `NONE`.

Until that ships, a company created as `NONE` stays `NONE`, and a company
created as `TRACKED` stays `TRACKED`.

## Verification

- `src-tauri/tests/rpc_flow.rs`:
  - `full_rpc_flow` asserts the default is `TRACKED`.
  - `inventory_none_posts_bills_without_stock_or_cogs` creates a `NONE` company,
    posts a goods purchase and a sale, and asserts zero stock rows, zero
    Inventory debit, zero COGS and a Purchases debit for the purchase.
- `tests/renderer/auth-gate.test.tsx` covers the question, the required answer,
  and both payload values.
- `scripts/smoke-ui.mjs` checks the question renders with two unchecked options
  and that submitting empty explains the missing answer.
