import { beforeAll, describe, expect, it } from 'vitest'
import {
  autoMap,
  missingRequiredFields,
  mappingIsComplete
} from '../../src/shared/excel-import/automap'
import { detectHeaderRow, suggestTableRange } from '../../src/shared/excel-import/parse'
import {
  buildPlan,
  buildVoucherInput,
  requestIdFor,
  type BuildPlanInput
} from '../../src/shared/excel-import/plan'
import {
  financialYearFromFileName,
  financialYearOfDate
} from '../../src/shared/excel-import/financial-year'
import { groupKey, planGroups, readGroupSheet } from '../../src/shared/excel-import/groups'
import {
  normalizePartyName,
  parseDateCell,
  parseMoneyMinor,
  parseNumberCell,
  parsePercentCell,
  parseQuantityE4,
  rangeAddress
} from '../../src/shared/excel-import/parse'
import { DEFAULT_OPTIONS } from '../../src/shared/excel-import/types'
import { deriveNumberingFromReferences } from '../../src/shared/numbering'
import type {
  CellValue,
  ImportOptions,
  ImportPlan,
  ImportTarget,
  OutOfFyResolution,
  PartyResolutionMap,
  SheetData,
  SourceGroup
} from '../../src/shared/excel-import/types'
import { createDemoRuntime } from '../../src/renderer/src/features/imports/lib/demo-runtime'
import { sampleWorkbook } from '../../src/renderer/src/features/imports/lib/sample-workbook'
import type { AccountGroupRow, ItemRow, PartyRow } from '../../src/shared/contracts/masters'

let parties: PartyRow[] = []
let items: ItemRow[] = []

beforeAll(async () => {
  const runtime = createDemoRuntime()
  parties = await runtime.listParties()
  items = await runtime.listItems()
})

function sheetNamed(name: string): SheetData {
  const sheet = sampleWorkbook().sheets.find((row) => row.name === name)
  if (!sheet) throw new Error(`Missing sample sheet ${name}`)
  return sheet
}

function planFor(
  sheet: SheetData,
  target: ImportTarget,
  options: Partial<ImportOptions> = {},
  partyResolutions: PartyResolutionMap = {},
  extra: Partial<
    Pick<BuildPlanInput, 'sourceGroups' | 'existingGroups' | 'fileFy' | 'outOfFyChoices'>
  > = {}
): ImportPlan {
  const range = suggestTableRange(sheet.rows, sheet.name, target)
  const headerRow = detectHeaderRow(sheet.rows, range, target)
  const mapping = autoMap(sheet.rows, headerRow, range.startCol, range.endCol, target)
  return buildPlan({
    target,
    rows: sheet.rows,
    range,
    headerRow,
    mapping,
    options: { ...DEFAULT_OPTIONS, ...options },
    parties,
    items,
    partyResolutions,
    companyStateCode: '27',
    roundOffMode: 'INVOICE',
    fileFy: '',
    outOfFyChoices: {},
    ...extra
  })
}

describe('cell parsing', () => {
  it('reads the date formats an Indian workbook actually contains', () => {
    expect(parseDateCell('05-04-2026')).toBe('2026-04-05')
    expect(parseDateCell('05/04/2026')).toBe('2026-04-05')
    expect(parseDateCell('2026-04-05')).toBe('2026-04-05')
    expect(parseDateCell('5 Apr 2026')).toBe('2026-04-05')
    expect(parseDateCell(46_117)).toBe('2026-04-05')
    expect(parseDateCell(new Date(2026, 3, 5))).toBe('2026-04-05')
    expect(parseDateCell('32-13-2026')).toBeNull()
    expect(parseDateCell('')).toBeNull()
  })

  it('reads money, quantity and percentages', () => {
    expect(parseNumberCell('1,23,456.78')).toBe(123_456.78)
    expect(parseNumberCell('₹ 3,855.93')).toBe(3855.93)
    expect(parseMoneyMinor('3,855.93')).toBe(385_593)
    expect(parseQuantityE4('1.2345')).toBe(12_345)
    expect(parsePercentCell(0.18)).toBe(1800)
    expect(parsePercentCell(18)).toBe(1800)
    expect(parsePercentCell('18%')).toBe(1800)
    expect(parsePercentCell('0.5%')).toBe(50)
    expect(parsePercentCell('0.18')).toBe(1800)
  })

  it('normalises a party name without its legal suffix', () => {
    expect(normalizePartyName('M/s Sharma Traders Pvt. Ltd.')).toBe('sharma traders')
    expect(normalizePartyName('Patel Electronics & Co')).toBe('patel electronics and')
  })

  it('formats a range address', () => {
    expect(rangeAddress({ sheet: 'S', startRow: 3, startCol: 0, endRow: 14, endCol: 11 })).toBe(
      'A4:L15'
    )
  })
})

