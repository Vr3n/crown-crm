-- Adjacency hierarchy for account groups.
--
-- The tree already exists as account_groups.parent_id. This migration adds the
-- lifecycle state and the parent index that makes the recursive member a point
-- lookup. No backfill: seeded groups are primary roots (parent_id IS NULL).
--
-- A closure table is deliberately not added. The benchmark shows the recursive
-- CTE is inside the report budget at 4,000 groups / 150,000 ledgers.

ALTER TABLE account_groups ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE account_groups ADD COLUMN updated_at TEXT;

CREATE INDEX idx_account_groups_parent ON account_groups(company_id, parent_id);

-- Stock groups use the same shape; the follow-on commit reads them with the
-- same recursive query pattern.
CREATE INDEX idx_stock_groups_parent ON stock_groups(company_id, parent_id);
