//! End-to-end backend test.
//!
//! Drives the real RPC dispatcher against a real SQLite file: setup → masters →
//! numbering → sales invoice → reports → dashboard → summaries → search →
//! outstanding → backup → logout/login. This is the same code path the Tauri
//! `rpc` command calls, minus the webview (which is why `Ctx::app` is an
//! `Option`).

use std::path::PathBuf;

use crown_books_lib as cb;
use serde_json::{json, Value};

struct Harness {
    inner: cb::state::Inner,
    paths: cb::paths::Paths,
    root: PathBuf,
}

impl Harness {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("crown-books-it-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create temp dir");

        let paths = cb::paths::Paths {
            user_data: root.clone(),
            database: root.join("crown-books.db"),
            backups: root.join("backups"),
            logs: root.join("logs"),
        };
        paths.ensure().expect("create data dirs");

        let conn = cb::db::open(&paths.database).expect("open database");
        cb::db::migrate(&conn).expect("migrate");
        cb::db::seed::seed_permissions(&conn).expect("seed permissions");

        Self { inner: cb::state::Inner { conn, session: None }, paths, root }
    }

    fn call(&mut self, channel: &str, payload: Value) -> Value {
        let args: Vec<Value> = if payload.is_null() { Vec::new() } else { vec![payload] };
        let mut ctx = cb::state::Ctx::new(&mut self.inner, &self.paths, None);
        match cb::rpc::dispatch(&mut ctx, channel, &args) {
            Ok(data) => data,
            Err(err) => panic!("{channel} failed: {err}"),
        }
    }

    fn call_err(&mut self, channel: &str, payload: Value) -> &'static str {
        let args: Vec<Value> = if payload.is_null() { Vec::new() } else { vec![payload] };
        let mut ctx = cb::state::Ctx::new(&mut self.inner, &self.paths, None);
        match cb::rpc::dispatch(&mut ctx, channel, &args) {
            Ok(data) => panic!("{channel} was expected to fail, returned {data}"),
            Err(err) => err.code,
        }
    }

    fn call_error(&mut self, channel: &str, payload: Value) -> cb::error::AppError {
        let args: Vec<Value> = if payload.is_null() { Vec::new() } else { vec![payload] };
        let mut ctx = cb::state::Ctx::new(&mut self.inner, &self.paths, None);
        match cb::rpc::dispatch(&mut ctx, channel, &args) {
            Ok(data) => panic!("{channel} was expected to fail, returned {data}"),
            Err(err) => err,
        }
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn rows(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap_or_else(|| panic!("expected an array, got {value}"))
}

#[test]
fn full_rpc_flow() {
    let mut app = Harness::new("flow");

    // --- first run ------------------------------------------------------
    assert_eq!(app.call("identity:status", Value::Null), json!("SETUP_REQUIRED"));

    let session = app.call(
        "identity:setup",
        json!({
            "name": "Acme Traders",
            "ownerFullName": "Asha Rao",
            "ownerEmail": "asha@acme.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "gstin": "27AAPFU0939F1ZV",
            "booksBeginDate": "2026-04-01"
        }),
    );
    assert_eq!(session["companyName"], json!("Acme Traders"));
    assert_eq!(session["companySlug"], json!("acme-traders"));
    assert_eq!(session["isSuper"], json!(true));
    assert_eq!(session["roleName"], json!("Owner"));
    assert_eq!(session["permissions"].as_array().map(Vec::len), Some(31));
    let company_id = session["companyId"].as_i64().expect("company id");

    assert_eq!(app.call("identity:status", Value::Null), json!("AUTHENTICATED"));

    let company = app.call("identity:company", Value::Null);
    assert_eq!(company["id"].as_i64(), Some(company_id));
    assert_eq!(company["fyStartMonth"].as_i64(), Some(4));
    assert_eq!(company["currency"], json!("INR"));
    assert_eq!(company["inventoryMode"], json!("TRACKED"));

    // A second setup must be refused.
    assert_eq!(
        app.call_err(
            "identity:setup",
            json!({
                "name": "Other Co",
                "ownerFullName": "B",
                "ownerEmail": "b@other.test",
                "ownerPassword": "correct-horse"
            })
        ),
        "VALIDATION_ERROR"
    );

    // --- access ---------------------------------------------------------
    let roles = app.call("identity:roles", Value::Null);
    assert_eq!(rows(&roles).len(), 5, "seeded roles: {roles}");
    let permissions = app.call("identity:permissions", Value::Null);
    assert_eq!(rows(&permissions).len(), 31);
    let staff = app.call("identity:staff", Value::Null);
    assert_eq!(rows(&staff).len(), 1);
    assert_eq!(staff[0]["isSelf"], json!(true));

    // --- seeded masters -------------------------------------------------
    let units = app.call("units:list", json!({}));
    assert!(rows(&units).len() >= 8, "units: {units}");
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["symbol"] == json!("nos"))
        .and_then(|u| u["id"].as_i64())
        .expect("Nos unit");

    let accounts = app.call("accounts:list", json!({}));
    assert!(rows(&accounts).len() >= 19, "accounts: {}", rows(&accounts).len());
    let system_keys: Vec<&str> = accounts
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["systemKey"].as_str())
        .collect();
    for required in ["SALES", "OUTPUT_CGST", "OUTPUT_SGST", "INVENTORY", "ROUND_OFF"] {
        assert!(system_keys.contains(&required), "missing system account {required}");
    }

    let groups = app.call("accounts:groups", Value::Null);
    assert!(rows(&groups).len() >= 19);

    let tax_rates = app.call("taxRates:list", json!({}));
    assert_eq!(rows(&tax_rates).len(), 4);
    assert_eq!(tax_rates[0]["isCurrent"], json!(true));

    let godowns = app.call("godowns:list", Value::Null);
    assert_eq!(rows(&godowns).len(), 1);
    let godown_id = godowns[0]["id"].as_i64().expect("godown id");

    // --- masters --------------------------------------------------------
    let party = app.call(
        "parties:create",
        json!({
            "name": "Ravi Kirana",
            "phone": "9876543210",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": false,
            "creditDays": 15,
            "openingBalanceMinor": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    assert_eq!(party["isCustomer"], json!(true));
    assert_eq!(party["balanceMinor"].as_i64(), Some(0));

    let item = app.call(
        "items:create",
        json!({
            "name": "Toor Dal 1kg",
            "sku": "TD-1",
            "hsnSac": "0713",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 10000,
            "purchasePriceMinor": 8000,
            "openingQtyE4": 100000,
            "openingRateMinor": 8000
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");
    assert_eq!(item["openingQtyE4"].as_i64(), Some(100000));
    // Declared opening stock only reaches the ledger when the opening voucher
    // is posted, exactly like the Electron implementation.
    assert_eq!(item["stockQtyE4"].as_i64(), Some(0));
    assert_eq!(item["gstRateBps"].as_i64(), Some(1800));

    // The customer/supplier ledgers are created alongside the party.
    let party_after = app.call("parties:get", json!({ "id": party_id }));
    assert_eq!(party_after["id"].as_i64(), Some(party_id));

    let parties = app.call("parties:list", json!({ "query": "ravi" }));
    assert_eq!(rows(&parties).len(), 1);
    let items = app.call("items:list", json!({ "query": "dal" }));
    assert_eq!(rows(&items).len(), 1);

    // --- numbering ------------------------------------------------------
    let numbering = app.call("numbering:list", Value::Null);
    assert_eq!(rows(&numbering).len(), 9, "nine voucher types");
    let sales = numbering
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["voucherType"] == json!("SALES"))
        .expect("sales numbering row");
    assert_eq!(sales["nextNumber"], json!("INV/0001"));

    // --- opening balances -----------------------------------------------
    let opening = app.call("vouchers:postOpening", json!({ "date": "2026-04-01" }));
    assert!(opening["id"].as_i64().is_some(), "opening voucher: {opening}");
    let item_opening = app.call("items:get", json!({ "id": item_id }));
    assert_eq!(item_opening["stockQtyE4"].as_i64(), Some(100000));

    // --- post a sales invoice -------------------------------------------
    let sales_input = json!({
        "requestId": "it-request-0001",
        "type": "SALES",
        "date": "2026-04-10",
        "dueDate": "2026-04-25",
        "partyId": party_id,
        "placeOfSupplyStateCode": "27",
        "narration": "First invoice",
        "lines": [{
            "itemId": item_id,
            "description": "Toor Dal 1kg",
            "hsn": "0713",
            "uom": "nos",
            "qtyE4": 20000,
            "rateMinor": 10000,
            "discountBps": 0,
            "gstRateBps": 1800,
            "godownId": godown_id
        }]
    });
    let posted = app.call("vouchers:post", sales_input.clone());
    let voucher_id = posted["id"].as_i64().expect("voucher id");
    assert_eq!(posted["number"], json!("INV/0001"));

    // The same request id with the same payload replays the stored response.
    let replay = app.call("vouchers:post", sales_input.clone());
    assert_eq!(replay["id"].as_i64(), Some(voucher_id));

    // The same request id with a different payload is a conflict.
    let mut tampered = sales_input.clone();
    tampered["narration"] = json!("Edited after the fact");
    assert_eq!(app.call_err("vouchers:post", tampered), "IDEMPOTENCY_CONFLICT");

    let detail = app.call("vouchers:get", json!({ "id": voucher_id }));
    assert_eq!(detail["number"], json!("INV/0001"));
    assert_eq!(detail["status"], json!("POSTED"));
    // 2 x 100.00 = 200.00 taxable, 18% GST = 36.00, total 236.00.
    assert_eq!(detail["totalMinor"].as_i64(), Some(23600), "detail: {detail}");
    assert_eq!(rows(&detail["lines"]).len(), 1);

    let list = app.call("vouchers:list", json!({ "type": "SALES" }));
    assert_eq!(rows(&list).len(), 1);
    assert_eq!(list[0]["partyName"], json!("Ravi Kirana"));

    let invoice = app.call("vouchers:invoice", json!({ "id": voucher_id }));
    assert_eq!(invoice["number"], json!("INV/0001"));
    assert!(rows(&invoice["lines"]).len() == 1, "invoice lines: {invoice}");
    assert_eq!(invoice["interState"], json!(false));
    assert!(invoice["amountInWords"].as_str().is_some_and(|w| !w.is_empty()));

    // Stock moved: 10 units on hand, 8 sold.
    let item_after = app.call("items:get", json!({ "id": item_id }));
    assert_eq!(item_after["stockQtyE4"].as_i64(), Some(80000));

    // --- outstanding, reports, dashboard --------------------------------
    let outstanding = app.call("vouchers:outstanding", json!({ "partyId": party_id }));
    assert_eq!(rows(&outstanding).len(), 1);
    assert_eq!(outstanding[0]["id"].as_i64(), Some(voucher_id));

    let trial = app.call("reports:trialBalance", Value::Null);
    assert!(!rows(&trial).is_empty());
    let debit: i64 = trial.as_array().unwrap().iter().filter_map(|r| r["debitMinor"].as_i64()).sum();
    let credit: i64 = trial.as_array().unwrap().iter().filter_map(|r| r["creditMinor"].as_i64()).sum();
    assert_eq!(debit, credit, "trial balance must balance: {trial}");

    let pnl = app.call("reports:profitLoss", json!({ "from": "2026-04-01", "to": "2027-03-31" }));
    // Sales 200.00 taxable; cost of goods sold 2 x 80.00 = 160.00.
    assert_eq!(pnl["totalIncomeMinor"].as_i64(), Some(20000), "pnl: {pnl}");
    assert_eq!(pnl["totalExpenseMinor"].as_i64(), Some(16000), "pnl: {pnl}");
    assert_eq!(pnl["netProfitMinor"].as_i64(), Some(4000), "pnl: {pnl}");
    // The chart series is an additive read of the same period. It must sum to
    // the table totals, opening balances included.
    let monthly = pnl["monthly"].as_array().expect("monthly series");
    assert_eq!(monthly.len(), 1, "pnl monthly: {pnl}");
    assert_eq!(monthly[0]["month"], json!("2026-04"));
    assert_eq!(monthly[0]["incomeMinor"].as_i64(), Some(20000));
    assert_eq!(monthly[0]["expenseMinor"].as_i64(), Some(16000));
    assert_eq!(monthly[0]["netProfitMinor"].as_i64(), Some(4000));

    let sheet = app.call("reports:balanceSheet", json!({ "from": "2026-04-01", "to": "2027-03-31" }));
    assert_eq!(sheet["differenceMinor"].as_i64(), Some(0), "balance sheet: {sheet}");

    let receivables = app.call("reports:receivables", json!({ "asOf": "2026-04-30", "basis": "DUE_DATE" }));
    assert_eq!(rows(&receivables).len(), 1);
    // Due 2026-04-25, five days late: bucket 0-30, nothing still to fall due.
    assert_eq!(receivables[0]["bucketsMinor"], json!([23600, 0, 0, 0, 0]));
    assert_eq!(receivables[0]["dueWithin7Minor"].as_i64(), Some(0));
    assert_eq!(receivables[0]["dueWithin30Minor"].as_i64(), Some(0));

    // Before the due date the same bill is due soon, which the status stripe
    // and the payables ranking read from the same fields.
    let before_due = app.call("reports:receivables", json!({ "asOf": "2026-04-20", "basis": "DUE_DATE" }));
    assert_eq!(before_due[0]["overdueMinor"].as_i64(), Some(0));
    assert_eq!(before_due[0]["notDueMinor"].as_i64(), Some(23600));
    assert_eq!(before_due[0]["dueWithin7Minor"].as_i64(), Some(23600));
    assert_eq!(before_due[0]["dueWithin30Minor"].as_i64(), Some(23600));
    assert_eq!(before_due[0]["bucketsMinor"], json!([23600, 0, 0, 0, 0]));

    let payables = app.call("reports:payables", json!({ "asOf": "2026-04-30", "basis": "DUE_DATE" }));
    assert!(rows(&payables).is_empty());

    let ageing = app.call("reports:ageing", json!({ "asOf": "2026-04-30", "basis": "DUE_DATE" }));
    assert_eq!(rows(&ageing).len(), 1, "one row per party: {ageing}");
    assert_eq!(ageing[0]["bucketsMinor"].as_array().map(Vec::len), Some(5));
    assert_eq!(ageing[0]["totalMinor"].as_i64(), Some(23600), "ageing: {ageing}");
    // Due 2026-04-25, as of 2026-04-30: five days late, so the first bucket,
    // which covers everything up to 30 days (and not-yet-due bills).
    assert_eq!(ageing[0]["bucketsMinor"][0].as_i64(), Some(23600));

    let statement = app.call(
        "reports:statement",
        json!({ "partyId": party_id, "from": "2026-04-01", "to": "2027-03-31" }),
    );
    assert_eq!(rows(&statement).len(), 1);

    let register = app.call("reports:register", json!({ "type": "SALES", "from": "2026-04-01", "to": "2027-03-31" }));
    assert_eq!(rows(&register).len(), 1);

    let stock = app.call("reports:stock", Value::Null);
    assert_eq!(rows(&stock).len(), 1);
    let movements = app.call(
        "reports:stock-movements",
        json!({ "itemId": item_id, "from": "2026-04-01", "to": "2027-03-31" }),
    );
    assert!(!rows(&movements).is_empty());

    let dashboard = app.call("dashboard:summary", Value::Null);
    assert_eq!(dashboard["receivableMinor"].as_i64(), Some(23600), "dashboard: {dashboard}");
    assert_eq!(dashboard["voucherCount"].as_i64(), Some(2));
    assert_eq!(dashboard["partyCount"].as_i64(), Some(1));
    assert_eq!(dashboard["itemCount"].as_i64(), Some(1));
    assert_eq!(rows(&dashboard["ageing"]).len(), 5);

    let party_summary = app.call("parties:summary", Value::Null);
    assert_eq!(party_summary["customerCount"].as_i64(), Some(1));
    let item_summary = app.call("items:summary", Value::Null);
    assert_eq!(item_summary["itemCount"].as_i64(), Some(1));
    let voucher_summary = app.call(
        "vouchers:summary",
        json!({ "type": "SALES", "from": "2026-04-01", "to": "2027-03-31" }),
    );
    assert_eq!(voucher_summary["count"].as_i64(), Some(1));

    let search = app.call("search:query", json!({ "query": "ravi" }));
    assert!(search["total"].as_i64().unwrap_or(0) >= 1, "search: {search}");

    // --- backup and license ---------------------------------------------
    let created = app.call("backup:create", Value::Null);
    assert!(created["name"].as_str().is_some_and(|n| n.ends_with(".db")));
    assert!(created["sizeBytes"].as_i64().unwrap_or(0) > 0);
    let backups = app.call("backup:list", Value::Null);
    assert_eq!(rows(&backups).len(), 1);
    assert!(app.paths.backups.join(created["name"].as_str().unwrap()).exists());

    // No `machine.lock` next to the test binary: the lock reports NO_LOCK.
    let license = app.call("license:status", Value::Null);
    assert!(
        matches!(license["state"].as_str(), Some("ACTIVE") | Some("LOCKED")),
        "license: {license}"
    );

    // --- cancel, then re-login ------------------------------------------
    // The April bill is in a closed filing period. Cancelling it is refused;
    // the user must create a reference bill. A current-month bill can still be
    // cancelled.
    assert_eq!(
        app.call_err(
            "vouchers:cancel",
            json!({ "id": voucher_id, "reason": "Late cancellation" })
        ),
        "EDIT_WINDOW_CLOSED"
    );
    let cancellable = app.call(
        "vouchers:post",
        json!({
            "requestId": "it-cancel-open-0001",
            "type": "SALES",
            "date": "2026-12-05",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "lines": [{
                "itemId": item_id,
                "description": "Toor Dal 1kg",
                "hsn": "0713",
                "uom": "nos",
                "qtyE4": 10000,
                "rateMinor": 10000,
                "discountBps": 0,
                "gstRateBps": 1800,
                "godownId": godown_id
            }]
        }),
    );
    let cancellable_id = cancellable["id"].as_i64().expect("cancellable id");
    app.call(
        "vouchers:cancel",
        json!({ "id": cancellable_id, "reason": "Wrong customer" }),
    );
    let cancelled = app.call("vouchers:get", json!({ "id": cancellable_id }));
    assert_eq!(cancelled["status"], json!("CANCELLED"));

    assert_eq!(app.call("identity:logout", Value::Null), json!(true));
    assert_eq!(app.call("identity:status", Value::Null), json!("LOGIN_REQUIRED"));
    assert_eq!(app.call("identity:session", Value::Null), Value::Null);

    assert_eq!(
        app.call_err("identity:login", json!({ "email": "asha@acme.test", "password": "wrong" })),
        "UNAUTHENTICATED"
    );
    let back = app.call(
        "identity:login",
        json!({ "email": "asha@acme.test", "password": "correct-horse" }),
    );
    assert_eq!(back["userId"], session["userId"]);
}

#[test]
fn unauthenticated_reads_are_refused() {
    let mut app = Harness::new("auth");
    app.call(
        "identity:setup",
        json!({
            "name": "Solo Books",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@solo.test",
            "ownerPassword": "correct-horse"
        }),
    );
    app.call("identity:logout", Value::Null);

    for channel in [
        "identity:company",
        "identity:staff",
        "parties:list",
        "items:list",
        "accounts:list",
        "units:list",
        "taxRates:list",
        "godowns:list",
        "vouchers:list",
        "reports:trialBalance",
        "reports:stock",
        "dashboard:summary",
        "parties:summary",
        "items:summary",
        "numbering:list",
        "backup:list",
    ] {
        assert_eq!(app.call_err(channel, json!({})), "UNAUTHENTICATED", "{channel}");
    }

    // A ranged read needs a valid range before its permission gate runs, so it
    // gets a real payload rather than the empty one used above.
    assert_eq!(
        app.call_err(
            "reports:stock-flow",
            json!({ "from": "2026-04-01", "to": "2027-03-31" })
        ),
        "UNAUTHENTICATED"
    );
}

#[test]
fn item_price_tax_flow() {
    let mut app = Harness::new("price-tax");

    app.call(
        "identity:setup",
        json!({
            "name": "Price Tax Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@price-tax.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01"
        }),
    );

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");

    let party = app.call(
        "parties:create",
        json!({
            "name": "Rice Buyer and Seller",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");

    // Create carries both flags and the cess rate through the repository.
    let item = app.call(
        "items:create",
        json!({
            "name": "Basmati Rice 1kg",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "cessRateBps": 0,
            "isService": false,
            "salePriceMinor": 250_000,
            "purchasePriceMinor": 175_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false,
            "openingQtyE4": 0,
            "openingRateMinor": 0
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");
    assert_eq!(item["salePriceIncludesTax"], json!(true), "item: {item}");
    assert_eq!(item["purchasePriceIncludesTax"], json!(false), "item: {item}");
    assert_eq!(item["cessRateBps"], json!(0));

    let updated = app.call(
        "items:update",
        json!({
            "id": item_id,
            "salePriceIncludesTax": false,
            "purchasePriceIncludesTax": true,
            "cessRateBps": 1200
        }),
    );
    assert_eq!(updated["salePriceIncludesTax"], json!(false), "updated: {updated}");
    assert_eq!(updated["purchasePriceIncludesTax"], json!(true), "updated: {updated}");
    assert_eq!(updated["cessRateBps"], json!(1200));

    // Only 0/1 is a stored flag; the renderer sends booleans, scripts may send
    // the integer form, and anything else is rejected at the boundary.
    assert_eq!(
        app.call_err(
            "items:update",
            json!({ "id": item_id, "salePriceIncludesTax": 2 })
        ),
        "VALIDATION_ERROR"
    );

    // Put the item back to the customer-facing defaults for the posting checks.
    app.call(
        "items:update",
        json!({
            "id": item_id,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false,
            "cessRateBps": 0
        }),
    );

    // A sales line at 2500 inclusive splits into 2118.64 + 381.36.
    let sale = app.call(
        "vouchers:post",
        json!({
            "requestId": "price-tax-sale-0001",
            "type": "SALES",
            "date": "2026-04-10",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "lines": [{
                "itemId": item_id,
                "description": "Basmati Rice 1kg",
                "qtyE4": 10_000,
                "rateMinor": 250_000,
                "rateIncludesTax": true,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let sale_id = sale["id"].as_i64().expect("sale id");
    let sale_detail = app.call("vouchers:get", json!({ "id": sale_id }));
    assert_eq!(sale_detail["taxableMinor"].as_i64(), Some(211_864), "{sale_detail}");
    assert_eq!(sale_detail["cgstMinor"].as_i64(), Some(19_068), "{sale_detail}");
    assert_eq!(sale_detail["sgstMinor"].as_i64(), Some(19_068), "{sale_detail}");
    assert_eq!(sale_detail["totalMinor"].as_i64(), Some(250_000), "{sale_detail}");

    // A purchase line at 1750 exclusive posts 1750 + 315 input tax, landing at
    // 2065 for the customer-facing preview.
    let purchase = app.call(
        "vouchers:post",
        json!({
            "requestId": "price-tax-purchase-0001",
            "type": "PURCHASE",
            "date": "2026-04-11",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Basmati Rice 1kg",
                "qtyE4": 10_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let purchase_id = purchase["id"].as_i64().expect("purchase id");
    let purchase_detail = app.call("vouchers:get", json!({ "id": purchase_id }));
    assert_eq!(purchase_detail["taxableMinor"].as_i64(), Some(175_000), "{purchase_detail}");
    assert_eq!(purchase_detail["cgstMinor"].as_i64(), Some(15_750), "{purchase_detail}");
    assert_eq!(purchase_detail["sgstMinor"].as_i64(), Some(15_750), "{purchase_detail}");
    assert_eq!(purchase_detail["totalMinor"].as_i64(), Some(206_500), "{purchase_detail}");
}

#[test]
fn stock_flow_report_returns_every_item_in_range() {
    let mut app = Harness::new("stock-flow");

    app.call(
        "identity:setup",
        json!({
            "name": "Stock Flow Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@stock-flow.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01"
        }),
    );

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");

    let party = app.call(
        "parties:create",
        json!({
            "name": "Flow Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");

    let item_a = app.call(
        "items:create",
        json!({
            "name": "Flow Item A",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 10_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_a_id = item_a["id"].as_i64().expect("item A id");
    let item_b = app.call(
        "items:create",
        json!({
            "name": "Flow Item B",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 16_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_b_id = item_b["id"].as_i64().expect("item B id");

    let line = |item_id: i64, description: &str, qty: i64, rate: i64| {
        json!({
            "itemId": item_id,
            "description": description,
            "qtyE4": qty,
            "rateMinor": rate,
            "rateIncludesTax": false,
            "discountBps": 0,
            "gstRateBps": 1800
        })
    };

    app.call(
        "vouchers:post",
        json!({
            "requestId": "stock-flow-purchase-0001",
            "type": "PURCHASE",
            "date": "2026-04-10",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [
                line(item_a_id, "Flow Item A", 100_000, 8_000),
                line(item_b_id, "Flow Item B", 50_000, 16_000)
            ]
        }),
    );

    app.call(
        "vouchers:post",
        json!({
            "requestId": "stock-flow-sale-0001",
            "type": "SALES",
            "date": "2026-05-10",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "lines": [line(item_a_id, "Flow Item A", 20_000, 10_000)]
        }),
    );

    let full = app.call(
        "reports:stock-flow",
        json!({ "from": "2026-04-01", "to": "2026-06-30" }),
    );
    assert_eq!(rows(&full).len(), 3, "two purchases and one sale: {full}");
    assert!(full
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["itemId"].as_i64() == Some(item_b_id)));
    let sale_row = full
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["qtyOutE4"].as_i64() == Some(20_000))
        .expect("sale row");
    assert_eq!(sale_row["itemId"].as_i64(), Some(item_a_id));
    assert_eq!(sale_row["date"], json!("2026-05-10"));

    let narrowed = app.call(
        "reports:stock-flow",
        json!({ "from": "2026-05-01", "to": "2026-06-30" }),
    );
    assert_eq!(rows(&narrowed).len(), 1, "only the May sale: {narrowed}");
    assert_eq!(narrowed[0]["itemId"].as_i64(), Some(item_a_id));

    let empty = app.call(
        "reports:stock-flow",
        json!({ "from": "2026-01-01", "to": "2026-03-31" }),
    );
    assert!(rows(&empty).is_empty(), "outside the range: {empty}");
}

#[test]
fn supplier_bill_numbering_flow() {
    let mut app = Harness::new("supplier-bill");

    app.call(
        "identity:setup",
        json!({
            "name": "Supplier Bill Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@supplier-bill.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01"
        }),
    );

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");

    let supplier_a = app.call(
        "parties:create",
        json!({
            "name": "Supplier A",
            "stateCode": "27",
            "isSupplier": true,
            "creditDays": 0
        }),
    )["id"]
        .as_i64()
        .expect("supplier A id");
    let supplier_b = app.call(
        "parties:create",
        json!({
            "name": "Supplier B",
            "stateCode": "27",
            "isSupplier": true,
            "creditDays": 0
        }),
    )["id"]
        .as_i64()
        .expect("supplier B id");

    let item = app.call(
        "items:create",
        json!({
            "name": "Packing Tape",
            "hsnSac": "3919",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "cessRateBps": 0,
            "isService": false,
            "salePriceMinor": 10_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false,
            "openingQtyE4": 0,
            "openingRateMinor": 0
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    let line = json!({
        "itemId": item_id,
        "description": "Packing Tape",
        "qtyE4": 10_000,
        "rateMinor": 8_000,
        "rateIncludesTax": false,
        "discountBps": 0,
        "gstRateBps": 1800
    });

    // The number is stored exactly as typed, trimmed at the ends only.
    let first = app.call(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0001",
            "type": "PURCHASE",
            "date": "2026-12-05",
            "partyId": supplier_a,
            "placeOfSupplyStateCode": "27",
            "supplierBillNo": "  TC/2026-27/583  ",
            "lines": [line.clone()]
        }),
    );
    let first_id = first["id"].as_i64().expect("first purchase id");
    assert_eq!(first["number"], json!("TC/2026-27/583"), "first: {first}");

    let detail = app.call("vouchers:get", json!({ "id": first_id }));
    assert_eq!(detail["number"], json!("TC/2026-27/583"), "detail: {detail}");
    assert_eq!(detail["numberSource"], json!("SUPPLIER"), "detail: {detail}");

    // Series is scoped per supplier so the table-level unique constraint
    // enforces (company, supplier, fy, number), and the normalized form is kept
    // only for duplicate detection.
    let (series, normalized): (String, String) = app
        .inner
        .conn
        .query_row(
            "SELECT series, number_normalized FROM vouchers WHERE id = ?1",
            [first_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("stored supplier bill columns");
    assert_eq!(series, format!("SUP{supplier_a}"));
    assert_eq!(normalized, "TC202627583");

    // A differently spaced and punctuated form is the same bill.
    let duplicate = app.call_error(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0002",
            "type": "PURCHASE",
            "date": "2026-05-01",
            "partyId": supplier_a,
            "placeOfSupplyStateCode": "27",
            "supplierBillNo": "tc 2026-27.583",
            "lines": [line.clone()]
        }),
    );
    assert_eq!(duplicate.code, "DUPLICATE_SUPPLIER_BILL", "duplicate: {duplicate:?}");
    assert!(duplicate.message.contains("TC/2026-27/583"), "{}", duplicate.message);
    assert!(duplicate.message.contains("2026-12-05"), "{}", duplicate.message);

    // The same number belongs to a different supplier's series.
    let other = app.call(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0003",
            "type": "PURCHASE",
            "date": "2026-04-10",
            "partyId": supplier_b,
            "placeOfSupplyStateCode": "27",
            "supplierBillNo": "TC/2026-27/583",
            "lines": [line.clone()]
        }),
    );
    assert_eq!(other["number"], json!("TC/2026-27/583"), "other: {other}");

    // A supplier may reuse the number in a later financial year.
    let later = app.call(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0004",
            "type": "PURCHASE",
            "date": "2027-04-05",
            "partyId": supplier_a,
            "placeOfSupplyStateCode": "27",
            "supplierBillNo": "TC/2026-27/583",
            "lines": [line.clone()]
        }),
    );
    let later_id = later["id"].as_i64().expect("later purchase id");
    let later_detail = app.call("vouchers:get", json!({ "id": later_id }));
    assert_eq!(later_detail["numberSource"], json!("SUPPLIER"), "{later_detail}");

    // The print read model carries the same identity decision.
    let invoice = app.call("vouchers:invoice", json!({ "id": first_id }));
    assert_eq!(invoice["number"], json!("TC/2026-27/583"), "invoice: {invoice}");
    assert_eq!(invoice["numberSource"], json!("SUPPLIER"), "invoice: {invoice}");

    let listed = app.call("vouchers:list", json!({ "type": "PURCHASE" }));
    assert!(
        rows(&listed).iter().all(|row| row["numberSource"].is_string()),
        "list rows carry numberSource: {listed}"
    );

    // Cancelling frees the live series slot and the number can be re-entered.
    app.call(
        "vouchers:cancel",
        json!({ "id": first_id, "reason": "Entered twice" }),
    );
    let cancelled = app.call("vouchers:get", json!({ "id": first_id }));
    assert_eq!(cancelled["status"], json!("CANCELLED"), "{cancelled}");
    let cancelled_series: String = app
        .inner
        .conn
        .query_row(
            "SELECT series FROM vouchers WHERE id = ?1",
            [first_id],
            |row| row.get(0),
        )
        .expect("cancelled series");
    assert_eq!(cancelled_series, format!("SUP{supplier_a}/C{first_id}"));

    let reentered = app.call(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0005",
            "type": "PURCHASE",
            "date": "2026-04-10",
            "partyId": supplier_a,
            "placeOfSupplyStateCode": "27",
            "supplierBillNo": "TC/2026-27/583",
            "lines": [line.clone()]
        }),
    );
    assert_eq!(reentered["number"], json!("TC/2026-27/583"), "reentered: {reentered}");

    // A declared no-supplier-bill purchase takes the internal PUR sequence.
    let no_bill = app.call(
        "vouchers:post",
        json!({
            "requestId": "supplier-bill-post-0006",
            "type": "PURCHASE",
            "date": "2026-04-12",
            "partyId": supplier_a,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [line]
        }),
    );
    let no_bill_id = no_bill["id"].as_i64().expect("no-bill purchase id");
    let no_bill_number = no_bill["number"].as_str().expect("no-bill number");
    assert!(no_bill_number.starts_with("PUR/"), "{no_bill_number}");
    let no_bill_detail = app.call("vouchers:get", json!({ "id": no_bill_id }));
    assert_eq!(no_bill_detail["numberSource"], json!("INTERNAL"), "{no_bill_detail}");

    let no_bill_invoice = app.call("vouchers:invoice", json!({ "id": no_bill_id }));
    assert_eq!(no_bill_invoice["numberSource"], json!("INTERNAL"), "{no_bill_invoice}");

    let no_bill_series: String = app
        .inner
        .conn
        .query_row(
            "SELECT series FROM vouchers WHERE id = ?1",
            [no_bill_id],
            |row| row.get(0),
        )
        .expect("no-bill series");
    assert_eq!(no_bill_series, "PUR");
}

#[test]
fn sales_reference_duplicate_flow() {
    let mut app = Harness::new("sales-reference");

    app.call(
        "identity:setup",
        json!({
            "name": "Sales Reference Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@sales-reference.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01"
        }),
    );

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");

    let customer_a = app.call(
        "parties:create",
        json!({
            "name": "Customer A",
            "stateCode": "27",
            "isCustomer": true,
            "creditDays": 0
        }),
    )["id"]
        .as_i64()
        .expect("customer A id");
    let customer_b = app.call(
        "parties:create",
        json!({
            "name": "Customer B",
            "stateCode": "27",
            "isCustomer": true,
            "creditDays": 0
        }),
    )["id"]
        .as_i64()
        .expect("customer B id");

    let item_id = app.call(
        "items:create",
        json!({
            "name": "Packing Tape",
            "hsnSac": "3919",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "cessRateBps": 0,
            "isService": false,
            "salePriceMinor": 10_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false,
            "openingQtyE4": 0,
            "openingRateMinor": 0
        }),
    )["id"]
        .as_i64()
        .expect("item id");

    let line = json!({
        "itemId": item_id,
        "description": "Packing Tape",
        "qtyE4": 10_000,
        "rateMinor": 10_000,
        "rateIncludesTax": false,
        "discountBps": 0,
        "gstRateBps": 1800
    });

    let first_input = json!({
        "requestId": "sales-reference-0001",
        "type": "SALES",
        "date": "2026-12-05",
        "partyId": customer_a,
        "placeOfSupplyStateCode": "27",
        "referenceNo": "  SO/2026-27/101  ",
        "lines": [line.clone()]
    });
    let first = app.call("vouchers:post", first_input.clone());
    let first_id = first["id"].as_i64().expect("first sale id");
    let first_number = first["number"].as_str().expect("first sale number").to_string();

    let normalized: String = app
        .inner
        .conn
        .query_row(
            "SELECT number_normalized FROM vouchers WHERE id = ?1",
            [first_id],
            |row| row.get(0),
        )
        .expect("stored normalized reference");
    assert_eq!(normalized, "SO202627101");

    // A replay of the same request returns the original before duplicate checks.
    let replay = app.call("vouchers:post", first_input);
    assert_eq!(replay["id"], json!(first_id));
    assert_eq!(replay["number"], json!(first_number));

    // A differently spaced and punctuated reference is the same customer invoice.
    let duplicate = app.call_error(
        "vouchers:post",
        json!({
            "requestId": "sales-reference-0002",
            "type": "SALES",
            "date": "2026-05-01",
            "partyId": customer_a,
            "placeOfSupplyStateCode": "27",
            "referenceNo": "so 2026-27.101",
            "lines": [line.clone()]
        }),
    );
    assert_eq!(
        duplicate.code, "DUPLICATE_SALES_REFERENCE",
        "duplicate: {duplicate:?}"
    );
    assert!(duplicate.message.contains(&first_number), "{}", duplicate.message);
    assert!(duplicate.message.contains("2026-12-05"), "{}", duplicate.message);

    // The same reference belongs to a different customer.
    let other = app.call(
        "vouchers:post",
        json!({
            "requestId": "sales-reference-0003",
            "type": "SALES",
            "date": "2026-04-10",
            "partyId": customer_b,
            "placeOfSupplyStateCode": "27",
            "referenceNo": "SO/2026-27/101",
            "lines": [line.clone()]
        }),
    );
    assert!(
        other["id"].as_i64().is_some_and(|id| id != first_id),
        "other: {other}"
    );

    // A blank or null reference is never a duplicate.
    let blank = app.call(
        "vouchers:post",
        json!({
            "requestId": "sales-reference-0004",
            "type": "SALES",
            "date": "2026-04-11",
            "partyId": customer_a,
            "placeOfSupplyStateCode": "27",
            "referenceNo": "",
            "lines": [line.clone()]
        }),
    );
    let null = app.call(
        "vouchers:post",
        json!({
            "requestId": "sales-reference-0005",
            "type": "SALES",
            "date": "2026-04-11",
            "partyId": customer_a,
            "placeOfSupplyStateCode": "27",
            "referenceNo": null,
            "lines": [line.clone()]
        }),
    );
    assert_ne!(blank["id"], null["id"], "blank: {blank}, null: {null}");

    // Cancelling frees the reference, mirroring the purchase path.
    app.call(
        "vouchers:cancel",
        json!({ "id": first_id, "reason": "Re-imported" }),
    );
    let reentered = app.call(
        "vouchers:post",
        json!({
            "requestId": "sales-reference-0006",
            "type": "SALES",
            "date": "2026-12-05",
            "partyId": customer_a,
            "placeOfSupplyStateCode": "27",
            "referenceNo": "SO/2026-27/101",
            "lines": [line]
        }),
    );
    assert!(
        reentered["id"].as_i64().is_some_and(|id| id != first_id),
        "reentered: {reentered}"
    );
}

#[test]
fn account_group_hierarchy_behaves_as_a_tree() {
    let mut app = Harness::new("hierarchy");

    app.call(
        "identity:setup",
        json!({
            "name": "Hierarchy Books",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@hierarchy.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "gstin": "27AAPFU0939F1ZV",
            "booksBeginDate": "2026-04-01"
        }),
    );

    // Given two primary groups and a three-level custom tree.
    let assets = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test Assets", "nature": "ASSET" }),
    );
    let assets_id = assets["id"].as_i64().expect("assets id");

    let debtors = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test Debtors", "parentId": assets_id }),
    );
    let debtors_id = debtors["id"].as_i64().expect("debtors id");
    assert_eq!(debtors["nature"], json!("ASSET"), "nature is inherited");

    let north = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test North", "parentId": debtors_id }),
    );
    let north_id = north["id"].as_i64().expect("north id");

    app.call(
        "accounts:create",
        json!({
            "name": "Test Customer",
            "groupId": north_id,
            "type": "ASSET",
            "openingBalanceMinor": 0,
            "openingBalanceSide": "DEBIT"
        }),
    );

    // Then the tree read reflects depth, counts and stable parentage.
    let groups = app.call("accounts:groups", Value::Null);
    let find = |name: &str| {
        groups
            .as_array()
            .expect("group list")
            .iter()
            .find(|group| group["name"] == json!(name))
            .cloned()
            .unwrap_or_else(|| panic!("missing group {name}"))
    };

    let assets_row = find("Test Assets");
    let debtors_row = find("Test Debtors");
    let north_row = find("Test North");
    assert_eq!(assets_row["depth"], json!(0));
    assert_eq!(debtors_row["depth"], json!(1));
    assert_eq!(north_row["depth"], json!(2));
    assert_eq!(assets_row["childCount"], json!(1));
    assert_eq!(north_row["accountCount"], json!(1));

    let usage = app.call("accounts:groupUsage", json!({ "id": north_id }));
    assert_eq!(usage["accounts"], json!(1));
    assert_eq!(usage["children"], json!(0));
    assert_eq!(usage["subtreeAccounts"], json!(1));

    // A rename is visible without changing identity.
    app.call(
        "accounts:groupUpdate",
        json!({ "id": debtors_id, "name": "Test Debtors Renamed" }),
    );
    let groups = app.call("accounts:groups", Value::Null);
    assert!(
        groups
            .as_array()
            .expect("group list")
            .iter()
            .any(|group| group["id"] == json!(debtors_id) && group["name"] == json!("Test Debtors Renamed")),
        "renamed group keeps its id"
    );

    // A group with accounts cannot move under a different nature.
    let liabilities = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test Liabilities", "nature": "LIABILITY" }),
    );
    let liabilities_id = liabilities["id"].as_i64().expect("liabilities id");
    assert_eq!(
        app.call_err(
            "accounts:groupUpdate",
            json!({ "id": debtors_id, "parentId": liabilities_id })
        ),
        "VALIDATION_ERROR"
    );

    // An empty group can move and inherits the new nature.
    let empty = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test Empty", "parentId": assets_id }),
    );
    let empty_id = empty["id"].as_i64().expect("empty id");
    assert_eq!(empty["nature"], json!("ASSET"));
    let moved = app.call(
        "accounts:groupUpdate",
        json!({ "id": empty_id, "parentId": liabilities_id }),
    );
    assert_eq!(moved["parentId"], json!(liabilities_id));
    assert_eq!(moved["nature"], json!("LIABILITY"));

    // A cycle is refused before the write.
    assert_eq!(
        app.call_err(
            "accounts:groupUpdate",
            json!({ "id": assets_id, "parentId": north_id })
        ),
        "VALIDATION_ERROR"
    );

    // A group with children cannot be deleted.
    assert_eq!(
        app.call_err("accounts:groupDelete", json!({ "id": assets_id })),
        "VALIDATION_ERROR"
    );

    // A group can be deactivated without deleting it.
    let inactive = app.call(
        "accounts:groupUpdate",
        json!({ "id": empty_id, "isActive": false }),
    );
    assert_eq!(inactive["isActive"], json!(false));

    // An unused group can be deleted.
    app.call("accounts:groupDelete", json!({ "id": empty_id }));
    let groups = app.call("accounts:groups", Value::Null);
    assert!(
        groups
            .as_array()
            .expect("group list")
            .iter()
            .all(|group| group["id"] != json!(empty_id)),
        "deleted group is gone"
    );

    // Depth is capped. assets(0) -> debtors(1) -> north(2) -> 3..6 allowed,
    // the next child is rejected.
    let mut parent_id = north_id;
    for depth in 3..=6 {
        let group = app.call(
            "accounts:groupCreate",
            json!({ "name": format!("Test Depth {depth}"), "parentId": parent_id }),
        );
        parent_id = group["id"].as_i64().expect("depth id");
    }
    assert_eq!(
        app.call_err(
            "accounts:groupCreate",
            json!({ "name": "Test Depth 7", "parentId": parent_id })
        ),
        "VALIDATION_ERROR"
    );

    // Moving a deep subtree under another deep subtree is also capped.
    let deep_root = app.call(
        "accounts:groupCreate",
        json!({ "name": "Test Deep Root", "nature": "ASSET" }),
    );
    let mut deep_parent = deep_root["id"].as_i64().expect("deep root id");
    for depth in 1..=3 {
        let group = app.call(
            "accounts:groupCreate",
            json!({ "name": format!("Test Deep {depth}"), "parentId": deep_parent }),
        );
        deep_parent = group["id"].as_i64().expect("deep id");
    }
    assert_eq!(
        app.call_err(
            "accounts:groupUpdate",
            json!({ "id": north_id, "parentId": deep_parent })
        ),
        "VALIDATION_ERROR"
    );

    // A primary group is protected.
    let groups = app.call("accounts:groups", Value::Null);
    let primary = groups
        .as_array()
        .expect("group list")
        .iter()
        .find(|group| group["isSystem"] == json!(true))
        .cloned()
        .expect("a primary group");
    let primary_id = primary["id"].as_i64().expect("primary id");
    assert_eq!(
        app.call_err("accounts:groupDelete", json!({ "id": primary_id })),
        "VALIDATION_ERROR"
    );
    assert_eq!(
        app.call_err(
            "accounts:groupUpdate",
            json!({ "id": primary_id, "name": "Renamed Primary" })
        ),
        "VALIDATION_ERROR"
    );

    // Duplicate names are refused.
    assert_eq!(
        app.call_err(
            "accounts:groupCreate",
            json!({ "name": "Test Assets", "nature": "ASSET" })
        ),
        "VALIDATION_ERROR"
    );
}

#[test]
fn stock_group_hierarchy_and_item_assignment() {
    let mut app = Harness::new("stock-groups");

    app.call(
        "identity:setup",
        json!({
            "name": "Stock Group Books",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@stock-groups.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01"
        }),
    );

    // Given a three-level stock tree.
    let packaged = app.call("stockGroups:create", json!({ "name": "Test Packaged" }));
    let packaged_id = packaged["id"].as_i64().expect("packaged id");
    let rice = app.call(
        "stockGroups:create",
        json!({ "name": "Test Rice", "parentId": packaged_id }),
    );
    let rice_id = rice["id"].as_i64().expect("rice id");
    let basmati = app.call(
        "stockGroups:create",
        json!({ "name": "Test Basmati", "parentId": rice_id }),
    );
    let basmati_id = basmati["id"].as_i64().expect("basmati id");

    // An item can be assigned on create and the list joins the group name.
    let item = app.call(
        "items:create",
        json!({ "name": "Basmati Rice 5kg", "stockGroupId": basmati_id }),
    );
    let item_id = item["id"].as_i64().expect("item id");
    assert_eq!(item["stockGroupId"], json!(basmati_id));
    assert_eq!(item["stockGroup"], json!("Test Basmati"));

    let items = app.call("items:list", json!({}));
    let listed = items
        .as_array()
        .expect("item list")
        .iter()
        .find(|row| row["id"] == json!(item_id))
        .cloned()
        .expect("the assigned item");
    assert_eq!(listed["stockGroup"], json!("Test Basmati"));

    // The tree read reflects depth and counts.
    let groups = app.call("stockGroups:list", Value::Null);
    let find = |name: &str| {
        groups
            .as_array()
            .expect("group list")
            .iter()
            .find(|row| row["name"] == json!(name))
            .cloned()
            .unwrap_or_else(|| panic!("missing stock group {name}"))
    };
    assert_eq!(find("Test Packaged")["depth"], json!(0));
    assert_eq!(find("Test Rice")["depth"], json!(1));
    assert_eq!(find("Test Basmati")["depth"], json!(2));
    assert_eq!(find("Test Packaged")["childCount"], json!(1));
    assert_eq!(find("Test Basmati")["itemCount"], json!(1));
    assert_eq!(find("Test Rice")["itemCount"], json!(0));

    let usage = app.call("stockGroups:usage", json!({ "id": rice_id }));
    assert_eq!(usage["items"], json!(0));
    assert_eq!(usage["children"], json!(1));
    assert_eq!(usage["subtreeItems"], json!(1));

    // A rename keeps identity.
    let renamed = app.call(
        "stockGroups:update",
        json!({ "id": rice_id, "name": "Test Rice Renamed" }),
    );
    assert_eq!(renamed["id"], json!(rice_id));
    assert_eq!(renamed["name"], json!("Test Rice Renamed"));

    // A cycle is refused before the write.
    assert_eq!(
        app.call_err(
            "stockGroups:update",
            json!({ "id": packaged_id, "parentId": basmati_id })
        ),
        "VALIDATION_ERROR"
    );
    assert_eq!(
        app.call_err(
            "stockGroups:update",
            json!({ "id": packaged_id, "parentId": packaged_id })
        ),
        "VALIDATION_ERROR"
    );

    // A group holding items or subgroups cannot be deleted.
    assert_eq!(
        app.call_err("stockGroups:delete", json!({ "id": basmati_id })),
        "VALIDATION_ERROR"
    );
    assert_eq!(
        app.call_err("stockGroups:delete", json!({ "id": packaged_id })),
        "VALIDATION_ERROR"
    );

    // An item can move to another group, and clearing it is a patch.
    let moved = app.call(
        "items:update",
        json!({ "id": item_id, "stockGroupId": packaged_id }),
    );
    assert_eq!(moved["stockGroup"], json!("Test Packaged"));
    assert_eq!(
        app.call("stockGroups:usage", json!({ "id": basmati_id }))["items"],
        json!(0)
    );
    let cleared = app.call("items:update", json!({ "id": item_id, "stockGroupId": null }));
    assert_eq!(cleared["stockGroupId"], json!(null));
    assert_eq!(cleared["stockGroup"], json!(null));

    // An assignment to a group that does not exist is refused.
    assert_eq!(
        app.call_err(
            "items:update",
            json!({ "id": item_id, "stockGroupId": 999_999 })
        ),
        "VALIDATION_ERROR"
    );

    // A group can be deactivated without deleting it.
    let inactive = app.call(
        "stockGroups:update",
        json!({ "id": basmati_id, "isActive": false }),
    );
    assert_eq!(inactive["isActive"], json!(false));

    // An empty leaf can be deleted once its items have moved away.
    app.call("stockGroups:delete", json!({ "id": basmati_id }));
    let groups = app.call("stockGroups:list", Value::Null);
    assert!(
        groups
            .as_array()
            .expect("group list")
            .iter()
            .all(|row| row["id"] != json!(basmati_id)),
        "deleted group is gone"
    );

    // Depth is capped at six, so the seventh level is refused.
    let deep_root = app.call("stockGroups:create", json!({ "name": "Test Deep Root" }));
    let mut parent_id = deep_root["id"].as_i64().expect("deep root id");
    for depth in 1..=6 {
        let created = app.call(
            "stockGroups:create",
            json!({ "name": format!("Test Deep {depth}"), "parentId": parent_id }),
        );
        parent_id = created["id"].as_i64().expect("deep id");
    }
    assert_eq!(
        app.call_err(
            "stockGroups:create",
            json!({ "name": "Test Deep 7", "parentId": parent_id })
        ),
        "VALIDATION_ERROR"
    );

    // Moving a subtree that would cross the cap is refused too.
    assert_eq!(
        app.call_err(
            "stockGroups:update",
            json!({ "id": packaged_id, "parentId": parent_id })
        ),
        "VALIDATION_ERROR"
    );

    // Duplicate names are refused.
    assert_eq!(
        app.call_err("stockGroups:create", json!({ "name": "Test Rice Renamed" })),
        "VALIDATION_ERROR"
    );
}

#[test]
fn inventory_opt_out_reclassifies_the_balance() {
    let mut app = Harness::new("inventory-opt-out");
    let today = cb::state::today_iso();

    let session = app.call(
        "identity:setup",
        json!({
            "name": "Opt Out Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@opt-out.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": today
        }),
    );
    let company_id = session["companyId"].as_i64().expect("company id");

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");
    let party = app.call(
        "parties:create",
        json!({
            "name": "Opt Out Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    let item = app.call(
        "items:create",
        json!({
            "name": "Opt Out Item",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    app.call(
        "vouchers:post",
        json!({
            "requestId": "opt-out-purchase-0001",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Opt Out Item",
                "qtyE4": 10_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );

    let status = app.call(
        "inventory:transition",
        json!({
            "mode": "NONE",
            "treatment": "RECLASSIFY",
            "effectiveDate": today,
            "reason": "Owner wants bills only"
        }),
    );
    assert_eq!(status["mode"], json!("NONE"), "{status}");
    assert_eq!(
        status["lastTransition"]["stockValueMinor"],
        json!(175_000),
        "{status}"
    );
    assert_eq!(
        status["stockValueMinor"],
        json!(0),
        "The reclassification clears the Inventory balance: {status}"
    );
    assert_eq!(status["lastTransition"]["stockTreatment"], json!("RECLASSIFY"));

    let (inventory, cogs, stock_rows): (i64, i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'INVENTORY'), 0),
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'COGS'), 0),
               (SELECT COUNT(*) FROM stock_movements WHERE company_id = ?1)",
            rusqlite::params![company_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("balances");
    assert_eq!(inventory, 0, "Inventory is cleared");
    assert_eq!(cogs, 175_000, "The balance moved to COGS");
    assert_eq!(stock_rows, 1, "History is not deleted");
}

#[test]
fn inventory_freeze_then_opt_in_reconciles_instead_of_double_counting() {
    let mut app = Harness::new("inventory-freeze-in");
    let today = cb::state::today_iso();

    let session = app.call(
        "identity:setup",
        json!({
            "name": "Freeze Then Count",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@freeze-count.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": today
        }),
    );
    let company_id = session["companyId"].as_i64().expect("company id");

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");
    let party = app.call(
        "parties:create",
        json!({
            "name": "Freeze Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    let item = app.call(
        "items:create",
        json!({
            "name": "Freeze Item",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    app.call(
        "vouchers:post",
        json!({
            "requestId": "freeze-purchase-0001",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Freeze Item",
                "qtyE4": 10_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );

    app.call(
        "inventory:transition",
        json!({ "mode": "NONE", "treatment": "FREEZE", "effectiveDate": today }),
    );
    let frozen = app.call("inventory:status", Value::Null);
    assert_eq!(frozen["stockValueMinor"], json!(175_000));

    // The count is six units at the same cost. The books must end at 1,050,000,
    // not 175,000 + 1,050,000, and the on-hand quantity must be six, not seven.
    let status = app.call(
        "inventory:transition",
        json!({
            "mode": "TRACKED",
            "effectiveDate": today,
            "openingStock": [{ "itemId": item_id, "qtyE4": 60_000, "rateMinor": 175_000 }]
        }),
    );
    assert_eq!(status["mode"], json!("TRACKED"), "{status}");
    assert_eq!(status["stockValueMinor"], json!(1_050_000), "{status}");

    let (inventory, opening_diff, stock_qty): (i64, i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'INVENTORY'), 0),
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'OPENING_DIFF'), 0),
               COALESCE((SELECT SUM(qty_in_e4 - qty_out_e4) FROM stock_movements
                         WHERE company_id = ?1 AND item_id = ?2), 0)",
            rusqlite::params![company_id, item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("reconciled balances");
    assert_eq!(inventory, 1_050_000, "Inventory reflects the count once");
    assert_eq!(opening_diff, -875_000, "The increase is an opening adjustment");
    assert_eq!(stock_qty, 60_000, "On hand is the counted six units");
}

#[test]
fn inventory_opt_in_posts_opening_stock_and_tracks_again() {
    let mut app = Harness::new("inventory-opt-in");
    let today = cb::state::today_iso();

    let session = app.call(
        "identity:setup",
        json!({
            "name": "Opt In Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@opt-in.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": today,
            "inventoryMode": "NONE"
        }),
    );
    let company_id = session["companyId"].as_i64().expect("company id");

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");
    let party = app.call(
        "parties:create",
        json!({
            "name": "Opt In Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    let item = app.call(
        "items:create",
        json!({
            "name": "Opt In Item",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    let status = app.call(
        "inventory:transition",
        json!({
            "mode": "TRACKED",
            "effectiveDate": today,
            "openingStock": [{ "itemId": item_id, "qtyE4": 50_000, "rateMinor": 8_000 }]
        }),
    );
    assert_eq!(status["mode"], json!("TRACKED"), "{status}");
    assert_eq!(status["stockValueMinor"], json!(40_000), "{status}");

    let (inventory, opening_diff, stock_qty): (i64, i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'INVENTORY'), 0),
               COALESCE((SELECT SUM(l.debit_minor - l.credit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.company_id = ?1 AND a.system_key = 'OPENING_DIFF'), 0),
               COALESCE((SELECT SUM(qty_in_e4 - qty_out_e4) FROM stock_movements
                         WHERE company_id = ?1 AND item_id = ?2), 0)",
            rusqlite::params![company_id, item_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("opening balances");
    assert_eq!(inventory, 40_000, "Opening stock debits Inventory");
    assert_eq!(opening_diff, -40_000, "The other side is opening difference");
    assert_eq!(stock_qty, 50_000, "Five units are on hand");

    // A sale now moves stock and posts COGS at the counted rate.
    let sale = app.call(
        "vouchers:post",
        json!({
            "requestId": "opt-in-sale-0001",
            "type": "SALES",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "lines": [{
                "itemId": item_id,
                "description": "Opt In Item",
                "qtyE4": 10_000,
                "rateMinor": 20_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let sale_id = sale["id"].as_i64().expect("sale id");
    let (sale_stock, cogs): (i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1 AND qty_out_e4 > 0),
               COALESCE((SELECT SUM(l.debit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.voucher_id = ?1 AND a.system_key = 'COGS'), 0)",
            rusqlite::params![sale_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("sale effects");
    assert_eq!(sale_stock, 1, "The sale takes stock out");
    assert_eq!(cogs, 8_000, "COGS uses the counted opening rate");
}

#[test]
fn an_edited_bill_keeps_its_stock_snapshot_after_a_toggle() {
    let mut app = Harness::new("inventory-snapshot");
    let today = cb::state::today_iso();

    app.call(
        "identity:setup",
        json!({
            "name": "Snapshot Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@snapshot.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": today
        }),
    );
    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");
    let party = app.call(
        "parties:create",
        json!({
            "name": "Snapshot Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    let item = app.call(
        "items:create",
        json!({
            "name": "Snapshot Item",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    let purchase = app.call(
        "vouchers:post",
        json!({
            "requestId": "snapshot-purchase-0001",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Snapshot Item",
                "qtyE4": 10_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let purchase_id = purchase["id"].as_i64().expect("purchase id");

    app.call(
        "inventory:transition",
        json!({ "mode": "NONE", "treatment": "FREEZE", "effectiveDate": today }),
    );

    // Editing the old bill must keep its TRACKED snapshot.
    app.call(
        "vouchers:update",
        json!({
            "id": purchase_id,
            "requestId": "snapshot-purchase-edit",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Snapshot Item",
                "qtyE4": 12_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let (old_stock, mode): (i64, String) = app
        .inner
        .conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1),
               (SELECT inventory_mode FROM vouchers WHERE id = ?1)",
            rusqlite::params![purchase_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("old voucher");
    assert_eq!(mode, "TRACKED");
    assert_eq!(old_stock, 1, "The edit keeps the original stock effect");

    // A new bill after the toggle writes no stock.
    let new_purchase = app.call(
        "vouchers:post",
        json!({
            "requestId": "snapshot-purchase-0002",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Snapshot Item",
                "qtyE4": 5_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let new_id = new_purchase["id"].as_i64().expect("new purchase id");
    let new_stock: i64 = app
        .inner
        .conn
        .query_row(
            "SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1",
            rusqlite::params![new_id],
            |row| row.get(0),
        )
        .expect("new voucher");
    assert_eq!(new_stock, 0, "A NONE bill writes no stock");
}

#[test]
fn a_non_stock_item_skips_stock_even_in_tracked_mode() {
    let mut app = Harness::new("inventory-item-flag");
    let today = cb::state::today_iso();

    app.call(
        "identity:setup",
        json!({
            "name": "Flag Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@flag.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": today
        }),
    );
    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");
    let party = app.call(
        "parties:create",
        json!({
            "name": "Flag Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");
    let item = app.call(
        "items:create",
        json!({
            "name": "Consumable",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "tracksInventory": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");
    assert_eq!(item["tracksInventory"], json!(false));

    let purchase = app.call(
        "vouchers:post",
        json!({
            "requestId": "flag-purchase-0001",
            "type": "PURCHASE",
            "date": today,
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [{
                "itemId": item_id,
                "description": "Consumable",
                "qtyE4": 10_000,
                "rateMinor": 175_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let purchase_id = purchase["id"].as_i64().expect("purchase id");
    let (stock_rows, purchases): (i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1),
               COALESCE((SELECT SUM(l.debit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.voucher_id = ?1 AND a.system_key = 'PURCHASES'), 0)",
            rusqlite::params![purchase_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("non-stock purchase");
    assert_eq!(stock_rows, 0);
    assert_eq!(purchases, 175_000);
}

#[test]
fn persisted_login_is_restored_after_restart() {
    let root = std::env::temp_dir().join(format!("crown-books-it-remember-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).expect("temp dir");
    let paths = cb::paths::Paths {
        user_data: root.clone(),
        database: root.join("crown-books.db"),
        backups: root.join("backups"),
        logs: root.join("logs"),
    };
    paths.ensure().expect("data dirs");

    {
        let conn = cb::db::open(&paths.database).expect("open");
        cb::db::migrate(&conn).expect("migrate");
        cb::db::seed::seed_permissions(&conn).expect("seed");
        let mut inner = cb::state::Inner { conn, session: None };
        let mut ctx = cb::state::Ctx::new(&mut inner, &paths, None);
        let args = vec![json!({
            "name": "Restart Books",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@restart.test",
            "ownerPassword": "correct-horse"
        })];
        cb::rpc::dispatch(&mut ctx, "identity:setup", &args).expect("setup");
    }

    // Fresh process equivalent: reopen the file and restore the remembered user.
    let conn = cb::db::open(&paths.database).expect("reopen");
    cb::db::migrate(&conn).expect("migrate again");
    let session = cb::identity::app::restore_remembered_login(&conn)
        .expect("restore")
        .expect("a remembered session");
    assert_eq!(session.company_name, "Restart Books");
    assert_eq!(session.role_name, "Owner");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn inventory_none_posts_bills_without_stock_or_cogs() {
    let mut app = Harness::new("inventory-none");

    let session = app.call(
        "identity:setup",
        json!({
            "name": "Bills Only Traders",
            "ownerFullName": "Owner",
            "ownerEmail": "owner@bills-only.test",
            "ownerPassword": "correct-horse",
            "stateCode": "27",
            "booksBeginDate": "2026-04-01",
            "inventoryMode": "NONE"
        }),
    );
    assert_eq!(session["companyName"], json!("Bills Only Traders"));

    let company = app.call("identity:company", Value::Null);
    assert_eq!(company["inventoryMode"], json!("NONE"), "{company}");

    let units = app.call("units:list", json!({}));
    let nos_id = units
        .as_array()
        .unwrap()
        .iter()
        .find(|unit| unit["symbol"] == json!("nos"))
        .and_then(|unit| unit["id"].as_i64())
        .expect("Nos unit");

    let party = app.call(
        "parties:create",
        json!({
            "name": "Bills Only Buyer",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": true,
            "creditDays": 0
        }),
    );
    let party_id = party["id"].as_i64().expect("party id");

    let item = app.call(
        "items:create",
        json!({
            "name": "Bills Only Item",
            "hsnSac": "1006",
            "uomId": nos_id,
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 20_000,
            "purchasePriceMinor": 8_000,
            "salePriceIncludesTax": true,
            "purchasePriceIncludesTax": false
        }),
    );
    let item_id = item["id"].as_i64().expect("item id");

    let line = json!({
        "itemId": item_id,
        "description": "Bills Only Item",
        "qtyE4": 10_000,
        "rateMinor": 175_000,
        "rateIncludesTax": false,
        "discountBps": 0,
        "gstRateBps": 1800
    });

    let purchase = app.call(
        "vouchers:post",
        json!({
            "requestId": "inventory-none-purchase-0001",
            "type": "PURCHASE",
            "date": "2026-04-11",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "supplierBillMissing": true,
            "lines": [line]
        }),
    );
    let purchase_id = purchase["id"].as_i64().expect("purchase id");

    // A goods purchase in NONE writes no stock and debits Purchases, not Inventory.
    let (stock_rows, inventory_debit, purchases_debit): (i64, i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1),
               COALESCE((SELECT SUM(l.debit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.voucher_id = ?1 AND a.system_key = 'INVENTORY'), 0),
               COALESCE((SELECT SUM(l.debit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.voucher_id = ?1 AND a.system_key = 'PURCHASES'), 0)",
            rusqlite::params![purchase_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("purchase ledger");
    assert_eq!(stock_rows, 0, "no stock movement in NONE");
    assert_eq!(inventory_debit, 0, "inventory untouched in NONE");
    assert_eq!(purchases_debit, 175_000, "goods purchase debits Purchases");

    let sale = app.call(
        "vouchers:post",
        json!({
            "requestId": "inventory-none-sale-0001",
            "type": "SALES",
            "date": "2026-04-12",
            "partyId": party_id,
            "placeOfSupplyStateCode": "27",
            "lines": [{
                "itemId": item_id,
                "description": "Bills Only Item",
                "qtyE4": 10_000,
                "rateMinor": 200_000,
                "rateIncludesTax": false,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );
    let sale_id = sale["id"].as_i64().expect("sale id");

    let (sale_stock_rows, cogs_debit): (i64, i64) = app
        .inner
        .conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM stock_movements WHERE voucher_id = ?1),
               COALESCE((SELECT SUM(l.debit_minor) FROM ledger_lines l
                         JOIN accounts a ON a.id = l.account_id
                         WHERE l.voucher_id = ?1 AND a.system_key = 'COGS'), 0)",
            rusqlite::params![sale_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("sale ledger");
    assert_eq!(sale_stock_rows, 0, "a sale in NONE moves no stock");
    assert_eq!(cogs_debit, 0, "a sale in NONE posts no COGS");
}
