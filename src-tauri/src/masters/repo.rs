//! Data access for masters. Mirrors `src/main/repositories/masters.ts`.
//!
//! Every function takes the caller's connection: the use cases in `mod.rs` own
//! the transaction boundary (`ctx.with_tx`), so repositories compose without
//! opening nested writes.

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};

/* -------------------------------------------------------------------------- */
/* Parties                                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct Party {
    pub id: i64,
    pub name: String,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub gstin: Option<String>,
    pub state_code: Option<String>,
    pub billing_address: Option<String>,
    pub notes: Option<String>,
    pub is_customer: bool,
    pub is_supplier: bool,
    pub group_id: Option<i64>,
    pub group_name: Option<String>,
    pub credit_days: i64,
    pub credit_limit_minor: i64,
    pub opening_balance_minor: i64,
    pub is_active: bool,
    pub balance_minor: i64,
}

impl Party {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "phone": self.phone,
            "email": self.email,
            "gstin": self.gstin,
            "stateCode": self.state_code,
            "billingAddress": self.billing_address,
            "notes": self.notes,
            "isCustomer": self.is_customer,
            "isSupplier": self.is_supplier,
            "groupId": self.group_id,
            "groupName": self.group_name,
            "creditDays": self.credit_days,
            "creditLimitMinor": self.credit_limit_minor,
            "openingBalanceMinor": self.opening_balance_minor,
            "isActive": self.is_active,
            "balanceMinor": self.balance_minor
        })
    }
}

/// Balance comes from posted ledger lines tagged to one of the party's accounts.
const PARTY_SELECT: &str = "SELECT p.id, p.name, p.phone, p.email, p.gstin, p.state_code,
       p.billing_address, p.notes, p.is_customer, p.is_supplier, p.credit_days,
       p.credit_limit_minor, p.opening_balance_minor, p.is_active,
       COALESCE((
         SELECT SUM(l.debit_minor - l.credit_minor)
         FROM ledger_lines l
         JOIN party_accounts pa ON pa.account_id = l.account_id
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE pa.party_id = p.id AND l.company_id = p.company_id
       ), 0) AS balance_minor,
       g.id AS group_id, g.name AS group_name
     FROM parties p
     LEFT JOIN party_accounts pa ON pa.party_id = p.id AND pa.company_id = p.company_id
       AND pa.role = CASE WHEN p.is_customer = 1 THEN 'DEBTOR' ELSE 'CREDITOR' END
     LEFT JOIN accounts a ON a.id = pa.account_id AND a.company_id = p.company_id
     LEFT JOIN account_groups g ON g.id = a.group_id AND g.company_id = p.company_id";

fn map_party(row: &rusqlite::Row<'_>) -> rusqlite::Result<Party> {
    Ok(Party {
        id: row.get(0)?,
        name: row.get(1)?,
        phone: row.get(2)?,
        email: row.get(3)?,
        gstin: row.get(4)?,
        state_code: row.get(5)?,
        billing_address: row.get(6)?,
        notes: row.get(7)?,
        is_customer: row.get::<_, i64>(8)? != 0,
        is_supplier: row.get::<_, i64>(9)? != 0,
        group_id: row.get(15)?,
        group_name: row.get(16)?,
        credit_days: row.get(10)?,
        credit_limit_minor: row.get(11)?,
        opening_balance_minor: row.get(12)?,
        is_active: row.get::<_, i64>(13)? != 0,
        balance_minor: row.get(14)?,
    })
}

pub fn list_parties(
    conn: &Connection,
    company_id: i64,
    query: Option<&str>,
    role: &str,
    include_inactive: bool,
) -> AppResult<Vec<Party>> {
    let mut clauses: Vec<&str> = vec!["p.company_id = ?"];
    let mut values: Vec<SqlValue> = vec![company_id.into()];

    if !include_inactive {
        clauses.push("p.is_active = 1");
    }
    match role {
        "CUSTOMER" => clauses.push("p.is_customer = 1"),
        "SUPPLIER" => clauses.push("p.is_supplier = 1"),
        _ => {}
    }
    if let Some(query) = query {
        let pattern = format!("%{}%", query.to_lowercase());
        clauses.push(
            "(lower(p.name) LIKE ? OR lower(COALESCE(p.phone, '')) LIKE ? OR lower(COALESCE(p.gstin, '')) LIKE ?)",
        );
        values.push(pattern.clone().into());
        values.push(pattern.clone().into());
        values.push(pattern.into());
    }

    let sql = format!(
        "{PARTY_SELECT} WHERE {} ORDER BY p.name COLLATE NOCASE",
        clauses.join(" AND ")
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(values), map_party)?;
    let mut parties = Vec::new();
    for row in rows {
        parties.push(row?);
    }
    Ok(parties)
}

pub fn find_party(conn: &Connection, company_id: i64, id: i64) -> AppResult<Option<Party>> {
    let sql = format!("{PARTY_SELECT} WHERE p.company_id = ?1 AND p.id = ?2");
    Ok(conn.query_row(&sql, params![company_id, id], map_party).optional()?)
}

pub struct NewParty {
    pub name: String,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub gstin: Option<String>,
    pub state_code: Option<String>,
    pub billing_address: Option<String>,
    pub is_customer: bool,
    pub is_supplier: bool,
    pub group_id: Option<i64>,
    pub credit_days: i64,
    pub credit_limit_minor: i64,
    pub opening_balance_minor: i64,
    pub opening_balance_date: Option<String>,
    pub notes: Option<String>,
    pub created_by: Option<i64>,
}

pub fn insert_party(conn: &Connection, company_id: i64, input: &NewParty) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO parties (company_id, name, phone, email, gstin, state_code, billing_address,
           is_customer, is_supplier, credit_days, credit_limit_minor, opening_balance_minor,
           opening_balance_date, notes, created_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            company_id,
            input.name,
            input.phone,
            input.email,
            input.gstin,
            input.state_code,
            input.billing_address,
            i64::from(input.is_customer),
            i64::from(input.is_supplier),
            input.credit_days,
            input.credit_limit_minor,
            input.opening_balance_minor,
            input.opening_balance_date,
            input.notes,
            input.created_by
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Patch semantics: `None` keeps the stored value, `Some(None)` clears it.
#[derive(Default)]
pub struct PartyPatch {
    pub name: Option<String>,
    pub phone: Option<Option<String>>,
    pub email: Option<Option<String>>,
    pub gstin: Option<Option<String>>,
    pub state_code: Option<Option<String>>,
    pub billing_address: Option<Option<String>>,
    pub notes: Option<Option<String>>,
    pub credit_days: Option<i64>,
    pub credit_limit_minor: Option<i64>,
    pub opening_balance_minor: Option<i64>,
    pub opening_balance_date: Option<Option<String>>,
    pub is_customer: Option<bool>,
    pub is_supplier: Option<bool>,
    /// `None` keeps the ledger group, `Some(None)` resets it to the seeded
    /// default, `Some(Some(id))` moves the primary ledger under that group.
    pub group_id: Option<Option<i64>>,
}

/// Applies a patch, then keeps the party's ledger account names in step with
/// the party name and creates any missing debtor/creditor account.
pub fn update_party(
    conn: &Connection,
    company_id: i64,
    id: i64,
    patch: &PartyPatch,
) -> AppResult<Option<Party>> {
    if patch.opening_balance_minor.is_some() {
        let posted = conn
            .query_row(
                "SELECT 1 FROM vouchers WHERE company_id = ?1 AND voucher_type = 'OPENING' LIMIT 1",
                params![company_id],
                |_| Ok(()),
            )
            .optional()?;
        if posted.is_some() {
            return Err(AppError::internal(
                "Opening balances are already posted and cannot be changed",
            ));
        }
    }

    let mut sets: Vec<&str> = vec!["updated_at = datetime('now')"];
    let mut values: Vec<SqlValue> = Vec::new();

    if let Some(name) = &patch.name {
        sets.push("name = ?");
        values.push(name.clone().into());
    }
    if let Some(phone) = &patch.phone {
        sets.push("phone = ?");
        values.push(phone.clone().into());
    }
    if let Some(email) = &patch.email {
        sets.push("email = ?");
        values.push(email.clone().into());
    }
    if let Some(gstin) = &patch.gstin {
        sets.push("gstin = ?");
        values.push(gstin.clone().into());
    }
    if let Some(state_code) = &patch.state_code {
        sets.push("state_code = ?");
        values.push(state_code.clone().into());
    }
    if let Some(billing_address) = &patch.billing_address {
        sets.push("billing_address = ?");
        values.push(billing_address.clone().into());
    }
    if let Some(credit_days) = patch.credit_days {
        sets.push("credit_days = ?");
        values.push(credit_days.into());
    }
    if let Some(credit_limit_minor) = patch.credit_limit_minor {
        sets.push("credit_limit_minor = ?");
        values.push(credit_limit_minor.into());
    }
    if let Some(opening_balance_minor) = patch.opening_balance_minor {
        sets.push("opening_balance_minor = ?");
        values.push(opening_balance_minor.into());
    }
    if let Some(opening_balance_date) = &patch.opening_balance_date {
        sets.push("opening_balance_date = ?");
        values.push(opening_balance_date.clone().into());
    }
    if let Some(notes) = &patch.notes {
        sets.push("notes = ?");
        values.push(notes.clone().into());
    }
    if let Some(is_customer) = patch.is_customer {
        sets.push("is_customer = ?");
        values.push(i64::from(is_customer).into());
    }
    if let Some(is_supplier) = patch.is_supplier {
        sets.push("is_supplier = ?");
        values.push(i64::from(is_supplier).into());
    }

    let sql = format!("UPDATE parties SET {} WHERE company_id = ? AND id = ?", sets.join(", "));
    values.push(company_id.into());
    values.push(id.into());
    conn.execute(&sql, params_from_iter(values))?;

    if patch.is_customer.is_some() || patch.is_supplier.is_some() || patch.group_id.is_some() {
        if let Some(party) = find_party(conn, company_id, id)? {
            let group = match &patch.group_id {
                None => PartyGroupChange::Keep,
                Some(None) => PartyGroupChange::ResetToDefault,
                Some(Some(group_id)) => PartyGroupChange::MoveTo(*group_id),
            };
            ensure_party_accounts(
                conn,
                company_id,
                party.id,
                &party.name,
                party.is_customer,
                party.is_supplier,
                group,
            )?;
        }
    }

    if patch.name.is_some() {
        if let Some(party) = find_party(conn, company_id, id)? {
            let accounts = party_accounts_for(conn, company_id, id)?;
            if let Some(debtor) = accounts.debtor {
                conn.execute(
                    "UPDATE accounts SET name = ?1 WHERE company_id = ?2 AND id = ?3",
                    params![party.name, company_id, debtor],
                )?;
            }
            if let Some(creditor) = accounts.creditor {
                let name = if party.is_customer {
                    format!("{} (Creditor)", party.name)
                } else {
                    party.name.clone()
                };
                conn.execute(
                    "UPDATE accounts SET name = ?1 WHERE company_id = ?2 AND id = ?3",
                    params![name, company_id, creditor],
                )?;
            }
        }
    }

    find_party(conn, company_id, id)
}

pub fn set_party_active(conn: &Connection, company_id: i64, id: i64, active: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE parties SET is_active = ?1 WHERE company_id = ?2 AND id = ?3",
        params![i64::from(active), company_id, id],
    )?;
    Ok(())
}

#[derive(Default)]
pub struct PartyAccounts {
    pub debtor: Option<i64>,
    pub creditor: Option<i64>,
}

pub fn party_accounts_for(
    conn: &Connection,
    company_id: i64,
    party_id: i64,
) -> AppResult<PartyAccounts> {
    let mut stmt = conn.prepare(
        "SELECT role, account_id FROM party_accounts WHERE company_id = ?1 AND party_id = ?2",
    )?;
    let rows = stmt.query_map(params![company_id, party_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let mut accounts = PartyAccounts::default();
    for row in rows {
        let (role, account_id) = row?;
        match role.as_str() {
            "DEBTOR" => accounts.debtor = Some(account_id),
            "CREDITOR" => accounts.creditor = Some(account_id),
            _ => {}
        }
    }
    Ok(accounts)
}

/// Where a party's primary ledger should sit after a create or update.
#[derive(Debug, Clone, Copy)]
pub enum PartyGroupChange {
    /// Create missing accounts under the seeded groups; leave existing ones.
    Keep,
    /// Move the primary ledger under this group.
    MoveTo(i64),
    /// Move every existing party ledger back to its seeded group.
    ResetToDefault,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PartyLedgerRole {
    Debtor,
    Creditor,
}

impl PartyLedgerRole {
    fn nature(self) -> &'static str {
        match self {
            Self::Debtor => "ASSET",
            Self::Creditor => "LIABILITY",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Debtor => "debtor",
            Self::Creditor => "creditor",
        }
    }
}

/// A customer's primary ledger is the debtor side; every other party's is the
/// creditor side. A party that is both keeps the debtor ledger as its primary.
fn primary_party_role(is_customer: bool) -> PartyLedgerRole {
    if is_customer {
        PartyLedgerRole::Debtor
    } else {
        PartyLedgerRole::Creditor
    }
}

fn seeded_party_groups(conn: &Connection, company_id: i64) -> AppResult<(i64, i64)> {
    let debtor: Option<i64> = conn
        .query_row(
            "SELECT id FROM account_groups WHERE company_id = ?1 AND name = 'Sundry Debtors'",
            params![company_id],
            |row| row.get(0),
        )
        .optional()?;
    let creditor: Option<i64> = conn
        .query_row(
            "SELECT id FROM account_groups WHERE company_id = ?1 AND name = 'Sundry Creditors'",
            params![company_id],
            |row| row.get(0),
        )
        .optional()?;
    match (debtor, creditor) {
        (Some(debtor), Some(creditor)) => Ok((debtor, creditor)),
        _ => Err(AppError::internal("Party groups are missing")),
    }
}

/// Reads a group in this company and enforces Tally's classification rule: a
/// debtor ledger sits under an asset group, a creditor ledger under a
/// liability group. Returns the group's nature.
fn resolve_party_group(
    conn: &Connection,
    company_id: i64,
    group_id: i64,
    role: PartyLedgerRole,
) -> AppResult<String> {
    let nature: Option<String> = conn
        .query_row(
            "SELECT nature FROM account_groups WHERE company_id = ?1 AND id = ?2",
            params![company_id, group_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(nature) = nature else {
        return Err(AppError::not_found("Account group not found"));
    };
    if nature != role.nature() {
        return Err(AppError::new(
            crate::error::codes::PARTY_GROUP_MISMATCH,
            format!(
                "A {} ledger needs a group whose nature is {}.",
                role.label(),
                role.nature()
            ),
        ));
    }
    Ok(nature)
}

fn move_party_account(
    conn: &Connection,
    company_id: i64,
    account_id: i64,
    group_id: i64,
    nature: &str,
) -> AppResult<()> {
    conn.execute(
        "UPDATE accounts SET group_id = ?1, type = ?2 WHERE company_id = ?3 AND id = ?4",
        params![group_id, nature, company_id, account_id],
    )?;
    Ok(())
}

/// Creates the party's sundry debtor/creditor ledger accounts when missing, and
/// moves the primary one when the caller asked for a different group. Moving
/// keeps the account id, so opening balances and posted lines stay attached.
pub fn ensure_party_accounts(
    conn: &Connection,
    company_id: i64,
    party_id: i64,
    party_name: &str,
    is_customer: bool,
    is_supplier: bool,
    group: PartyGroupChange,
) -> AppResult<()> {
    let (default_debtor, default_creditor) = seeded_party_groups(conn, company_id)?;
    let existing = party_accounts_for(conn, company_id, party_id)?;

    let mut debtor_group = default_debtor;
    let mut creditor_group = default_creditor;
    let mut debtor_nature = "ASSET".to_string();
    let mut creditor_nature = "LIABILITY".to_string();

    if let PartyGroupChange::MoveTo(group_id) = group {
        let role = primary_party_role(is_customer);
        let nature = resolve_party_group(conn, company_id, group_id, role)?;
        match role {
            PartyLedgerRole::Debtor => {
                debtor_group = group_id;
                debtor_nature = nature;
            }
            PartyLedgerRole::Creditor => {
                creditor_group = group_id;
                creditor_nature = nature;
            }
        }
    }

    let (move_debtor, move_creditor) = match group {
        PartyGroupChange::Keep => (false, false),
        PartyGroupChange::ResetToDefault => (true, true),
        PartyGroupChange::MoveTo(_) => match primary_party_role(is_customer) {
            PartyLedgerRole::Debtor => (true, false),
            PartyLedgerRole::Creditor => (false, true),
        },
    };

    if is_customer {
        match existing.debtor {
            None => {
                conn.execute(
                    "INSERT INTO accounts (company_id, group_id, name, type)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![company_id, debtor_group, party_name, debtor_nature],
                )?;
                let account_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO party_accounts (company_id, party_id, account_id, role)
                     VALUES (?1, ?2, ?3, 'DEBTOR')",
                    params![company_id, party_id, account_id],
                )?;
            }
            Some(account_id) if move_debtor => {
                move_party_account(
                    conn,
                    company_id,
                    account_id,
                    debtor_group,
                    &debtor_nature,
                )?;
            }
            Some(_) => {}
        }
    }

    if is_supplier {
        match existing.creditor {
            None => {
                let name = if is_customer {
                    format!("{party_name} (Creditor)")
                } else {
                    party_name.to_string()
                };
                conn.execute(
                    "INSERT INTO accounts (company_id, group_id, name, type)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![company_id, creditor_group, name, creditor_nature],
                )?;
                let account_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO party_accounts (company_id, party_id, account_id, role)
                     VALUES (?1, ?2, ?3, 'CREDITOR')",
                    params![company_id, party_id, account_id],
                )?;
            }
            Some(account_id) if move_creditor => {
                move_party_account(
                    conn,
                    company_id,
                    account_id,
                    creditor_group,
                    &creditor_nature,
                )?;
            }
            Some(_) => {}
        }
    }

    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Items                                                                       */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct Item {
    pub id: i64,
    pub name: String,
    pub sku: Option<String>,
    pub hsn_sac: Option<String>,
    pub uom: Option<String>,
    pub uom_id: Option<i64>,
    pub gst_rate_bps: i64,
    pub cess_rate_bps: i64,
    pub is_service: bool,
    pub tracks_inventory: bool,
    pub sale_price_minor: i64,
    pub purchase_price_minor: i64,
    pub sale_price_includes_tax: bool,
    pub purchase_price_includes_tax: bool,
    pub opening_qty_e4: i64,
    pub opening_rate_minor: i64,
    pub stock_qty_e4: i64,
    pub reorder_level_e4: i64,
    pub stock_group_id: Option<i64>,
    pub stock_group: Option<String>,
    pub is_active: bool,
}

