//! End-to-end filing lifecycle through the RPC dispatcher.
//!
//! One company, one customer, one supplier and one item. The test posts a bill
//! in the open month and one in a locked month, edits the open bill, creates a
//! reference bill from the locked one, posts an optional credit note, reads the
//! dashboard queue, files the period, proves both bills are locked, then
//! reopens the period.

mod common;

use common::{id, rows, Harness};
use serde_json::{json, Value};

fn sale_line(item_id: i64, qty_e4: i64, rate_minor: i64) -> Value {
    json!({
        "itemId": item_id,
        "description": "Widget",
        "hsn": "8471",
        "uom": "nos",
        "qtyE4": qty_e4,
        "rateMinor": rate_minor,
        "discountBps": 0,
        "gstRateBps": 1800
    })
}

fn purchase_line(item_id: i64, qty_e4: i64, rate_minor: i64) -> Value {
    json!({
        "itemId": item_id,
        "description": "Widget",
        "hsn": "8471",
        "uom": "nos",
        "qtyE4": qty_e4,
        "rateMinor": rate_minor,
        "discountBps": 0,
        "gstRateBps": 1800
    })
}

fn find_period<'a>(queue: &'a Value, start: &str) -> &'a Value {
    rows(queue)
        .iter()
        .find(|period| period["periodStart"] == json!(start))
        .unwrap_or_else(|| panic!("missing filing period {start}"))
}