describe('financial year detection', () => {
  it('maps a date to the April to March year it belongs to', () => {
    expect(financialYearOfDate('2025-04-02')).toBe('2025-26')
    expect(financialYearOfDate('2025-03-31')).toBe('2024-25')
    expect(financialYearOfDate('2024-12-31')).toBe('2024-25')
    expect(financialYearOfDate('')).toBe('')
    expect(financialYearOfDate('2025-13-01')).toBe('')
    expect(financialYearOfDate('not-a-date')).toBe('')
  })

  it('reads the year shapes a file name may carry', () => {
    expect(financialYearFromFileName('synthetic-bills-2024-25.xlsx')).toBe('2024-25')
    expect(financialYearFromFileName('sales 2025-26.xlsx')).toBe('2025-26')
    expect(financialYearFromFileName('2025-26CROWNinfotechGS BILL.xlsx')).toBe('2025-26')
    expect(financialYearFromFileName('2026-27CROWNinfotechGS BILL.xlsx')).toBe('2026-27')
    expect(financialYearFromFileName('bills APRIL 2019.xlsx')).toBe('2019-20')
    expect(financialYearFromFileName('JANUARY-18.xlsx')).toBe('2017-18')
    expect(financialYearFromFileName('DECEMBER-17.xlsx')).toBe('2017-18')
    expect(financialYearFromFileName('bills 2019.xlsx')).toBe('2019-20')
    expect(financialYearFromFileName('bills.xlsx')).toBe('')
  })

  it('does not read a date in the name as a year label', () => {
    expect(financialYearFromFileName('bills-2025-04-02.xlsx')).toBe('')
  })
})

describe('finding the table in a real sheet', () => {
  it('skips the title block and stops at the totals row', () => {
    const sheet = sheetNamed('Purchases Apr-Jun')
    const range = suggestTableRange(sheet.rows, sheet.name, 'PURCHASE')
    expect(range.startRow).toBe(3)
    expect(range.endRow).toBe(14)
    expect(range.startCol).toBe(0)
    expect(range.endCol).toBe(12)
    expect(detectHeaderRow(sheet.rows, range, 'PURCHASE')).toBe(3)
  })

  it('prefers the item master over a free-text particulars column', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Particulars', 'Qty', 'Rate', 'GST %'],
      ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100, 18]
    ]
    const mapping = autoMap(rows, 0, 0, 6, 'PURCHASE')
    expect(mapping.item).toBe(3)
    expect(mapping.description).toBeUndefined()
  })

  it('keeps scanning past one blank row between two blocks', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate'],
      ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100],
      [],
      ['A-2', '06-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100]
    ]
    const range = suggestTableRange(rows, 'Blocks', 'PURCHASE')
    expect(range.startRow).toBe(0)
    expect(range.endRow).toBe(3)
  })

  it('stops at a totals row even when its first cell is blank', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate'],
      ['A-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 100],
      [null, 'Total', null, null, 1, 100]
    ]
    const range = suggestTableRange(rows, 'Totals', 'PURCHASE')
    expect(range.endRow).toBe(1)
  })

  it('maps every purchase column from its header', () => {
    const sheet = sheetNamed('Purchases Apr-Jun')
    const range = suggestTableRange(sheet.rows, sheet.name, 'PURCHASE')
    const headerRow = detectHeaderRow(sheet.rows, range, 'PURCHASE')
    const mapping = autoMap(sheet.rows, headerRow, range.startCol, range.endCol, 'PURCHASE')
    expect(mapping.billNo).toBe(0)
    expect(mapping.date).toBe(1)
    expect(mapping.party).toBe(2)
    expect(mapping.partyGstin).toBe(3)
    expect(mapping.item).toBe(4)
    expect(mapping.hsn).toBe(5)
    expect(mapping.qty).toBe(6)
    expect(mapping.uom).toBe(7)
    expect(mapping.rate).toBe(8)
    expect(mapping.discount).toBe(9)
    expect(mapping.gst).toBe(10)
    expect(mapping.placeOfSupply).toBe(11)
    expect(mapping.partyGroup).toBe(12)
    expect(missingRequiredFields('PURCHASE', mapping)).toEqual([])
    expect(mappingIsComplete('PURCHASE', mapping)).toBe(true)
  })
})