impl Item {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "sku": self.sku,
            "hsnSac": self.hsn_sac,
            "uom": self.uom,
            "uomId": self.uom_id,
            "gstRateBps": self.gst_rate_bps,
            "cessRateBps": self.cess_rate_bps,
            "isService": self.is_service,
            "tracksInventory": self.tracks_inventory,
            "salePriceMinor": self.sale_price_minor,
            "purchasePriceMinor": self.purchase_price_minor,
            "salePriceIncludesTax": self.sale_price_includes_tax,
            "purchasePriceIncludesTax": self.purchase_price_includes_tax,
            "openingQtyE4": self.opening_qty_e4,
            "openingRateMinor": self.opening_rate_minor,
            "stockQtyE4": self.stock_qty_e4,
            "reorderLevelE4": self.reorder_level_e4,
            "stockGroupId": self.stock_group_id,
            "stockGroup": self.stock_group,
            "isActive": self.is_active
        })
    }
}

const ITEM_SELECT: &str = "SELECT i.id, i.name, i.sku, i.hsn_sac, i.uom_id, i.gst_rate_bps,
       i.is_service, i.sale_price_minor, i.purchase_price_minor, i.opening_qty_e4,
       i.opening_rate_minor, i.reorder_level_e4, i.stock_group_id, i.is_active,
       u.name AS uom_name, sg.name AS stock_group,
       COALESCE((
         SELECT SUM(m.qty_in_e4 - m.qty_out_e4)
         FROM stock_movements m
         JOIN vouchers v ON v.id = m.voucher_id AND v.status = 'POSTED'
         WHERE m.item_id = i.id AND m.company_id = i.company_id
       ), 0) AS stock_qty,
       i.cess_rate_bps, i.sale_price_includes_tax, i.purchase_price_includes_tax,
       i.tracks_inventory
     FROM items i
     LEFT JOIN units u ON u.id = i.uom_id
     LEFT JOIN stock_groups sg ON sg.id = i.stock_group_id";