#[test]
fn bill_edit_window_reference_bill_and_filing_queue() {
    let mut app = Harness::new("filing-flow");
    app.setup_company("Crown Books", "27");

    let customer = app.call(
        "parties:create",
        json!({ "name": "Open Traders", "stateCode": "27", "isCustomer": true }),
    );
    let customer_id = id(&customer);
    let supplier = app.call(
        "parties:create",
        json!({ "name": "Supply Co", "stateCode": "27", "isSupplier": true }),
    );
    let supplier_id = id(&supplier);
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
    let item_id = id(&item);

    // A bill in the current month is inside the edit window. The environment
    // date is 2026-12-06, so its period is December 2026 and it locks on
    // 2027-01-10.
    let open_bill = app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-open-sale",
            "type": "SALES",
            "date": "2026-12-05",
            "partyId": customer_id,
            "lines": [sale_line(item_id, 10000, 10000)]
        }),
    );
    let open_id = id(&open_bill);
    let open_number = open_bill["number"].clone();
    assert!(
        open_number.as_str().unwrap_or_default().starts_with("INV/"),
        "unexpected number {open_number}"
    );

    let detail = app.call("vouchers:get", json!({ "id": open_id }));
    assert_eq!(detail["canEdit"], json!(true));
    assert_eq!(detail["canReference"], json!(false));
    assert_eq!(detail["filingDueDate"], json!("2027-01-10"));
    assert_eq!(detail["version"], json!(1));

    // Edit in place. The number and id must stay; the version and totals move.
    let edited = app.call(
        "vouchers:update",
        json!({
            "id": open_id,
            "requestId": "e2e-open-edit",
            "type": "SALES",
            "date": "2026-12-06",
            "partyId": customer_id,
            "lines": [sale_line(item_id, 20000, 10000)]
        }),
    );
    assert_eq!(id(&edited), open_id);
    assert_eq!(edited["number"], open_number);
    let edited_detail = app.call("vouchers:get", json!({ "id": open_id }));
    assert_eq!(edited_detail["version"], json!(2));
    assert_eq!(edited_detail["totalMinor"], json!(23600));
    assert_eq!(edited_detail["canEdit"], json!(true));

    // The invoice number is immutable.
    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": open_id,
                "requestId": "e2e-renumber",
                "number": "INV/2026-27/999",
                "type": "SALES",
                "date": "2026-12-06",
                "partyId": customer_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "VALIDATION_ERROR"
    );

    // A changed customer reference is checked against other live invoices.
    app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-reference-owner",
            "type": "SALES",
            "date": "2026-12-05",
            "partyId": customer_id,
            "referenceNo": "DUP-1",
            "lines": [sale_line(item_id, 10000, 10000)]
        }),
    );
    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": open_id,
                "requestId": "e2e-duplicate-edit",
                "type": "SALES",
                "date": "2026-12-06",
                "partyId": customer_id,
                "referenceNo": "DUP-1",
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "DUPLICATE_SALES_REFERENCE"
    );

    // A bill from April 2026 is already locked. It cannot be edited, but it can
    // be referenced.
    let locked = app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-locked-sale",
            "type": "SALES",
            "date": "2026-04-10",
            "partyId": customer_id,
            "lines": [sale_line(item_id, 10000, 10000)]
        }),
    );
    let locked_id = id(&locked);
    let locked_number = locked["number"].clone();
    let locked_detail = app.call("vouchers:get", json!({ "id": locked_id }));
    assert_eq!(locked_detail["canEdit"], json!(false));
    assert_eq!(locked_detail["canReference"], json!(true));

    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": locked_id,
                "requestId": "e2e-locked-edit",
                "type": "SALES",
                "date": "2026-04-10",
                "partyId": customer_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "EDIT_WINDOW_CLOSED"
    );

    // A reference bill is a new number and keeps the original link.
    let reference = app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-reference",
            "type": "SALES",
            "date": "2026-12-06",
            "partyId": customer_id,
            "referenceVoucherId": locked_id,
            "lines": [sale_line(item_id, 15000, 10000)]
        }),
    );
    let reference_id = id(&reference);
    assert_ne!(reference["number"], locked_number);
    let reference_detail = app.call("vouchers:get", json!({ "id": reference_id }));
    assert_eq!(reference_detail["referenceVoucherId"], json!(locked_id));
    assert_eq!(reference_detail["referenceNumber"], locked_number);
    assert_eq!(reference_detail["referenceKind"], json!("REFERENCE"));
    assert_eq!(reference_detail["canEdit"], json!(true));

    let locked_after = app.call("vouchers:get", json!({ "id": locked_id }));
    let references = rows(&locked_after["references"]);
    assert!(references.iter().any(|row| row["id"] == json!(reference_id)));
    assert_eq!(locked_after["number"], locked_number);
    assert_eq!(locked_after["version"], json!(1));

    // A reference bill cannot be made while the original is still editable.
    assert_eq!(
        app.err(
            "vouchers:post",
            json!({
                "requestId": "e2e-reference-open",
                "type": "SALES",
                "date": "2026-12-06",
                "partyId": customer_id,
                "referenceVoucherId": open_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "VALIDATION_ERROR"
    );

    // The optional credit note follows the same link and is not part of the
    // queue's sales/purchase bill lists.
    let credit = app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-credit-note",
            "type": "CREDIT_NOTE",
            "date": "2026-12-06",
            "partyId": customer_id,
            "referenceVoucherId": locked_id,
            "lines": [sale_line(item_id, 5000, 10000)]
        }),
    );
    let credit_id = id(&credit);
    let credit_detail = app.call("vouchers:get", json!({ "id": credit_id }));
    assert_eq!(credit_detail["referenceKind"], json!("CREDIT_NOTE"));
    assert_eq!(credit_detail["referenceVoucherId"], json!(locked_id));

    // A current purchase bill shares the December period but is a separate list.
    app.call(
        "vouchers:post",
        json!({
            "requestId": "e2e-open-purchase",
            "type": "PURCHASE",
            "date": "2026-12-05",
            "partyId": supplier_id,
            "supplierBillNo": "SUP-001",
            "lines": [purchase_line(item_id, 10000, 8000)]
        }),
    );

    let queue = app.call("filing:queue", json!({ "limit": 12 }));
    let december = find_period(&queue, "2026-12-01");
    assert_eq!(december["status"], json!("OPEN"));
    assert_eq!(december["dueDate"], json!("2027-01-10"));
    let december_bills = rows(&december["bills"]);
    assert!(december_bills.iter().any(|bill| bill["type"] == json!("SALES")));
    assert!(december_bills.iter().any(|bill| bill["type"] == json!("PURCHASE")));
    assert!(!december_bills.iter().any(|bill| bill["id"] == json!(credit_id)));
    let april = find_period(&queue, "2026-04-01");
    assert_eq!(april["status"], json!("LOCKED"));

    // File the period. Every posted bill in it locks immediately.
    let filed = app.call(
        "filing:markFiled",
        json!({ "periodId": december["id"], "requestId": "e2e-file-december" }),
    );
    assert_eq!(filed["period"]["status"], json!("FILED"));
    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": open_id,
                "requestId": "e2e-edit-filed",
                "type": "SALES",
                "date": "2026-12-06",
                "partyId": customer_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "FILED_VOUCHER"
    );
    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": reference_id,
                "requestId": "e2e-edit-reference-filed",
                "type": "SALES",
                "date": "2026-12-06",
                "partyId": customer_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "FILED_VOUCHER"
    );
    assert_eq!(
        app.err(
            "vouchers:post",
            json!({
                "requestId": "e2e-post-into-filed",
                "type": "SALES",
                "date": "2026-12-07",
                "partyId": customer_id,
                "lines": [sale_line(item_id, 10000, 10000)]
            })
        ),
        "FILED_VOUCHER"
    );

    // The replay returns the stored response, not a second filing.
    let replay = app.call(
        "filing:markFiled",
        json!({ "periodId": december["id"], "requestId": "e2e-file-december" }),
    );
    assert_eq!(replay["period"]["status"], json!("FILED"));

    // Reopening restores the pre-lock state; the future period is still open.
    let reopened = app.call(
        "filing:unmarkFiled",
        json!({ "periodId": december["id"], "requestId": "e2e-unfile-december" }),
    );
    assert_eq!(reopened["period"]["status"], json!("OPEN"));
    let editable_again = app.call(
        "vouchers:update",
        json!({
            "id": open_id,
            "requestId": "e2e-edit-reopened",
            "type": "SALES",
            "date": "2026-12-06",
            "partyId": customer_id,
            "lines": [sale_line(item_id, 12000, 10000)]
        }),
    );
    assert_eq!(editable_again["number"], open_number);

    // A past period that is reopened returns to LOCKED, never OPEN.
    let april_filed = app.call(
        "filing:markFiled",
        json!({ "periodId": april["id"], "requestId": "e2e-file-april" }),
    );
    assert_eq!(april_filed["period"]["status"], json!("FILED"));
    let april_reopened = app.call(
        "filing:unmarkFiled",
        json!({ "periodId": april["id"], "requestId": "e2e-unfile-april" }),
    );
    assert_eq!(april_reopened["period"]["status"], json!("LOCKED"));
}
