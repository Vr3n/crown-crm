-- Optional inventory (issue #63).
--
-- The company chooses whether the books maintain stock at all. The default is
-- TRACKED so every existing company keeps its current behaviour after the
-- migration: purchases debit Inventory, sales credit it through COGS and every
-- goods line writes a stock movement.
--
-- NONE is the "bills only" mode. Bills still carry items, quantities and GST,
-- but posting writes no stock movement and no COGS line; goods purchases debit
-- Purchases instead of Inventory. The mode is chosen once during first-run
-- setup and is not editable from the company profile until the audited
-- transition flow (opt out / opt in with opening stock) ships.

ALTER TABLE companies ADD COLUMN inventory_mode TEXT NOT NULL DEFAULT 'TRACKED'
  CHECK (inventory_mode IN ('TRACKED', 'NONE'));
