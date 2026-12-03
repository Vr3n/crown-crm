//! Account group roll-up in the statements.
//!
//! Builds a three-level chart of accounts, then reads the trial balance and the
//! P&L through the RPC dispatcher. Every figure is asserted against the flat
//! query the reports used before the tree existed, so the tree is proven not to
//! change a single paisa.

mod common;

use common::{rows, Harness};
use rusqlite::params;
use serde_json::{json, Value};

fn create_group(app: &mut Harness, name: &str, parent: Option<&Value>, sort: i64) -> Value {
    let mut payload = json!({ "name": name, "nature": "EXPENSE", "sortOrder": sort });
    if let Some(parent) = parent {
        payload["parentId"] = parent["id"].clone();
    }
    app.call("accounts:groupCreate", payload)
}

fn create_account(app: &mut Harness, name: &str, group: &Value, opening_minor: i64) -> Value {
    app.call(
        "accounts:create",
        json!({
            "name": name,
            "groupId": group["id"],
            "type": "EXPENSE",
            "openingBalanceMinor": opening_minor,
            "openingBalanceSide": "DEBIT"
        }),
    )
}

/// The flat trial balance as the report read it before the tree: one row per
/// account, opening balance folded into its own side. This is the figure the
/// tree has to reconcile to.
fn flat_totals(app: &Harness, company_id: i64) -> (i64, i64) {
    app.inner
        .conn
        .query_row(
            "SELECT COALESCE(SUM(debit_minor), 0), COALESCE(SUM(credit_minor), 0) FROM (
               SELECT
                 CASE WHEN a.opening_balance_side = 'DEBIT' THEN a.opening_balance_minor ELSE 0 END
                   + COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN l.debit_minor ELSE 0 END), 0)
                   AS debit_minor,
                 CASE WHEN a.opening_balance_side = 'CREDIT' THEN a.opening_balance_minor ELSE 0 END
                   + COALESCE(SUM(CASE WHEN v.id IS NOT NULL THEN l.credit_minor ELSE 0 END), 0)
                   AS credit_minor
               FROM accounts a
               LEFT JOIN ledger_lines l ON l.account_id = a.id
               LEFT JOIN vouchers v ON v.id = l.voucher_id AND v.status = 'POSTED'
               WHERE a.company_id = ?1
               GROUP BY a.id
             )",
            params![company_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("flat totals")
}

fn find<'a>(rows: &'a [Value], name: &str) -> &'a Value {
    rows.iter()
        .find(|row| row["name"] == json!(name))
        .unwrap_or_else(|| panic!("missing row {name} in {rows:?}"))
}

fn names(rows: &[Value]) -> Vec<String> {
    rows.iter()
        .map(|row| row["name"].as_str().unwrap_or_default().to_string())
        .collect()
}

#[test]
fn trial_balance_rolls_a_ledger_into_every_ancestor_once() {
    let mut app = Harness::new("report-rollup");
    let session = app.setup_company("Rollup Traders", "27");
    let company_id = session["companyId"].as_i64().expect("company id");

    let office = create_group(&mut app, "Office Costs", None, 900);
    let travel = create_group(&mut app, "Travel", Some(&office), 1);
    let local = create_group(&mut app, "Local Travel", Some(&travel), 1);
    create_group(&mut app, "Unused Costs", None, 910);

    let rent = create_account(&mut app, "Office Rent", &office, 12_000);
    let cabs = create_account(&mut app, "Cabs", &travel, 3_000);
    let bus = create_account(&mut app, "Bus", &local, 550);

    let (flat_debit, flat_credit) = flat_totals(&app, company_id);
    assert_eq!(flat_debit, 15_550, "the flat read is the reconciliation baseline");

    let trial = app.call("reports:trialBalance", Value::Null);
    let trial = rows(&trial);

    let expected_order = [
        "Office Costs",
        "Travel",
        "Local Travel",
        "Bus",
        "Cabs",
        "Office Rent",
    ];
    let order: Vec<usize> = expected_order
        .iter()
        .map(|name| {
            trial
                .iter()
                .position(|row| row["name"] == json!(name))
                .unwrap_or_else(|| panic!("missing {name}"))
        })
        .collect();
    assert!(
        order.windows(2).all(|pair| pair[0] < pair[1]),
        "the list is pre-order: a group, its subgroups, then its own ledgers, got {trial:?}"
    );

    let ledgers: Vec<&Value> = trial.iter().filter(|row| row["isGroup"] == false).collect();
    let ledger_debit: i64 = ledgers.iter().map(|row| row["debitMinor"].as_i64().unwrap_or(0)).sum();
    let ledger_credit: i64 = ledgers
        .iter()
        .map(|row| row["creditMinor"].as_i64().unwrap_or(0))
        .sum();
    assert_eq!(ledger_debit, flat_debit, "ledger debits must match the flat report");
    assert_eq!(ledger_credit, flat_credit, "ledger credits must match the flat report");

    let all_debit: i64 = trial.iter().map(|row| row["debitMinor"].as_i64().unwrap_or(0)).sum();
    let all_credit: i64 = trial.iter().map(|row| row["creditMinor"].as_i64().unwrap_or(0)).sum();
    assert_eq!(all_debit, flat_debit, "a group row must not add to the grand total");
    assert_eq!(all_credit, flat_credit, "a group row must not add to the grand total");

    let office_row = find(trial, "Office Costs");
    assert_eq!(office_row["isGroup"], true);
    assert_eq!(office_row["depth"], 0);
    assert_eq!(
        office_row["id"], Value::Null,
        "a group row must not answer an account id lookup"
    );
    assert_eq!(office_row["groupId"], office["id"]);
    assert_eq!(office_row["debitMinor"], 0, "a group carries no account balance");
    assert_eq!(
        office_row["rollupDebitMinor"], 15_550,
        "the root is the sum of its whole subtree"
    );

    let travel_row = find(trial, "Travel");
    assert_eq!(travel_row["depth"], 1);
    assert_eq!(travel_row["rollupDebitMinor"], 3_550);
    let local_row = find(trial, "Local Travel");
    assert_eq!(local_row["depth"], 2);
    assert_eq!(local_row["rollupDebitMinor"], 550);
    assert_eq!(
        office_row["rollupDebitMinor"].as_i64().unwrap()
            - travel_row["rollupDebitMinor"].as_i64().unwrap(),
        12_000,
        "the parent's own ledger is counted once, not through the child"
    );

    for (account, expected_debit, expected_depth) in
        [(rent, 12_000, 1), (cabs, 3_000, 2), (bus, 550, 3)]
    {
        let row = trial
            .iter()
            .find(|row| row["id"] == account["id"] && row["isGroup"] == false)
            .unwrap_or_else(|| panic!("missing account row {account:?}"));
        assert_eq!(row["debitMinor"], expected_debit);
        assert_eq!(row["rollupDebitMinor"], 0, "a ledger carries no subtree total");
        assert_eq!(row["depth"], expected_depth);
    }

    assert!(
        trial.iter().all(|row| row["name"] != json!("Unused Costs")),
        "a group with no ledger under it has nothing to report"
    );
}

