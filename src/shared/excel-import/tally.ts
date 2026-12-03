import { isGstinChecksumValid } from '../gstin'
import { cellText, normalizePartyName, parseDateCell, parseNumberCell } from './parse'
import type { CellValue, IssueSeverity, RowIssue, SheetData, WorkbookData, WorkbookNote } from './types'

/**
 * Adapter for a Tally print register.
 *
 * The client's workbooks hold one printed tax invoice per sheet. The bill
 * number, date, party, GSTIN and state sit in a header block, and the GST rate
 * sits in the footer. The existing importer reads a flat register, so this
 * module turns the print shape into exactly that: one synthetic sheet with a
 * clean header row and one row per invoice line. Range, mapping, plan, review
 * and posting then work unchanged.
 */

const REGISTER_SHEET = 'Tally register'

const REGISTER_HEADER = [
  'Invoice No',
  'Invoice Date',
  'Party Name',
  'GSTIN',
  'Place of Supply',
  'Item',
  'Description',
  'HSN',
  'Qty',
  'Unit',
  'Rate',
  'Discount %',
  'GST %',
  'Narration'
]

const GSTIN_FORMAT = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/
const STATE_LINE = /state\s*code\s*:?\s*(?:([a-z .&]+?)\s*-?\s*)?(\d{2})\b/i
const FOOTER_LABEL = /^(cgst|sgst|igst|cess|total|round off|roundoff|amount chargeable|amount in words)$/

const STATE_CODES: Record<string, string> = {
  'andhra pradesh': '37',
  'arunachal pradesh': '12',
  assam: '18',
  bihar: '10',
  chhattisgarh: '22',
  goa: '30',
  gujarat: '24',
  haryana: '06',
  'himachal pradesh': '02',
  'jammu and kashmir': '01',
  jharkhand: '20',
  karnataka: '29',
  kerala: '32',
  'madhya pradesh': '23',
  maharashtra: '27',
  manipur: '14',
  meghalaya: '17',
  mizoram: '15',
  nagaland: '13',
  odisha: '21',
  orissa: '21',
  puducherry: '34',
  pondicherry: '34',
  punjab: '03',
  rajasthan: '08',
  sikkim: '11',
  'tamil nadu': '33',
  tamilnadu: '33',
  telangana: '36',
  tripura: '16',
  'uttar pradesh': '09',
  uttarakhand: '05',
  uttaranchal: '05',
  'west bengal': '19',
  chandigarh: '04',
  delhi: '07',
  'andaman and nicobar islands': '35',
  'andaman and nicobar': '35',
  'dadra and nagar haveli and daman and diu': '26',
  'dadra and nagar haveli': '26',
  'daman and diu': '26',
  lakshadweep: '31',
  ladakh: '38'
}

/**
 * The older layouts print the delivery address without the state name. These
 * localities are the ones the register uses, so the delivery address can still
 * decide the place of supply. A printed state name always wins.
 */
const LOCALITY_CODES: Record<string, string> = {
  virar: '27',
  nallasopara: '27',
  'nalla sopara': '27',
  vasai: '27',
  palghar: '27',
  mumbai: '27',
  thane: '27',
  bhiwandi: '27',
  kalyan: '27',
  panvel: '27',
  'navi mumbai': '27',
  bhayandar: '27',
  'mira road': '27',
  boisar: '27',
  dahanu: '27',
  wada: '27',
  shahapur: '27',
  karjat: '27',
  alibaug: '27',
  badlapur: '27',
  ulhasnagar: '27',
  ambarnath: '27',
  dombivli: '27',
  ghatkopar: '27',
  goregaon: '27',
  sion: '27',
  andheri: '27',
  bandra: '27',
  borivali: '27',
  kandivali: '27',
  malad: '27',
  chembur: '27',
  powai: '27',
  mulund: '27',
  vikhroli: '27',
  kurla: '27',
  dadar: '27',
  worli: '27',
  parel: '27',
  byculla: '27',
  mazgaon: '27',
  bangalore: '29',
  bengaluru: '29',
  ahmedabad: '24',
  ankleshwar: '24',
  bhavnagar: '24',
  vadodara: '24',
  surat: '24',
  chennai: '33',
  coimbatore: '33',
  kanchipuram: '33',
  chromepet: '33'
}

interface LineColumns {
  description: number
  hsn: number
  qty: number
  rate: number
  amount: number
}

interface TallyLine {
  description: string
  hsn: string
  qty: number | null
  rate: number | null
  amount: number | null
}

