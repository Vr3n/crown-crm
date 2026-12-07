//! Optional inventory: the company-wide stock policy and its audited changes.
//!
//! The mode itself lives on `companies.inventory_mode` (0008). This module owns
//! the transition path: opting out freezes or reclassifies the Inventory
//! balance, and opting in posts a counted opening stock. Every change writes an
//! `inventory_transitions` row, so the books keep a reason and a date even when
//! the balance was frozen rather than moved.

use serde_json::{json, Value};

use crate::db::permissions::codes as perm;
use crate::error::{AppError, AppResult};
use crate::json::{arg, array, opt_bool, opt_trimmed, req_str};
use crate::state::Ctx;
use crate::vouchers::posting::LedgerDraft;
use crate::vouchers::repo::{self, NewVoucher};
use crate::vouchers::stock::{movement_value, StockMovement};

const MODES: [&str; 2] = ["TRACKED", "NONE"];

pub fn dispatch(ctx: &mut Ctx<'_>, channel: &str, args: &[Value]) -> Option<AppResult<Value>> {
    match channel {
        "inventory:status" => Some(status(ctx)),
        "inventory:transition" => Some(transition(ctx, arg(args, 0))),
        _ => None,
    }
}

fn status(ctx: &mut Ctx<'_>) -> AppResult<Value> {
    ctx.require_permission(perm::COMPANY_VIEW)?;
    let company_id = ctx.company_id()?;
    status_value(ctx.db(), company_id)
}