fn map_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<Item> {
    Ok(Item {
        id: row.get(0)?,
        name: row.get(1)?,
        sku: row.get(2)?,
        hsn_sac: row.get(3)?,
        uom_id: row.get(4)?,
        gst_rate_bps: row.get(5)?,
        is_service: row.get::<_, i64>(6)? != 0,
        sale_price_minor: row.get(7)?,
        purchase_price_minor: row.get(8)?,
        opening_qty_e4: row.get(9)?,
        opening_rate_minor: row.get(10)?,
        reorder_level_e4: row.get(11)?,
        stock_group_id: row.get(12)?,
        is_active: row.get::<_, i64>(13)? != 0,
        uom: row.get(14)?,
        stock_group: row.get(15)?,
        stock_qty_e4: row.get(16)?,
        cess_rate_bps: row.get(17)?,
        sale_price_includes_tax: row.get::<_, i64>(18)? != 0,
        purchase_price_includes_tax: row.get::<_, i64>(19)? != 0,
        tracks_inventory: row.get::<_, i64>(20)? != 0,
    })
}

pub fn list_items(
    conn: &Connection,
    company_id: i64,
    query: Option<&str>,
    include_inactive: bool,
) -> AppResult<Vec<Item>> {
    let mut clauses: Vec<&str> = vec!["i.company_id = ?"];
    let mut values: Vec<SqlValue> = vec![company_id.into()];

    if !include_inactive {
        clauses.push("i.is_active = 1");
    }
    if let Some(query) = query {
        let pattern = format!("%{}%", query.to_lowercase());
        clauses.push(
            "(lower(i.name) LIKE ? OR lower(COALESCE(i.sku, '')) LIKE ? OR lower(COALESCE(i.hsn_sac, '')) LIKE ? OR lower(COALESCE(sg.name, '')) LIKE ?)",
        );
        values.push(pattern.clone().into());
        values.push(pattern.clone().into());
        values.push(pattern.clone().into());
        values.push(pattern.into());
    }

    let sql = format!(
        "{ITEM_SELECT} WHERE {} ORDER BY i.name COLLATE NOCASE",
        clauses.join(" AND ")
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(values), map_item)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row?);
    }
    Ok(items)
}

pub fn find_item(conn: &Connection, company_id: i64, id: i64) -> AppResult<Option<Item>> {
    let sql = format!("{ITEM_SELECT} WHERE i.company_id = ?1 AND i.id = ?2");
    Ok(conn.query_row(&sql, params![company_id, id], map_item).optional()?)
}

pub struct NewItem {
    pub name: String,
    pub sku: Option<String>,
    pub hsn_sac: Option<String>,
    pub uom_id: Option<i64>,
    pub stock_group_id: Option<i64>,
    pub gst_rate_bps: i64,
    pub cess_rate_bps: i64,
    pub is_service: bool,
    pub tracks_inventory: bool,
    pub sale_price_minor: i64,
    pub purchase_price_minor: i64,
    pub sale_price_includes_tax: bool,
    pub purchase_price_includes_tax: bool,
    pub opening_qty_e4: i64,
    pub opening_rate_minor: i64,
    pub reorder_level_e4: i64,
    pub created_by: Option<i64>,
}

