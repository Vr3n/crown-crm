-- Filing periods, bill edit versions and the manual filing batch.
--
-- A filing period is a calendar month. Its due date is the 10th of the next
-- month, the product's load/lock date. The period row is the lock authority;
-- the voucher keeps a stable id and a version chain.

CREATE TABLE filing_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN', -- OPEN | LOCKED | FILED
  locked_at TEXT,
  filed_at TEXT,
  filed_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, period_start)
);
CREATE INDEX idx_filing_periods_company_due ON filing_periods(company_id, due_date);

ALTER TABLE vouchers ADD COLUMN filing_period_id INTEGER REFERENCES filing_periods(id);
ALTER TABLE vouchers ADD COLUMN filing_status TEXT NOT NULL DEFAULT 'PENDING'; -- PENDING | FILED
ALTER TABLE vouchers ADD COLUMN reported_at TEXT;
ALTER TABLE vouchers ADD COLUMN reference_voucher_id INTEGER REFERENCES vouchers(id);
ALTER TABLE vouchers ADD COLUMN reference_kind TEXT; -- REFERENCE | CREDIT_NOTE | DEBIT_NOTE
ALTER TABLE vouchers ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX idx_vouchers_filing ON vouchers(company_id, filing_period_id, filing_status);
CREATE INDEX idx_vouchers_reference ON vouchers(company_id, reference_voucher_id);

CREATE TABLE voucher_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  voucher_id INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  change_reason TEXT,
  actor_user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (voucher_id, version_no)
);
CREATE INDEX idx_voucher_versions_company ON voucher_versions(company_id, voucher_id);

CREATE TABLE filing_batch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  period_id INTEGER NOT NULL REFERENCES filing_periods(id),
  voucher_id INTEGER NOT NULL REFERENCES vouchers(id),
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reversed_at TEXT,
  reversed_by INTEGER REFERENCES users(id)
);
CREATE INDEX idx_filing_batch_period ON filing_batch_items(company_id, period_id);
CREATE INDEX idx_filing_batch_voucher ON filing_batch_items(company_id, voucher_id);

-- Backfill one filing period for every month that already has a bill.
INSERT OR IGNORE INTO filing_periods (company_id, period_start, period_end, due_date, status)
SELECT DISTINCT
  company_id,
  date(voucher_date, 'start of month'),
  date(voucher_date, 'start of month', '+1 month', '-1 day'),
  date(voucher_date, 'start of month', '+1 month', '+9 days'),
  'OPEN'
FROM vouchers
WHERE voucher_type IN ('SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE');

UPDATE filing_periods
SET status = 'LOCKED'
WHERE due_date < date('now') AND status = 'OPEN';

UPDATE vouchers
SET filing_period_id = (
  SELECT fp.id
  FROM filing_periods fp
  WHERE fp.company_id = vouchers.company_id
    AND fp.period_start = date(vouchers.voucher_date, 'start of month')
)
WHERE voucher_type IN ('SALES', 'PURCHASE', 'CREDIT_NOTE', 'DEBIT_NOTE');
