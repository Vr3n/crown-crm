export interface TrialBalanceRow {
  /** Account id on a ledger row; `null` on a group row. */
  id: number | null
  /** Group id on a group row; `null` on a ledger. */
  groupId?: number | null
  name: string
  /** The direct group for a ledger; the group's own name on a group row. */
  groupName: string
  type: string
  /** The account's own debit. Zero on a group row. */
  debitMinor: number
  creditMinor: number
  /** 0 for a top-level group. A ledger sits one level below its group. */
  depth?: number
  /** True when the row is an account group carrying a subtree total. */
  isGroup?: boolean
  /** Subtree debit on a group row, zero on a ledger. */
  rollupDebitMinor?: number
  rollupCreditMinor?: number
}

export interface StatementRow {
  date: string
  type: string
  number: string
  narration: string | null
  debitMinor: number
  creditMinor: number
  balanceMinor: number
}

export interface RegisterRow {
  id: number
  date: string
  number: string
  partyName: string | null
  taxableMinor: number
  cgstMinor: number
  sgstMinor: number
  igstMinor: number
  roundOffMinor: number
  totalMinor: number
  status: string
}

export interface StockRow {
  id: number
  name: string
  uom: string | null
  qtyE4: number
  valueMinor: number
}

export interface StockMovementRow {
  id: number
  voucherId: number
  date: string
  number: string
  type: string
  partyName: string | null
  qtyInE4: number
  qtyOutE4: number
  unitCostMinor: number
  narration: string | null
}

/**
 * One posted stock movement on the company-wide item ledger. This is the raw
 * movement row the item analysis reads, not a per-item aggregate.
 */
export interface StockFlowRow {
  itemId: number
  date: string
  qtyInE4: number
  qtyOutE4: number
  unitCostMinor: number
}

export interface ReceivableRow {
  partyId: number
  partyName: string
  notDueMinor: number
  overdueMinor: number
  totalMinor: number
  /**
   * Outstanding by age bucket: 0-30, 31-60, 61-90, 91-180, 180+.
   * Every bill is bucketed, not only the overdue ones, so the first bucket
   * includes bills that are not due yet.
   */
  bucketsMinor: number[]
  /** Outstanding on bills due today or in the next seven days. */
  dueWithin7Minor: number
  /** Outstanding on bills due today or in the next thirty days. */
  dueWithin30Minor: number
}

export interface AgeingRow {
  partyId: number
  partyName: string
  bucketsMinor: number[]
  totalMinor: number
}

/**
 * One month of P&L movement. `month` is `YYYY-MM`. Opening balances are folded
 * into the first month so the series always sums to the report totals; months
 * without ledger activity are filled by the renderer.
 */
export interface ProfitLossMonth {
  month: string
  incomeMinor: number
  expenseMinor: number
  netProfitMinor: number
}

export interface ProfitLossReport {
  income: TrialBalanceRow[]
  expenses: TrialBalanceRow[]
  totalIncomeMinor: number
  totalExpenseMinor: number
  netProfitMinor: number
  monthly: ProfitLossMonth[]
}

export interface BalanceSheetReport {
  assets: TrialBalanceRow[]
  liabilities: TrialBalanceRow[]
  equity: TrialBalanceRow[]
  totalAssetsMinor: number
  totalLiabilitiesMinor: number
  totalEquityMinor: number
  differenceMinor: number
}

export interface ReportRangeInput {
  from: string
  to: string
}