pub fn insert_item(conn: &Connection, company_id: i64, input: &NewItem) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO items (company_id, name, sku, hsn_sac, uom_id, stock_group_id,
           gst_rate_bps, cess_rate_bps, is_service, tracks_inventory, sale_price_minor,
           purchase_price_minor, sale_price_includes_tax, purchase_price_includes_tax,
           opening_qty_e4, opening_rate_minor, reorder_level_e4, created_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            company_id,
            input.name,
            input.sku,
            input.hsn_sac,
            input.uom_id,
            input.stock_group_id,
            input.gst_rate_bps,
            input.cess_rate_bps,
            i64::from(input.is_service),
            i64::from(input.tracks_inventory),
            input.sale_price_minor,
            input.purchase_price_minor,
            i64::from(input.sale_price_includes_tax),
            i64::from(input.purchase_price_includes_tax),
            input.opening_qty_e4,
            input.opening_rate_minor,
            input.reorder_level_e4,
            input.created_by
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Patch semantics: `None` keeps the stored value, `Some(None)` clears it.
#[derive(Default)]
pub struct ItemPatch {
    pub name: Option<String>,
    pub sku: Option<Option<String>>,
    pub hsn_sac: Option<Option<String>>,
    pub uom_id: Option<Option<i64>>,
    pub stock_group_id: Option<Option<i64>>,
    pub gst_rate_bps: Option<i64>,
    pub cess_rate_bps: Option<i64>,
    pub is_service: Option<bool>,
    pub tracks_inventory: Option<bool>,
    pub sale_price_minor: Option<i64>,
    pub purchase_price_minor: Option<i64>,
    pub sale_price_includes_tax: Option<bool>,
    pub purchase_price_includes_tax: Option<bool>,
    pub opening_qty_e4: Option<i64>,
    pub opening_rate_minor: Option<i64>,
    pub reorder_level_e4: Option<i64>,
}

pub fn update_item(
    conn: &Connection,
    company_id: i64,
    id: i64,
    patch: &ItemPatch,
) -> AppResult<Option<Item>> {
    if patch.opening_qty_e4.is_some() || patch.opening_rate_minor.is_some() {
        let has_stock = conn
            .query_row(
                "SELECT 1 FROM stock_movements WHERE company_id = ?1 AND item_id = ?2 LIMIT 1",
                params![company_id, id],
                |_| Ok(()),
            )
            .optional()?;
        if has_stock.is_some() {
            return Err(AppError::internal(
                "Opening stock cannot change after the item has movements",
            ));
        }
    }

    let mut sets: Vec<&str> = vec!["updated_at = datetime('now')"];
    let mut values: Vec<SqlValue> = Vec::new();

    if let Some(name) = &patch.name {
        sets.push("name = ?");
        values.push(name.clone().into());
    }
    if let Some(sku) = &patch.sku {
        sets.push("sku = ?");
        values.push(sku.clone().into());
    }
    if let Some(hsn_sac) = &patch.hsn_sac {
        sets.push("hsn_sac = ?");
        values.push(hsn_sac.clone().into());
    }
    if let Some(uom_id) = &patch.uom_id {
        sets.push("uom_id = ?");
        values.push(uom_id.clone().into());
    }
    if let Some(stock_group_id) = &patch.stock_group_id {
        sets.push("stock_group_id = ?");
        values.push(stock_group_id.clone().into());
    }
    if let Some(gst_rate_bps) = patch.gst_rate_bps {
        sets.push("gst_rate_bps = ?");
        values.push(gst_rate_bps.into());
    }
    if let Some(cess_rate_bps) = patch.cess_rate_bps {
        sets.push("cess_rate_bps = ?");
        values.push(cess_rate_bps.into());
    }
    if let Some(is_service) = patch.is_service {
        sets.push("is_service = ?");
        values.push(i64::from(is_service).into());
        if is_service {
            // A service never holds stock, whatever the request asked for.
            sets.push("tracks_inventory = 0");
        }
    }
    if patch.is_service != Some(true) {
        if let Some(tracks_inventory) = patch.tracks_inventory {
            sets.push("tracks_inventory = ?");
            values.push(i64::from(tracks_inventory).into());
        }
    }
    if let Some(sale_price_minor) = patch.sale_price_minor {
        sets.push("sale_price_minor = ?");
        values.push(sale_price_minor.into());
    }
    if let Some(purchase_price_minor) = patch.purchase_price_minor {
        sets.push("purchase_price_minor = ?");
        values.push(purchase_price_minor.into());
    }
    if let Some(sale_price_includes_tax) = patch.sale_price_includes_tax {
        sets.push("sale_price_includes_tax = ?");
        values.push(i64::from(sale_price_includes_tax).into());
    }
    if let Some(purchase_price_includes_tax) = patch.purchase_price_includes_tax {
        sets.push("purchase_price_includes_tax = ?");
        values.push(i64::from(purchase_price_includes_tax).into());
    }
    if let Some(opening_qty_e4) = patch.opening_qty_e4 {
        sets.push("opening_qty_e4 = ?");
        values.push(opening_qty_e4.into());
    }
    if let Some(opening_rate_minor) = patch.opening_rate_minor {
        sets.push("opening_rate_minor = ?");
        values.push(opening_rate_minor.into());
    }
    if let Some(reorder_level_e4) = patch.reorder_level_e4 {
        sets.push("reorder_level_e4 = ?");
        values.push(reorder_level_e4.into());
    }

    let sql = format!("UPDATE items SET {} WHERE company_id = ? AND id = ?", sets.join(", "));
    values.push(company_id.into());
    values.push(id.into());
    conn.execute(&sql, params_from_iter(values))?;

    find_item(conn, company_id, id)
}

pub fn set_item_active(conn: &Connection, company_id: i64, id: i64, active: bool) -> AppResult<()> {
    conn.execute(
        "UPDATE items SET is_active = ?1 WHERE company_id = ?2 AND id = ?3",
        params![i64::from(active), company_id, id],
    )?;
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Accounts                                                                    */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct Account {
    pub id: i64,
    pub name: String,
    pub group_name: String,
    pub account_type: String,
    pub system_key: Option<String>,
    pub is_system: bool,
    pub is_active: bool,
    pub balance_minor: i64,
}

impl Account {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "groupName": self.group_name,
            "type": self.account_type,
            "systemKey": self.system_key,
            "isSystem": self.is_system,
            "isActive": self.is_active,
            "balanceMinor": self.balance_minor
        })
    }
}

/// The deepest group a user may create or move into. Tally trees are shallow;
/// a deeper tree is a data-quality problem, not a feature.
pub const MAX_ACCOUNT_GROUP_DEPTH: i64 = 6;

/// Read-side safety bound. Writes enforce MAX_ACCOUNT_GROUP_DEPTH; this only
/// prevents a corrupt cycle from looping forever.
const READ_DEPTH_GUARD: i64 = 64;

#[derive(Debug, Clone)]
pub struct AccountGroup {
    pub id: i64,
    pub name: String,
    pub parent_id: Option<i64>,
    pub nature: String,
    pub sort_order: i64,
    pub is_system: bool,
    pub is_active: bool,
    pub depth: i64,
    pub account_count: i64,
    pub child_count: i64,
}