describe('building a purchase plan', () => {
  it('groups lines by supplier bill number and totals them like the server', () => {
    const plan = planFor(sheetNamed('Purchases Apr-Jun'), 'PURCHASE')
    expect(plan.stats.bills).toBe(8)
    expect(plan.stats.lines).toBe(11)
    expect(plan.stats.errors).toBe(0)
    expect(plan.stats.newParties).toBe(1)
    expect(plan.canImport).toBe(true)

    const bill = plan.bills.find((row) => row.billNo === 'SH-1042')
    expect(bill?.lines).toHaveLength(3)
    expect(bill?.taxableMinor).toBe(1_233_686)
    expect((bill?.cgstMinor ?? 0) + (bill?.sgstMinor ?? 0)).toBe(222_064)
    expect(bill?.lines[0].cgstMinor).toBe(69_407)
    expect(bill?.lines[0].sgstMinor).toBe(69_407)
    expect(bill?.roundOffMinor).toBe(50)
    expect(bill?.totalMinor).toBe(1_455_800)
    expect(bill?.partyAction).toBe('matched')
    expect(bill?.partyId).toBe(1)
    expect(bill?.dueDate).toBe('2026-05-05')
  })

  it('keeps a long bill key inside the idempotency limit without collisions', () => {
    const session = '12345678-1234-1234-1234-123456789012'
    const first = requestIdFor(session, `bill:${'A'.repeat(80)}1`)
    const second = requestIdFor(session, `bill:${'A'.repeat(80)}2`)
    expect(first.length).toBeLessThanOrEqual(80)
    expect(first).not.toBe(second)
  })

  it('builds the exact post payload for a grouped bill', () => {
    const plan = planFor(sheetNamed('Purchases Apr-Jun'), 'PURCHASE')
    const bill = plan.bills.find((row) => row.billNo === 'SH-1042')
    if (!bill) throw new Error('Missing SH-1042')
    const input = buildVoucherInput(plan, bill, 'session:bill:sh-1042', 1, {})
    expect(input.type).toBe('PURCHASE')
    expect(input.supplierBillNo).toBe('SH-1042')
    expect(input.supplierBillMissing).toBe(false)
    expect(input.partyId).toBe(1)
    expect(input.lines).toHaveLength(3)
    expect(input.lines[0]).toMatchObject({
      itemId: 101,
      qtyE4: 20_000,
      rateMinor: 385_593,
      gstRateBps: 1800,
      rateIncludesTax: false
    })
  })

  it('blocks when a party cannot be created', () => {
    const plan = planFor(sheetNamed('Purchases Apr-Jun'), 'PURCHASE', {
      createMissingParties: false
    })
    expect(plan.canImport).toBe(false)
    expect(plan.stats.errors).toBeGreaterThan(0)
    expect(plan.issues.some((issue) => issue.code === 'PARTY_UNRESOLVED')).toBe(true)
    expect(plan.blockingReason).toMatch(/Fix/)
  })

  it('derives an inter-state purchase from the GSTIN when no place of supply is mapped', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Supplier GSTIN', 'Item', 'Qty', 'Rate', 'GST %'],
      ['D-1', '05-04-2026', 'Delhi Supplies', '07AABCD1234E1ZA', 'SSD 256GB', 1, 100, 18]
    ]
    const plan = planFor(
      { name: 'Interstate', rows, rowCount: rows.length, colCount: 8 },
      'PURCHASE'
    )
    const bill = plan.bills[0]
    expect(bill.placeOfSupply).toBe('07')
    expect(bill.igstMinor).toBeGreaterThan(0)
    expect(bill.cgstMinor).toBe(0)
    expect(bill.sgstMinor).toBe(0)
  })

  it('does not match a customer-only party on a purchase', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %'],
      ['G-1', '05-04-2026', 'Gupta Stores', 'SSD 256GB', 1, 100, 18]
    ]
    const plan = planFor({ name: 'Role', rows, rowCount: rows.length, colCount: 7 }, 'PURCHASE', {
      createMissingParties: false
    })
    expect(plan.canImport).toBe(false)
    expect(plan.issues.some((issue) => issue.code === 'PARTY_UNRESOLVED')).toBe(true)
  })

  it('turns an unresolved party into a ready bill when the user chooses create', () => {
    const plan = planFor(
      sheetNamed('Purchases Apr-Jun'),
      'PURCHASE',
      { createMissingParties: false },
      { 'new supplier': { kind: 'create' } }
    )
    expect(plan.canImport).toBe(true)
    expect(plan.newParties.map((row) => row.name)).toContain('New Supplier Co')
  })
})

