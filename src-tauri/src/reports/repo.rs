//! Report SQL. Mirrors `src/main/repositories/reports.ts` plus the
//! `voucherRepo.outstanding` query that receivables, payables and ageing use.
//!
//! Every query is read-only and scoped to one company. Money is integer paise;
//! quantities are scaled by 10,000.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::error::AppResult;

/// Read-side safety bound. Writes enforce `MAX_ACCOUNT_GROUP_DEPTH`; this only
/// prevents a corrupt cycle from looping forever.
const READ_DEPTH_GUARD: i64 = 64;

/// One row of the account tree the statements read.
///
/// A ledger row carries its own debit and credit and its account id. A group
/// row carries the subtree total in `rollup_*` and leaves the account columns
/// and the account id empty, because a group is not an account. That split keeps
/// a flat sum over the report equal to the sum over the ledgers, and keeps a
/// group id from ever standing in for an account id, so a group row can never
/// inflate a total or answer an account lookup.
#[derive(Debug, Clone)]
pub struct AccountReportRow {
    /// Account id for a ledger, `None` for a group row.
    pub id: Option<i64>,
    /// Group id for a group row, `None` for a ledger.
    pub group_id: Option<i64>,
    pub name: String,
    /// Direct group name for a ledger; the group's own name for a group row.
    pub group_name: String,
    /// `ASSET`, `LIABILITY`, `EQUITY`, `INCOME` or `EXPENSE`.
    pub account_type: String,
    pub is_group: bool,
    /// 0 for a top-level group. A ledger sits one level below its group.
    pub depth: i64,
    pub debit_minor: i64,
    pub credit_minor: i64,
    pub rollup_debit_minor: i64,
    pub rollup_credit_minor: i64,
}

impl AccountReportRow {
    /// Debit for this node's subtree: its own balance on a ledger, the rollup
    /// on a group.
    pub fn subtree_debit(&self) -> i64 {
        if self.is_group {
            self.rollup_debit_minor
        } else {
            self.debit_minor
        }
    }

    pub fn subtree_credit(&self) -> i64 {
        if self.is_group {
            self.rollup_credit_minor
        } else {
            self.credit_minor
        }
    }

    /// `TrialBalanceRow`. The figures are the row's own balance on a ledger or
    /// the subtree total on a group; `to_json` routes them to the field the
    /// contract expects.
    pub fn to_json(&self, debit_minor: i64, credit_minor: i64) -> Value {
        let (own_debit, own_credit) = if self.is_group {
            (0, 0)
        } else {
            (debit_minor, credit_minor)
        };
        let (rollup_debit, rollup_credit) = if self.is_group {
            (debit_minor, credit_minor)
        } else {
            (0, 0)
        };
        json!({
            "id": if self.is_group { None } else { self.id },
            "groupId": self.group_id,
            "name": self.name,
            "groupName": self.group_name,
            "type": self.account_type,
            "debitMinor": own_debit,
            "creditMinor": own_credit,
            "depth": self.depth,
            "isGroup": self.is_group,
            "rollupDebitMinor": rollup_debit,
            "rollupCreditMinor": rollup_credit
        })
    }
}

#[derive(Debug, Clone)]
pub struct StatementRow {
    pub date: String,
    pub voucher_type: String,
    pub number: String,
    pub narration: Option<String>,
    pub debit_minor: i64,
    pub credit_minor: i64,
}

#[derive(Debug, Clone)]
pub struct RegisterRow {
    pub id: i64,
    pub date: String,
    pub number: String,
    pub party_name: Option<String>,
    pub taxable_minor: i64,
    pub cgst_minor: i64,
    pub sgst_minor: i64,
    pub igst_minor: i64,
    pub round_off_minor: i64,
    pub total_minor: i64,
    pub status: String,
}

impl RegisterRow {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "date": self.date,
            "number": self.number,
            "partyName": self.party_name,
            "taxableMinor": self.taxable_minor,
            "cgstMinor": self.cgst_minor,
            "sgstMinor": self.sgst_minor,
            "igstMinor": self.igst_minor,
            "roundOffMinor": self.round_off_minor,
            "totalMinor": self.total_minor,
            "status": self.status
        })
    }
}

#[derive(Debug, Clone)]
pub struct StockRow {
    pub id: i64,
    pub name: String,
    pub uom: Option<String>,
    pub qty_e4: i64,
    pub value_minor: i64,
}

