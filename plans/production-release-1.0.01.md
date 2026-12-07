# Production release 1.0.01 gate

Status: released 2026-12-07. Release target: 2026-12-04.

## Released artifact

| Item | Value |
|---|---|
| Release | [1.0.01](https://github.com/Vr3n/crown-crm/releases/tag/v1.0.01) (Latest, not a prerelease) |
| Tag | `v1.0.01` on `89af214` |
| Installer | `Crown-Books-1.0.1-setup.exe` (signed NSIS, 7,083,876 bytes) |
| Updater manifest | `updater/latest.json`, version `1.0.1`, pointing at the `v1.0.01` asset |
| Path | Manual release, because semantic-release cannot emit `1.0.01` and its config marks every release as a prerelease |

The release was cut from master after a `[skip ci]` push, so semantic-release did not bump to a different semver. The installer was built locally with the recorded updater key, the full UI smoke passed on that binary, and the production-copy migration v5 → v9 preserved every row.

## Goal

Ship one production build that a chartered accountant can use on real books without a data or tax regression.

The release is done when every predicate below is VERIFIED on the real artifact. Inconclusive is not a pass.

1. **Hierarchy safety.** A copy of the production database migrates to `0006_hierarchy.sql` with no orphan, cycle, duplicate-name, or depth violation. Account-group rollups reconcile to the ledger: the trial balance, P&L and balance sheet totals equal the same totals computed from leaf accounts, with no double counting. The renderer tree reads, reparents, deactivates and deletes only within the documented rules.
2. **GST edge coverage.** Every distinct tax, date, state, identity and rounding edge case found in the 2017-18 to 2026-27 bill workbooks is classified as handled, flagged, or knowingly out of scope. Every handled case has a test. No unclassified violation remains.
3. **Upcoming GST change.** A cited deck explains the change, its effective dates, the data model, the migration, the UI and report impact, the testing plan, the rollout and the risks. Every legal claim carries an official source and an access date. Inference is labelled.
4. **Renderer performance.** Named screens show a measured before/after improvement in a captured CPU profile, with no behavior test regression. Every rejected change is reverted.
5. **Release mechanics.** The full renderer and Rust suites pass, the installer builds, `scripts/smoke-ui.mjs` passes on the built artifact, and the displayed release label reads `1.0.01`.

## Version mapping

`1.0.01` is not valid semver, so npm, Cargo, Tauri and semantic-release reject it. The manifests carry `1.0.1`; the release title and the release-asset label carry `1.0.01`. The updater and the in-app `currentVersion` stay on semver `1.0.1`, because a non-semver value breaks the update comparison. If the tag itself must read `v1.0.01`, the release is created manually from the release commit rather than by semantic-release. The release itself is a paused, irreversible step and needs the owner's explicit go.

## Rigor

High. The schema migration and the production push are one-way doors. A wrong GST rule changes money on posted invoices. Each workstream is a sequence of units with a check between units. Audits are read-only. Code changes are isolated by area.

## Critical finding

The production bills are one tax invoice per sheet. The bill number, date, party, GSTIN and state sit in a header block, the line table has no GST column, and GST is printed only in the footer. The current importer maps columns only, so it cannot read a single one of the 105 client workbooks. Every line is blocked with `PARTY_MISSING`, and every line would post at 0% if the party block were supplied. Sales imports also have no duplicate-reference check, while the client's monthly files repeat 869 bills.

This is a release blocker for the bill-import requirement. The remediation is in flight as workstream B1:

- a pure transform that turns each one-invoice-per-sheet workbook into the flat register the existing importer already understands;
- header and footer parsing for bill number, date, party, GSTIN, state, place of supply and GST rate;
- per-sheet dedupe and document-type skip;
- source issues for the high-severity cases;
- the sales duplicate guard in the backend as workstream E1.

The adapter is verified only when every client workbook transforms without an unparsed sheet and a real import posts the right bills into a scratch company.

## Findings so far

The GST edge-case audit is at `C:\Users\Viren\AppData\Local\Temp\opencode\release-audit\gst-edge-cases.md`. It reads 105 workbooks, 2,621 invoice sheets and 1,752 distinct bills. The three critical app gaps are the one-invoice-per-sheet shape, the footer-only GST rate, and the missing sales duplicate check. The full severity matrix covers 20 cases, including place of supply, proforma and debit notes, GSTIN checksum, HSN, AMC quantities, line-amount drift, date-shaped invoice numbers and duplicate print copies.

The GST change deck is at `docs/presentations/07-gst-2026-integration.html`, 21 slides. It is proposed planning, not released behavior. The 57th Council, the 1 November 2026 credit-note change and the 1 January 2027 e-invoice extension were checked against live sources. The deck labels in force, notified, proposed and administrative claims separately. Its sources and open questions are in `C:\Users\Viren\AppData\Local\Temp\opencode\release-audit\gst-changes.md`.

## Verified units

| Commit | Unit | Evidence |
|---|---|---|
| `6b927e0` | Hierarchy statement fix and query plans | `report_rollup` 3 tests, full Rust 119 tests. The 4,000-group trial balance fell from 16,972 ms to 176 ms and the group list from 2,985 ms to 44 ms on the audit database. |
| `4852ba3` | Sales duplicate reference guard | `rpc_flow` 9 tests, full Rust 119 tests. A repeated customer, FY and normalized reference returns `DUPLICATE_SALES_REFERENCE`; a replay returns the original voucher. |
| `d5b36f7` | Money formatter cache and sidebar scroll bailout | 53 focused tests. Trial balance scroll work fell from 2,036 ms to 480 ms and the new invoice JS from 228 ms to 125 ms in the captured profiles. |
| `c16fd1a` | GST 2026 integration deck | 21 slides, headless Edge at two sizes, no console errors, no network requests. |
| `07130c3` | Tally print register adapter | Corpus check over 105 workbooks. The 2025-26 workbook imports 140 invoices and 320 lines with 0 plan errors and 18% on every line, creating 60 parties and 260 items; the posted register matches the printed taxable value to 16 paise and the total within one rupee. |
| `c09dbe5` | Smoke run follows the first-run question | Full release-binary smoke passes every screen and flow. |
| `c026703` | Version 1.0.1 manifest mapping | The release label is 1.0.01; the manifests carry the semver that the toolchain accepts. |

## Release checklist

1. Close the running dev app. Take an in-app backup, or `sqlite3 .backup` the production database before the upgrade. The live production file is 4 KB with a 2.3 MB WAL, so copying only the `.db` is an empty database. This is the first launch step on the owner's machine.
2. **Done.** `npm run typecheck`, `npx vitest run` (486 passed, 2 skipped), `cargo test` (119 passed) and `npm run lint` (0 errors) pass.
3. **Done for the binary.** `npm run build:web` and `cargo build --release` produce a 1.0.1 binary, and `scripts/smoke-ui.mjs` passes every screen and flow on it. The NSIS bundle and updater signature are the CI step and need the signing key.
4. **Done.** The release binary migrated the production copy from migration 5 to 6: 19 groups, 23 accounts, 4 vouchers and 18 ledger lines preserved, with the new `is_active` and `updated_at` columns.
5. **Done.** The Tally adapter reads all 105 workbooks. The 2025-26 workbook imports 140 invoices, 320 lines, 60 parties and 260 items, all at 18%, with 0 plan errors and the printed totals within a rupee.
6. **Done.** Manual `v1.0.01` release chosen. The tag, release title and release asset label carry `1.0.01`; the installer, manifests and in-app version stay on semver `1.0.1`.
7. **Done.** Owner approved the push and release on 2026-12-07.

## Follow-ups, not in this release

- Move the seeded input tax accounts to an asset group, migrate existing books, and reject an account whose type differs from its group's nature. The statement now displays the mixed group correctly, but the chart is still inconsistent.
- Backfill `number_normalized` for sales posted before this release and add a unique index if the duplicate key must be enforced below the application.
- Add a foreign key or write-time backstop for `account_groups.parent_id`, enforce `is_active`, and reset the accounts-page group filter after a rename.
- The importer raises source issues for mixed-rate bills, proformas and debit notes; those still need the user to correct the source or import them manually.

## Workstreams

| # | Workstream | Status | Writes |
|---|---|---|---|
| A | Hierarchy schema and integration audit | complete, blockers fixed | none, report only |
| B | Production bill GST edge-case audit | complete | none, report only |
| B1 | Tally register adapter and source issues | complete, committed | importer transform, shared importer types, tests |
| C | Upcoming GST change deck | complete, committed | one new HTML deck in `docs/presentations/` |
| D | React rendering performance | complete, committed | renderer performance files |
| E | Release mechanics and version label | active | release scripts, docs, gate |
| E1 | Sales duplicate reference guard | complete, committed | Rust vouchers only |

## Sequence

1. Ground the four workstreams in parallel.
2. Read each report, reject findings that do not reproduce, and rank by severity.
3. Fix critical GST and hierarchy defects in separate units, each with a failing test first.
4. Measure the renderer before and after each accepted change.
5. Run the full JS and Rust suites, the production-bill import, and the built-app smoke.
6. Present the release gate. Push only on explicit owner approval.

## Open decisions

- Whether the release runs through semantic-release or a manual `v1.0.01` release. semantic-release computes semver from commit types and cannot emit `1.0.01`. The current `.releaserc.json` also marks every release as prerelease, which a production release must not do. If the tag itself must read `v1.0.01`, the manual path is the only one that meets it.
- Whether the release title and asset label are enough for the `1.0.01` requirement, or the installer metadata must also carry a non-semver label. The updater and the in-app version stay on `1.0.1` because the update comparison needs semver.
- Whether any audit finding is severe enough to block the release instead of shipping with a documented flag.