describe('bills outside the file financial year', () => {
  function outsideSheet(): SheetData {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %'],
      ['SH-1', '05-04-2024', 'Sharma Traders', 'SSD 256GB', 1, 100, 18],
      ['SH-2', '02-04-2025', 'Sharma Traders', 'SSD 256GB', 1, 200, 18],
      ['SH-3', '31-03-2025', 'Sharma Traders', 'SSD 256GB', 1, 300, 18]
    ]
    return { name: 'Outside', rows, rowCount: rows.length, colCount: 7 }
  }

  function planWithChoice(resolution: OutOfFyResolution): ImportPlan {
    const base = planFor(outsideSheet(), 'PURCHASE', {}, {}, { fileFy: '2024-25' })
    const key = base.outOfFyBills[0].key
    return planFor(outsideSheet(), 'PURCHASE', {}, {}, {
      fileFy: '2024-25',
      outOfFyChoices: { [key]: resolution }
    })
  }

  it('sets aside a bill dated in another year and blocks until it is chosen', () => {
    const plan = planFor(outsideSheet(), 'PURCHASE', {}, {}, { fileFy: '2024-25' })
    expect(plan.outOfFyBills).toHaveLength(1)
    expect(plan.outOfFyBills[0].bill.billNo).toBe('SH-2')
    expect(plan.outOfFyBills[0].bill.financialYear).toBe('2025-26')
    expect(plan.outOfFyBills[0].resolution).toBeNull()
    expect(plan.stats.outOfFy).toBe(1)
    expect(plan.stats.outOfFyResolved).toBe(0)
    expect(plan.canImport).toBe(false)
    expect(plan.blockingReason).toBe('Choose move or discard for 1 bill dated outside 2024-25.')
  })

  it('does not flag a bill dated inside the file year', () => {
    const plan = planFor(outsideSheet(), 'PURCHASE', {}, {}, { fileFy: '2024-25' })
    const inside = plan.bills.filter((bill) => bill.billNo === 'SH-1' || bill.billNo === 'SH-3')
    expect(inside).toHaveLength(2)
    expect(inside.every((bill) => !bill.outOfFileFy)).toBe(true)
    expect(inside.map((bill) => bill.financialYear)).toEqual(['2024-25', '2024-25'])
  })

  it('ignores an incomplete file year instead of flagging every bill', () => {
    const plan = planFor(outsideSheet(), 'PURCHASE', {}, {}, { fileFy: '2024' })
    expect(plan.outOfFyBills).toEqual([])
    expect(plan.canImport).toBe(true)
  })

  it('moves a bill into the current books and allows the import', () => {
    const plan = planWithChoice('shift')
    expect(plan.canImport).toBe(true)
    expect(plan.outOfFyBills[0].resolution).toBe('shift')
    expect(plan.stats.outOfFyResolved).toBe(1)
    expect(plan.stats.bills).toBe(3)
    const bill = plan.bills.find((row) => row.billNo === 'SH-2')
    const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 10)
    expect(bill?.date).toBe(today)
    expect(bill?.financialYear).toBe(financialYearOfDate(today))
  })

  it('discards a bill from the plan, its lines and its total', () => {
    const plan = planWithChoice('discard')
    expect(plan.canImport).toBe(true)
    expect(plan.outOfFyBills[0].resolution).toBe('discard')
    expect(plan.bills.map((bill) => bill.billNo)).toEqual(['SH-1', 'SH-3'])
    expect(plan.stats.bills).toBe(2)
    expect(plan.stats.lines).toBe(2)
    expect(plan.stats.totalMinor).toBe(47_200)
    expect(plan.stats.outOfFyResolved).toBe(1)
  })

  it('keeps a discarded reference out of the derived sales start number', () => {
    const rows: CellValue[][] = [
      ['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %'],
      ['INV/2024-25/0001', '05-04-2024', 'Walk-in Customer', 'SSD 256GB', 1, 100, 18],
      ['INV/2024-25/0002', '06-04-2024', 'Walk-in Customer', 'SSD 256GB', 1, 100, 18],
      ['INV/2025-26/0009', '02-04-2025', 'Walk-in Customer', 'SSD 256GB', 1, 100, 18]
    ]
    const sheet: SheetData = { name: 'Sales', rows, rowCount: rows.length, colCount: 7 }
    const base = planFor(sheet, 'SALES', {}, {}, { fileFy: '2024-25' })
    const key = base.outOfFyBills[0].key
    const plan = planFor(sheet, 'SALES', {}, {}, {
      fileFy: '2024-25',
      outOfFyChoices: { [key]: 'discard' }
    })
    const references = plan.bills
      .map((bill) => bill.billNo)
      .filter((billNo): billNo is string => Boolean(billNo))
    const derived = deriveNumberingFromReferences(references, {
      series: 'INV',
      prefix: 'INV/',
      suffix: '',
      padding: 4,
      startNumber: 1,
      resetPeriod: 'YEARLY',
      manualOverride: false
    })
    expect(derived.setting.startNumber).toBe(3)
  })
})