impl StockRow {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "uom": self.uom,
            "qtyE4": self.qty_e4,
            "valueMinor": self.value_minor
        })
    }
}

#[derive(Debug, Clone)]
pub struct StockMovementRow {
    pub id: i64,
    pub voucher_id: i64,
    pub date: String,
    pub number: String,
    pub voucher_type: String,
    pub party_name: Option<String>,
    pub qty_in_e4: i64,
    pub qty_out_e4: i64,
    pub unit_cost_minor: i64,
    pub narration: Option<String>,
}

impl StockMovementRow {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "voucherId": self.voucher_id,
            "date": self.date,
            "number": self.number,
            "type": self.voucher_type,
            "partyName": self.party_name,
            "qtyInE4": self.qty_in_e4,
            "qtyOutE4": self.qty_out_e4,
            "unitCostMinor": self.unit_cost_minor,
            "narration": self.narration
        })
    }
}

/// One posted movement on the company-wide item ledger. The item id is part of
/// the row so the renderer can analyse every item from one read.
#[derive(Debug, Clone)]
pub struct StockFlowRow {
    pub item_id: i64,
    pub date: String,
    pub qty_in_e4: i64,
    pub qty_out_e4: i64,
    pub unit_cost_minor: i64,
}

impl StockFlowRow {
    pub fn to_json(&self) -> Value {
        json!({
            "itemId": self.item_id,
            "date": self.date,
            "qtyInE4": self.qty_in_e4,
            "qtyOutE4": self.qty_out_e4,
            "unitCostMinor": self.unit_cost_minor
        })
    }
}

/// One open bill from `voucherRepo.outstanding`.
#[derive(Debug, Clone)]
pub struct OpenBill {
    pub party_id: i64,
    pub party_name: String,
    pub outstanding_minor: i64,
    /// Days since the ageing basis date (due date or bill date), floored at 0.
    pub days_overdue: i64,
    /// Days until the due date: positive when the bill is not yet due, zero on
    /// the due date and negative once it is late. Always measured from the due
    /// date, independent of the ageing basis used for `days_overdue`.
    pub days_to_due: i64,
}

/// One month of income and expense ledger activity, from posted vouchers.
#[derive(Debug, Clone)]
pub struct MonthlyTypeTotal {
    /// `YYYY-MM`.
    pub month: String,
    /// `INCOME` or `EXPENSE`.
    pub account_type: String,
    /// Credit less debit for income, debit less credit for expense.
    pub total_minor: i64,
}

fn map_report_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AccountReportRow> {
    Ok(AccountReportRow {
        is_group: row.get::<_, i64>(0)? != 0,
        id: row.get(1)?,
        group_id: row.get(2)?,
        name: row.get(3)?,
        group_name: row.get(4)?,
        account_type: row.get(5)?,
        depth: row.get(6)?,
        debit_minor: row.get(7)?,
        credit_minor: row.get(8)?,
        rollup_debit_minor: row.get(9)?,
        rollup_credit_minor: row.get(10)?,
    })
}