interface DraftIssue {
  field: RowIssue['field']
  severity: IssueSeverity
  code: string
  message: string
  fix: string
  /** Which line the issue belongs to. Omitted for a bill-level issue. */
  lineIndex?: number
}

interface TallyInvoice {
  sheetName: string
  billNo: string
  rawDate: CellValue
  date: string | null
  party: string
  gstin: string | null
  placeOfSupply: string | null
  gstRate: number | null
  lines: TallyLine[]
  issues: DraftIssue[]
}

interface ParsedSheet {
  invoice: TallyInvoice | null
  note: WorkbookNote | null
}

function normalise(value: CellValue): string {
  return cellText(value)
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizePlace(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const STATE_INDEX = new Map(
  Object.entries(STATE_CODES).map(([name, code]) => [normalizePlace(name), code])
)
const LOCALITY_INDEX = new Map(
  Object.entries(LOCALITY_CODES).map(([name, code]) => [normalizePlace(name), code])
)

function stateFromText(text: string): string | null {
  const normalized = normalizePlace(text)
  if (!normalized) return null
  const haystack = ` ${normalized} `
  for (const [name, code] of STATE_INDEX) {
    if (haystack.includes(` ${name} `)) return code
  }
  for (const [name, code] of LOCALITY_INDEX) {
    if (haystack.includes(` ${name} `)) return code
  }
  return null
}

function findColumn(header: CellValue[], pattern: RegExp): number {
  for (let column = 0; column < header.length; column += 1) {
    if (pattern.test(normalise(header[column]))) return column
  }
  return -1
}

function lineColumns(header: CellValue[]): LineColumns {
  return {
    description: findColumn(header, /^description of goods$|^particulars$/),
    hsn: findColumn(header, /^hsn( no| code)?$|^sac$/),
    qty: findColumn(header, /^qty$|^quantity$/),
    rate: findColumn(header, /^rate$/),
    amount: findColumn(header, /^amount$/)
  }
}

function findLineHeader(rows: CellValue[][]): number | null {
  const limit = Math.min(rows.length, 40)
  for (let rowIndex = 0; rowIndex < limit; rowIndex += 1) {
    const columns = lineColumns(rows[rowIndex] ?? [])
    if (
      columns.description >= 0 &&
      columns.hsn >= 0 &&
      columns.qty >= 0 &&
      columns.rate >= 0 &&
      columns.amount >= 0
    ) {
      return rowIndex
    }
  }
  return null
}

function hasInvoiceLabel(rows: CellValue[][]): boolean {
  return rows.slice(0, 5).some((row) =>
    (row ?? []).some((cell) =>
      /invoice\s*(no|number)|debit\s*note\s*no|credit\s*note\s*no/i.test(cellText(cell))
    )
  )
}

/** True only for a Tally print register, never for the flat sample or template. */
export function isTallyRegister(workbook: WorkbookData): boolean {
  return workbook.sheets.some(
    (sheet) => findLineHeader(sheet.rows) !== null && hasInvoiceLabel(sheet.rows)
  )
}

function documentTitle(rows: CellValue[][]): string {
  for (let rowIndex = 0; rowIndex < Math.min(rows.length, 4); rowIndex += 1) {
    const text = (rows[rowIndex] ?? []).map(cellText).join(' ')
    if (/proforma/i.test(text)) return 'Proforma Invoice'
    if (/debit\s*note/i.test(text)) return 'Debit Note'
    if (/credit\s*note/i.test(text)) return 'Credit Note'
    if (/delivery\s*challan/i.test(text)) return 'Delivery Challan'
    if (/bill\s*of\s*supply/i.test(text)) return 'Bill of Supply'
    if (/tax\s*invoice/i.test(text)) return 'Tax Invoice'
  }
  return ''
}

/** The first non-empty cell right of, below, or inline with a label. */
function labelValue(
  rows: CellValue[][],
  headerRow: number,
  pattern: RegExp,
  fallback: readonly [number, number]
): CellValue {
  for (let rowIndex = 0; rowIndex < headerRow; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    for (let column = 0; column < row.length; column += 1) {
      const cell = cellText(row[column])
      if (!pattern.test(cell)) continue
      const colon = cell.indexOf(':')
      const inline = colon >= 0 ? cell.slice(colon + 1).trim() : ''
      const candidates = [
        inline,
        cellText(rows[rowIndex + 1]?.[column]),
        cellText(row[column + 1]),
        cellText(rows[rowIndex + 1]?.[column + 1])
      ]
      for (const candidate of candidates) {
        if (!candidate || pattern.test(candidate)) continue
        return candidate
      }
    }
  }
  return rows[fallback[0]]?.[fallback[1]] ?? null
}

function parseStateLine(text: string): { name: string; code: string } | null {
  const match = text.match(STATE_LINE)
  if (!match) return null
  return { name: (match[1] ?? '').trim(), code: match[2] }
}

function findStateLine(rows: CellValue[][], headerRow: number): { name: string; code: string } | null {
  for (let rowIndex = 0; rowIndex < headerRow; rowIndex += 1) {
    const parsed = parseStateLine((rows[rowIndex] ?? []).map(cellText).join(' '))
    if (parsed) return parsed
  }
  return null
}

function findLabelRow(rows: CellValue[][], headerRow: number, pattern: RegExp): number {
  for (let rowIndex = 0; rowIndex < headerRow; rowIndex += 1) {
    if ((rows[rowIndex] ?? []).some((cell) => pattern.test(cellText(cell).trim()))) return rowIndex
  }
  return -1
}

function buyerAddressText(rows: CellValue[][], headerRow: number): string {
  const buyerRow = findLabelRow(rows, headerRow, /^(buyer|billed to)\s*:?$/i)
  if (buyerRow < 0) return ''
  const parts: string[] = []
  for (let rowIndex = buyerRow + 1; rowIndex < headerRow; rowIndex += 1) {
    const text = cellText(rows[rowIndex]?.[0])
    if (!text) continue
    if (/buyer'?s?\s*gst|^gstin/i.test(text)) break
    parts.push(text)
  }
  return parts.join(' ')
}

function deliveryText(rows: CellValue[][], headerRow: number): string {
  const labelRow = findLabelRow(rows, headerRow, /^place of delivery$/i)
  if (labelRow < 0) return ''
  const labelColumn = (rows[labelRow] ?? []).findIndex((cell) =>
    /^place of delivery$/i.test(cellText(cell).trim())
  )
  if (labelColumn < 0) return ''
  const parts: string[] = []
  for (let rowIndex = labelRow + 1; rowIndex < headerRow; rowIndex += 1) {
    for (let column = labelColumn; column <= labelColumn + 1; column += 1) {
      const text = cellText(rows[rowIndex]?.[column])
      if (text) parts.push(text)
    }
  }
  return parts.join(' ')
}

function findFooterStart(rows: CellValue[][], headerRow: number, columns: LineColumns): number {
  for (let rowIndex = headerRow + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    const labels = row.map((cell) => normalise(cell))
    if (labels.some((label) => FOOTER_LABEL.test(label))) return rowIndex
    if (labels.some((label) => label === 'bank details')) return rowIndex
    if (labels.some((label) => /^(a c no|ifsc code)/.test(label))) return rowIndex

    const description = columns.description >= 0 ? cellText(row[columns.description]) : ''
    const qty = columns.qty >= 0 ? parseNumberCell(row[columns.qty]) : null
    const rate =
      columns.rate >= 0
        ? (parseNumberCell(row[columns.rate]) ?? parseNumberCell(row[columns.rate + 1]))
        : null
    const amount = columns.amount >= 0 ? parseNumberCell(row[columns.amount]) : null
    if (!description && qty == null && rate == null && amount != null) return rowIndex
  }
  return rows.length
}

function footerGstRates(
  rows: CellValue[][],
  footerStart: number
): { rate: number | null; mixed: boolean; rates: number[] } {
  const taxes: { kind: 'cgst' | 'sgst' | 'igst'; rate: number }[] = []
  for (let rowIndex = footerStart; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    const labels = row.map((cell) => normalise(cell))
    const kindIndex = labels.findIndex(
      (label) => label === 'cgst' || label === 'sgst' || label === 'igst' || label === 'total'
    )
    if (kindIndex < 0) {
      if (labels.some((label) => label === 'description of goods')) break
      continue
    }
    const kind = labels[kindIndex]
    if (kind === 'total') break
    const numbers = row
      .map((cell) => parseNumberCell(cell))
      .filter((value): value is number => value != null)
    const rate = numbers.find((value) => value >= 0 && value <= 100)
    if (rate != null) taxes.push({ kind: kind as 'cgst' | 'sgst' | 'igst', rate })
  }

  const cgst = taxes.filter((tax) => tax.kind === 'cgst').map((tax) => tax.rate)
  const sgst = taxes.filter((tax) => tax.kind === 'sgst').map((tax) => tax.rate)
  const igst = taxes.filter((tax) => tax.kind === 'igst').map((tax) => tax.rate)

  let rates: number[] = []
  if (igst.length > 0) rates = [...new Set(igst)]
  else if (cgst.length > 0 && sgst.length === cgst.length) {
    rates = [...new Set(cgst.map((rate, index) => rate + sgst[index]))]
  } else if (cgst.length > 0) {
    rates = [...new Set(cgst.map((rate) => rate * 2))]
  }

  return {
    rate: rates.length === 1 ? rates[0] : null,
    mixed: rates.length > 1,
    rates
  }
}

function readLines(
  rows: CellValue[][],
  headerRow: number,
  footerStart: number,
  columns: LineColumns
): TallyLine[] {
  const lines: TallyLine[] = []
  for (let rowIndex = headerRow + 1; rowIndex < footerStart; rowIndex += 1) {
    const row = rows[rowIndex] ?? []
    const description = columns.description >= 0 ? cellText(row[columns.description]) : ''
    const hsn =
      columns.hsn >= 0 ? cellText(row[columns.hsn]).replace(/\s+/g, '') : ''
    const qty = columns.qty >= 0 ? parseNumberCell(row[columns.qty]) : null
    const rate =
      columns.rate >= 0
        ? (parseNumberCell(row[columns.rate]) ?? parseNumberCell(row[columns.rate + 1]))
        : null
    const amount = columns.amount >= 0 ? parseNumberCell(row[columns.amount]) : null

    if (!description && qty == null && rate == null && amount == null) continue
    if (description && qty == null && rate == null && amount == null) continue
    if (qty === 0 && rate == null && amount == null) continue
    // A serial number or a zero-value service note has no quantity, no rate and
    // no amount. It belongs to the line above, not to a new free line.
    if (qty == null && rate == null && (amount == null || amount === 0)) continue
    // A row with a quantity but no rate and no amount is a continuation, not a
    // line the books can post.
    if (rate == null && amount == null) continue
    if (!description) continue

    lines.push({ description, hsn, qty, rate, amount })
  }
  return lines
}

function isDateLikeReference(value: CellValue): boolean {
  if (value instanceof Date) return true
  return /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(cellText(value))
}

function isValidHsn(hsn: string): boolean {
  return /^\d{4}$/.test(hsn) || /^\d{6}$/.test(hsn) || /^\d{8}$/.test(hsn)
}

function lineIssue(
  field: RowIssue['field'],
  code: string,
  message: string,
  fix: string
): DraftIssue {
  return { field, severity: 'warning', code, message, fix }
}

function parseTallySheet(sheet: SheetData): ParsedSheet {
  const title = documentTitle(sheet.rows)
  if (title && !/tax\s*invoice/i.test(title)) {
    return {
      invoice: null,
      note: {
        code: 'DOCUMENT_SKIPPED',
        message: `Skipped "${title}" in sheet "${sheet.name}" because it is not a tax invoice.`
      }
    }
  }

  const headerRow = findLineHeader(sheet.rows)
  if (headerRow === null) {
    return {
      invoice: null,
      note: {
        code: 'DOCUMENT_SKIPPED',
        message: `Skipped sheet "${sheet.name}" because it has no Tally line table.`
      }
    }
  }

  const columns = lineColumns(sheet.rows[headerRow] ?? [])
  const footerStart = findFooterStart(sheet.rows, headerRow, columns)
  const lines = readLines(sheet.rows, headerRow, footerStart, columns)
  if (lines.length === 0) {
    return {
      invoice: null,
      note: {
        code: 'DOCUMENT_SKIPPED',
        message: `Skipped sheet "${sheet.name}" because it has no item lines.`
      }
    }
  }

  const rawInvoice = labelValue(sheet.rows, headerRow, /^invoice\s*(no|number)\.?$/i, [2, 3])
  const billNo = cellText(rawInvoice)
  const rawDate = labelValue(sheet.rows, headerRow, /^dated?$/i, [2, 6])
  const date = parseDateCell(rawDate)
  const party = cellText(
    labelValue(sheet.rows, headerRow, /^(buyer|billed to|customer)\s*:?$/i, [9, 0])
  )
  const gstin = cellText(
    labelValue(sheet.rows, headerRow, /buyer'?s?\s*gst/i, [16, 0])
  )
    .toUpperCase()
    .replace(/\s+/g, '')
  const stateLine =
    findStateLine(sheet.rows, headerRow) ??
    parseStateLine(cellText(sheet.rows[13]?.[0] ?? null))
  const delivery = deliveryText(sheet.rows, headerRow)
  const buyerAddress = buyerAddressText(sheet.rows, headerRow)
  const gstinState = gstin.length >= 2 ? gstin.slice(0, 2) : null
  const selfPickup = /self\s*pickup|ex[-\s]*virar/i.test(delivery)
  const deliveryState = stateFromText(delivery)
  const buyerState = stateFromText(buyerAddress)
  const issues: DraftIssue[] = []

  let placeOfSupply: string | null = null
  if (selfPickup && gstinState) {
    placeOfSupply = gstinState
    issues.push(
      lineIssue(
        'placeOfSupply',
        'POS_AMBIGUOUS',
        `The delivery says self pickup or ex-Virar. The place of supply is taken from the GSTIN state (${gstinState}).`,
        'Confirm the place of supply before posting.'
      )
    )
  } else if (deliveryState) {
    placeOfSupply = deliveryState
  } else if (stateLine) {
    placeOfSupply = stateLine.code
  } else if (buyerState) {
    placeOfSupply = buyerState
  } else if (gstinState) {
    placeOfSupply = gstinState
  }

  if (stateLine?.name) {
    const named = stateFromText(stateLine.name)
    if (named && named !== stateLine.code) {
      issues.push(
        lineIssue(
          'placeOfSupply',
          'STATE_NAME_MISMATCH',
          `The state line says "${stateLine.name} - ${stateLine.code}", which do not match. Using the code ${stateLine.code}.`,
          'Correct the state name or code on the bill.'
        )
      )
    }
  }

  if (isDateLikeReference(rawInvoice)) {
    issues.push(
      lineIssue(
        'billNo',
        'BILL_NO_IS_DATE',
        `The invoice number "${billNo}" is a date, not a serial number.`,
        'Use a consecutive invoice number.'
      )
    )
  }

  if (gstin && GSTIN_FORMAT.test(gstin) && !isGstinChecksumValid(gstin)) {
    issues.push(
      lineIssue(
        'partyGstin',
        'GSTIN_CHECKSUM',
        `The GSTIN "${gstin}" has an invalid check digit.`,
        'Correct the GSTIN, or clear it and match the party by name.'
      )
    )
  }

  const footer = footerGstRates(sheet.rows, footerStart)
  if (footer.mixed) {
    issues.push({
      field: 'gst',
      severity: 'error',
      code: 'RATE_MIXED',
      message: `Bill "${billNo || sheet.name}" has more than one GST rate (${footer.rates
        .map((rate) => `${rate}%`)
        .join(', ')}). Fix the source so every line has one rate.`,
      fix: 'Split the bill by rate, or add a GST column to the source.'
    })
  }

  for (const [index, line] of lines.entries()) {
    if (line.hsn && !isValidHsn(line.hsn)) {
      issues.push({
        ...lineIssue(
          'hsn',
          'HSN_FORMAT',
          `The HSN "${line.hsn}" is not 4, 6 or 8 digits.`,
          'Correct the HSN or SAC in the source.'
        ),
        lineIndex: index
      })
    }
    if (!line.hsn && gstin && date && date >= '2021-04-01') {
      issues.push({
        ...lineIssue(
          'hsn',
          'HSN_MISSING_B2B',
          `The HSN is blank on a B2B bill dated ${date}.`,
          'Add the HSN or SAC to the source.'
        ),
        lineIndex: index
      })
    }
    if (line.amount === 0) {
      issues.push({
        ...lineIssue(
          'row',
          'ZERO_VALUE_LINE',
          'This line has a zero amount.',
          'Check whether it is a free item, and value it correctly if not.'
        ),
        lineIndex: index
      })
    }

    if (line.qty == null && line.amount != null) {
      line.qty = 1
      line.rate = line.amount
      issues.push({
        ...lineIssue(
          'qty',
          'QTY_DEFAULTED',
          'The quantity is blank. It is treated as 1 at the printed amount.',
          'Enter the quantity in the source, or accept 1 for a service line.'
        ),
        lineIndex: index
      })
    } else if (
      line.qty != null &&
      line.rate != null &&
      line.amount != null &&
      Math.abs(line.qty * line.rate - line.amount) > 0.01
    ) {
      const printedRate = line.rate
      line.rate = line.amount / line.qty
      issues.push({
        ...lineIssue(
          'rate',
          'LINE_AMOUNT_DRIFT',
          `The printed amount ${line.amount.toFixed(2)} differs from ${line.qty} x ${printedRate.toFixed(2)}. The line will use the printed amount.`,
          'Check the rate or discount on the bill.'
        ),
        lineIndex: index
      })
    }
  }

  return {
    invoice: {
      sheetName: sheet.name,
      billNo,
      rawDate,
      date,
      party,
      gstin: gstin || null,
      placeOfSupply,
      gstRate: footer.rate,
      lines,
      issues
    },
    note: null
  }
}

function normalizeBillNo(value: string): string {
  return value.trim().toUpperCase().replace(/[\s/.-]/g, '')
}

function toRowIssue(issue: DraftIssue, rowNumber: number): RowIssue {
  return {
    rowNumber,
    field: issue.field,
    severity: issue.severity,
    code: issue.code,
    message: issue.message,
    fix: issue.fix
  }
}

function registerRow(invoice: TallyInvoice, line: TallyLine): CellValue[] {
  return [
    invoice.billNo,
    invoice.date ?? cellText(invoice.rawDate),
    invoice.party,
    invoice.gstin,
    invoice.placeOfSupply,
    line.description,
    line.description,
    line.hsn || null,
    line.qty,
    null,
    line.rate,
    0,
    invoice.gstRate,
    null
  ]
}

function makeSheet(rows: CellValue[][]): SheetData {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const padded = rows.map((row) => {
    const next = [...row]
    while (next.length < width) next.push(null)
    return next
  })
  return { name: REGISTER_SHEET, rows: padded, rowCount: padded.length, colCount: width }
}

/** Turn a Tally print register into one flat sheet the importer already reads. */
export function transformTallyRegister(workbook: WorkbookData): WorkbookData {
  const notes: WorkbookNote[] = []
  const bills: TallyInvoice[] = []
  const keptKeys = new Set<string>()
  const keptNumbers = new Map<string, string>()
  let importedSheets = 0

  for (const sheet of workbook.sheets) {
    const parsed = parseTallySheet(sheet)
    if (!parsed.invoice) {
      if (parsed.note) notes.push(parsed.note)
      continue
    }
    const invoice = parsed.invoice
    const normalized = normalizeBillNo(invoice.billNo)
    const key = `${normalized || `sheet:${sheet.name}`}|${invoice.date ?? ''}|${normalizePartyName(invoice.party)}`

    if (normalized && keptKeys.has(key)) {
      notes.push({
        code: 'DUPLICATE_SHEET',
        message: `Dropped a duplicate print of bill "${invoice.billNo}" in sheet "${sheet.name}".`
      })
      continue
    }
    if (normalized && keptNumbers.has(normalized) && keptNumbers.get(normalized) !== key) {
      invoice.issues.push(
        lineIssue(
          'billNo',
          'BILL_NO_REUSED',
          `Invoice number "${invoice.billNo}" is used again with a different date or party.`,
          'Check the number on the bill.'
        )
      )
    }
    if (normalized) {
      keptKeys.add(key)
      if (!keptNumbers.has(normalized)) keptNumbers.set(normalized, key)
    }
    importedSheets += 1
    bills.push(invoice)
  }

  notes.unshift({
    code: 'SHEETS_COMBINED',
    message: `Combined ${importedSheets} invoice sheet${importedSheets === 1 ? '' : 's'} into one register of ${bills.length} bill${bills.length === 1 ? '' : 's'}.`
  })
  for (const invoice of bills) {
    const mixed = invoice.issues.find((issue) => issue.code === 'RATE_MIXED')
    if (mixed) notes.push({ code: 'RATE_MIXED', message: mixed.message })
  }

  const rows: CellValue[][] = [REGISTER_HEADER]
  const sourceIssues: RowIssue[] = []
  for (const invoice of bills) {
    const firstRow = rows.length + 1
    for (const [index, line] of invoice.lines.entries()) {
      const rowNumber = rows.length + 1
      rows.push(registerRow(invoice, line))
      for (const issue of invoice.issues) {
        if (issue.lineIndex !== index) continue
        sourceIssues.push(toRowIssue(issue, rowNumber))
      }
    }
    for (const issue of invoice.issues) {
      if (issue.lineIndex !== undefined) continue
      sourceIssues.push(toRowIssue(issue, firstRow))
    }
  }

  return {
    fileName: workbook.fileName,
    sheets: [makeSheet(rows)],
    notes,
    sourceIssues
  }
}