describe('building a sales plan', () => {
  it('groups invoices, keeps free text as a warning and creates a new customer', () => {
    const plan = planFor(sheetNamed('Sales May'), 'SALES')
    expect(plan.stats.bills).toBe(7)
    expect(plan.stats.lines).toBe(9)
    expect(plan.stats.freeTextLines).toBe(1)
    expect(plan.stats.errors).toBe(0)
    expect(plan.canImport).toBe(true)
    expect(plan.newParties.map((row) => row.name)).toContain('Walk-in Customer')

    const bill = plan.bills.find((row) => row.billNo === 'INV-201')
    expect(bill?.lines).toHaveLength(3)
    const freeText = bill?.lines.find((line) => line.description === 'Installation Service')
    expect(freeText?.itemId ?? null).toBeNull()
    expect(freeText?.newItemKey ?? null).toBeNull()
  })

  it('creates an unknown item when the option is on', () => {
    const plan = planFor(sheetNamed('Sales May'), 'SALES', { createMissingItems: true })
    expect(plan.stats.freeTextLines).toBe(0)
    expect(plan.newItems.map((row) => row.name)).toContain('Installation Service')
    const line = plan.bills
      .flatMap((bill) => bill.lines)
      .find((row) => row.description === 'Installation Service')
    expect(line?.newItemKey).toBe('installation service')
  })
})

