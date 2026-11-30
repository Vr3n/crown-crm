# Hierarchy benchmark: adjacency list + recursive CTE

Status: sandbox experiment, no application schema change.

The question: for Tally-shaped account groups, is an adjacency list with a
recursive CTE good enough, or do we need a closure table now?

The short answer: adjacency list is good enough. The query shape mattered more
than the storage model. A well-written CTE matched the closure table on the
roll-up and cost almost nothing to reparent.

## What was measured

A Tally-shaped tree: the 19 primary groups Crown Books seeds, balanced custom
sub-groups, ledgers on leaf groups, and ledger lines for roll-up. Three sizes:

| Dataset | Groups | Ledgers | Ledger lines | Max depth |
|---|---:|---:|---:|---:|
| Small | 40 | 200 | 2,000 | 1 |
| Medium | 600 | 25,000 | 250,000 | 3 |
| Large | 4,000 | 150,000 | 1,200,000 | 4 |

SQLite 3.50.4, WAL, 64 MB cache, `ANALYZE`, median of 15 runs. The public
Tally sample is a TallyHelp-shaped XML fixture; licensed customer datasets are
not freely downloadable. The scale is synthetic.

## Results

### Subtree read

| Dataset | Adjacency + CTE | Closure table |
|---|---:|---:|
| Small | 0.011 ms | 0.006 ms |
| Medium | 0.074 ms | 0.024 ms |
| Large | 0.283 ms | 0.081 ms |

Both are sub-millisecond. The closure table is 3–4× faster here; at this scale
the difference is invisible in a UI request.

### Subtree roll-up

| Dataset | Naive CTE | Optimized CTE | Closure table |
|---|---:|---:|---:|
| Small | 0.083 ms | 0.377 ms | 0.059 ms |
| Medium | 76.522 ms | 13.453 ms | 14.241 ms |
| Large | 432.921 ms | 44.561 ms | 46.328 ms |

The first CTE was slow because it started from `ledger_lines` and let SQLite
scan `accounts`. Driving from `accounts` with
`WHERE a.group_id IN (SELECT id FROM subtree)` made the CTE match the closure
table. On the large dataset the optimized CTE was 9.7× faster than the naive
shape.

### Write and safety

| Operation | Adjacency | Closure |
|---|---:|---:|
| Reparent a group (large) | 0.029 ms | 78.864 ms (full rebuild) |
| Cycle check (large) | 0.287 ms | — |

The closure rebuild figure is a worst case: a new implementation should maintain
it incrementally. It still shows the write-side cost that the adjacency list
avoids entirely.

## Recommendation

1. Use the adjacency list (`parent_id`) with a recursive CTE.
2. Index `(company_id, parent_id)`, `(company_id, group_id)` on accounts and
   `(company_id, account_id)` on ledger lines.
3. Write the CTE as a materialized set and drive joins from the child table.
   Use `IN (SELECT id FROM subtree)` or a `CROSS JOIN` with an explicit index.
4. Check `EXPLAIN QUERY PLAN` for any report that rolls up a subtree.
5. Add a cycle check before reparenting.
6. Cap depth at six for import and UI.
7. Add a closure table only when subtree reads dominate: more than roughly
   10,000 groups, more than 100 subtree reads per second, or a p95 read above
   50 ms after indexing. If added, maintain it incrementally.
8. Do not store path strings on every ledger. Build breadcrumbs from the tree.

## Files

- Script: `crm/scripts/hierarchy_benchmark.py`
- Results: `crm/scripts/bench/hierarchy_benchmark_results.json`
- Visual: `crm/docs/presentations/05-hierarchy-adjacency-list.html`