impl AccountGroup {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "parentId": self.parent_id,
            "nature": self.nature,
            "sortOrder": self.sort_order,
            "isSystem": self.is_system,
            "isActive": self.is_active,
            "depth": self.depth,
            "accountCount": self.account_count,
            "childCount": self.child_count
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct AccountGroupPatch {
    pub name: Option<String>,
    /// `Some(None)` moves the group to the root.
    pub parent_id: Option<Option<i64>>,
    pub sort_order: Option<i64>,
    pub is_active: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct AccountGroupUsage {
    pub accounts: i64,
    pub children: i64,
    pub subtree_accounts: i64,
}

impl AccountGroupUsage {
    pub fn to_json(&self) -> Value {
        json!({
            "accounts": self.accounts,
            "children": self.children,
            "subtreeAccounts": self.subtree_accounts
        })
    }
}

const ACCOUNT_GROUP_TREE_SQL: &str = "
WITH RECURSIVE tree(
  id, name, parent_id, nature, sort_order, is_system, is_active, depth, sort_path
) AS (
  SELECT id, name, parent_id, nature, sort_order, is_system, is_active, 0,
         printf('%08d.%08d', sort_order, id)
  FROM account_groups
  WHERE company_id = ?1 AND parent_id IS NULL

  UNION ALL

  SELECT g.id, g.name, g.parent_id, g.nature, g.sort_order, g.is_system,
         g.is_active, t.depth + 1,
         t.sort_path || '.' || printf('%08d.%08d', g.sort_order, g.id)
  FROM tree t
  CROSS JOIN account_groups g ON g.parent_id = t.id AND g.company_id = ?1
  WHERE t.depth < ?2
)
SELECT t.id, t.name, t.parent_id, t.nature, t.sort_order, t.is_system,
       t.is_active, t.depth,
       (SELECT COUNT(*) FROM accounts a
         WHERE a.company_id = ?1 AND a.group_id = t.id) AS account_count,
       (SELECT COUNT(*) FROM account_groups c
         WHERE c.company_id = ?1 AND c.parent_id = t.id) AS child_count
FROM tree t
ORDER BY t.sort_path, t.name COLLATE NOCASE";

const ACCOUNT_GROUP_ROW_SQL: &str = "
SELECT id, name, parent_id, nature, sort_order, is_system, is_active, 0, 0, 0
FROM account_groups
WHERE company_id = ?1 AND id = ?2";

fn map_account_group(row: &rusqlite::Row<'_>) -> rusqlite::Result<AccountGroup> {
    Ok(AccountGroup {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        nature: row.get(3)?,
        sort_order: row.get(4)?,
        is_system: row.get::<_, i64>(5)? != 0,
        is_active: row.get::<_, i64>(6)? != 0,
        depth: row.get(7)?,
        account_count: row.get(8)?,
        child_count: row.get(9)?,
    })
}

pub fn list_account_groups(conn: &Connection, company_id: i64) -> AppResult<Vec<AccountGroup>> {
    let mut stmt = conn.prepare(ACCOUNT_GROUP_TREE_SQL)?;
    let rows = stmt.query_map(params![company_id, READ_DEPTH_GUARD], map_account_group)?;
    let mut groups = Vec::new();
    for row in rows {
        groups.push(row?);
    }
    Ok(groups)
}

pub fn find_account_group(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<Option<AccountGroup>> {
    let mut stmt = conn.prepare(ACCOUNT_GROUP_ROW_SQL)?;
    let row = stmt
        .query_row(params![company_id, id], map_account_group)
        .optional()?;
    Ok(row)
}

pub fn find_account_group_by_name(
    conn: &Connection,
    company_id: i64,
    name: &str,
    exclude_id: Option<i64>,
) -> AppResult<Option<AccountGroup>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, parent_id, nature, sort_order, is_system, is_active, 0, 0, 0
         FROM account_groups
         WHERE company_id = ?1 AND name = ?2
           AND (?3 IS NULL OR id <> ?3)
         LIMIT 1",
    )?;
    let row = stmt
        .query_row(params![company_id, name, exclude_id], map_account_group)
        .optional()?;
    Ok(row)
}

fn next_sort_order(
    conn: &Connection,
    company_id: i64,
    parent_id: Option<i64>,
) -> AppResult<i64> {
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), 0) + 1
         FROM account_groups
         WHERE company_id = ?1
           AND ((parent_id IS NULL AND ?2 IS NULL) OR parent_id = ?2)",
        params![company_id, parent_id],
        |row| row.get(0),
    )?;
    Ok(next)
}

pub fn account_group_depth(conn: &Connection, company_id: i64, id: i64) -> AppResult<i64> {
    let depth: i64 = conn.query_row(
        "WITH RECURSIVE ancestors(id, parent_id, depth) AS (
           SELECT id, parent_id, 0
           FROM account_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, g.parent_id, a.depth + 1
           FROM account_groups g
           JOIN ancestors a ON g.id = a.parent_id
           WHERE g.company_id = ?1 AND a.depth < ?3
         )
         SELECT COALESCE(MAX(depth), 0) FROM ancestors",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(depth)
}

pub fn account_group_subtree_height(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<i64> {
    let height: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM account_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM account_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT COALESCE(MAX(depth), 0) FROM subtree",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(height)
}

pub fn account_group_is_descendant(
    conn: &Connection,
    company_id: i64,
    ancestor_id: i64,
    candidate_id: i64,
) -> AppResult<bool> {
    let exists: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM account_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM account_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?4
         )
         SELECT EXISTS(SELECT 1 FROM subtree WHERE id = ?3)",
        params![company_id, ancestor_id, candidate_id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

pub fn account_group_subtree_ids(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM account_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM account_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT id FROM subtree ORDER BY depth, id",
    )?;
    let rows = stmt.query_map(params![company_id, id, READ_DEPTH_GUARD], |row| row.get(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

pub fn account_group_usage(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<AccountGroupUsage> {
    let accounts: i64 = conn.query_row(
        "SELECT COUNT(*) FROM accounts WHERE company_id = ?1 AND group_id = ?2",
        params![company_id, id],
        |row| row.get(0),
    )?;
    let children: i64 = conn.query_row(
        "SELECT COUNT(*) FROM account_groups WHERE company_id = ?1 AND parent_id = ?2",
        params![company_id, id],
        |row| row.get(0),
    )?;
    let subtree_accounts: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM account_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM account_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT COUNT(*)
         FROM accounts a JOIN subtree s ON a.group_id = s.id
         WHERE a.company_id = ?1",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(AccountGroupUsage { accounts, children, subtree_accounts })
}

pub fn insert_account_group(
    conn: &Connection,
    company_id: i64,
    name: &str,
    parent_id: Option<i64>,
    nature: Option<&str>,
    sort_order: Option<i64>,
) -> AppResult<i64> {
    if find_account_group_by_name(conn, company_id, name, None)?.is_some() {
        return Err(AppError::validation(format!(
            "\"{name}\" already exists in this company"
        )));
    }

    let parent = match parent_id {
        Some(id) => Some(
            find_account_group(conn, company_id, id)?
                .ok_or_else(|| AppError::validation("Parent group was not found"))?,
        ),
        None => None,
    };

    let inherited_nature = match &parent {
        Some(parent) => parent.nature.clone(),
        None => nature
            .map(str::to_string)
            .ok_or_else(|| AppError::validation("Choose a nature for a primary group"))?,
    };

    if let Some(parent) = &parent {
        let depth = account_group_depth(conn, company_id, parent.id)? + 1;
        if depth > MAX_ACCOUNT_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_ACCOUNT_GROUP_DEPTH} levels deep"
            )));
        }
    }

    let sort_order = sort_order.unwrap_or(next_sort_order(conn, company_id, parent_id)?);

    conn.execute(
        "INSERT INTO account_groups
           (company_id, name, parent_id, nature, sort_order, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))",
        params![company_id, name, parent_id, inherited_nature, sort_order],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn update_account_group(
    conn: &Connection,
    company_id: i64,
    id: i64,
    patch: &AccountGroupPatch,
) -> AppResult<AccountGroup> {
    let current = find_account_group(conn, company_id, id)?
        .ok_or_else(|| AppError::not_found("Account group was not found"))?;

    if current.is_system {
        return Err(AppError::validation("Primary groups cannot be changed"));
    }

    let next_name = patch.name.clone().unwrap_or_else(|| current.name.clone());
    if next_name != current.name
        && find_account_group_by_name(conn, company_id, &next_name, Some(id))?.is_some()
    {
        return Err(AppError::validation(format!(
            "\"{next_name}\" already exists in this company"
        )));
    }

    let next_parent = patch.parent_id.unwrap_or(current.parent_id);
    let next_sort = patch.sort_order.unwrap_or(current.sort_order);
    let next_active = patch.is_active.unwrap_or(current.is_active);

    if next_parent == Some(id) {
        return Err(AppError::validation("A group cannot be its own parent"));
    }

    let mut next_nature = current.nature.clone();
    if let Some(parent_id) = next_parent {
        let parent = find_account_group(conn, company_id, parent_id)?
            .ok_or_else(|| AppError::validation("Parent group was not found"))?;

        if account_group_is_descendant(conn, company_id, id, parent_id)? {
            return Err(AppError::validation(
                "A group cannot move inside itself or its descendants",
            ));
        }

        let parent_depth = account_group_depth(conn, company_id, parent.id)?;
        let height = account_group_subtree_height(conn, company_id, id)?;
        if parent_depth + 1 + height > MAX_ACCOUNT_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_ACCOUNT_GROUP_DEPTH} levels deep"
            )));
        }

        if parent.nature != current.nature {
            let usage = account_group_usage(conn, company_id, id)?;
            if usage.subtree_accounts > 0 {
                return Err(AppError::validation(
                    "A group with accounts cannot move under a different nature",
                ));
            }
            next_nature = parent.nature;
        }
    } else {
        let height = account_group_subtree_height(conn, company_id, id)?;
        if height > MAX_ACCOUNT_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_ACCOUNT_GROUP_DEPTH} levels deep"
            )));
        }
    }

    if next_nature != current.nature {
        for descendant_id in account_group_subtree_ids(conn, company_id, id)? {
            conn.execute(
                "UPDATE account_groups
                 SET nature = ?1, updated_at = datetime('now')
                 WHERE company_id = ?2 AND id = ?3",
                params![next_nature, company_id, descendant_id],
            )?;
        }
    }

    conn.execute(
        "UPDATE account_groups
         SET name = ?1, parent_id = ?2, nature = ?3, sort_order = ?4,
             is_active = ?5, updated_at = datetime('now')
         WHERE company_id = ?6 AND id = ?7",
        params![
            next_name,
            next_parent,
            next_nature,
            next_sort,
            i64::from(next_active),
            company_id,
            id
        ],
    )?;

    find_account_group(conn, company_id, id)?
        .ok_or_else(|| AppError::internal("Updated group could not be read back"))
}