describe('row validation', () => {
  function messySheet(): SheetData {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %'],
      ['A-1', '32-13-2026', 'Sharma Traders', 'SSD 256GB', 0, 100, 18],
      ['A-1', '05-04-2026', 'Patel Electronics', 'SSD 256GB', 1, 100, 180],
      ['A-2', '05-04-2026', '', 'SSD 256GB', 1, -5, 18]
    ]
    return { name: 'Messy', rows, rowCount: rows.length, colCount: 7 }
  }

  it('blocks a bill whose total is zero', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Item', 'Qty', 'Rate', 'GST %'],
      ['Z-1', '05-04-2026', 'Sharma Traders', 'SSD 256GB', 1, 0, 0]
    ]
    const plan = planFor({ name: 'Zero', rows, rowCount: rows.length, colCount: 7 }, 'PURCHASE')
    expect(plan.canImport).toBe(false)
    expect(plan.issues.some((issue) => issue.code === 'TOTAL_ZERO')).toBe(true)
  })

  it('names the row and the field for every blocking error', () => {
    const plan = planFor(messySheet(), 'PURCHASE')
    const codes = plan.issues.map((issue) => issue.code)
    expect(codes).toContain('DATE_INVALID')
    expect(codes).toContain('QTY_INVALID')
    expect(codes).toContain('PARTY_CONFLICT')
    expect(codes).toContain('GST_RANGE')
    expect(codes).toContain('PARTY_MISSING')
    expect(codes).toContain('RATE_INVALID')
    expect(plan.canImport).toBe(false)
    const dateIssue = plan.issues.find((issue) => issue.code === 'DATE_INVALID')
    expect(dateIssue?.rowNumber).toBe(2)
    expect(dateIssue?.fix).toMatch(/13-05-2026/)
  })
})

