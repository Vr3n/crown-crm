#!/usr/bin/env python3
"""Benchmark adjacency-list + recursive CTE against a closure table.

This is a sandbox, not the application schema. It creates a Tally-shaped
account-group tree, accounts and ledger lines, then measures the queries the
app will actually run:

  - direct children
  - full subtree
  - ancestor path / breadcrumb
  - subtree balance roll-up
  - cycle check before a reparent
  - reparent cost

Run:
    python crm/scripts/hierarchy_benchmark.py

Outputs:
    crm/scripts/bench/hierarchy_benchmark_results.json
"""

from __future__ import annotations

import json
import random
import sqlite3
import statistics
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT_DIR = ROOT / "bench"
DB_DIR = OUT_DIR / "databases"
OUT_DIR.mkdir(parents=True, exist_ok=True)
DB_DIR.mkdir(parents=True, exist_ok=True)

random.seed(20261130)

# The 19 groups Crown Books seeds today, with normal balance nature.
ROOTS = [
    ("Capital Account", "EQUITY"),
    ("Loans", "LIABILITY"),
    ("Current Liabilities", "LIABILITY"),
    ("Sundry Creditors", "LIABILITY"),
    ("Current Assets", "ASSET"),
    ("Cash in Hand", "ASSET"),
    ("Bank Accounts", "ASSET"),
    ("Sundry Debtors", "ASSET"),
    ("Stock in Hand", "ASSET"),
    ("Fixed Assets", "ASSET"),
    ("Sales", "INCOME"),
    ("Sales Returns", "INCOME"),
    ("Purchases", "EXPENSE"),
    ("Purchase Returns", "EXPENSE"),
    ("Direct Expenses", "EXPENSE"),
    ("Indirect Expenses", "EXPENSE"),
    ("Direct Incomes", "INCOME"),
    ("Indirect Incomes", "INCOME"),
    ("Duties and Taxes", "LIABILITY"),
]

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE companies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE account_groups (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES account_groups(id),
  nature TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_groups_parent ON account_groups(company_id, parent_id);

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  group_id INTEGER NOT NULL REFERENCES account_groups(id),
  name TEXT NOT NULL,
  balance_minor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_accounts_group ON accounts(company_id, group_id);

CREATE TABLE ledger_lines (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  voucher_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  debit_minor INTEGER NOT NULL DEFAULT 0,
  credit_minor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_lines_account ON ledger_lines(company_id, account_id);

-- The comparison structure. Not proposed for the first app cut.
CREATE TABLE group_closure (
  ancestor_id INTEGER NOT NULL REFERENCES account_groups(id),
  descendant_id INTEGER NOT NULL REFERENCES account_groups(id),
  depth INTEGER NOT NULL,
  PRIMARY KEY (ancestor_id, descendant_id)
);
CREATE INDEX idx_closure_desc ON group_closure(descendant_id);
"""


def open_db(path: Path) -> sqlite3.Connection:
    if path.exists():
        path.unlink()
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -64000")
    conn.executescript(SCHEMA)
    conn.execute("INSERT INTO companies (id, name) VALUES (1, 'Acme Traders')")
    conn.commit()
    return conn


def make_tree(
    conn: sqlite3.Connection,
    target_groups: int,
    accounts_count: int,
    lines_count: int,
    branching: int = 4,
) -> dict:
    """Grow a Tally-shaped tree from the 19 primary groups, then add accounts."""
    group_rows = []
    for i, (name, nature) in enumerate(ROOTS, start=1):
        group_rows.append((1, name, None, nature, i))

    conn.executemany(
        "INSERT INTO account_groups (company_id, name, parent_id, nature, sort_order) VALUES (?, ?, ?, ?, ?)",
        group_rows,
    )
    conn.commit()

    roots = conn.execute(
        "SELECT id, nature FROM account_groups WHERE parent_id IS NULL ORDER BY id"
    ).fetchall()
    frontier = roots[:]
    total = len(roots)
    depth = 1
    next_sort = 100

    while total < target_groups and frontier:
        next_frontier = []
        for parent_id, nature in frontier:
            for _ in range(branching):
                if total >= target_groups:
                    break
                total += 1
                name = f"Sub Group {total:05d} D{depth + 1}"
                cur = conn.execute(
                    "INSERT INTO account_groups (company_id, name, parent_id, nature, sort_order) VALUES (1, ?, ?, ?, ?)",
                    (name, parent_id, nature, next_sort),
                )
                next_sort += 1
                next_frontier.append((cur.lastrowid, nature))
        frontier = next_frontier
        depth += 1

    # Leaf groups are where accounts live. If the tree ran out of breadth,
    # fall back to every group.
    children = {
        row[0]
        for row in conn.execute(
            "SELECT DISTINCT parent_id FROM account_groups WHERE parent_id IS NOT NULL"
        )
    }
    leaves = [
        row[0]
        for row in conn.execute("SELECT id FROM account_groups ORDER BY id")
        if row[0] not in children
    ]
    if not leaves:
        leaves = [row[0] for row in conn.execute("SELECT id FROM account_groups")]

    account_rows = []
    for i in range(1, accounts_count + 1):
        group_id = leaves[i % len(leaves)]
        account_rows.append((1, group_id, f"Ledger {i:06d}", random.randint(-50_000_00, 50_000_00)))
        if len(account_rows) >= 10_000:
            conn.executemany(
                "INSERT INTO accounts (company_id, group_id, name, balance_minor) VALUES (?, ?, ?, ?)",
                account_rows,
            )
            account_rows.clear()
    if account_rows:
        conn.executemany(
            "INSERT INTO accounts (company_id, group_id, name, balance_minor) VALUES (?, ?, ?, ?)",
            account_rows,
        )

    account_ids = [row[0] for row in conn.execute("SELECT id FROM accounts")]
    line_rows = []
    for i in range(1, lines_count + 1):
        account_id = account_ids[i % len(account_ids)]
        amount = random.randint(1_00, 25_000_00)
        if i % 2 == 0:
            line_rows.append((1, (i // 2) + 1, account_id, amount, 0))
        else:
            line_rows.append((1, (i // 2) + 1, account_id, 0, amount))
        if len(line_rows) >= 20_000:
            conn.executemany(
                "INSERT INTO ledger_lines (company_id, voucher_id, account_id, debit_minor, credit_minor) VALUES (?, ?, ?, ?, ?)",
                line_rows,
            )
            line_rows.clear()
    if line_rows:
        conn.executemany(
            "INSERT INTO ledger_lines (company_id, voucher_id, account_id, debit_minor, credit_minor) VALUES (?, ?, ?, ?, ?)",
            line_rows,
        )

    conn.commit()
    return {
        "groups": conn.execute("SELECT COUNT(*) FROM account_groups").fetchone()[0],
        "accounts": conn.execute("SELECT COUNT(*) FROM accounts").fetchone()[0],
        "lines": conn.execute("SELECT COUNT(*) FROM ledger_lines").fetchone()[0],
        "leaves": len(leaves),
        "max_depth": conn.execute(
            """
            WITH RECURSIVE d(id, depth) AS (
              SELECT id, 0 FROM account_groups WHERE parent_id IS NULL
              UNION ALL
              SELECT g.id, d.depth + 1 FROM account_groups g JOIN d ON g.parent_id = d.id
            )
            SELECT MAX(depth) FROM d
            """
        ).fetchone()[0],
    }


def rebuild_closure(conn: sqlite3.Connection, commit: bool = True) -> int:
    conn.execute("DELETE FROM group_closure")
    groups = conn.execute("SELECT id, parent_id FROM account_groups").fetchall()
    parent = {gid: pid for gid, pid in groups}
    rows = []
    for gid, _ in groups:
        cur = gid
        depth = 0
        while cur is not None:
            rows.append((cur, gid, depth))
            cur = parent.get(cur)
            depth += 1
    conn.executemany(
        "INSERT INTO group_closure (ancestor_id, descendant_id, depth) VALUES (?, ?, ?)",
        rows,
    )
    if commit:
        conn.commit()
    return len(rows)


def median_ms(fn, repeats: int = 15) -> float:
    fn()
    samples = []
    for _ in range(repeats):
        started = time.perf_counter_ns()
        fn()
        samples.append((time.perf_counter_ns() - started) / 1_000_000)
    return round(statistics.median(samples), 3)


# Queries kept as SQL constants so the HTML explainer can quote them verbatim.
SUBTREE_CTE = """
WITH RECURSIVE subtree(id, depth) AS (
  SELECT id, 0 FROM account_groups
  WHERE company_id = ?1 AND id = ?2
  UNION ALL
  SELECT g.id, s.depth + 1
  FROM account_groups g
  JOIN subtree s ON g.parent_id = s.id
  WHERE g.company_id = ?1
)
SELECT COUNT(*), COALESCE(MAX(depth), 0) FROM subtree
"""

SUBTREE_CLOSURE = """
SELECT COUNT(*), COALESCE(MAX(depth), 0)
FROM group_closure
WHERE ancestor_id = ?2
"""

ANCESTORS_CTE = """
WITH RECURSIVE ancestors(id, name, parent_id, depth) AS (
  SELECT id, name, parent_id, 0
  FROM account_groups
  WHERE company_id = ?1 AND id = ?2
  UNION ALL
  SELECT g.id, g.name, g.parent_id, a.depth + 1
  FROM account_groups g
  JOIN ancestors a ON g.id = a.parent_id
  WHERE g.company_id = ?1
)
SELECT id, name, depth FROM ancestors ORDER BY depth DESC
"""

BREADCRUMB_CLOSURE = """
SELECT c.ancestor_id, g.name, c.depth
FROM group_closure c
JOIN account_groups g ON g.id = c.ancestor_id
WHERE c.descendant_id = ?2
ORDER BY c.depth DESC
"""

ROLLUP_CTE = """
WITH RECURSIVE subtree(id) AS (
  SELECT id FROM account_groups
  WHERE company_id = ?1 AND id = ?2
  UNION ALL
  SELECT g.id FROM account_groups g JOIN subtree s ON g.parent_id = s.id
  WHERE g.company_id = ?1
)
SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0)
FROM accounts a
JOIN ledger_lines l ON l.account_id = a.id
WHERE a.group_id IN (SELECT id FROM subtree) AND l.company_id = ?1
"""

ROLLUP_CLOSURE = """
SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0)
FROM group_closure c
JOIN accounts a ON a.group_id = c.descendant_id
JOIN ledger_lines l ON l.account_id = a.id
WHERE c.ancestor_id = ?2 AND l.company_id = ?1
"""

# Deliberately naive shape: start from ledger_lines and let SQLite scan
# accounts. Kept in the benchmark to show that query shape matters more than
# the storage model.
ROLLUP_CTE_NAIVE = """
WITH RECURSIVE subtree(id) AS (
  SELECT id FROM account_groups
  WHERE company_id = ?1 AND id = ?2
  UNION ALL
  SELECT g.id FROM account_groups g JOIN subtree s ON g.parent_id = s.id
  WHERE g.company_id = ?1
)
SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0)
FROM ledger_lines l
JOIN accounts a ON a.id = l.account_id
JOIN subtree s ON s.id = a.group_id
WHERE l.company_id = ?1
"""

CHILDREN = """
SELECT id, name FROM account_groups
WHERE company_id = ?1 AND parent_id = ?2
ORDER BY sort_order, name
"""

CYCLE_CHECK = """
WITH RECURSIVE descendants(id) AS (
  SELECT id FROM account_groups WHERE company_id = ?1 AND id = ?2
  UNION ALL
  SELECT g.id FROM account_groups g JOIN descendants d ON g.parent_id = d.id
  WHERE g.company_id = ?1
)
SELECT EXISTS(SELECT 1 FROM descendants WHERE id = ?3)
"""


def benchmark_dataset(name: str, target_groups: int, accounts: int, lines: int) -> dict:
    db_path = DB_DIR / f"{name.lower().replace(' ', '_')}.sqlite"
    conn = open_db(db_path)
    shape = make_tree(conn, target_groups, accounts, lines)
    closure_rows = rebuild_closure(conn)
    conn.execute("ANALYZE")
    conn.commit()

    # A mid-level group with a meaningful subtree, and a deep leaf.
    root_id = conn.execute(
        """
        SELECT g.id
        FROM account_groups g
        ORDER BY (SELECT COUNT(*) FROM account_groups c WHERE c.parent_id = g.id) DESC, g.id
        LIMIT 1
        """
    ).fetchone()[0]
    leaf_id = conn.execute(
        "SELECT id FROM account_groups WHERE id NOT IN (SELECT DISTINCT parent_id FROM account_groups WHERE parent_id IS NOT NULL) ORDER BY id DESC LIMIT 1"
    ).fetchone()[0]

    def subtree_cte():
        conn.execute(SUBTREE_CTE, (1, root_id)).fetchone()

    def subtree_closure():
        conn.execute(SUBTREE_CLOSURE, (1, root_id)).fetchone()

    def ancestors_cte():
        conn.execute(ANCESTORS_CTE, (1, leaf_id)).fetchall()

    def breadcrumb_closure():
        conn.execute(BREADCRUMB_CLOSURE, (1, leaf_id)).fetchall()

    def rollup_cte():
        conn.execute(ROLLUP_CTE, (1, root_id)).fetchone()

    def rollup_cte_naive():
        conn.execute(ROLLUP_CTE_NAIVE, (1, root_id)).fetchone()

    def rollup_closure():
        conn.execute(ROLLUP_CLOSURE, (1, root_id)).fetchone()

    def children():
        conn.execute(CHILDREN, (1, root_id)).fetchall()

    def cycle_check():
        conn.execute(CYCLE_CHECK, (1, root_id, leaf_id)).fetchone()

    # Reparent a leaf to a root: one row in adjacency, a rebuild in closure.
    first_root = conn.execute(
        "SELECT id FROM account_groups WHERE parent_id IS NULL ORDER BY id LIMIT 1"
    ).fetchone()[0]

    def reparent_adjacency():
        conn.execute("BEGIN")
        conn.execute(
            "UPDATE account_groups SET parent_id = ? WHERE id = ?",
            (first_root, leaf_id),
        )
        conn.rollback()

    def reparent_closure_rebuild():
        conn.execute("BEGIN")
        conn.execute(
            "UPDATE account_groups SET parent_id = ? WHERE id = ?",
            (first_root, leaf_id),
        )
        rebuild_closure(conn, commit=False)
        conn.rollback()

    cte_count, cte_depth = conn.execute(SUBTREE_CTE, (1, root_id)).fetchone()
    closure_count, closure_depth = conn.execute(SUBTREE_CLOSURE, (1, root_id)).fetchone()
    assert cte_count == closure_count, (name, cte_count, closure_count)

    result = {
        "name": name,
        "db": str(db_path.relative_to(ROOT.parent)),
        **shape,
        "closureRows": closure_rows,
        "rootGroupId": root_id,
        "rootSubtree": cte_count,
        "metricsMs": {
            "directChildren": median_ms(children),
            "subtreeCte": median_ms(subtree_cte),
            "subtreeClosure": median_ms(subtree_closure),
            "ancestorsCte": median_ms(ancestors_cte),
            "breadcrumbClosure": median_ms(breadcrumb_closure),
            "rollupCte": median_ms(rollup_cte),
            "rollupCteNaive": median_ms(rollup_cte_naive),
            "rollupClosure": median_ms(rollup_closure),
            "cycleCheck": median_ms(cycle_check),
            "reparentAdjacency": median_ms(reparent_adjacency),
            "reparentClosureRebuild": median_ms(reparent_closure_rebuild),
        },
    }
    conn.close()
    return result


TALLY_SAMPLE_XML = """<ENVELOPE>
  <BODY><IMPORTDATA><REQUESTDATA><TALLYMESSAGE>
    <GROUP><NAME>Sundry Debtors</NAME></GROUP>
    <GROUP><NAME>North Zone Debtors</NAME><PARENT>Sundry Debtors</PARENT></GROUP>
    <GROUP><NAME>South Zone Debtors</NAME><PARENT>Sundry Debtors</PARENT></GROUP>
    <GROUP><NAME>Sales Accounts</NAME></GROUP>
    <GROUP><NAME>Domestic Sales</NAME><PARENT>Sales Accounts</PARENT></GROUP>
    <GROUP><NAME>Duties and Taxes</NAME></GROUP>
    <GROUP><NAME>Output GST</NAME><PARENT>Duties and Taxes</PARENT></GROUP>
    <LEDGER><NAME>Customer ABC</NAME><PARENT>North Zone Debtors</PARENT></LEDGER>
    <LEDGER><NAME>Customer XYZ</NAME><PARENT>South Zone Debtors</PARENT></LEDGER>
    <LEDGER><NAME>Sales</NAME><PARENT>Domestic Sales</PARENT></LEDGER>
    <LEDGER><NAME>Output CGST</NAME><PARENT>Output GST</PARENT></LEDGER>
    <LEDGER><NAME>Output SGST</NAME><PARENT>Output GST</PARENT></LEDGER>
  </TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY>
