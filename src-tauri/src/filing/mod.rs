//! GST filing periods and the manual filing queue.
//!
//! A filing period is a calendar month with a due date on the 10th of the next
//! month. The period row is the lock authority; the bill keeps a stable id and
//! a version chain. Filing a period snapshots every bill in it, so the batch
//! can never be changed underneath the user.

pub mod repo;

use chrono::{Datelike, NaiveDate};
use serde_json::{json, Value};

use crate::audit;
use crate::db::permissions::codes as perm;
use crate::error::{AppError, AppResult};
use crate::json::{arg, opt_i64, req_str};
use crate::state::Ctx;

const FILING_DAY: u32 = 10;

pub fn dispatch(ctx: &mut Ctx<'_>, channel: &str, args: &[Value]) -> Option<AppResult<Value>> {
    match channel {
        "filing:queue" => Some(queue(ctx, arg(args, 0))),
        "filing:markFiled" => Some(mark_filed(ctx, arg(args, 0))),
        "filing:unmarkFiled" => Some(unmark_filed(ctx, arg(args, 0))),
        _ => None,
    }
}

fn parse_date(value: &str) -> AppResult<NaiveDate> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| AppError::validation("date must be YYYY-MM-DD"))
}

fn next_month(year: i32, month: u32) -> (i32, u32) {
    if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    }
}

/// The calendar month of a bill. The due date is the 10th of the next month.
pub fn bounds(date: &str) -> AppResult<(String, String, String)> {
    let date = parse_date(date)?;
    let start = NaiveDate::from_ymd_opt(date.year(), date.month(), 1)
        .ok_or_else(|| AppError::validation("date is not a real calendar date"))?;
    let (next_year, next_month) = next_month(date.year(), date.month());
    let next_first = NaiveDate::from_ymd_opt(next_year, next_month, 1)
        .ok_or_else(|| AppError::validation("date is not a real calendar date"))?;
    let end = next_first.pred_opt().ok_or_else(|| AppError::validation("date is invalid"))?;
    let due = NaiveDate::from_ymd_opt(next_year, next_month, FILING_DAY)
        .ok_or_else(|| AppError::validation("date is invalid"))?;
    Ok((
        start.format("%Y-%m-%d").to_string(),
        end.format("%Y-%m-%d").to_string(),
        due.format("%Y-%m-%d").to_string(),
    ))
}

/// Returns the period id for a bill date, creating the period if needed.
/// A past period is stored as LOCKED; a filed period is never reopened here.
pub fn ensure_period(conn: &rusqlite::Connection, company_id: i64, date: &str) -> AppResult<i64> {
    let (start, end, due) = bounds(date)?;
    let status = if due.as_str() < crate::state::today_iso().as_str() { "LOCKED" } else { "OPEN" };
    conn.execute(
        "INSERT INTO filing_periods (company_id, period_start, period_end, due_date, status)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(company_id, period_start) DO NOTHING",
        rusqlite::params![company_id, start, end, due, status],
    )?;
    conn.query_row(
        "SELECT id FROM filing_periods WHERE company_id = ?1 AND period_start = ?2",
        rusqlite::params![company_id, start],
        |row| row.get(0),
    )
    .map_err(AppError::from)
}

/// The effective status, so a stale OPEN row becomes LOCKED after the 10th
/// without a background job.
pub(crate) fn effective_status(stored: &str, due_date: &str) -> &'static str {
    if stored == "FILED" {
        return "FILED";
    }
    if due_date < crate::state::today_iso().as_str() {
        return "LOCKED";
    }
    "OPEN"
}

fn queue(ctx: &Ctx<'_>, input: &Value) -> AppResult<Value> {
    ctx.require_permission(perm::VOUCHER_VIEW)?;
    let company_id = ctx.company_id()?;
    let limit = opt_i64(input, "limit").unwrap_or(24).clamp(1, 60);
    Ok(Value::Array(repo::queue(ctx.db(), company_id, limit)?))
}