describe('importing the account group tree', () => {
  function groupRow(
    id: number,
    name: string,
    nature: AccountGroupRow['nature'],
    depth: number
  ): AccountGroupRow {
    return {
      id,
      name,
      parentId: null,
      nature,
      sortOrder: id,
      isSystem: false,
      isActive: true,
      depth,
      accountCount: 0,
      childCount: 0
    }
  }

  function chain(levels: number): SourceGroup[] {
    return Array.from({ length: levels }, (_, index) => ({
      rowNumber: index + 2,
      name: `Level ${index + 1}`,
      parentName: index === 0 ? null : `Level ${index}`,
      nature: index === 0 ? ('ASSET' as const) : null
    }))
  }

  function purchasePlanWith(
    sourceGroups: SourceGroup[],
    existingGroups: AccountGroupRow[] = []
  ): ImportPlan {
    return planFor(
      sheetNamed('Purchases Apr-Jun'),
      'PURCHASE',
      {},
      {},
      {
        sourceGroups,
        existingGroups
      }
    )
  }

  it('reads the group sheet and orders every parent before its child', () => {
    const groups = planGroups(readGroupSheet(sampleWorkbook().sheets), [])
    expect(groups).toHaveLength(7)
    expect(groups.every((group) => group.status === 'create')).toBe(true)
    expect(groups.map((group) => group.name)).toEqual([
      'Current Assets',
      'Current Liabilities',
      'Sundry Debtors',
      'Bank Accounts',
      'Cash-in-Hand',
      'Duties & Taxes',
      'Sundry Creditors'
    ])
    groups.forEach((group, index) => {
      if (!group.parentKey) return
      const parent = groups.findIndex((row) => row.key === group.parentKey)
      expect(parent).toBeGreaterThanOrEqual(0)
      expect(parent).toBeLessThan(index)
    })
  })

  it('prefers a sheet named for groups over a ledger list with a parent column', () => {
    const ledger: SheetData = {
      name: 'Ledgers',
      rows: [
        ['Name', 'Parent'],
        ['Sharma Traders', 'Sundry Debtors']
      ],
      rowCount: 2,
      colCount: 2
    }
    const tree: SheetData = {
      name: 'Groups',
      rows: [
        ['Group Name', 'Parent', 'Nature'],
        ['Sundry Debtors', null, 'ASSET']
      ],
      rowCount: 2,
      colCount: 3
    }
    expect(readGroupSheet([ledger, tree])).toEqual([
      { rowNumber: 2, name: 'Sundry Debtors', parentName: null, nature: 'ASSET' }
    ])
  })

  it('inherits the parent nature, so a child is never given its own', () => {
    const groups = planGroups(
      [
        { rowNumber: 2, name: 'Fixed Assets', parentName: null, nature: 'ASSET' },
        { rowNumber: 3, name: 'Plant', parentName: 'Fixed Assets', nature: 'EXPENSE' },
        { rowNumber: 4, name: 'Machinery', parentName: 'Plant', nature: null }
      ],
      []
    )
    const machinery = groups.find((group) => group.name === 'Machinery')
    expect(machinery?.nature).toBe('ASSET')
    expect(machinery?.depth).toBe(2)
    expect(machinery?.parentKey).toBe(groupKey('Plant'))
  })

  it('assigns each bill to the group its ledger names', () => {
    const plan = purchasePlanWith(readGroupSheet(sampleWorkbook().sheets))
    expect(plan.canImport).toBe(true)
    expect(plan.stats.newGroups).toBe(7)
    expect(plan.bills.every((bill) => bill.groupName === 'Sundry Creditors')).toBe(true)
    expect(plan.bills[0].groupKey).toBe('sundry creditors')
    expect(plan.issues.some((issue) => issue.code === 'GROUP_UNKNOWN')).toBe(false)
  })

  it('reuses a group that already exists by name and drops it from the tree', () => {
    const existing = [
      groupRow(1, 'Current Assets', 'ASSET', 0),
      groupRow(2, 'Current Liabilities', 'LIABILITY', 0),
      groupRow(3, 'Sundry Creditors', 'LIABILITY', 1)
    ]
    const plan = purchasePlanWith(readGroupSheet(sampleWorkbook().sheets), existing)
    expect(plan.stats.reusedGroups).toBe(3)
    expect(plan.stats.newGroups).toBe(4)
    const reused = plan.groups.find((group) => group.name === 'Sundry Creditors')
    expect(reused?.status).toBe('reuse')
    expect(reused?.existingGroupId).toBe(3)
    expect(plan.bills[0].groupKey).toBe('sundry creditors')
  })

  it('reuses a group the ledger names even when the sheet does not list it', () => {
    const existing = [groupRow(9, 'Sundry Creditors', 'LIABILITY', 1)]
    const plan = purchasePlanWith([], existing)
    expect(plan.stats.reusedGroups).toBe(0)
    expect(plan.bills[0].groupKey).toBe('sundry creditors')
    expect(plan.issues.some((issue) => issue.code === 'GROUP_UNKNOWN')).toBe(false)
  })

  it('turns a cycle into an issue row and still imports every bill', () => {
    const source: SourceGroup[] = [
      { rowNumber: 2, name: 'Sundry Creditors', parentName: null, nature: 'LIABILITY' },
      { rowNumber: 3, name: 'Loop A', parentName: 'Loop B', nature: null },
      { rowNumber: 4, name: 'Loop B', parentName: 'Loop A', nature: null }
    ]
    const plan = purchasePlanWith(source)
    expect(plan.stats.blockedGroups).toBe(2)
    expect(plan.canImport).toBe(true)
    expect(plan.stats.blockedBills).toBe(0)
    const cycle = plan.issues.find((issue) => issue.code === 'GROUP_CYCLE')
    expect(cycle?.message).toContain('Loop A')
    expect(cycle?.field).toBe('group')
    expect(plan.bills.every((bill) => bill.status === 'ready')).toBe(true)
  })

  it('reports a parent that is not in the sheet and blocks only that branch', () => {
    const groups = planGroups(
      [
        { rowNumber: 2, name: 'Orphan', parentName: 'Nowhere', nature: null },
        { rowNumber: 3, name: 'Orphan Child', parentName: 'Orphan', nature: null },
        { rowNumber: 4, name: 'Bank', parentName: null, nature: 'ASSET' }
      ],
      []
    )
    const orphan = groups.find((group) => group.name === 'Orphan')
    expect(orphan?.status).toBe('blocked')
    expect(orphan?.issues[0].code).toBe('GROUP_PARENT_MISSING')
    const child = groups.find((group) => group.name === 'Orphan Child')
    expect(child?.issues[0].code).toBe('GROUP_PARENT_BLOCKED')
    expect(groups.find((group) => group.name === 'Bank')?.status).toBe('create')
  })

  it('allows the depth the repository allows and refuses the level below it', () => {
    // repo.rs counts a primary group at depth 0, so root plus six children is
    // the deepest chain a hand-created tree may have.
    const allowed = planGroups(chain(7), [])
    expect(allowed.every((group) => group.status === 'create')).toBe(true)
    expect(Math.max(...allowed.map((group) => group.depth))).toBe(6)

    const refused = planGroups(chain(9), [])
    const tooDeep = refused.find((group) => group.name === 'Level 8')
    expect(tooDeep?.status).toBe('blocked')
    expect(tooDeep?.issues[0].code).toBe('GROUP_TOO_DEEP')
    const below = refused.find((group) => group.name === 'Level 9')
    expect(below?.issues[0].code).toBe('GROUP_PARENT_BLOCKED')
  })

  it('needs a nature on a primary group and keeps one row for a repeated name', () => {
    const groups = planGroups(
      [
        { rowNumber: 2, name: 'Nameless Nature', parentName: null, nature: null },
        { rowNumber: 3, name: 'Bank', parentName: null, nature: 'ASSET' },
        { rowNumber: 4, name: 'BANK', parentName: null, nature: 'LIABILITY' }
      ],
      []
    )
    expect(groups.find((group) => group.name === 'Nameless Nature')?.issues[0].code).toBe(
      'GROUP_NATURE_MISSING'
    )
    const bank = groups.filter((group) => group.key === groupKey('Bank'))
    expect(bank).toHaveLength(1)
    expect(bank[0].issues.some((issue) => issue.code === 'GROUP_DUPLICATE_SOURCE')).toBe(true)
  })
})

