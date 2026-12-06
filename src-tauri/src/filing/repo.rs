//! Data access for filing periods and the manual filing batch.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::error::{codes, AppError, AppResult};

#[derive(Debug, Clone)]
pub struct Period {
    pub id: i64,
    pub period_start: String,
    pub period_end: String,
    pub due_date: String,
    pub status: String,
    pub filed_at: Option<String>,
    pub filed_by: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct Bill {
    pub id: i64,
    pub voucher_type: String,
    pub number: String,
    pub voucher_date: String,
    pub party_name: Option<String>,
    pub taxable_minor: i64,
    pub tax_minor: i64,
    pub total_minor: i64,
    pub status: String,
    pub filing_status: String,
    pub reference_voucher_id: Option<i64>,
}

pub fn period(conn: &Connection, company_id: i64, id: i64) -> AppResult<Option<Period>> {
    Ok(conn
        .query_row(
            "SELECT id, period_start, period_end, due_date, status, filed_at, filed_by
             FROM filing_periods WHERE company_id = ?1 AND id = ?2",
            params![company_id, id],
            |row| {
                Ok(Period {
                    id: row.get(0)?,
                    period_start: row.get(1)?,
                    period_end: row.get(2)?,
                    due_date: row.get(3)?,
                    status: row.get(4)?,
                    filed_at: row.get(5)?,
                    filed_by: row.get(6)?,
                })
            },
        )
        .optional()?)
}

pub fn bills(conn: &Connection, company_id: i64, period_id: i64) -> AppResult<Vec<Bill>> {
    let mut stmt = conn.prepare(
        "SELECT v.id, v.voucher_type, v.number, v.voucher_date, p.name,
                v.taxable_minor,
                v.cgst_minor + v.sgst_minor + v.igst_minor + v.cess_minor AS tax_minor,
                v.total_minor, v.status, v.filing_status, v.reference_voucher_id
         FROM vouchers v
         LEFT JOIN parties p ON p.id = v.party_id
         WHERE v.company_id = ?1 AND v.filing_period_id = ?2
           AND v.voucher_type IN ('SALES', 'PURCHASE')
         ORDER BY v.voucher_date, v.id",
    )?;
    let rows = stmt.query_map(params![company_id, period_id], |row| {
        Ok(Bill {
            id: row.get(0)?,
            voucher_type: row.get(1)?,
            number: row.get(2)?,
            voucher_date: row.get(3)?,
            party_name: row.get(4)?,
            taxable_minor: row.get(5)?,
            tax_minor: row.get(6)?,
            total_minor: row.get(7)?,
            status: row.get(8)?,
            filing_status: row.get(9)?,
            reference_voucher_id: row.get(10)?,
        })
    })?;
    let mut bills = Vec::new();
    for row in rows {
        bills.push(row?);
    }
    Ok(bills)
}

pub fn queue(conn: &Connection, company_id: i64, limit: i64) -> AppResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT id, period_start, period_end, due_date, status, filed_at, filed_by
         FROM filing_periods
         WHERE company_id = ?1
         ORDER BY period_start DESC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![company_id, limit], |row| {
        Ok(Period {
            id: row.get(0)?,
            period_start: row.get(1)?,
            period_end: row.get(2)?,
            due_date: row.get(3)?,
            status: row.get(4)?,
            filed_at: row.get(5)?,
            filed_by: row.get(6)?,
        })
    })?;
    let mut periods = Vec::new();
    for row in rows {
        let period = row?;
        periods.push(period_json(conn, company_id, &period)?);
    }
    Ok(periods)
}

pub fn period_json(conn: &Connection, company_id: i64, period: &Period) -> AppResult<Value> {
    let effective = crate::filing::effective_status(&period.status, &period.due_date);
    let bills = bills(conn, company_id, period.id)?;
    let taxable: i64 = bills.iter().map(|bill| bill.taxable_minor).sum();
    let tax: i64 = bills.iter().map(|bill| bill.tax_minor).sum();
    let total: i64 = bills.iter().map(|bill| bill.total_minor).sum();
    let filed = bills.iter().filter(|bill| bill.filing_status == "FILED").count();
    let rows: Vec<Value> = bills
        .iter()
        .map(|bill| {
            let can_edit = bill.status == "POSTED"
                && effective == "OPEN"
                && bill.filing_status != "FILED";
            let can_reference = bill.status == "POSTED" && !can_edit;
            json!({
                "id": bill.id,
                "type": bill.voucher_type,
                "number": bill.number,
                "date": bill.voucher_date,
                "partyName": bill.party_name,
                "taxableMinor": bill.taxable_minor,
                "taxMinor": bill.tax_minor,
                "totalMinor": bill.total_minor,
                "status": bill.status,
                "filingStatus": bill.filing_status,
                "referenceVoucherId": bill.reference_voucher_id,
                "canEdit": can_edit,
                "canReference": can_reference
            })
        })
        .collect();
    Ok(json!({
        "id": period.id,
        "periodStart": period.period_start,
        "periodEnd": period.period_end,
        "dueDate": period.due_date,
        "status": effective,
        "filedAt": period.filed_at,
        "filedBy": period.filed_by,
        "bills": rows,
        "totals": {
            "bills": bills.len(),
            "filed": filed,
            "taxableMinor": taxable,
            "taxMinor": tax,
            "totalMinor": total
        }
    }))
}

pub fn idempotent(
    conn: &Connection,
    company_id: i64,
    channel: &str,
    key: &str,
    fingerprint: &str,
) -> AppResult<Option<Value>> {
    let stored: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT payload_hash, response FROM idempotency_keys
             WHERE company_id = ?1 AND channel = ?2 AND key = ?3",
            params![company_id, channel, key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((hash, response)) = stored else {
        return Ok(None);
    };
    if hash.as_deref() != Some(fingerprint) {
        return Err(AppError::new(
            codes::IDEMPOTENCY_CONFLICT,
            "This request was already processed",
        ));
    }
    match response.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) {
        Some(value) => Ok(Some(value)),
        None => Err(AppError::new(
            codes::IDEMPOTENCY_CONFLICT,
            "This request was already processed",
        )),
    }
}

pub fn remember(
    conn: &Connection,
    company_id: i64,
    channel: &str,
    key: &str,
    fingerprint: &str,
    response: &Value,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO idempotency_keys (company_id, channel, key, payload_hash, response)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(company_id, channel, key) DO NOTHING",
        params![company_id, channel, key, fingerprint, response.to_string()],
    )?;
    Ok(())
}
