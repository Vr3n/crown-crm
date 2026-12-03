# 31. Party ledger groups

Issue: [#60](https://github.com/Vr3n/crown-crm/issues/60)

## Why

A Tally chart of accounts does not put every debtor under one bucket. Customers
sub-group debtors by region, channel or agent, and suppliers do the same under
creditors. Before this change `insert_party` and `ensure_party_accounts`
always placed a party's ledger under the seeded **Sundry Debtors** or
**Sundry Creditors**, so a migrated Tally tree was created and then every party
landed in one bucket. The reports showed a shape the customer did not choose.

Tally's own rule is the constraint we enforce: a party ledger sits under
`Sundry Debtors` (a sub-group of `Current Assets`, nature `ASSET`) or
`Sundry Creditors` (a sub-group of `Current Liabilities`, nature `LIABILITY`),
or a sub-group of either. See the TallyHelp pages on
[groups](https://help.tallysolutions.com/groups-in-tallyprime) and
[party ledgers](https://help.tallysolutions.com/docs/te9rel51/Creating_Masters/Accounts_Info/Creating_a_Party_Ledger.htm).

## Contract

`CreatePartyInput` and `UpdatePartyInput` gain an optional `groupId`
(`src/shared/contracts/masters.ts`). On update, `groupId: null` resets the
ledger to its seeded group. `PartyRow` gains `groupId` and `groupName`; they
describe the **primary** ledger, which is the debtor side for a customer and
the creditor side otherwise.

The new error code `PARTY_GROUP_MISMATCH` is in
`src/shared/contracts/errors.ts` and `src-tauri/src/error.rs`.

## Rule

`resolve_party_group` in `src-tauri/src/masters/repo.rs` loads the group inside
the caller's company and compares its nature with the party's primary role:

| Party role | Primary ledger | Required nature |
|---|---|---|
| Customer | Debtor | `ASSET` |
| Supplier | Creditor | `LIABILITY` |
| Both | Debtor (the creditor keeps its own group) | `ASSET` |

A missing group returns `NOT_FOUND`. A group in another company is invisible
and therefore also `NOT_FOUND`. A group with the wrong nature returns
`PARTY_GROUP_MISMATCH` with a message that names the expected nature.

`ensure_party_accounts` now takes a `PartyGroupChange`:

- `Keep` creates missing ledgers under the seeded groups and leaves existing
  ones alone. This is what a create without `groupId` and an unrelated update
  use, so existing callers keep their behaviour.
- `MoveTo(id)` creates the missing primary ledger under that group and moves an
  existing one with `UPDATE accounts SET group_id = ?, type = ?`. The account id
  is not changed, so opening balances, posted lines, allocations and the
  `party_accounts` link all survive.
- `ResetToDefault` moves every existing party ledger back to its seeded group.

The creditor ledger of a "both" party is deliberately not moved by `MoveTo`:
the contract has one `groupId`, and the debtor side is the primary identity.

## Importer

The Tally planner already produced `bill.groupKey` and `bill.groupName` and the
review step already showed them. The run now passes the resolved id to
`createParty`:

- `ExcelImportPage` resolves the planned group, but only when its nature can
  hold the party (`ASSET` for a sale, `LIABILITY` for a purchase).
- A contradictory or unknown group is left out, so the ledger imports under the
  seeded default instead of failing the bill. This matches the existing
  `GROUP_UNKNOWN` warning: the group is reported, the bill still posts.
- A party matched to an existing record is never moved by an import.

## Renderer

The party dialog has a **Ledger group** picker built from the same `Select` and
12 px-per-depth indentation the item dialog uses. It lists active groups whose
nature matches the party's primary role, plus the current group if it is
inactive so an edit never silently drops it. The default option is labelled
`Default (Sundry Debtors)` or `Default (Sundry Creditors)`. Changing a role on
create clears the chosen group, because the expected nature changes with it.

`FIELD_HELP.party.groupId` explains the rule in the field help.

## Tests

- `src-tauri/tests/party_groups.rs` creates debtor and creditor sub-groups,
  asserts the ledger's `group_id`, moves a ledger that already has a posted
  sale, asserts the account id and balance survive, and asserts the reset path
  and `PARTY_GROUP_MISMATCH`.
- `tests/renderer/party-form.test.ts` asserts the payload carries a chosen group
  and omits the default.
- `tests/renderer/excel-import-page.test.tsx` imports a sales bill whose group
  came from the sheet and asserts `createParty` received that group's id.

## Not in this change

- A party that is both debtor and creditor still has one `groupId`. Moving the
  creditor side independently needs a second field and is left for a later
  change.
- The importer does not add a warning when a group's nature contradicts the
  bill target; it falls back to the default silently. A `GROUP_NATURE_MISMATCH`
  warning would make the source error visible.
