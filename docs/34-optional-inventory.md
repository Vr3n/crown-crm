# Optional inventory

Crown Books does not force a stock ledger on a business that only wants bills.
The company picks a stock policy during first-run setup, and can change it later
through an audited transition.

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

## Data model

Migration `0008_inventory_mode.sql` adds the company mode. Migration
`0009_inventory_transitions.sql` adds the rest:

```sql
companies.inventory_mode              -- TRACKED | NONE
companies.inventory_mode_changed_at
items.tracks_inventory                -- goods only; 0 means "do not count"
voucher_item_lines.tracks_inventory   -- the line's stock effect at posting
vouchers.inventory_mode               -- the policy the bill was posted under

inventory_transitions(
  effective_date, from_mode, to_mode,
  stock_treatment,                    -- FREEZE | RECLASSIFY | OPENING
  stock_value_minor,
  adjustment_voucher_id, reason, actor_user_id
)
```

Existing services are backfilled to `tracks_inventory = 0`; every existing goods
item stays tracked, so a migrated company behaves exactly as before.

## Posting rules

The posting engine reads the **voucher's** `inventory_mode`, not the company's
current mode. A new bill takes the company mode; an edit reuses the stored
snapshot. A line moves stock only when the voucher is `TRACKED` **and** the item
has `tracks_inventory = 1` and is not a service.

| Document | `TRACKED` | `NONE` |
| --- | --- | --- |
| Purchase, tracked goods | Debit Inventory, stock in | Debit Purchases, no stock row |
| Purchase, non-stock goods or service | Debit Purchases | Debit Purchases |
| Sales, tracked goods | Credit Sales, COGS / Inventory, stock out | Credit Sales only |
| Credit note, tracked goods | Sales return, stock in, reverse COGS | Sales return only |
| Debit note, tracked goods | Purchase return, stock out | Purchase return only |
| Opening balances | Opening stock posts Inventory and stock | Opening stock is skipped |

GST, round off, numbering, filing periods, the 10th-of-the-month edit window and
the previous-financial-year guard are unchanged. A `NONE` bill is still a full
tax document.

## Changing the mode

Only the owner or a role with `company.manage` can change the policy, from
**Company → Inventory**. The effective date cannot be in the past or in a filed
period, and every change writes an `inventory_transitions` row.

### Stopping stock tracking

The dialog shows the Inventory ledger balance and offers:

- **Freeze it** (default) — the balance stays on the balance sheet and is
  labelled not maintained. No journal is posted.
- **Move it to cost of goods sold** — a journal clears Inventory to COGS on the
  effective date.

Past stock movements are never deleted. New bills write none.

### Starting stock tracking

The dialog lists the goods items with quantity and rate fields. Only rows with a
quantity post. The backend:

1. Posts one balanced journal: debit Inventory, credit Opening Difference.
2. Writes one `OPENING` stock movement per counted item at the entered rate.
3. Sets those items back to `tracks_inventory = 1`.
4. Switches the company to `TRACKED`.

An empty count is refused unless the owner explicitly ticks **The physical count
is zero**, so a zero opening stock is never silent. Old bills are not backfilled.

The count reconciles with whatever history exists. The journal posts the
difference between the counted value and the current Inventory balance, and the
stock movements post the difference between the counted quantity and the on-hand
quantity. A balance frozen by an earlier opt-out is therefore replaced by the
count, not added to it.

## Per-item tracking

In `TRACKED` mode a goods item can be marked **Track stock for this item**. A
non-stock item still appears on bills with quantity, price and GST, but never
moves stock. The item list labels it **Non-stock** and the item detail page shows
no stock position. Services always behave this way.

In `NONE` mode the item form hides the stock group, opening stock and reorder
fields and shows a note that stock is not maintained.

## Surfaces

- **Company → Inventory** shows the mode, the current Inventory balance, the
  last change and the treatment used.
- **Stock Summary** shows a banner when the mode is `NONE`, naming the change
  date and explaining that historical movements remain visible.
- **Items** shows stock quantities only for tracked goods and labels non-stock
  items.
- The **importer** creates goods as tracked and services as non-stock; posting
  follows the company mode, so a `NONE` import writes no stock or COGS.

## Verification

- `src-tauri/tests/rpc_flow.rs`:
  - default setup is `TRACKED`;
  - `NONE` posts no stock and no COGS, and goods purchases debit Purchases;
  - opting out with `RECLASSIFY` clears Inventory to COGS and keeps history;
  - opting in posts opening stock, debits Inventory against Opening Difference,
    and a later sale moves stock and posts COGS at the counted rate;
  - editing a bill after a toggle keeps its `TRACKED` snapshot while a new bill
    writes no stock;
  - a non-stock item writes no stock even in `TRACKED` mode.
- `tests/renderer/auth-gate.test.tsx` covers the setup question.
- `tests/renderer/inventory-mode-dialog.test.tsx` covers freeze, reclassify,
  counted opening stock and the zero-count guard.
- `scripts/smoke-ui.mjs` opens the policy dialog from Company settings.