/// The chart of accounts as one pre-order list: each group followed by its
/// subgroups and then its own ledgers.
///
/// `tree` is the same recursive read `list_account_groups` uses, so a group's
/// `sort_path` sorts the statement the way the Accounts screen reads it.
/// `closure` pairs every group with every descendant, so a ledger lands in each
/// ancestor's sum exactly once and a parent total never includes a child total.
/// `?3` and `?4` bound the voucher date; passing `NULL` reads the whole book.
const ACCOUNT_TREE_SQL: &str = "
WITH RECURSIVE tree(id, parent_id, name, nature, sort_order, depth, sort_path) AS (
  SELECT id, parent_id, name, nature, sort_order, 0,
         printf('%08d.%08d', sort_order, id)
  FROM account_groups
  WHERE company_id = ?1 AND parent_id IS NULL

  UNION ALL

  SELECT g.id, g.parent_id, g.name, g.nature, g.sort_order, t.depth + 1,
         t.sort_path || '.' || printf('%08d.%08d', g.sort_order, g.id)
  FROM account_groups g
  JOIN tree t ON g.parent_id = t.id
  WHERE g.company_id = ?1 AND t.depth < ?2
),
closure(ancestor_id, descendant_id) AS (
  SELECT id, id FROM tree

  UNION ALL

  SELECT c.ancestor_id, t.id
  FROM closure c
  JOIN tree t ON t.parent_id = c.descendant_id
),
ledger_balance(id, name, group_id, type, debit_minor, credit_minor) AS (
  SELECT a.id, a.name, a.group_id, a.type,
         CASE WHEN a.opening_balance_side = 'DEBIT' THEN a.opening_balance_minor ELSE 0 END
           + COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN l.debit_minor ELSE 0 END), 0),
         CASE WHEN a.opening_balance_side = 'CREDIT' THEN a.opening_balance_minor ELSE 0 END
           + COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN l.credit_minor ELSE 0 END), 0)
  FROM accounts a
  LEFT JOIN ledger_lines l ON l.account_id = a.id AND l.company_id = ?1
  LEFT JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
    AND (?3 IS NULL OR v.voucher_date BETWEEN ?3 AND ?4)
  WHERE a.company_id = ?1
  GROUP BY a.id
),
rollup(group_id, type, debit_minor, credit_minor) AS (
  SELECT c.ancestor_id, b.type, SUM(b.debit_minor), SUM(b.credit_minor)
  FROM closure c
  JOIN ledger_balance b ON b.group_id = c.descendant_id
  GROUP BY c.ancestor_id, b.type
)
SELECT r.is_group, r.id, r.group_id, r.name, r.group_name, r.type, r.depth,
       r.debit_minor, r.credit_minor, r.rollup_debit_minor, r.rollup_credit_minor
FROM (
  SELECT 0 AS is_group, b.id AS id, NULL AS group_id, b.name AS name, t.name AS group_name,
         b.type AS type, t.depth + 1 AS depth,
         b.debit_minor AS debit_minor, b.credit_minor AS credit_minor,
         0 AS rollup_debit_minor, 0 AS rollup_credit_minor,
         t.sort_path || '~' || b.name AS sort_key
  FROM ledger_balance b
  JOIN tree t ON t.id = b.group_id

  UNION ALL

  SELECT 1, NULL, t.id, t.name, t.name, r.type, t.depth,
         0, 0, r.debit_minor, r.credit_minor, t.sort_path
  FROM tree t
  JOIN rollup r ON r.group_id = t.id
) AS r
ORDER BY r.sort_key COLLATE NOCASE";