fn mark_filed(ctx: &mut Ctx<'_>, input: &Value) -> AppResult<Value> {
    ctx.require_permission(perm::VOUCHER_POST)?;
    let company_id = ctx.company_id()?;
    let user_id = ctx.user_id()?;
    let period_id = crate::json::req_i64(input, "periodId")?;
    let request_id = req_str(input, "requestId")?;
    if !(8..=80).contains(&request_id.chars().count()) {
        return Err(AppError::validation("requestId must be 8 to 80 characters"));
    }
    let fingerprint = input.to_string();

    ctx.with_tx(|ctx| {
        if let Some(previous) =
            repo::idempotent(ctx.db(), company_id, "filing:markFiled", &request_id, &fingerprint)?
        {
            return Ok(previous);
        }
        let period = repo::period(ctx.db(), company_id, period_id)?
            .ok_or_else(|| AppError::not_found("Filing period not found"))?;
        if period.status == "FILED" {
            let response = json!({ "period": repo::period_json(ctx.db(), company_id, &period)? });
            repo::remember(ctx.db(), company_id, "filing:markFiled", &request_id, &fingerprint, &response)?;
            return Ok(response);
        }

        let bills = repo::bills(ctx.db(), company_id, period_id)?;
        if bills.is_empty() {
            return Err(AppError::validation("There are no bills to file in this period"));
        }
        let mut filed = 0usize;
        for bill in &bills {
            if bill.status != "POSTED" || bill.filing_status == "FILED" {
                continue;
            }
            let snapshot = crate::vouchers::repo::find_detail(ctx.db(), company_id, bill.id)?
                .ok_or_else(|| AppError::not_found("Voucher not found"))?;
            ctx.db().execute(
                "INSERT INTO filing_batch_items
                   (company_id, period_id, voucher_id, snapshot_json)
                 VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![company_id, period_id, bill.id, snapshot.to_string()],
            )?;
            ctx.db().execute(
                "UPDATE vouchers
                 SET filing_status = 'FILED', reported_at = datetime('now')
                 WHERE company_id = ?1 AND id = ?2",
                rusqlite::params![company_id, bill.id],
            )?;
            filed += 1;
        }
        if filed == 0 {
            return Err(AppError::validation("Every bill in this period is already filed"));
        }
        ctx.db().execute(
            "UPDATE filing_periods
             SET status = 'FILED', filed_at = datetime('now'), filed_by = ?1
             WHERE company_id = ?2 AND id = ?3",
            rusqlite::params![user_id, company_id, period_id],
        )?;
        audit::record(
            ctx.db(),
            company_id,
            "FILING_PERIOD",
            period_id,
            "FILED",
            Some(&json!({ "status": period.status })),
            Some(&json!({ "status": "FILED", "bills": filed })),
            Some(user_id),
        )?;
        let response = json!({
            "period": repo::period_json(ctx.db(), company_id, &repo::period(ctx.db(), company_id, period_id)?
                .ok_or_else(|| AppError::not_found("Filing period not found"))?)?
        });
        repo::remember(ctx.db(), company_id, "filing:markFiled", &request_id, &fingerprint, &response)?;
        Ok(response)
    })
}

fn unmark_filed(ctx: &mut Ctx<'_>, input: &Value) -> AppResult<Value> {
    ctx.require_permission(perm::VOUCHER_POST)?;
    let company_id = ctx.company_id()?;
    let user_id = ctx.user_id()?;
    let period_id = crate::json::req_i64(input, "periodId")?;
    let request_id = req_str(input, "requestId")?;
    if !(8..=80).contains(&request_id.chars().count()) {
        return Err(AppError::validation("requestId must be 8 to 80 characters"));
    }
    let fingerprint = input.to_string();

    ctx.with_tx(|ctx| {
        if let Some(previous) =
            repo::idempotent(ctx.db(), company_id, "filing:unmarkFiled", &request_id, &fingerprint)?
        {
            return Ok(previous);
        }
        let period = repo::period(ctx.db(), company_id, period_id)?
            .ok_or_else(|| AppError::not_found("Filing period not found"))?;
        if period.status != "FILED" {
            return Err(AppError::validation("This period is not filed"));
        }
        let reopened = if period.due_date.as_str() < crate::state::today_iso().as_str() {
            "LOCKED"
        } else {
            "OPEN"
        };
        ctx.db().execute(
            "UPDATE filing_batch_items
             SET reversed_at = datetime('now'), reversed_by = ?1
             WHERE company_id = ?2 AND period_id = ?3 AND reversed_at IS NULL",
            rusqlite::params![user_id, company_id, period_id],
        )?;
        ctx.db().execute(
            "UPDATE vouchers
             SET filing_status = 'PENDING', reported_at = NULL
             WHERE company_id = ?1 AND filing_period_id = ?2 AND filing_status = 'FILED'",
            rusqlite::params![company_id, period_id],
        )?;
        ctx.db().execute(
            "UPDATE filing_periods
             SET status = ?1, filed_at = NULL, filed_by = NULL
             WHERE company_id = ?2 AND id = ?3",
            rusqlite::params![reopened, company_id, period_id],
        )?;
        audit::record(
            ctx.db(),
            company_id,
            "FILING_PERIOD",
            period_id,
            "UNFILED",
            Some(&json!({ "status": "FILED" })),
            Some(&json!({ "status": reopened })),
            Some(user_id),
        )?;
        let response = json!({
            "period": repo::period_json(ctx.db(), company_id, &repo::period(ctx.db(), company_id, period_id)?
                .ok_or_else(|| AppError::not_found("Filing period not found"))?)?
        });
        repo::remember(ctx.db(), company_id, "filing:unmarkFiled", &request_id, &fingerprint, &response)?;
        Ok(response)
    })
}

#[cfg(test)]
mod tests {
    use super::bounds;

    #[test]
    fn a_period_runs_to_the_end_of_its_month_and_locks_on_the_tenth() {
        assert_eq!(
            bounds("2026-12-05").unwrap(),
            ("2026-12-01".to_string(), "2026-12-31".to_string(), "2027-01-10".to_string())
        );
        assert_eq!(
            bounds("2026-01-31").unwrap(),
            ("2026-01-01".to_string(), "2026-01-31".to_string(), "2026-02-10".to_string())
        );
        assert_eq!(
            bounds("2026-12-31").unwrap(),
            ("2026-12-01".to_string(), "2026-12-31".to_string(), "2027-01-10".to_string())
        );
    }
}
