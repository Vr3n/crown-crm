# Adjacency hierarchy for account groups

Status: implemented on `feat/adjacency-hierarchy`.
Scope: account groups. Stock groups reuse the same pattern in a follow-on commit.

## Decision

Store the tree as an adjacency list and read it with a recursive CTE.

- No closure table. The sandbox at 4,000 groups / 150,000 ledgers / 1.2M lines
  measured 0.283 ms for a full subtree and 44.6 ms for a roll-up; the closure
  table matched the roll-up and cost 78.9 ms to rebuild on a move.
- No stored path column. A read-only `sort_path` is built inside the CTE for
  stable pre-order only.
- Maximum depth is six. Reads use a depth guard of 64 so corrupt data cannot
  loop forever.

See `docs/presentations/05-hierarchy-adjacency-list.html` and
`docs/implementation/hierarchy-adjacency-list-benchmark.md`.

## Schema

`src-tauri/migrations/0006_hierarchy.sql` adds:

- `account_groups.is_active`
- `account_groups.updated_at`
- `idx_account_groups_parent (company_id, parent_id)`
- `idx_stock_groups_parent (company_id, parent_id)`

No backfill. Seeded groups have `parent_id = NULL` and remain primary roots.

## Repository

`src-tauri/src/masters/repo.rs`:

- `list_account_groups` returns a flat pre-order tree with `depth`,
  `accountCount` and `childCount`.
- `find_account_group`, `find_account_group_by_name`.
- `account_group_depth`, `account_group_subtree_height`,
  `account_group_is_descendant`, `account_group_subtree_ids`.
- `account_group_usage` returns direct accounts, direct children and subtree
  accounts.
- `insert_account_group`, `update_account_group`, `delete_account_group`.
- `AccountGroupPatch` carries name, parent, sort order and active state.

Rules enforced before a write:

- parent exists in the same company;
- no self-parent and no descendant parent;
- inherited nature; a group with accounts cannot change nature;
- maximum depth six, including the height of a moved subtree;
- unique name per company;
- primary groups cannot be renamed, reparented or deleted;
- delete only when there are no accounts and no children.

## IPC and contracts

Read channel stays `accounts:groups`; it now returns the extended tree row.

New channels:

- `accounts:groupCreate`
- `accounts:groupUpdate`
- `accounts:groupDelete`
- `accounts:groupUsage`

Reads require `company.view`; writes require `settings.manage`.

Contracts live in `src/shared/contracts/masters.ts`. The renderer bridge is in
`src/renderer/src/api/index.ts` and `window.d.ts`.

## Renderer

- `src/renderer/src/features/accounts/components/group-tree.tsx`: flat pre-order
  list rendered as an ARIA tree with expand/collapse.
- `src/renderer/src/features/accounts/components/group-dialog.tsx`: create/edit
  dialog; the parent picker excludes the group and its descendants.
- `src/renderer/src/features/accounts/pages/AccountsPage.tsx`: tree beside the
  account list, create/edit/delete actions, usage-guarded delete confirmation.

The tree is one query. Collapsing a branch is renderer state only.

## Tests

Backend behaviour test in `src-tauri/tests/rpc_flow.rs`:

- creates a three-level tree and an account under the leaf;
- asserts depth, child count, account count and subtree usage;
- renames without changing identity;
- refuses a nature-changing move when accounts exist;
- moves an empty group and inherits the new nature;
- refuses a cycle;
- refuses deleting a group with children;
- deactivates without deleting;
- deletes an unused group;
- refuses depth seven;
- refuses moving a deep subtree past the depth cap;
- protects primary groups;
- refuses duplicate names.

Renderer behaviour tests in `tests/renderer/account-groups.test.tsx`:

- hierarchy levels and collapse;
- selection and new-child affordance;
- no delete for a primary group;
- create root with explicit nature;
- create child with inherited nature;
- parent picker excludes self and descendants;
- blank-name validation before the API call;
- rename preserves identity.

`tests/renderer/setup.ts` adds the jsdom pointer-capture shims Radix Select
needs; the shims are test infrastructure, not production behaviour.

## Follow-on work, shipped

The branch left four follow-ups. All four are implemented on the same tree.

- **Stock groups (#55).** `stockGroups:*` channels mirror the account channels
  and the same write rules: parent in the same company, no cycles, depth cap
  six, unique name, delete only when there are no items and no children.
  `group-tree.tsx` is generic over a row type with render slots, so both trees
  are one component rather than a copy. Items carry `stock_group_id`; the item
  dialog assigns it, the list shows it, and item search matches the group name.
- **Report roll-ups (#56).** `ACCOUNT_TREE_SQL` reads the chart of accounts with
  the same recursive CTE, pairs each group with every descendant, and rolls each
  ledger up exactly once, so a parent never includes a child's total twice. A
  group row carries no account id and no account balance; its subtree total lives
  in `rollupDebitMinor` and `rollupCreditMinor`. Trial balance, profit and loss
  and the balance sheet render the tree with collapsible groups. Exports keep the
  flat ledger list, because a spreadsheet is not a tree.
- **Keyboard movement (#58).** The tree uses a roving `tabindex`, Up and Down
  between visible rows, Right to expand then enter the first child, Left to
  collapse then go to the parent, and Home and End. Focus follows a collapse that
  would otherwise hide the focused row.
- **Tally group import (#59).** The importer reads a group sheet, sorts it by
  depth so a parent always precedes its child, reuses a group that already exists
  by name, and turns a cycle, a missing parent or a depth overflow into an issue
  row instead of failing the run.

## Known follow-ups

- **The importer cannot move a party ledger into its imported group.**
  `insert_party` and `ensure_party_accounts` always place a party's ledger under
  the seeded Sundry Debtors or Creditors group, and `CreatePartyInput` has no
  group field. The import plans the group, shows it in review, resolves the id at
  run time and logs it, but the database does not move the ledger. Fixing it means
  the party model carries a group, which changes party creation for every caller.
- **`stock_groups` has no `sort_order`.** Its siblings order by creation, not
  alphabetically, unlike account groups.
- **Drag-and-drop reparenting is deliberately absent (#57).** The parent picker in
  `group-dialog.tsx` is the supported path. The reasons, recorded so this is not
  reopened without new evidence:
  - Every drop is a write with the same refusals as the dialog: no cycle, no
    depth overflow, no nature change while the group holds accounts. A rejected
    drop has to explain itself, and a toast after a gesture explains it badly.
  - A tree that scrolls is hard to drop into. Auto-scroll during a drag is its
    own behaviour with its own bugs.
  - Keyboard users get nothing from it, so the picker stays regardless. That is
    two paths to maintain for one operation.
  Revisit when a customer asks for it, not before.