describe('GSTIN check digit and place of supply priority', () => {
  function flat(rows: CellValue[][]): SheetData {
    return { name: 'Flat', rows, rowCount: rows.length, colCount: rows[0].length }
  }

  it('lets a mapped place of supply beat the GSTIN state', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Supplier GSTIN', 'Place of Supply', 'Item', 'Qty', 'Rate', 'GST %'],
      ['M-1', '05-04-2026', 'Maharashtra Buyer', '23AAPFU0939F1Z3', '27', 'SSD 256GB', 1, 100, 18]
    ]
    const bill = planFor(flat(rows), 'PURCHASE').bills[0]
    expect(bill.placeOfSupply).toBe('27')
    expect(bill.cgstMinor).toBeGreaterThan(0)
    expect(bill.igstMinor).toBe(0)
  })

  it('warns and drops a GSTIN with a bad check digit from party creation', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Supplier GSTIN', 'Item', 'Qty', 'Rate', 'GST %'],
      ['G-1', '05-04-2026', 'Bad GSTIN Co', '27AAPFU0939F1ZW', 'SSD 256GB', 1, 100, 18]
    ]
    const plan = planFor(flat(rows), 'PURCHASE')
    expect(plan.canImport).toBe(true)
    expect(plan.issues.some((issue) => issue.code === 'GSTIN_CHECKSUM')).toBe(true)
    expect(plan.issues.find((issue) => issue.code === 'GSTIN_CHECKSUM')?.message).toContain(
      '27AAPFU0939F1ZW'
    )
    expect(plan.bills[0].partyGstin).toBeNull()
    expect(plan.newParties[0].gstin).toBeNull()
  })

  it('does not fail party creation for a 14-character GSTIN', () => {
    const rows: CellValue[][] = [
      ['Bill No', 'Date', 'Supplier', 'Supplier GSTIN', 'Item', 'Qty', 'Rate', 'GST %'],
      ['G-2', '05-04-2026', 'Short GSTIN Co', '27AAPFU0939F1Z', 'SSD 256GB', 1, 100, 18]
    ]
    const plan = planFor(flat(rows), 'PURCHASE')
    expect(plan.canImport).toBe(true)
    expect(plan.issues.some((issue) => issue.code === 'GSTIN_INVALID')).toBe(true)
    expect(plan.bills[0].partyGstin).toBeNull()
    expect(plan.newParties[0].gstin).toBeNull()
  })
})

