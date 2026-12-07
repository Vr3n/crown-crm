-- Inventory transitions and per-item stock policy (issue #63).
--
-- The company mode was introduced in 0008. This migration adds the audit trail
-- that lets a company change it safely, the per-item flag that decides whether a
-- goods line moves stock, and the snapshot columns that keep an old bill's
-- stock meaning after a later toggle.

ALTER TABLE companies ADD COLUMN inventory_mode_changed_at TEXT;

ALTER TABLE items ADD COLUMN tracks_inventory INTEGER NOT NULL DEFAULT 1
  CHECK (tracks_inventory IN (0, 1));
UPDATE items SET tracks_inventory = 0 WHERE is_service = 1;

ALTER TABLE voucher_item_lines ADD COLUMN tracks_inventory INTEGER NOT NULL DEFAULT 1
  CHECK (tracks_inventory IN (0, 1));

ALTER TABLE vouchers ADD COLUMN inventory_mode TEXT NOT NULL DEFAULT 'TRACKED'
  CHECK (inventory_mode IN ('TRACKED', 'NONE'));

CREATE TABLE inventory_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  effective_date TEXT NOT NULL,
  from_mode TEXT NOT NULL CHECK (from_mode IN ('TRACKED', 'NONE')),
  to_mode TEXT NOT NULL CHECK (to_mode IN ('TRACKED', 'NONE')),
  -- FREEZE keeps the Inventory balance and stops movements.
  -- RECLASSIFY moves the balance to COGS in the same transaction.
  -- OPENING is the opt-in path: a counted opening stock and valuation.
  stock_treatment TEXT NOT NULL CHECK (stock_treatment IN ('FREEZE', 'RECLASSIFY', 'OPENING')),
  stock_value_minor INTEGER NOT NULL DEFAULT 0,
  adjustment_voucher_id INTEGER REFERENCES vouchers(id),
  reason TEXT,
  actor_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_inventory_transitions_company
  ON inventory_transitions(company_id, id);