pub fn delete_account_group(conn: &Connection, company_id: i64, id: i64) -> AppResult<()> {
    let current = find_account_group(conn, company_id, id)?
        .ok_or_else(|| AppError::not_found("Account group was not found"))?;

    if current.is_system {
        return Err(AppError::validation("Primary groups cannot be deleted"));
    }

    let usage = account_group_usage(conn, company_id, id)?;
    if usage.accounts > 0 || usage.children > 0 {
        return Err(AppError::validation(format!(
            "This group is used by {} account(s) and {} subgroup(s)",
            usage.accounts, usage.children
        )));
    }

    conn.execute(
        "DELETE FROM account_groups WHERE company_id = ?1 AND id = ?2",
        params![company_id, id],
    )?;
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Stock groups                                                                */
/* -------------------------------------------------------------------------- */

/// The stock tree is as shallow as the account tree. One cap keeps both
/// pickers predictable.
pub const MAX_STOCK_GROUP_DEPTH: i64 = MAX_ACCOUNT_GROUP_DEPTH;

#[derive(Debug, Clone)]
pub struct StockGroup {
    pub id: i64,
    pub name: String,
    pub parent_id: Option<i64>,
    pub is_active: bool,
    pub depth: i64,
    pub item_count: i64,
    pub child_count: i64,
}

impl StockGroup {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "parentId": self.parent_id,
            "isActive": self.is_active,
            "depth": self.depth,
            "itemCount": self.item_count,
            "childCount": self.child_count
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct StockGroupPatch {
    pub name: Option<String>,
    /// `Some(None)` moves the group to the root.
    pub parent_id: Option<Option<i64>>,
    pub is_active: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct StockGroupUsage {
    pub items: i64,
    pub children: i64,
    pub subtree_items: i64,
}

impl StockGroupUsage {
    pub fn to_json(&self) -> Value {
        json!({
            "items": self.items,
            "children": self.children,
            "subtreeItems": self.subtree_items
        })
    }
}

/// `stock_groups` has no sort column, so siblings keep creation order. The id
/// path is stable and fixed width, which is all pre-order needs.
const STOCK_GROUP_TREE_SQL: &str = "
WITH RECURSIVE tree(id, name, parent_id, is_active, depth, sort_path) AS (
  SELECT id, name, parent_id, is_active, 0, printf('%08d', id)
  FROM stock_groups
  WHERE company_id = ?1 AND parent_id IS NULL

  UNION ALL

  SELECT g.id, g.name, g.parent_id, g.is_active, t.depth + 1,
         t.sort_path || '.' || printf('%08d', g.id)
  FROM tree t
  CROSS JOIN stock_groups g ON g.parent_id = t.id AND g.company_id = ?1
  WHERE t.depth < ?2
)
SELECT t.id, t.name, t.parent_id, t.is_active, t.depth,
       (SELECT COUNT(*) FROM items i
         WHERE i.company_id = ?1 AND i.stock_group_id = t.id) AS item_count,
       (SELECT COUNT(*) FROM stock_groups c
         WHERE c.company_id = ?1 AND c.parent_id = t.id) AS child_count
FROM tree t
ORDER BY t.sort_path";

const STOCK_GROUP_ROW_SQL: &str = "
SELECT id, name, parent_id, is_active, 0, 0, 0
FROM stock_groups
WHERE company_id = ?1 AND id = ?2";

fn map_stock_group(row: &rusqlite::Row<'_>) -> rusqlite::Result<StockGroup> {
    Ok(StockGroup {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        is_active: row.get::<_, i64>(3)? != 0,
        depth: row.get(4)?,
        item_count: row.get(5)?,
        child_count: row.get(6)?,
    })
}

pub fn list_stock_groups(conn: &Connection, company_id: i64) -> AppResult<Vec<StockGroup>> {
    let mut stmt = conn.prepare(STOCK_GROUP_TREE_SQL)?;
    let rows = stmt.query_map(params![company_id, READ_DEPTH_GUARD], map_stock_group)?;
    let mut groups = Vec::new();
    for row in rows {
        groups.push(row?);
    }
    Ok(groups)
}

pub fn find_stock_group(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<Option<StockGroup>> {
    let mut stmt = conn.prepare(STOCK_GROUP_ROW_SQL)?;
    let row = stmt
        .query_row(params![company_id, id], map_stock_group)
        .optional()?;
    Ok(row)
}

pub fn find_stock_group_by_name(
    conn: &Connection,
    company_id: i64,
    name: &str,
    exclude_id: Option<i64>,
) -> AppResult<Option<StockGroup>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, parent_id, is_active, 0, 0, 0
         FROM stock_groups
         WHERE company_id = ?1 AND name = ?2
           AND (?3 IS NULL OR id <> ?3)
         LIMIT 1",
    )?;
    let row = stmt
        .query_row(params![company_id, name, exclude_id], map_stock_group)
        .optional()?;
    Ok(row)
}

pub fn stock_group_depth(conn: &Connection, company_id: i64, id: i64) -> AppResult<i64> {
    let depth: i64 = conn.query_row(
        "WITH RECURSIVE ancestors(id, parent_id, depth) AS (
           SELECT id, parent_id, 0
           FROM stock_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, g.parent_id, a.depth + 1
           FROM stock_groups g
           JOIN ancestors a ON g.id = a.parent_id
           WHERE g.company_id = ?1 AND a.depth < ?3
         )
         SELECT COALESCE(MAX(depth), 0) FROM ancestors",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(depth)
}

pub fn stock_group_subtree_height(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<i64> {
    let height: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM stock_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM stock_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT COALESCE(MAX(depth), 0) FROM subtree",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(height)
}

pub fn stock_group_is_descendant(
    conn: &Connection,
    company_id: i64,
    ancestor_id: i64,
    candidate_id: i64,
) -> AppResult<bool> {
    let exists: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM stock_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM stock_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?4
         )
         SELECT EXISTS(SELECT 1 FROM subtree WHERE id = ?3)",
        params![company_id, ancestor_id, candidate_id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(exists != 0)
}

pub fn stock_group_subtree_ids(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<Vec<i64>> {
    let mut stmt = conn.prepare(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM stock_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM stock_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT id FROM subtree ORDER BY depth, id",
    )?;
    let rows = stmt.query_map(params![company_id, id, READ_DEPTH_GUARD], |row| row.get(0))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row?);
    }
    Ok(ids)
}

pub fn stock_group_usage(
    conn: &Connection,
    company_id: i64,
    id: i64,
) -> AppResult<StockGroupUsage> {
    let items: i64 = conn.query_row(
        "SELECT COUNT(*) FROM items WHERE company_id = ?1 AND stock_group_id = ?2",
        params![company_id, id],
        |row| row.get(0),
    )?;
    let children: i64 = conn.query_row(
        "SELECT COUNT(*) FROM stock_groups WHERE company_id = ?1 AND parent_id = ?2",
        params![company_id, id],
        |row| row.get(0),
    )?;
    let subtree_items: i64 = conn.query_row(
        "WITH RECURSIVE subtree(id, depth) AS (
           SELECT id, 0
           FROM stock_groups
           WHERE company_id = ?1 AND id = ?2
           UNION ALL
           SELECT g.id, s.depth + 1
           FROM stock_groups g
           JOIN subtree s ON g.parent_id = s.id
           WHERE g.company_id = ?1 AND s.depth < ?3
         )
         SELECT COUNT(*)
         FROM items i JOIN subtree s ON i.stock_group_id = s.id
         WHERE i.company_id = ?1",
        params![company_id, id, READ_DEPTH_GUARD],
        |row| row.get(0),
    )?;
    Ok(StockGroupUsage { items, children, subtree_items })
}

pub fn insert_stock_group(
    conn: &Connection,
    company_id: i64,
    name: &str,
    parent_id: Option<i64>,
) -> AppResult<i64> {
    if find_stock_group_by_name(conn, company_id, name, None)?.is_some() {
        return Err(AppError::validation(format!(
            "\"{name}\" already exists in this company"
        )));
    }

    if let Some(parent_id) = parent_id {
        let parent = find_stock_group(conn, company_id, parent_id)?
            .ok_or_else(|| AppError::validation("Parent group was not found"))?;
        let depth = stock_group_depth(conn, company_id, parent.id)? + 1;
        if depth > MAX_STOCK_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_STOCK_GROUP_DEPTH} levels deep"
            )));
        }
    }

    conn.execute(
        "INSERT INTO stock_groups (company_id, name, parent_id) VALUES (?1, ?2, ?3)",
        params![company_id, name, parent_id],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn update_stock_group(
    conn: &Connection,
    company_id: i64,
    id: i64,
    patch: &StockGroupPatch,
) -> AppResult<StockGroup> {
    let current = find_stock_group(conn, company_id, id)?
        .ok_or_else(|| AppError::not_found("Stock group was not found"))?;

    let next_name = patch.name.clone().unwrap_or_else(|| current.name.clone());
    if next_name != current.name
        && find_stock_group_by_name(conn, company_id, &next_name, Some(id))?.is_some()
    {
        return Err(AppError::validation(format!(
            "\"{next_name}\" already exists in this company"
        )));
    }

    let next_parent = patch.parent_id.unwrap_or(current.parent_id);
    let next_active = patch.is_active.unwrap_or(current.is_active);

    if next_parent == Some(id) {
        return Err(AppError::validation("A group cannot be its own parent"));
    }

    if let Some(parent_id) = next_parent {
        let parent = find_stock_group(conn, company_id, parent_id)?
            .ok_or_else(|| AppError::validation("Parent group was not found"))?;

        if stock_group_is_descendant(conn, company_id, id, parent_id)? {
            return Err(AppError::validation(
                "A group cannot move inside itself or its descendants",
            ));
        }

        let parent_depth = stock_group_depth(conn, company_id, parent.id)?;
        let height = stock_group_subtree_height(conn, company_id, id)?;
        if parent_depth + 1 + height > MAX_STOCK_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_STOCK_GROUP_DEPTH} levels deep"
            )));
        }
    } else {
        let height = stock_group_subtree_height(conn, company_id, id)?;
        if height > MAX_STOCK_GROUP_DEPTH {
            return Err(AppError::validation(format!(
                "Groups can be nested {MAX_STOCK_GROUP_DEPTH} levels deep"
            )));
        }
    }

    conn.execute(
        "UPDATE stock_groups SET name = ?1, parent_id = ?2, is_active = ?3
         WHERE company_id = ?4 AND id = ?5",
        params![next_name, next_parent, i64::from(next_active), company_id, id],
    )?;

    find_stock_group(conn, company_id, id)?
        .ok_or_else(|| AppError::internal("Updated group could not be read back"))
}