</ENVELOPE>"""


def tally_sample() -> dict:
    """A small Tally-shaped fixture, not a licensed customer dataset.

    Names and nesting follow the public TallyHelp sample XML. The fixture is
    parsed as XML, then flattened into the adjacency list. The performance
    numbers come from the synthetic datasets above; this fixture proves the
    Tally shape parses and the recursive query returns the path.
    """
    import xml.etree.ElementTree as ET

    db_path = DB_DIR / "tally_sample.sqlite"
    conn = open_db(db_path)
    root = ET.fromstring(TALLY_SAMPLE_XML)

    groups = []
    for node in root.iter("GROUP"):
        name = node.findtext("NAME", "").strip()
        parent = (node.findtext("PARENT") or "").strip() or None
        if name:
            groups.append((name, parent))

    nature_by_root = {
        "Sundry Debtors": "ASSET",
        "Sales Accounts": "INCOME",
        "Duties and Taxes": "LIABILITY",
    }
    ids = {}
    # Tally guarantees the parent exists before the child in a well-formed
    # export, but sort so the fixture does not depend on document order.
    pending = groups[:]
    while pending:
        progressed = False
        for name, parent in pending[:]:
            if parent is not None and parent not in ids:
                continue
            parent_id = ids.get(parent) if parent else None
            nature = nature_by_root.get(parent or name, "ASSET")
            cur = conn.execute(
                "INSERT INTO account_groups (company_id, name, parent_id, nature, sort_order) VALUES (1, ?, ?, ?, ?)",
                (name, parent_id, nature, len(ids) + 1),
            )
            ids[name] = cur.lastrowid
            pending.remove((name, parent))
            progressed = True
        if not progressed:
            raise RuntimeError(f"unresolved Tally group parents: {pending}")

    ledgers = []
    for node in root.iter("LEDGER"):
        name = node.findtext("NAME", "").strip()
        parent = (node.findtext("PARENT") or "").strip()
        if name and parent:
            ledgers.append((name, parent))
    for i, (name, parent) in enumerate(ledgers, start=1):
        conn.execute(
            "INSERT INTO accounts (company_id, group_id, name, balance_minor) VALUES (1, ?, ?, ?)",
            (ids[parent], name, i * 1000),
        )
    conn.commit()
    path = conn.execute(ANCESTORS_CTE, (1, ids["North Zone Debtors"])).fetchall()
    return {
        "name": "Tally sample (public XML shape)",
        "groups": len(groups),
        "accounts": len(ledgers),
        "path": [{"id": row[0], "name": row[1], "depth": row[2]} for row in path],
    }


def main() -> None:
    started = time.perf_counter()
    datasets = [
        benchmark_dataset("Small", 40, 200, 2_000),
        benchmark_dataset("Medium", 600, 25_000, 250_000),
        benchmark_dataset("Large", 4_000, 150_000, 1_200_000),
    ]
    sample = tally_sample()
    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "sqliteVersion": sqlite3.sqlite_version,
        "pythonVersion": __import__("sys").version.split()[0],
        "datasets": datasets,
        "tallySample": sample,
        "elapsedSeconds": round(time.perf_counter() - started, 2),
    }
    out = OUT_DIR / "hierarchy_benchmark_results.json"
    out.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    print(f"SQLite {payload['sqliteVersion']} · {payload['elapsedSeconds']}s")
    print(f"Wrote {out}")
    for d in datasets:
        m = d["metricsMs"]
        print(
            f"{d['name']:6} groups={d['groups']:>5} accounts={d['accounts']:>7} lines={d['lines']:>9} "
            f"depth={d['max_depth']} subtree={d['rootSubtree']:>5} "
            f"cte={m['subtreeCte']:.3f}ms closure={m['subtreeClosure']:.3f}ms "
            f"rollup={m['rollupCte']:.3f}ms/{m['rollupClosure']:.3f}ms"
        )


if __name__ == "__main__":
    main()