fn account_tree(
    conn: &Connection,
    company_id: i64,
    from: Option<&str>,
    to: Option<&str>,
) -> AppResult<Vec<AccountReportRow>> {
    let mut stmt = conn.prepare(ACCOUNT_TREE_SQL)?;
    let rows = stmt.query_map(
        params![company_id, READ_DEPTH_GUARD, from, to],
        map_report_row,
    )?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn trial_balance(conn: &Connection, company_id: i64) -> AppResult<Vec<AccountReportRow>> {
    account_tree(conn, company_id, None, None)
}

pub fn period_balances(
    conn: &Connection,
    company_id: i64,
    from: &str,
    to: &str,
) -> AppResult<Vec<AccountReportRow>> {
    account_tree(conn, company_id, Some(from), Some(to))
}

/// Income and expense movement per calendar month, from posted ledger lines.
///
/// This is the same set of lines `period_balances` nets per account, grouped by
/// month instead of by account. Opening balances are not ledger lines, so the
/// caller reconciles the difference; see `monthly_profit_series` in `mod.rs`.
pub fn monthly_account_totals(
    conn: &Connection,
    company_id: i64,
    from: &str,
    to: &str,
) -> AppResult<Vec<MonthlyTypeTotal>> {
    let mut stmt = conn.prepare(
        "SELECT substr(v.voucher_date, 1, 7) AS month, a.type,
                SUM(CASE WHEN a.type = 'INCOME' THEN l.credit_minor - l.debit_minor
                         WHEN a.type = 'EXPENSE' THEN l.debit_minor - l.credit_minor
                         ELSE 0 END) AS total_minor
         FROM ledger_lines l
         JOIN accounts a ON a.id = l.account_id
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE l.company_id = ?1 AND v.voucher_date BETWEEN ?2 AND ?3
           AND a.type IN ('INCOME', 'EXPENSE')
         GROUP BY month, a.type
         ORDER BY month",
    )?;
    let rows = stmt.query_map(params![company_id, from, to], |row| {
        Ok(MonthlyTypeTotal {
            month: row.get(0)?,
            account_type: row.get(1)?,
            total_minor: row.get(2)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Balance before `before` for one party, from posted ledger lines.
pub fn party_opening(conn: &Connection, company_id: i64, party_id: i64, before: &str) -> AppResult<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS balance
         FROM ledger_lines l
         JOIN party_accounts pa ON pa.account_id = l.account_id
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE l.company_id = ?1 AND pa.party_id = ?2 AND v.voucher_date < ?3",
        params![company_id, party_id, before],
        |row| row.get(0),
    )?)
}

pub fn party_statement(
    conn: &Connection,
    company_id: i64,
    party_id: i64,
    from: &str,
    to: &str,
) -> AppResult<Vec<StatementRow>> {
    let mut stmt = conn.prepare(
        "SELECT v.voucher_date AS date, v.voucher_type AS type, v.number,
                v.narration, l.debit_minor, l.credit_minor
         FROM ledger_lines l
         JOIN party_accounts pa ON pa.account_id = l.account_id
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE l.company_id = ?1 AND pa.party_id = ?2 AND v.voucher_date BETWEEN ?3 AND ?4
         ORDER BY v.voucher_date, v.id",
    )?;
    let rows = stmt.query_map(params![company_id, party_id, from, to], |row| {
        Ok(StatementRow {
            date: row.get(0)?,
            voucher_type: row.get(1)?,
            number: row.get(2)?,
            narration: row.get(3)?,
            debit_minor: row.get(4)?,
            credit_minor: row.get(5)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn register(
    conn: &Connection,
    company_id: i64,
    voucher_type: &str,
    from: &str,
    to: &str,
) -> AppResult<Vec<RegisterRow>> {
    let mut stmt = conn.prepare(
        "SELECT v.id, v.voucher_date, v.number, p.name AS party_name, v.taxable_minor,
                v.cgst_minor, v.sgst_minor, v.igst_minor, v.round_off_minor, v.total_minor, v.status
         FROM vouchers v LEFT JOIN parties p ON p.id = v.party_id
         WHERE v.company_id = ?1 AND v.voucher_type = ?2 AND v.status = 'POSTED'
           AND v.voucher_date BETWEEN ?3 AND ?4
         ORDER BY v.voucher_date, v.id",
    )?;
    let rows = stmt.query_map(params![company_id, voucher_type, from, to], |row| {
        Ok(RegisterRow {
            id: row.get(0)?,
            date: row.get(1)?,
            number: row.get(2)?,
            party_name: row.get(3)?,
            taxable_minor: row.get(4)?,
            cgst_minor: row.get(5)?,
            sgst_minor: row.get(6)?,
            igst_minor: row.get(7)?,
            round_off_minor: row.get(8)?,
            total_minor: row.get(9)?,
            status: row.get(10)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn stock_movements(
    conn: &Connection,
    company_id: i64,
    item_id: i64,
    from: &str,
    to: &str,
) -> AppResult<Vec<StockMovementRow>> {
    let mut stmt = conn.prepare(
        "SELECT m.id, v.id AS voucher_id, v.voucher_date AS date, v.number, v.voucher_type AS type,
                p.name AS party_name, m.qty_in_e4, m.qty_out_e4, m.unit_cost_minor,
                v.narration
         FROM stock_movements m
         JOIN vouchers v ON v.id = m.voucher_id AND v.status = 'POSTED'
         LEFT JOIN parties p ON p.id = v.party_id
         WHERE m.company_id = ?1 AND m.item_id = ?2 AND v.voucher_date BETWEEN ?3 AND ?4
         ORDER BY v.voucher_date, v.id, m.id",
    )?;
    let rows = stmt.query_map(params![company_id, item_id, from, to], |row| {
        Ok(StockMovementRow {
            id: row.get(0)?,
            voucher_id: row.get(1)?,
            date: row.get(2)?,
            number: row.get(3)?,
            voucher_type: row.get(4)?,
            party_name: row.get(5)?,
            qty_in_e4: row.get(6)?,
            qty_out_e4: row.get(7)?,
            unit_cost_minor: row.get(8)?,
            narration: row.get(9)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Every posted stock movement for a company in a date range. This mirrors
/// `stock_movements` without the per-item filter, so one read serves the item
/// analysis on the Items and Stock screens.
pub fn stock_flow(
    conn: &Connection,
    company_id: i64,
    from: &str,
    to: &str,
) -> AppResult<Vec<StockFlowRow>> {
    let mut stmt = conn.prepare(
        "SELECT m.item_id, v.voucher_date AS date, m.qty_in_e4, m.qty_out_e4, m.unit_cost_minor
         FROM stock_movements m
         JOIN vouchers v ON v.id = m.voucher_id AND v.status = 'POSTED'
         WHERE m.company_id = ?1 AND v.voucher_date BETWEEN ?2 AND ?3
         ORDER BY v.voucher_date, v.id, m.id",
    )?;
    let rows = stmt.query_map(params![company_id, from, to], |row| {
        Ok(StockFlowRow {
            item_id: row.get(0)?,
            date: row.get(1)?,
            qty_in_e4: row.get(2)?,
            qty_out_e4: row.get(3)?,
            unit_cost_minor: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn stock_summary(conn: &Connection, company_id: i64) -> AppResult<Vec<StockRow>> {
    let mut stmt = conn.prepare(
        "SELECT i.id, i.name, u.name AS uom,
           COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN m.qty_in_e4 - m.qty_out_e4 ELSE 0 END), 0) AS qty,
           COALESCE(SUM(CASE WHEN v.id IS NOT NULL
             THEN m.qty_in_e4 * m.unit_cost_minor - m.qty_out_e4 * m.unit_cost_minor ELSE 0 END), 0) / 10000 AS value
         FROM items i
         LEFT JOIN units u ON u.id = i.uom_id
         LEFT JOIN stock_movements m ON m.item_id = i.id
         LEFT JOIN vouchers v ON v.id = m.voucher_id AND v.status = 'POSTED'
         WHERE i.company_id = ?1 AND i.is_service = 0
         GROUP BY i.id
         ORDER BY i.name COLLATE NOCASE",
    )?;
    let rows = stmt.query_map(params![company_id], |row| {
        Ok(StockRow {
            id: row.get(0)?,
            name: row.get(1)?,
            uom: row.get(2)?,
            qty_e4: row.get(3)?,
            value_minor: row.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Open bills for receivables (`RECEIVABLE`), payables (`PAYABLE`) or both
/// (`ALL`), exactly as `voucherRepo.outstanding` computes them.
pub fn outstanding_bills(
    conn: &Connection,
    company_id: i64,
    as_of: &str,
    basis: &str,
    kind: &str,
) -> AppResult<Vec<OpenBill>> {
    let type_filter = match kind {
        "ALL" => "v.voucher_type IN ('SALES','PURCHASE')",
        "PAYABLE" => "v.voucher_type = 'PURCHASE'",
        _ => "v.voucher_type = 'SALES'",
    };
    let sql = format!(
        "SELECT v.id, v.number, v.voucher_date, v.due_date, v.party_id, p.name AS party_name,
                v.total_minor,
                COALESCE((SELECT SUM(a.amount_minor) FROM bill_allocations a WHERE a.to_voucher_id = v.id), 0) AS paid_minor,
                CAST(julianday(?1) - julianday(COALESCE(CASE WHEN ?2 = 'DUE_DATE' THEN v.due_date END, v.voucher_date)) AS INTEGER) AS days,
                CAST(julianday(COALESCE(v.due_date, v.voucher_date)) - julianday(?1) AS INTEGER) AS days_to_due
         FROM vouchers v JOIN parties p ON p.id = v.party_id
         WHERE v.company_id = ?3 AND v.status = 'POSTED'
           AND {type_filter}
           AND v.total_minor > 0
           AND v.voucher_date <= ?4
         ORDER BY v.voucher_date, v.id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![as_of, basis, company_id, as_of], |row| {
        let total_minor: i64 = row.get(6)?;
        let paid_minor: i64 = row.get(7)?;
        let days: Option<i64> = row.get(8)?;
        let days_to_due: Option<i64> = row.get(9)?;
        Ok(OpenBill {
            party_id: row.get(4)?,
            party_name: row.get(5)?,
            outstanding_minor: total_minor - paid_minor,
            days_overdue: days.unwrap_or(0).max(0),
            days_to_due: days_to_due.unwrap_or(0),
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        let bill = row?;
        if bill.outstanding_minor > 0 {
            out.push(bill);
        }
    }
    Ok(out)
}