fn status_value(conn: &rusqlite::Connection, company_id: i64) -> AppResult<Value> {
    let (mode, changed_at): (String, Option<String>) = conn.query_row(
        "SELECT inventory_mode, inventory_mode_changed_at FROM companies WHERE id = ?1",
        rusqlite::params![company_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let stock_value_minor = inventory_balance(conn, company_id)?;
    let last = last_transition(conn, company_id)?;
    Ok(json!({
        "mode": mode,
        "changedAt": changed_at,
        "stockValueMinor": stock_value_minor,
        "lastTransition": last,
    }))
}

fn last_transition(
    conn: &rusqlite::Connection,
    company_id: i64,
) -> AppResult<Option<Value>> {
    let row = conn
        .query_row(
            "SELECT id, effective_date, from_mode, to_mode, stock_treatment,
                    stock_value_minor, adjustment_voucher_id, reason, created_at
             FROM inventory_transitions
             WHERE company_id = ?1
             ORDER BY id DESC LIMIT 1",
            rusqlite::params![company_id],
            |row| {
                Ok(json!({
                    "id": row.get::<_, i64>(0)?,
                    "effectiveDate": row.get::<_, String>(1)?,
                    "fromMode": row.get::<_, String>(2)?,
                    "toMode": row.get::<_, String>(3)?,
                    "stockTreatment": row.get::<_, String>(4)?,
                    "stockValueMinor": row.get::<_, i64>(5)?,
                    "adjustmentVoucherId": row.get::<_, Option<i64>>(6)?,
                    "reason": row.get::<_, Option<String>>(7)?,
                    "createdAt": row.get::<_, String>(8)?,
                }))
            },
        )
        .ok();
    Ok(row)
}

/// Ledger balance of the Inventory account, which is the balance-sheet value a
/// reclassification has to move. Cancelled vouchers drop out through the join.
fn inventory_balance(conn: &rusqlite::Connection, company_id: i64) -> AppResult<i64> {
    let Some(account_id) = repo::system_keys(conn, company_id)?.get("INVENTORY").copied() else {
        return Ok(0);
    };
    let balance: i64 = conn.query_row(
        "SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0)
         FROM ledger_lines l
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE l.company_id = ?1 AND l.account_id = ?2",
        rusqlite::params![company_id, account_id],
        |row| row.get(0),
    )?;
    Ok(balance)
}

/// Posted quantity on hand for one item, the number an opt-in count replaces.
fn current_stock_qty(
    conn: &rusqlite::Connection,
    company_id: i64,
    item_id: i64,
) -> AppResult<i64> {
    let qty: i64 = conn.query_row(
        "SELECT COALESCE(SUM(m.qty_in_e4 - m.qty_out_e4), 0)
         FROM stock_movements m
         JOIN vouchers v ON v.id = m.voucher_id AND v.status = 'POSTED'
         WHERE m.company_id = ?1 AND m.item_id = ?2",
        rusqlite::params![company_id, item_id],
        |row| row.get(0),
    )?;
    Ok(qty)
}

struct OpeningLine {
    item_id: i64,
    qty_e4: i64,
    rate_minor: i64,
}

fn transition(ctx: &mut Ctx<'_>, input: &Value) -> AppResult<Value> {
    ctx.require_permission(perm::COMPANY_MANAGE)?;
    let company_id = ctx.company_id()?;
    let user_id = ctx.user_id()?;

    let mode = req_str(input, "mode")?.trim().to_uppercase();
    if !MODES.contains(&mode.as_str()) {
        return Err(AppError::validation("Inventory mode must be TRACKED or NONE"));
    }
    let effective_date = opt_trimmed(input, "effectiveDate")
        .unwrap_or_else(crate::state::today_iso);
    chrono::NaiveDate::parse_from_str(&effective_date, "%Y-%m-%d")
        .map_err(|_| AppError::validation("effectiveDate must be YYYY-MM-DD"))?;
    if effective_date < crate::state::today_iso() {
        return Err(AppError::validation(
            "The effective date cannot be before today",
        ));
    }
    let reason = opt_trimmed(input, "reason");

    let opening: Vec<OpeningLine> = array(input, "openingStock")
        .iter()
        .map(|row| {
            let item_id = row
                .get("itemId")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::validation("Each opening stock row needs an item"))?;
            let qty_e4 = row
                .get("qtyE4")
                .and_then(Value::as_i64)
                .ok_or_else(|| AppError::validation("Each opening stock row needs a quantity"))?;
            let rate_minor = row
                .get("rateMinor")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            if qty_e4 <= 0 {
                return Err(AppError::validation("Opening quantity must be greater than zero"));
            }
            if rate_minor < 0 {
                return Err(AppError::validation("Opening rate cannot be negative"));
            }
            Ok(OpeningLine { item_id, qty_e4, rate_minor })
        })
        .collect::<AppResult<Vec<_>>>()?;
    let confirm_zero = opt_bool(input, "confirmZeroStock").unwrap_or(false);

    ctx.with_tx(|ctx| {
        let conn = ctx.db();
        let company = crate::identity::repo::find_company(conn, company_id)?
            .ok_or_else(|| AppError::not_found("Company not found"))?;
        if company.inventory_mode == mode {
            return Err(AppError::validation(if mode == "TRACKED" {
                "Stock tracking is already on"
            } else {
                "Stock tracking is already off"
            }));
        }
        let period_id = crate::filing::ensure_period(conn, company_id, &effective_date)?;
        let period_status: String = conn.query_row(
            "SELECT status FROM filing_periods WHERE id = ?1",
            rusqlite::params![period_id],
            |row| row.get(0),
        )?;
        if period_status == "FILED" {
            return Err(AppError::new(
                crate::error::codes::FILED_VOUCHER,
                "The filing period for this date is already filed",
            ));
        }

        let treatment = if mode == "NONE" {
            let requested = opt_trimmed(input, "treatment")
                .unwrap_or_else(|| "FREEZE".to_string())
                .to_uppercase();
            if !matches!(requested.as_str(), "FREEZE" | "RECLASSIFY") {
                return Err(AppError::validation(
                    "Choose whether to freeze or reclassify the stock balance",
                ));
            }
            requested
        } else {
            if opening.is_empty() && !confirm_zero {
                return Err(AppError::validation(
                    "Enter the opening stock or confirm the count is zero",
                ));
            }
            "OPENING".to_string()
        };

        let stock_value = inventory_balance(conn, company_id)?;
        let mut adjustment_id: Option<i64> = None;
        let stock_value_minor: i64;

        if mode == "NONE" {
            stock_value_minor = stock_value;
            if treatment == "RECLASSIFY" && stock_value != 0 {
                let keys = repo::system_keys(conn, company_id)?;
                let inventory = keys
                    .get("INVENTORY")
                    .copied()
                    .ok_or_else(|| AppError::validation("Inventory account is missing"))?;
                let cogs = keys
                    .get("COGS")
                    .copied()
                    .ok_or_else(|| AppError::validation("Cost of goods sold account is missing"))?;
                let (debit, credit) = if stock_value > 0 {
                    (cogs, inventory)
                } else {
                    (inventory, cogs)
                };
                adjustment_id = Some(insert_adjustment(
                    conn,
                    company_id,
                    user_id,
                    &effective_date,
                    &mode,
                    debit,
                    credit,
                    stock_value.saturating_abs(),
                    "Inventory reclassified on opting out of stock tracking",
                    &[],
                )?);
            }
        } else {
            // Opting in reconciles the count with whatever history exists. A
            // fresh NONE company starts at zero, so the deltas are the full
            // count. A company that froze a balance gets a delta movement and a
            // delta journal instead of a double count.
            let default_godown = repo::default_godown(conn, company_id)?;
            let mut movements: Vec<StockMovement> = Vec::new();
            let mut counted_total = 0i64;
            let mut seen: Vec<i64> = Vec::new();
            for line in &opening {
                if seen.contains(&line.item_id) {
                    return Err(AppError::validation(
                        "Each item can appear once in the opening stock",
                    ));
                }
                seen.push(line.item_id);
                let item = repo::find_item(conn, company_id, line.item_id)?
                    .ok_or_else(|| AppError::not_found("Item not found"))?;
                if item.is_service {
                    return Err(AppError::validation(format!(
                        "{} is a service and cannot hold opening stock",
                        item.name
                    )));
                }
                counted_total =
                    counted_total.saturating_add(movement_value(line.qty_e4, line.rate_minor)?);
                let on_hand = current_stock_qty(conn, company_id, line.item_id)?;
                let delta = line.qty_e4.saturating_sub(on_hand);
                if delta != 0 {
                    movements.push(StockMovement {
                        item_id: line.item_id,
                        godown_id: default_godown,
                        qty_in_e4: delta.max(0),
                        qty_out_e4: delta.saturating_neg().max(0),
                        unit_cost_minor: line.rate_minor,
                        movement_type: "OPENING".to_string(),
                    });
                }
            }
            if counted_total < 0 {
                return Err(AppError::validation("Opening stock value cannot be negative"));
            }
            if counted_total == 0 && !confirm_zero {
                return Err(AppError::validation(
                    "Enter an opening rate or confirm the count is zero",
                ));
            }
            stock_value_minor = counted_total;
            let delta_value = counted_total.saturating_sub(stock_value);
            if delta_value != 0 || !movements.is_empty() {
                let keys = repo::system_keys(conn, company_id)?;
                let inventory = keys
                    .get("INVENTORY")
                    .copied()
                    .ok_or_else(|| AppError::validation("Inventory account is missing"))?;
                let opening_diff = keys
                    .get("OPENING_DIFF")
                    .copied()
                    .ok_or_else(|| AppError::validation("Opening difference account is missing"))?;
                let (debit, credit) = if delta_value >= 0 {
                    (inventory, opening_diff)
                } else {
                    (opening_diff, inventory)
                };
                adjustment_id = Some(insert_adjustment(
                    conn,
                    company_id,
                    user_id,
                    &effective_date,
                    &mode,
                    debit,
                    credit,
                    delta_value.saturating_abs(),
                    "Opening stock on starting stock tracking",
                    &movements,
                )?);
            }
            // The counted items now participate in stock again.
            for line in &opening {
                conn.execute(
                    "UPDATE items SET tracks_inventory = 1, updated_at = datetime('now')
                     WHERE company_id = ?1 AND id = ?2",
                    rusqlite::params![company_id, line.item_id],
                )?;
            }
        }

        conn.execute(
            "UPDATE companies
             SET inventory_mode = ?1, inventory_mode_changed_at = datetime('now')
             WHERE id = ?2",
            rusqlite::params![mode, company_id],
        )?;
        conn.execute(
            "INSERT INTO inventory_transitions (
               company_id, effective_date, from_mode, to_mode, stock_treatment,
               stock_value_minor, adjustment_voucher_id, reason, actor_user_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![
                company_id,
                effective_date,
                company.inventory_mode,
                mode,
                treatment,
                stock_value_minor,
                adjustment_id,
                reason,
                user_id,
            ],
        )?;

        status_value(conn, company_id)
    })
}

/// Writes one balanced adjustment voucher. Stock is optional: the opt-in path
/// passes the counted opening layers, the opt-out path passes none.
fn insert_adjustment(
    conn: &rusqlite::Connection,
    company_id: i64,
    user_id: i64,
    date: &str,
    mode: &str,
    debit_account: i64,
    credit_account: i64,
    amount_minor: i64,
    narration: &str,
    stock: &[StockMovement],
) -> AppResult<i64> {
    let (number, fy, series) =
        crate::numbering::allocate_number(conn, company_id, "JOURNAL", date, None)?;
    let ledger = if amount_minor == 0 {
        Vec::new()
    } else {
        vec![
            LedgerDraft {
                account_id: debit_account,
                party_id: None,
                debit_minor: amount_minor,
                credit_minor: 0,
                narration: Some(narration.to_string()),
            },
            LedgerDraft {
                account_id: credit_account,
                party_id: None,
                debit_minor: 0,
                credit_minor: amount_minor,
                narration: Some(narration.to_string()),
            },
        ]
    };
    let header = NewVoucher {
        company_id,
        voucher_type: "JOURNAL".to_string(),
        series,
        number,
        number_source: "INTERNAL".to_string(),
        number_normalized: None,
        fy,
        date: date.to_string(),
        due_date: None,
        party_id: None,
        place_of_supply_state_code: None,
        narration: Some(narration.to_string()),
        reference_no: None,
        taxable_minor: 0,
        cgst_minor: 0,
        sgst_minor: 0,
        igst_minor: 0,
        cess_minor: 0,
        discount_minor: 0,
        round_off_minor: 0,
        total_minor: 0,
        total_qty_e4: 0,
        payment_method_id: None,
        instrument_no: None,
        bank_account_id: None,
        reversal_of_voucher_id: None,
        filing_period_id: None,
        reference_voucher_id: None,
        reference_kind: None,
        inventory_mode: mode.to_string(),
        idempotency_key: None,
        created_by: Some(user_id),
    };
    repo::insert(conn, &header, &[], &ledger, stock, &[], Some(user_id))
}
