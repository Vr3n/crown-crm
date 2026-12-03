/**
 * The import domain, independent of React and of the spreadsheet library.
 *
 * A workbook is reduced to a plain matrix of cell values before it reaches this
 * module. Everything below works on that matrix, so the same logic can later
 * run in Rust without changing the shape of a plan.
 */

import type { AccountGroupNature } from '../contracts/masters'

export type ImportTarget = 'PURCHASE' | 'SALES'

/** A cell as the spreadsheet library returns it. Dates stay dates. */
export type CellValue = string | number | boolean | Date | null

export interface SheetData {
  name: string
  /** Rectangular, row 0 is the first row of the sheet. Trailing blanks trimmed. */
  rows: CellValue[][]
  rowCount: number
  colCount: number
}

export interface WorkbookNote {
  code: string
  message: string
}

export interface WorkbookData {
  fileName: string
  sheets: SheetData[]
  /** How a Tally print register was adapted, shown on the range step. */
  notes?: WorkbookNote[]
  /** Bill-level and line-level findings from the adapter, merged by row. */
  sourceIssues?: RowIssue[]
}

/** Inclusive, zero-based, absolute to the sheet. */
export interface CellRange {
  sheet: string
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

/** One row of the group sheet, before any tree is built. */
export interface SourceGroup {
  /** 1-based Excel row, so an issue can point at it. */
  rowNumber: number
  name: string
  parentName: string | null
  nature: AccountGroupNature | null
}

export type GroupAction = 'create' | 'reuse' | 'blocked'

/** A group the run will create or reuse, in the order it must be written. */
export interface ImportGroup {
  /** Normalised name; stable across retries and used to match a ledger. */
  key: string
  name: string
  parentKey: string | null
  nature: AccountGroupNature
  /** Zero-based, the repository's meaning: a primary group is 0. */
  depth: number
  status: GroupAction
  existingGroupId: number | null
  issues: RowIssue[]
}

export interface Selection {
  range: CellRange
  /** Absolute row index of the column names. Null means the sheet has none. */
  headerRow: number | null
}

export type FieldKey =
  | 'billNo'
  | 'date'
  | 'party'
  | 'partyGstin'
  | 'partyGroup'
  | 'dueDate'
  | 'placeOfSupply'
  | 'narration'
  | 'item'
  | 'description'
  | 'hsn'
  | 'qty'
  | 'uom'
  | 'rate'
  | 'discount'
  | 'gst'

export type FieldGroup = 'bill' | 'line'

export interface FieldDef {
  key: FieldKey
  label: string
  group: FieldGroup
  required: boolean
  /** One sentence a shopkeeper understands, not a column definition. */
  help: string
  /** Header names and abbreviations seen in real files. */
  aliases: string[]
  example: string
}

/** Field key to absolute column index. A missing key is unmapped. */
export type FieldMapping = Partial<Record<FieldKey, number>>

export interface ImportOptions {
  pricesIncludeTax: boolean
  createMissingParties: boolean
  createMissingItems: boolean
}

export const DEFAULT_OPTIONS: ImportOptions = {
  pricesIncludeTax: false,
  createMissingParties: true,
  createMissingItems: false
}

/** A user decision for one distinct party name. */
export type PartyResolution =
  { kind: 'existing'; partyId: number } | { kind: 'create' } | { kind: 'skip' }

export type PartyResolutionMap = Record<string, PartyResolution>

export type IssueSeverity = 'error' | 'warning'

export interface RowIssue {
  /** 1-based Excel row, so the user can find it. */
  rowNumber: number
  field: FieldKey | 'row' | 'group'
  severity: IssueSeverity
  code: string
  message: string
  fix: string
}

export interface ParsedRow {
  rowNumber: number
  billNo: string | null
  date: string | null
  partyName: string
  partyGstin: string | null
  partyGroup: string | null
  dueDate: string | null
  placeOfSupply: string | null
  narration: string | null
  itemName: string | null
  description: string
  hsn: string | null
  qtyE4: number
  uom: string | null
  rateMinor: number
  discountBps: number
  gstRateBps: number
  rateIncludesTax: boolean
  issues: RowIssue[]
}

export interface ImportLine {
  rowNumber: number
  itemId: number | null
  /** Set when the item does not exist and the create option is on. */
  newItemKey: string | null
  description: string
  hsn: string | null
  uom: string | null
  qtyE4: number
  rateMinor: number
  discountBps: number
  gstRateBps: number
  rateIncludesTax: boolean
  taxableMinor: number
  cgstMinor: number
  sgstMinor: number
  igstMinor: number
  totalMinor: number
}

export type PartyAction = 'matched' | 'create' | 'unresolved'

export interface ImportBill {
  /** Stable within one plan; used for the request id and React keys. */
  key: string
  billNo: string | null
  date: string | null
  /** April to March year the date falls in, '' when the date is invalid. */
  financialYear: string
  outOfFileFy: boolean
  dueDate: string | null
  partyName: string
  partyGstin: string | null
  partyId: number | null
  partyAction: PartyAction
  /** The account group this ledger sits under, as written in the file. */
  groupKey: string | null
  groupName: string | null
  placeOfSupply: string | null
  narration: string | null
  lines: ImportLine[]
  issues: RowIssue[]
  taxableMinor: number
  cgstMinor: number
  sgstMinor: number
  igstMinor: number
  roundOffMinor: number
  totalMinor: number
  status: 'ready' | 'blocked'
}

export type OutOfFyResolution = 'shift' | 'discard'

/** One bill whose date belongs to a different financial year than the file's. */
export interface OutOfFyBill {
  key: string
  bill: ImportBill
  resolution: OutOfFyResolution | null
}

export interface NewParty {
  key: string
  name: string
  gstin: string | null
}

export interface NewItem {
  key: string
  name: string
  gstRateBps: number
}

export interface ImportStats {
  bills: number
  lines: number
  totalMinor: number
  errors: number
  warnings: number
  readyBills: number
  blockedBills: number
  outOfFy: number
  outOfFyResolved: number
  newParties: number
  newItems: number
  newGroups: number
  reusedGroups: number
  blockedGroups: number
  freeTextLines: number
}

export interface ImportPlan {
  target: ImportTarget
  bills: ImportBill[]
  outOfFyBills: OutOfFyBill[]
  groups: ImportGroup[]
  issues: RowIssue[]
  newParties: NewParty[]
  newItems: NewItem[]
  stats: ImportStats
  canImport: boolean
  blockingReason: string | null
}

export type BillRunStatus = 'queued' | 'posting' | 'posted' | 'failed'

export type GroupRunStatus = 'queued' | 'creating' | 'created' | 'reused' | 'failed'

/** One group write in the run, so the page can show what happened to the tree. */
export interface GroupRun {
  key: string
  label: string
  status: GroupRunStatus
  groupId?: number
  error?: string
}

export interface BillRun {
  key: string
  label: string
  rowNumbers: number[]
  status: BillRunStatus
  voucherId?: number
  number?: string
  error?: string
  errorCode?: string
}

export interface PostingState {
  groups: GroupRun[]
  bills: BillRun[]
  startedAt: number
  finishedAt?: number
}

export interface ImportResult {
  id: number
  number: string
}
