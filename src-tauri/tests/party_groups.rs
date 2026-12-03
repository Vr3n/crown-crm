//! A party ledger can sit under the group the chart of accounts chose.
//!
//! Tally lets a customer be grouped by region, channel or agent under Sundry
//! Debtors, and a supplier the same way under Sundry Creditors. These tests
//! prove the API places the ledger there, refuses a group whose nature cannot
//! hold the party, and moves an existing ledger without splitting its history.

mod common;

use common::{group_id, id, rows, Harness};
use serde_json::{json, Value};

fn account_by_name<'a>(accounts: &'a Value, name: &str) -> &'a Value {
    rows(accounts)
        .iter()
        .find(|row| row["name"] == json!(name))
        .unwrap_or_else(|| panic!("missing account {name}"))
}

#[test]
fn a_party_keeps_the_group_it_is_given() {
    let mut app = Harness::new("party-groups");
    app.setup_company("Crown Books", "27");

    let groups = app.call("accounts:groups", Value::Null);
    let debtors = group_id(&groups, "Sundry Debtors");
    let creditors = group_id(&groups, "Sundry Creditors");

    let north = app.call(
        "accounts:groupCreate",
        json!({ "name": "North Debtors", "parentId": debtors }),
    );
    let north_id = id(&north);
    let south = app.call(
        "accounts:groupCreate",
        json!({ "name": "South Debtors", "parentId": debtors }),
    );
    let south_id = id(&south);
    let local_suppliers = app.call(
        "accounts:groupCreate",
        json!({ "name": "Local Suppliers", "parentId": creditors }),
    );
    let local_suppliers_id = id(&local_suppliers);

    // A customer is an asset side ledger, so it lands under the chosen asset group.
    let customer = app.call(
        "parties:create",
        json!({
            "name": "North Traders",
            "stateCode": "27",
            "isCustomer": true,
            "isSupplier": false,
            "groupId": north_id,
            "openingBalanceMinor": 12345,
            "openingBalanceDate": "2026-04-01"
        }),
    );
    let customer_id = id(&customer);
    assert_eq!(customer["groupId"], json!(north_id));
    assert_eq!(customer["groupName"], json!("North Debtors"));

    let accounts = app.call("accounts:list", json!({}));
    let ledger = account_by_name(&accounts, "North Traders");
    assert_eq!(ledger["groupName"], json!("North Debtors"));
    assert_eq!(ledger["type"], json!("ASSET"));
    let ledger_id = id(ledger);

    // A supplier is a liability side ledger.
    let supplier = app.call(
        "parties:create",
        json!({
            "name": "Local Supply Co",
            "stateCode": "27",
            "isCustomer": false,
            "isSupplier": true,
            "groupId": local_suppliers_id
        }),
    );
    assert_eq!(supplier["groupId"], json!(local_suppliers_id));
    assert_eq!(supplier["groupName"], json!("Local Suppliers"));

    // No group keeps the seeded default, so existing callers do not change.
    let plain = app.call(
        "parties:create",
        json!({ "name": "Default Traders", "isCustomer": true }),
    );
    assert_eq!(plain["groupName"], json!("Sundry Debtors"));

    // A liability group cannot hold a customer ledger.
    assert_eq!(
        app.err(
            "parties:create",
            json!({
                "name": "Wrong Side",
                "isCustomer": true,
                "groupId": local_suppliers_id
            })
        ),
        "PARTY_GROUP_MISMATCH"
    );

    // Post a sale, then move the ledger. The account id and its lines survive.
    let item = app.call(
        "items:create",
        json!({
            "name": "Widget",
            "hsnSac": "8471",
            "gstRateBps": 1800,
            "isService": false,
            "salePriceMinor": 10000,
            "purchasePriceMinor": 8000
        }),
    );
    let sale = app.call(
        "vouchers:post",
        json!({
            "requestId": "party-group-sale",
            "type": "SALES",
            "date": "2026-04-10",
            "partyId": customer_id,
            "lines": [{
                "itemId": item["id"],
                "description": "Widget",
                "hsn": "8471",
                "uom": "nos",
                "qtyE4": 10000,
                "rateMinor": 10000,
                "discountBps": 0,
                "gstRateBps": 1800
            }]
        }),
    );

    let moved = app.call(
        "parties:update",
        json!({ "id": customer_id, "groupId": south_id }),
    );
    assert_eq!(moved["groupId"], json!(south_id));
    assert_eq!(moved["groupName"], json!("South Debtors"));
    assert_eq!(
        moved["openingBalanceMinor"],
        json!(12345),
        "the opening balance stays on the party"
    );

    let accounts = app.call("accounts:list", json!({}));
    let ledger = account_by_name(&accounts, "North Traders");
    assert_eq!(id(ledger), ledger_id, "the same ledger moved, it was not recreated");
    assert_eq!(ledger["groupName"], json!("South Debtors"));
    assert_eq!(ledger["balanceMinor"], json!(11800), "the posted sale is still on it");

    let detail = app.call("vouchers:get", json!({ "id": id(&sale) }));
    assert_eq!(detail["partyName"], json!("North Traders"));
    assert_eq!(detail["totalMinor"], json!(11800));

    // An explicit null returns the ledger to the seeded group.
    let reset = app.call("parties:update", json!({ "id": customer_id, "groupId": null }));
    assert_eq!(reset["groupName"], json!("Sundry Debtors"));
    let accounts = app.call("accounts:list", json!({}));
    assert_eq!(
        id(account_by_name(&accounts, "North Traders")),
        ledger_id,
        "resetting reuses the same ledger"
    );
}
