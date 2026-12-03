import { describe, expect, it } from 'vitest'
import { autoMap } from '../../src/shared/excel-import/automap'
import { detectHeaderRow, suggestTableRange } from '../../src/shared/excel-import/parse'
import { buildPlan } from '../../src/shared/excel-import/plan'
import { isTallyRegister, transformTallyRegister } from '../../src/shared/excel-import/tally'
import { gstinCheckDigit, isGstinChecksumValid } from '../../src/shared/gstin'
import { DEFAULT_OPTIONS } from '../../src/shared/excel-import/types'
import { sampleWorkbook } from '../../src/renderer/src/features/imports/lib/sample-workbook'
import type {
  CellValue,
  ImportPlan,
  ImportTarget,
  SheetData,
  WorkbookData
} from '../../src/shared/excel-import/types'

interface TestLine {
  description: string
  hsn?: string
  qty?: number | null
  rate?: number | null
  amount?: number | null
}

interface TestTax {
  kind: 'CGST' | 'SGST' | 'IGST'
  rate: number
  amount: number
}

interface TestBill {
  title?: string
  billNo?: string
  date?: string
  party?: string
  gstin?: string | null
  state?: string
  delivery?: string
  lines?: TestLine[]
  taxes?: TestTax[]
  duplicateBlock?: boolean
}

function sheet(name: string, rows: CellValue[][]): SheetData {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const padded = rows.map((row) => {
    const next = [...row]
    while (next.length < width) next.push(null)
    return next
  })
  return { name, rows: padded, rowCount: padded.length, colCount: width }
}

function tallySheet(name: string, options: TestBill = {}): SheetData {
  const bill = {
    title: 'Tax Invoice',
    billNo: 'INV-1',
    date: '05-04-2025',
    party: 'Acme Traders',
    gstin: '27AAPFU0939F1ZV',
    state: 'Maharashtra - 27',
    delivery: 'Acme Traders, Virar (West), Dist. Palghar',
    lines: [{ description: 'SSD 256GB', hsn: '8523', qty: 1, rate: 1000, amount: 1000 }],
    taxes: [
      { kind: 'CGST' as const, rate: 9, amount: 90 },
      { kind: 'SGST' as const, rate: 9, amount: 90 }
    ],
    ...options
  }

  const block = (tag: string): CellValue[][] => [
    [tag, null, null, null, null, null, null],
    ['Crown Info Tech', null, null, 'Invoice No.', null, null, 'Dated'],
    ['Address', null, null, bill.billNo, null, null, bill.date],
    ['Address', null, null, 'Delivery Note', null, null, 'Mode of Payment'],
    ['Address', null, null, null, null, null, null],
    ['Pin', null, null, 'Supplier Ref.', null, null, 'Other Reference'],
    ['Phone', null, null, null, null, null, null],
    ['GST/UIN NO: 27ABQPP9226J1ZX', null, null, 'Buyer Order No.', null, null, 'Dated'],
    ['Buyer:', null, null, null, null, null, null],
    [bill.party, null, null, 'Despatch Doc No.', null, null, 'Delivery Note Date'],
    ['Address line 1', null, null, null, null, null, null],
    ['Address line 2', null, null, 'Despatched Through', null, null, 'Terms of Delivery'],
    ['Address line 3', null, null, null, null, null, null],
    [bill.state ? `State Code : ${bill.state}` : null, null, null, 'Place of Delivery', null, null, null],
    ['Mob', null, null, null, null, null, null],
    ["BUYER'S GST NO:", null, null, bill.delivery ?? null, null, null, null],
    [bill.gstin ?? null, null, null, null, null, null, null],
    ['S.N', 'Description of Goods', 'HSN NO.', 'QTY', 'RATE', null, 'Amount'],
    ...bill.lines.map((line, index) => [
      index + 1,
      line.description,
      line.hsn ?? null,
      line.qty ?? null,
      null,
      line.rate ?? null,
      line.amount ?? null
    ]),
    [null, null, null, null, null, null, 1180],
    ...bill.taxes.map((tax) => [null, null, null, tax.kind, tax.rate, '%', tax.amount]),
    [null, null, null, 'Total', null, 1180, 1180],
    ['Amount (in Words)', null, null, null, null, null, null],
    ['Rupees One Thousand One Hundred Eighty Only', null, null, null, null, null, null],
    ['Terms & Conditions', null, null, null, null, null, null]
  ]

  const rows = block(bill.title ?? 'Tax Invoice')
  if (bill.duplicateBlock) rows.push(...block(`${bill.title ?? 'Tax Invoice'} Duplicate - Copy`))
  return sheet(name, rows)
}

function workbook(sheets: SheetData[]): WorkbookData {
  return { fileName: 'synthetic-tally.xlsx', sheets }
}
function transformed(options: TestBill = {}): WorkbookData {
  return transformTallyRegister(workbook([tallySheet('Bill 1', options)]))
}