#[test]
fn balance_sheet_splits_a_group_by_account_type() {
    let mut app = Harness::new("report-rollup-mixed");
    app.setup_company("Mixed Books", "27");

    let group_rows = app.call("accounts:groups", Value::Null);
    let groups = rows(&group_rows);
    let duties = groups
        .iter()
        .find(|group| group["name"] == json!("Duties and Taxes"))
        .expect("the seeded Duties and Taxes group");

    app.call(
        "accounts:create",
        json!({
            "name": "Input CGST Test",
            "groupId": duties["id"],
            "type": "ASSET",
            "openingBalanceMinor": 100_000,
            "openingBalanceSide": "DEBIT"
        }),
    );
    app.call(
        "accounts:create",
        json!({
            "name": "Output CGST Test",
            "groupId": duties["id"],
            "type": "LIABILITY",
            "openingBalanceMinor": 250_000,
            "openingBalanceSide": "CREDIT"
        }),
    );

    let balance = app.call(
        "reports:balanceSheet",
        json!({ "from": "2026-04-01", "to": "2027-03-31" }),
    );
    let assets = rows(&balance["assets"]);
    let liabilities = rows(&balance["liabilities"]);

    let asset_group = find(assets, "Duties and Taxes");
    let liability_group = find(liabilities, "Duties and Taxes");
    assert_eq!(asset_group["type"], json!("ASSET"));
    assert_eq!(asset_group["rollupDebitMinor"], json!(100_000));
    assert_eq!(liability_group["type"], json!("LIABILITY"));
    assert_eq!(liability_group["rollupCreditMinor"], json!(250_000));

    assert!(assets.iter().any(|row| row["name"] == json!("Input CGST Test")));
    assert!(liabilities
        .iter()
        .any(|row| row["name"] == json!("Output CGST Test")));
    assert_eq!(balance["totalAssetsMinor"], json!(100_000));
    assert_eq!(balance["totalLiabilitiesMinor"], json!(250_000));
    assert_eq!(balance["differenceMinor"], json!(-150_000));
}

#[test]
fn profit_and_loss_rolls_up_without_changing_the_totals() {
    let mut app = Harness::new("report-rollup-pnl");
    app.setup_company("Rollup Books", "27");

    let office = create_group(&mut app, "Office Costs", None, 900);
    let travel = create_group(&mut app, "Travel", Some(&office), 1);
    create_account(&mut app, "Office Rent", &office, 12_000);
    create_account(&mut app, "Cabs", &travel, 3_000);

    let pnl = app.call(
        "reports:profitLoss",
        json!({ "from": "2026-04-01", "to": "2027-03-31" }),
    );
    assert_eq!(pnl["totalExpenseMinor"].as_i64(), Some(15_000));
    assert_eq!(pnl["totalIncomeMinor"].as_i64(), Some(0));
    assert_eq!(pnl["netProfitMinor"].as_i64(), Some(-15_000));

    let expenses = rows(&pnl["expenses"]);
    assert_eq!(names(expenses), vec!["Office Costs", "Travel", "Cabs", "Office Rent"]);
    assert_eq!(find(expenses, "Office Costs")["rollupDebitMinor"], 15_000);
    assert_eq!(find(expenses, "Travel")["rollupDebitMinor"], 3_000);

    let ledger_total: i64 = expenses
        .iter()
        .filter(|row| row["isGroup"] == false)
        .map(|row| row["debitMinor"].as_i64().unwrap_or(0))
        .sum();
    assert_eq!(ledger_total, 15_000, "the P&L total is the ledgers, never the rollups");
}