pub fn delete_stock_group(conn: &Connection, company_id: i64, id: i64) -> AppResult<()> {
    find_stock_group(conn, company_id, id)?
        .ok_or_else(|| AppError::not_found("Stock group was not found"))?;

    let usage = stock_group_usage(conn, company_id, id)?;
    if usage.items > 0 || usage.children > 0 {
        return Err(AppError::validation(format!(
            "This group is used by {} item(s) and {} subgroup(s)",
            usage.items, usage.children
        )));
    }

    conn.execute(
        "DELETE FROM stock_groups WHERE company_id = ?1 AND id = ?2",
        params![company_id, id],
    )?;
    Ok(())
}

const ACCOUNT_SELECT: &str = "SELECT a.id, a.name, g.name AS group_name, a.type, a.system_key,
       a.is_system, a.is_active,
       COALESCE((
         SELECT SUM(l.debit_minor - l.credit_minor)
         FROM ledger_lines l
         JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
         WHERE l.account_id = a.id AND l.company_id = a.company_id
       ), 0) AS balance_minor
     FROM accounts a
     JOIN account_groups g ON g.id = a.group_id";

fn map_account(row: &rusqlite::Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account {
        id: row.get(0)?,
        name: row.get(1)?,
        group_name: row.get(2)?,
        account_type: row.get(3)?,
        system_key: row.get(4)?,
        is_system: row.get::<_, i64>(5)? != 0,
        is_active: row.get::<_, i64>(6)? != 0,
        balance_minor: row.get(7)?,
    })
}

pub fn list_accounts(
    conn: &Connection,
    company_id: i64,
    include_inactive: bool,
) -> AppResult<Vec<Account>> {
    let filter = if include_inactive { "" } else { " AND a.is_active = 1" };
    let sql = format!(
        "{ACCOUNT_SELECT} WHERE a.company_id = ?1{filter} ORDER BY g.sort_order, a.name COLLATE NOCASE"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![company_id], map_account)?;
    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(row?);
    }
    Ok(accounts)
}

pub fn insert_account(
    conn: &Connection,
    company_id: i64,
    group_id: i64,
    name: &str,
    account_type: &str,
    opening_balance_minor: i64,
    opening_balance_side: &str,
) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO accounts (company_id, group_id, name, type, opening_balance_minor,
           opening_balance_side)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            company_id,
            group_id,
            name,
            account_type,
            opening_balance_minor,
            opening_balance_side
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

pub fn set_account_active(
    conn: &Connection,
    company_id: i64,
    id: i64,
    active: bool,
) -> AppResult<()> {
    conn.execute(
        "UPDATE accounts SET is_active = ?1 WHERE company_id = ?2 AND id = ?3",
        params![i64::from(active), company_id, id],
    )?;
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Units                                                                       */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct Unit {
    pub id: i64,
    pub name: String,
    pub symbol: String,
    pub decimals: i64,
    pub is_system: bool,
    pub is_active: bool,
    pub usage_count: i64,
}

impl Unit {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "symbol": self.symbol,
            "decimals": self.decimals,
            "isSystem": self.is_system,
            "isActive": self.is_active,
            "usageCount": self.usage_count
        })
    }
}

const UNIT_SELECT: &str = "SELECT u.id, u.name, u.symbol, u.decimals, u.is_system, u.is_active,
       (SELECT COUNT(*) FROM items i
         WHERE i.company_id = u.company_id AND i.uom_id = u.id) AS usage_count
     FROM units u";

fn map_unit(row: &rusqlite::Row<'_>) -> rusqlite::Result<Unit> {
    Ok(Unit {
        id: row.get(0)?,
        name: row.get(1)?,
        symbol: row.get(2)?,
        decimals: row.get(3)?,
        is_system: row.get::<_, i64>(4)? != 0,
        is_active: row.get::<_, i64>(5)? != 0,
        usage_count: row.get(6)?,
    })
}

pub fn list_units(
    conn: &Connection,
    company_id: i64,
    include_inactive: bool,
) -> AppResult<Vec<Unit>> {
    let filter = if include_inactive { "" } else { " AND u.is_active = 1" };
    let sql = format!(
        "{UNIT_SELECT} WHERE u.company_id = ?1{filter} ORDER BY u.name COLLATE NOCASE, u.id"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![company_id], map_unit)?;
    let mut units = Vec::new();
    for row in rows {
        units.push(row?);
    }
    Ok(units)
}

pub fn find_unit(conn: &Connection, company_id: i64, id: i64) -> AppResult<Option<Unit>> {
    let sql = format!("{UNIT_SELECT} WHERE u.company_id = ?1 AND u.id = ?2");
    Ok(conn.query_row(&sql, params![company_id, id], map_unit).optional()?)
}