function codes(book: WorkbookData): string[] {
  return (book.sourceIssues ?? []).map((issue) => issue.code)
}

function planFor(book: WorkbookData, target: ImportTarget = 'SALES'): ImportPlan {
  const sheetData = book.sheets[0]
  const range = suggestTableRange(sheetData.rows, sheetData.name, target)
  const headerRow = detectHeaderRow(sheetData.rows, range, target)
  const mapping = autoMap(sheetData.rows, headerRow, range.startCol, range.endCol, target)
  return buildPlan({
    target,
    rows: sheetData.rows,
    range,
    headerRow,
    mapping,
    options: { ...DEFAULT_OPTIONS, createMissingParties: true },
    parties: [],
    items: [],
    partyResolutions: {},
    companyStateCode: '27',
    roundOffMode: 'INVOICE',
    fileFy: '',
    outOfFyChoices: {},
    sourceIssues: book.sourceIssues
  })
}

describe('Tally print register adapter', () => {
  it('detects the print shape and leaves the flat sample alone', () => {
    expect(isTallyRegister(workbook([tallySheet('Bill 1')]))).toBe(true)
    expect(isTallyRegister(sampleWorkbook())).toBe(false)
  })

  it('turns one bill with two lines into one flat row per line', () => {
    const book = transformed({
      lines: [
        { description: 'SSD 256GB', hsn: '8523', qty: 1, rate: 1000, amount: 1000 },
        { description: 'Keyboard', hsn: '8471', qty: 2, rate: 500, amount: 1000 }
      ]
    })
    const rows = book.sheets[0].rows
    expect(book.sheets).toHaveLength(1)
    expect(rows).toHaveLength(3)
    expect(rows[1][0]).toBe('INV-1')
    expect(rows[1][1]).toBe('2025-04-05')
    expect(rows[1][2]).toBe('Acme Traders')
    expect(rows[1][4]).toBe('27')
    expect(rows[1][12]).toBe(18)
    expect(rows[2][7]).toBe('8471')
    expect(book.notes?.[0].code).toBe('SHEETS_COMBINED')
  })

  it('reads a GSTIN written inline after its label', () => {
    const source = tallySheet('Inline GSTIN')
    const rows = source.rows.map((row) => [...row])
    rows[15][0] = "BUYERS GST NO.: 27AAPFU0939F1ZV"
    rows[16][0] = null
    const book = transformTallyRegister(workbook([{ ...source, rows }]))
    expect(book.sheets[0].rows[1][3]).toBe('27AAPFU0939F1ZV')
  })

  it('reads an IGST bill and keeps the buyer state as the place of supply', () => {
    const book = transformed({
      gstin: '24AAPFU0939F1Z1',
      state: 'Gujarat - 24',
      delivery: 'Ahmedabad - 380015',
      taxes: [{ kind: 'IGST', rate: 18, amount: 180 }]
    })
    expect(book.sheets[0].rows[1][4]).toBe('24')
    expect(book.sheets[0].rows[1][12]).toBe(18)
    expect(codes(book)).not.toContain('RATE_MIXED')
  })

  it('blocks a mixed-rate bill instead of guessing per-line rates', () => {
    const book = transformed({
      lines: [
        { description: 'Printer', hsn: '8443', qty: 1, rate: 1000, amount: 1000 },
        { description: 'Motherboard', hsn: '8473', qty: 1, rate: 1000, amount: 1000 }
      ],
      taxes: [
        { kind: 'CGST', rate: 14, amount: 140 },
        { kind: 'SGST', rate: 14, amount: 140 },
        { kind: 'CGST', rate: 9, amount: 90 },
        { kind: 'SGST', rate: 9, amount: 90 }
      ]
    })
    expect(book.sheets[0].rows[1][12]).toBeNull()
    expect(book.sheets[0].rows[2][12]).toBeNull()
    expect(book.sourceIssues?.some((issue) => issue.code === 'RATE_MIXED')).toBe(true)
    expect(book.sourceIssues?.find((issue) => issue.code === 'RATE_MIXED')?.severity).toBe('error')
    expect(book.notes?.some((note) => note.code === 'RATE_MIXED')).toBe(true)
  })

  it('skips a proforma and keeps the tax invoice', () => {
    const book = transformTallyRegister(
      workbook([
        tallySheet('Tax invoice', {}),
        tallySheet('Proforma', { title: 'Proforma Invoice', billNo: 'PI-1' })
      ])
    )
    expect(book.sheets[0].rows).toHaveLength(2)
    expect(book.notes?.some((note) => note.code === 'DOCUMENT_SKIPPED')).toBe(true)
    expect(book.notes?.find((note) => note.code === 'DOCUMENT_SKIPPED')?.message).toMatch(
      /Proforma/
    )
  })

  it('parses only the first print copy and ignores the duplicate block', () => {
    const book = transformed({
      duplicateBlock: true,
      lines: [
        { description: 'SSD 256GB', hsn: '8523', qty: 1, rate: 1000, amount: 1000 },
        { description: 'Keyboard', hsn: '8471', qty: 1, rate: 500, amount: 500 }
      ]
    })
    expect(book.sheets[0].rows).toHaveLength(3)
  })

  it('defaults a blank quantity to 1 at the printed amount', () => {
    const book = transformed({
      lines: [{ description: 'Annual maintenance contract', qty: null, rate: null, amount: 11000 }]
    })
    expect(book.sheets[0].rows[1][8]).toBe(1)
    expect(book.sheets[0].rows[1][10]).toBe(11000)
    expect(codes(book)).toContain('QTY_DEFAULTED')
  })

  it('uses the printed amount when it disagrees with qty x rate', () => {
    const book = transformed({
      lines: [{ description: 'Motherboard', hsn: '8473', qty: 1, rate: 4300, amount: 4100 }]
    })
    expect(book.sheets[0].rows[1][10]).toBe(4100)
    expect(codes(book)).toContain('LINE_AMOUNT_DRIFT')
  })

  it('uses the delivery locality when the state-23 buyer is delivered in Maharashtra', () => {
    const book = transformed({
      gstin: '23AAPFU0939F1Z3',
      state: '',
      delivery: 'Virar (West), Tal-Vasai, Dist. Palghar'
    })
    expect(book.sheets[0].rows[1][4]).toBe('27')
    const plan = planFor(book)
    expect(plan.bills[0].placeOfSupply).toBe('27')
    expect(plan.bills[0].cgstMinor).toBeGreaterThan(0)
    expect(plan.bills[0].igstMinor).toBe(0)
  })

  it('marks a self-pickup bill ambiguous and falls back to the GSTIN state', () => {
    const book = transformed({
      gstin: '24AAPFU0939F1Z1',
      state: 'Gujarat - 24',
      delivery: 'SELF PICKUP',
      taxes: [{ kind: 'IGST', rate: 18, amount: 180 }]
    })
    expect(book.sheets[0].rows[1][4]).toBe('24')
    expect(codes(book)).toContain('POS_AMBIGUOUS')
  })

  it('uses the code and warns when the printed state name and code disagree', () => {
    const book = transformed({
      gstin: '24AAPFU0939F1Z1',
      state: 'Maharashtra - 24',
      delivery: ''
    })
    expect(book.sheets[0].rows[1][4]).toBe('24')
    expect(codes(book)).toContain('STATE_NAME_MISMATCH')
  })

  it('drops a duplicate sheet but keeps the first', () => {
    const book = transformTallyRegister(
      workbook([tallySheet('Bill A'), tallySheet('Bill B', { duplicateBlock: false })])
    )
    expect(book.sheets[0].rows).toHaveLength(2)
    expect(book.notes?.some((note) => note.code === 'DUPLICATE_SHEET')).toBe(true)
  })

  it('keeps a reused invoice number on a different date and warns', () => {
    const book = transformTallyRegister(
      workbook([
        tallySheet('Bill A', { billNo: 'R-1', date: '05-04-2025' }),
        tallySheet('Bill B', { billNo: 'R-1', date: '06-04-2025' })
      ])
    )
    expect(book.sheets[0].rows).toHaveLength(3)
    expect(codes(book)).toContain('BILL_NO_REUSED')
  })

  it('warns on a GSTIN with a bad check digit', () => {
    const book = transformed({ gstin: '27AAPFU0939F1ZW' })
    expect(codes(book)).toContain('GSTIN_CHECKSUM')
    expect(book.sourceIssues?.find((issue) => issue.code === 'GSTIN_CHECKSUM')?.message).toContain(
      '27AAPFU0939F1ZW'
    )
  })

  it('warns on malformed and missing HSN and on a free line', () => {
    const book = transformed({
      lines: [
        { description: 'Printer', hsn: '84433', qty: 1, rate: 1000, amount: 1000 },
        { description: 'Service', hsn: '', qty: 1, rate: 500, amount: 500 },
        { description: 'Free bag', hsn: '4202', qty: 1, rate: 0, amount: 0 }
      ]
    })
    expect(codes(book)).toContain('HSN_FORMAT')
    expect(codes(book)).toContain('HSN_MISSING_B2B')
    expect(codes(book)).toContain('ZERO_VALUE_LINE')
  })

  it('warns when the invoice number is a date', () => {
    const book = transformed({ billNo: '05/04/2025' })
    expect(codes(book)).toContain('BILL_NO_IS_DATE')
  })

  it('knows a valid GSTIN check digit from a typo', () => {
    expect(gstinCheckDigit('27AAPFU0939F1Z')).toBe('V')
    expect(isGstinChecksumValid('27AAPFU0939F1ZV')).toBe(true)
    expect(isGstinChecksumValid('27AAPFU0939F1ZW')).toBe(false)
    expect(gstinCheckDigit('short')).toBeNull()
  })
})
