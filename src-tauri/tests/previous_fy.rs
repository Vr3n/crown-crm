//! Previous-financial-year guard.
//!
//! A manual voucher dated before the current financial year must be refused,
//! while the opening-balance flow and the current year still work.

mod common;

use common::{id, Harness};
use serde_json::{json, Value};

fn sale_line(item_id: i64) -> Value {
    json!({
        "itemId": item_id,
        "description": "Widget",
        "hsn": "8471",
        "uom": "nos",
        "qtyE4": 10000,
        "rateMinor": 10000,
        "discountBps": 0,
        "gstRateBps": 1800
    })
}

#[test]
fn previous_financial_year_is_refused_but_opening_and_current_year_work() {
    let mut app = Harness::new("previous-fy");
    app.setup_company("Crown Books", "27");

    let customer = app.call(
        "parties:create",
        json!({ "name": "Current Traders", "stateCode": "27", "isCustomer": true }),
    );
    let customer_id = id(&customer);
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

    // 31 March 2026 is FY 2025-26; the company's current FY is 2026-27.
    assert_eq!(
        app.err(
            "vouchers:post",
            json!({
                "requestId": "previous-fy-sale",
                "type": "SALES",
                "date": "2026-03-31",
                "partyId": customer_id,
                "lines": [sale_line(item_id)]
            })
        ),
        "PREVIOUS_FY_BLOCKED"
    );

    // The first day of the current FY is accepted.
    let current = app.call(
        "vouchers:post",
        json!({
            "requestId": "current-fy-sale",
            "type": "SALES",
            "date": "2026-04-01",
            "partyId": customer_id,
            "lines": [sale_line(item_id)]
        }),
    );
    let current_id = id(&current);

    // An edit cannot move the bill back into the previous FY.
    assert_eq!(
        app.err(
            "vouchers:update",
            json!({
                "id": current_id,
                "requestId": "previous-fy-edit",
                "type": "SALES",
                "date": "2026-03-31",
                "partyId": customer_id,
                "lines": [sale_line(item_id)]
            })
        ),
        "PREVIOUS_FY_BLOCKED"
    );

    // A receipt in the previous FY is refused too.
    assert_eq!(
        app.err(
            "vouchers:post",
            json!({
                "requestId": "previous-fy-receipt",
                "type": "RECEIPT",
                "date": "2026-03-31",
                "partyId": customer_id,
                "amountMinor": 11800
            })
        ),
        "PREVIOUS_FY_BLOCKED"
    );

    // The opening-balance flow is the exception: it is dated on the books
    // begin date and must still post.
    app.call(
        "parties:create",
        json!({
            "name": "Opening Party",
            "isCustomer": true,
            "openingBalanceMinor": 10000,
            "openingBalanceDate": "2026-04-01"
        }),
    );
    let opening = app.call("vouchers:postOpening", json!({ "date": "2026-04-01" }));
    assert!(
        opening["number"].as_str().is_some_and(|number| number.starts_with("OPN/")),
        "opening: {opening}"
    );
}