/// Case-insensitive duplicate check across both the label and the symbol.
pub fn find_unit_by_name_or_symbol(
    conn: &Connection,
    company_id: i64,
    name: &str,
    symbol: &str,
    exclude_id: Option<i64>,
) -> AppResult<Option<Unit>> {
    let exclude = if exclude_id.is_some() { " AND u.id != ?4" } else { "" };
    let sql = format!(
        "{UNIT_SELECT}
         WHERE u.company_id = ?1
           AND (u.name = ?2 COLLATE NOCASE OR u.symbol = ?3 COLLATE NOCASE){exclude}
         LIMIT 1"
    );
    let found = match exclude_id {
        Some(id) => conn
            .query_row(&sql, params![company_id, name, symbol, id], map_unit)
            .optional()?,
        None => conn
            .query_row(&sql, params![company_id, name, symbol], map_unit)
            .optional()?,
    };
    Ok(found)
}

pub fn insert_unit(
    conn: &Connection,
    company_id: i64,
    name: &str,
    symbol: &str,
    decimals: i64,
) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO units (company_id, name, symbol, decimals) VALUES (?1, ?2, ?3, ?4)",
        params![company_id, name, symbol, decimals],
    )?;
    Ok(conn.last_insert_rowid())
}

#[derive(Default)]
pub struct UnitPatch {
    pub name: Option<String>,
    pub symbol: Option<String>,
    pub decimals: Option<i64>,
    pub is_active: Option<bool>,
}

pub fn update_unit(
    conn: &Connection,
    company_id: i64,
    id: i64,
    patch: &UnitPatch,
) -> AppResult<Option<Unit>> {
    let mut sets: Vec<&str> = Vec::new();
    let mut values: Vec<SqlValue> = Vec::new();

    if let Some(name) = &patch.name {
        sets.push("name = ?");
        values.push(name.clone().into());
    }
    if let Some(symbol) = &patch.symbol {
        sets.push("symbol = ?");
        values.push(symbol.clone().into());
    }
    if let Some(decimals) = patch.decimals {
        sets.push("decimals = ?");
        values.push(decimals.into());
    }
    if let Some(is_active) = patch.is_active {
        sets.push("is_active = ?");
        values.push(i64::from(is_active).into());
    }

    if !sets.is_empty() {
        let sql = format!("UPDATE units SET {} WHERE company_id = ? AND id = ?", sets.join(", "));
        values.push(company_id.into());
        values.push(id.into());
        conn.execute(&sql, params_from_iter(values))?;
    }

    find_unit(conn, company_id, id)
}

/* -------------------------------------------------------------------------- */
/* Tax rates                                                                   */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct TaxRate {
    pub id: i64,
    pub gst_rate_bps: i64,
    pub cess_rate_bps: i64,
    pub description: Option<String>,
    pub effective_from: String,
    pub effective_to: Option<String>,
    pub is_current: bool,
}

impl TaxRate {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "gstRateBps": self.gst_rate_bps,
            "cessRateBps": self.cess_rate_bps,
            "description": self.description,
            "effectiveFrom": self.effective_from,
            "effectiveTo": self.effective_to,
            "isCurrent": self.is_current
        })
    }
}

const TAX_RATE_SELECT: &str = "SELECT id, gst_rate_bps, cess_rate_bps, description, effective_from,
       effective_to
     FROM tax_rates";

fn map_tax_rate(row: &rusqlite::Row<'_>, as_of: &str) -> rusqlite::Result<TaxRate> {
    let effective_from: String = row.get(4)?;
    let effective_to: Option<String> = row.get(5)?;
    let is_current = effective_from.as_str() <= as_of
        && effective_to.as_deref().map(|end| end >= as_of).unwrap_or(true);
    Ok(TaxRate {
        id: row.get(0)?,
        gst_rate_bps: row.get(1)?,
        cess_rate_bps: row.get(2)?,
        description: row.get(3)?,
        effective_from,
        effective_to,
        is_current,
    })
}

/// Current rows by default; `include_history` returns ended and future
/// revisions too.
pub fn list_tax_rates(
    conn: &Connection,
    company_id: i64,
    as_of: &str,
    include_history: bool,
) -> AppResult<Vec<TaxRate>> {
    let filter = if include_history {
        ""
    } else {
        " AND effective_from <= ?2 AND (effective_to IS NULL OR effective_to >= ?2)"
    };
    let sql = format!(
        "{TAX_RATE_SELECT}
         WHERE company_id = ?1{filter}
         ORDER BY effective_from DESC, gst_rate_bps DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rates = Vec::new();
    if include_history {
        let rows = stmt.query_map(params![company_id], |row| map_tax_rate(row, as_of))?;
        for row in rows {
            rates.push(row?);
        }
    } else {
        let rows = stmt.query_map(params![company_id, as_of], |row| map_tax_rate(row, as_of))?;
        for row in rows {
            rates.push(row?);
        }
    }
    Ok(rates)
}

pub fn find_tax_rate(
    conn: &Connection,
    company_id: i64,
    id: i64,
    as_of: &str,
) -> AppResult<Option<TaxRate>> {
    let sql = format!("{TAX_RATE_SELECT} WHERE company_id = ?1 AND id = ?2");
    Ok(conn
        .query_row(&sql, params![company_id, id], |row| map_tax_rate(row, as_of))
        .optional()?)
}

/// Finds a date-range collision for the same GST/cess combination. Ranges are
/// inclusive at both ends, so touching rows must be separated by one day.
pub fn find_overlapping(
    conn: &Connection,
    company_id: i64,
    gst_rate_bps: i64,
    cess_rate_bps: i64,
    effective_from: &str,
    effective_to: Option<&str>,
    exclude_id: Option<i64>,
) -> AppResult<Option<TaxRate>> {
    let upper_bound = effective_to.unwrap_or("9999-12-31");
    let exclude = if exclude_id.is_some() { " AND id != ?6" } else { "" };
    let sql = format!(
        "{TAX_RATE_SELECT}
         WHERE company_id = ?1 AND gst_rate_bps = ?2 AND cess_rate_bps = ?3
           AND effective_from <= ?4
           AND (effective_to IS NULL OR effective_to >= ?5){exclude}
         LIMIT 1"
    );
    let found = match exclude_id {
        Some(id) => conn
            .query_row(
                &sql,
                params![company_id, gst_rate_bps, cess_rate_bps, upper_bound, effective_from, id],
                |row| map_tax_rate(row, effective_from),
            )
            .optional()?,
        None => conn
            .query_row(
                &sql,
                params![company_id, gst_rate_bps, cess_rate_bps, upper_bound, effective_from],
                |row| map_tax_rate(row, effective_from),
            )
            .optional()?,
    };
    Ok(found)
}

pub struct NewTaxRate {
    pub gst_rate_bps: i64,
    pub cess_rate_bps: i64,
    pub description: String,
    pub effective_from: String,
}

pub fn insert_tax_rate(
    conn: &Connection,
    company_id: i64,
    input: &NewTaxRate,
) -> AppResult<TaxRate> {
    conn.execute(
        "INSERT INTO tax_rates (company_id, gst_rate_bps, cess_rate_bps, description, effective_from)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            company_id,
            input.gst_rate_bps,
            input.cess_rate_bps,
            input.description,
            input.effective_from
        ],
    )?;
    let id = conn.last_insert_rowid();
    find_tax_rate(conn, company_id, id, &input.effective_from)?
        .ok_or_else(|| AppError::internal("Tax rate could not be created"))
}

pub fn set_effective_to(
    conn: &Connection,
    company_id: i64,
    id: i64,
    effective_to: &str,
) -> AppResult<()> {
    conn.execute(
        "UPDATE tax_rates SET effective_to = ?1 WHERE company_id = ?2 AND id = ?3",
        params![effective_to, company_id, id],
    )?;
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Godowns                                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
pub struct Godown {
    pub id: i64,
    pub name: String,
}

impl Godown {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "name": self.name })
    }
}

pub fn list_godowns(conn: &Connection, company_id: i64) -> AppResult<Vec<Godown>> {
    let mut stmt = conn.prepare("SELECT id, name FROM godowns WHERE company_id = ?1 ORDER BY id")?;
    let rows =
        stmt.query_map(params![company_id], |row| Ok(Godown { id: row.get(0)?, name: row.get(1)? }))?;
    let mut godowns = Vec::new();
    for row in rows {
        godowns.push(row?);
    }
    Ok(godowns)
}
