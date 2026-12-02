#!/usr/bin/env node
/**
 * Bills EDA for synthetic test data.
 *
 * This script is the only thing that reads `crm/bills/*.xlsx`. It never prints
 * or writes a client name, GSTIN, invoice number, phone number or raw row. The
 * output is aggregate: counts, quantiles, state-code totals, HSN chapters,
 * generic unit names and category keywords. Those aggregates are enough to
 * generate approximately accurate synthetic bills without carrying the
 * client's data into the test fixture.
 *
 * Usage:
 *   node scripts/bills-eda.mjs --source bills --out ../synthetic-data/eda
 *
 * The source folder is read recursively. Excel lock files (`~$*.xlsx`) and
 * reference workbooks (customer lists, HSN lists, proformas) are counted but
 * excluded from the bill statistics.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import * as XLSX from 'xlsx'

const argv = process.argv.slice(2)
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : fallback
}
const source = resolve(flag('source', 'bills'))
const outDir = resolve(flag('out', '../synthetic-data/eda'))
const includeAuxiliary = argv.includes('--all')

const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, septmeber: 9,
  oct: 10, october: 10,
  nov: 11, november: 11, novemebr: 11,
  dec: 12, december: 12
}

const FIELDS = [
  ['billNo', ['invoice no', 'invoice number', 'sales invoice no', 'supplier bill no', 'bill no', 'bill number', 'voucher no', 'inv no', 'invoice', 'bill']],
  ['date', ['invoice date', 'bill date', 'sale date', 'date', 'dt', 'dated']],
  ['party', ['customer', 'customer name', 'supplier', 'supplier name', 'party', 'party name', 'buyer', 'buyer name', 'client', 'seller', 'vendor', 'firm name', 'm/s']],
  ['gstin', ['gstin', 'gstin no', 'gst no', 'gst number', 'customer gstin', 'supplier gstin', 'gst/uin', 'gstin/uin', 'tax id']],
  ['item', ['item', 'item name', 'description of goods', 'description', 'particulars', 'product', 'product name', 'stock item', 'goods']],
  ['description', ['description', 'item description', 'details']],
  ['hsn', ['hsn', 'hsn/sac', 'hsn sac', 'hsn code', 'sac']],
  ['qty', ['qty', 'quantity', 'qty.', 'billed qty', 'purchased qty', 'sold qty', 'nos']],
  ['unit', ['unit', 'uom', 'per', 'measure', 'unit of measure']],
  ['rate', ['rate', 'price', 'unit price', 'rate per unit', 'purchase rate', 'sale rate', 'cost']],
  ['discount', ['discount', 'disc', 'discount %', 'disc %', 'disc. %', 'discount percent', 'discount rate']],
  ['gst', ['gst', 'gst %', 'gst rate', 'tax', 'tax %', 'tax rate', 'igst', 'igst %']],
  ['amount', ['amount', 'taxable value', 'taxable amount', 'value', 'net amount', 'total', 'total amount']],
  ['place', ['place of supply', 'pos', 'state code', 'supply state', 'state']],
  ['due', ['due date', 'payment due', 'due dt']]
]

const KEYWORDS = [
  'laptop', 'desktop', 'monitor', 'printer', 'scanner', 'keyboard', 'mouse',
  'ssd', 'hdd', 'ram', 'processor', 'router', 'switch', 'firewall', 'server',
  'cable', 'adapter', 'charger', 'toner', 'ink', 'cartridge', 'paper',
  'software', 'license', 'licence', 'subscription', 'antivirus', 'windows',
  'amc', 'maintenance', 'service', 'installation', 'repair', 'support',
  'consulting', 'training', 'cloud', 'hosting', 'domain', 'email', 'backup',
  'networking', 'cctv', 'camera', 'ups', 'battery', 'projector', 'webcam',
  'headphone', 'speaker', 'tablet', 'phone', 'mobile', 'accessory', 'parts'
]

const AUXILIARY = /customer\s*gst|hsn\s*code|proforma|debit\s*note|dummy|extra/i

function text(value) {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return String(value).replace(/\s+/g, ' ').trim()
}

function norm(value) {
  return text(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function hash(value) {
  return createHash('sha1').update(text(value)).digest('hex').slice(0, 12)
}

function num(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const cleaned = text(value).replace(/[₹,\s]/g, '')
  if (!cleaned) return null
  const parsed = Number(cleaned.replace(/%$/, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function dateOf(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  const raw = text(value)
  if (!raw) return null

  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))

  match = raw.match(/^(\d{1,2})[-./ ]([A-Za-z]{3,9})[-./ ](\d{2,4})$/)
  if (match) {
    const month = MONTHS[match[2].slice(0, 3).toLowerCase()]
    if (month) return yearFix(Number(match[1]), month, Number(match[3]))
  }

  match = raw.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{2,4})$/)
  if (match) {
    const first = Number(match[1])
    const second = Number(match[2])
    const day = first > 12 ? first : second > 12 ? first : first
    const month = first > 12 ? second : second > 12 ? second : second
    if (month >= 1 && month <= 12) return yearFix(day, month, Number(match[3]))
  }

  if (typeof value === 'number' && value > 20000 && value < 80000) {
    const parsed = XLSX.SSF.parse_date_code(value)
    if (parsed) return new Date(parsed.y, parsed.m - 1, parsed.d)
  }
  return null
}

function yearFix(day, month, year) {
  const full = year < 100 ? 2000 + year : year
  const date = new Date(full, month - 1, day)
  return Number.isNaN(date.getTime()) ? null : date
}

function fyOf(date) {
  if (!date) return null
  const year = date.getFullYear()
  const start = date.getMonth() + 1 >= 4 ? year : year - 1
  return `${start}-${String(start + 1).slice(2)}`
}

function fyMonth(date) {
  if (!date) return null
  const month = date.getMonth() + 1
  return month >= 4 ? month - 3 : month + 9
}

function matches(cell, alias) {
  const value = norm(cell)
  if (!value) return false
  if (value === alias) return true
  if (value.startsWith(`${alias} `) || value.endsWith(` ${alias}`) || value.includes(` ${alias} `)) return true
  return alias.includes(' ') && value.includes(alias)
}

function headerMap(row, headerRow = -1, merges = []) {
  const used = new Set()
  const map = new Map()
  for (const [field, aliases] of FIELDS) {
    for (let column = 0; column < row.length; column += 1) {
      if (used.has(column)) continue
      if (!aliases.some((alias) => matches(row[column], alias))) continue
      let target = column
      // Tally prints RATE in a cell merged across E:F and writes the number in
      // the right half. The numeric fields follow the merge to its end column.
      if (['qty', 'rate', 'amount', 'hsn'].includes(field)) {
        const merged = merges.find(
          (merge) => merge.s.r === headerRow && merge.s.c === column && merge.e.c > column
        )
        if (merged) target = merged.e.c
      }
      map.set(field, target)
      used.add(target)
      used.add(column)
      break
    }
  }
  return map
}

/** A line table, not a header block or a party list. */
function isLineHeader(row, headerRow = -1, merges = []) {
  const map = headerMap(row, headerRow, merges)
  const hasItem = map.has('item') || map.has('description')
  const hasValue = map.has('qty') || map.has('rate') || map.has('amount')
  return map.size >= 3 && hasItem && hasValue
}

const GSTIN_RE = /\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b/

/**
 * Tally puts the label in one cell and the value below it: D2 `Invoice No.`,
 * D3 `02/02/18`; G2 `Dated`, G3 `02.02.2018`; A9 `Buyer:`, A10 the name.
 * `labelValue` reads the inline value first (GST/UIN NO: 29...), then below,
 * then right, then below-right, and validates the candidate.
 */
function labelValue(rows, row, column, pattern, validate = () => true) {
  const cell = text(rows[row]?.[column])
  if (!cell || !pattern.test(norm(cell))) return null
  const colon = cell.indexOf(':')
  const inline = colon >= 0 ? cell.slice(colon + 1).trim() : ''
  const candidates = [
    inline,
    text(rows[row + 1]?.[column]),
    text(rows[row]?.[column + 1]),
    text(rows[row + 1]?.[column + 1])
  ]
  for (const candidate of candidates) {
    if (!candidate || pattern.test(norm(candidate))) continue
    if (!validate(candidate)) continue
    return candidate
  }
  return null
}

function scanSheetMeta(rows) {
  const info = { gstRate: null, place: null, buyerGstin: null, sellerGstin: null, taxMode: null }
  const gstinIn = (value) => text(value).toUpperCase().match(GSTIN_RE)?.[0] ?? null

  for (let row = 0; row < Math.min(rows.length, 60); row += 1) {
    for (let column = 0; column < (rows[row]?.length ?? 0); column += 1) {
      const cell = text(rows[row][column])
      if (!cell) continue
      const value = norm(cell)

      if (!info.invoice && /invoice no|invoice number|bill no|bill number/.test(value)) {
        const found = labelValue(
          rows,
          row,
          column,
          /invoice no|invoice number|bill no|bill number/,
          (candidate) => /^[A-Z0-9/_.-]{2,30}$/i.test(candidate)
        )
        if (found) info.invoice = found
      }
      if (!info.date && /(^|\s)dated?(\s|$)/.test(value)) {
        const found = labelValue(
          rows,
          row,
          column,
          /(^|\s)dated?(\s|$)/,
          (candidate) => Boolean(dateOf(candidate))
        )
        if (found) info.date = dateOf(found)
      }
      if (!info.party && /(^|\s)buyer(\s|$)|billed to/.test(value)) {
        const found = labelValue(
          rows,
          row,
          column,
          /(^|\s)buyer(\s|$)|billed to/,
          (candidate) =>
            candidate.length >= 2 &&
            !/gst|address|order|despatch|delivery|place/i.test(candidate)
        )
        if (found) info.party = found
      }
      if (!info.buyerGstin && /buyer.*gst|gst.*buyer/.test(value)) {
        const found = [rows[row][column + 1], rows[row + 1]?.[column], rows[row + 1]?.[column + 1]]
          .map(gstinIn)
          .find(Boolean)
        if (found) info.buyerGstin = found
      }
      if (!info.sellerGstin && /gst uin|gstin|gst no/.test(value) && !/buyer/.test(value)) {
        info.sellerGstin = gstinIn(cell) ?? gstinIn(rows[row]?.[column + 1])
      }
      if (!info.place && /place of supply|pos/.test(value)) {
        const found = labelValue(
          rows,
          row,
          column,
          /place of supply|pos/,
          (candidate) => /^\d{1,2}$/.test(candidate)
        )
        if (found) info.place = found.padStart(2, '0')
      }
    }
  }

  const all = rows.map((row) => row.map(text).filter(Boolean).join(' ')).join('\n')
  const cgst = [...all.matchAll(/CGST\s*(?:@|at)?\s*(\d+(?:\.\d+)?)\s*%/gi)].map((m) => Number(m[1]))
  const sgst = [...all.matchAll(/SGST\s*(?:@|at)?\s*(\d+(?:\.\d+)?)\s*%/gi)].map((m) => Number(m[1]))
  const igst = [...all.matchAll(/IGST\s*(?:@|at)?\s*(\d+(?:\.\d+)?)\s*%/gi)].map((m) => Number(m[1]))
  const max = (values) => (values.length ? Math.max(...values) : 0)
  if (igst.length) {
    info.gstRate = max(igst)
    info.taxMode = 'inter'
  } else if (cgst.length || sgst.length) {
    info.gstRate = max(cgst) + max(sgst)
    info.taxMode = 'intra'
  }
  return info
}

function readRecord(row, map) {
  const get = (field) => (map.has(field) ? row[map.get(field)] : null)
  const item = text(get('item')) || text(get('description'))
  const qty = num(get('qty'))
  const rawRate = num(get('rate'))
  const amount = num(get('amount'))
  const invoice = text(get('billNo'))
  const party = text(get('party'))
  if (!item && qty == null && rawRate == null && amount == null && !invoice && !party) return null
  // A serial-number line has a description and nothing else. It belongs to the
  // item above, not to a new line.
  if (item && qty == null && rawRate == null && amount == null) return null
  const rate = rawRate != null ? rawRate : qty != null && qty > 0 && amount != null && amount > 0 ? amount / qty : null
  const gstRaw = num(get('gst'))
  const gst = gstRaw != null && gstRaw >= 0 && gstRaw <= 50 ? gstRaw : null
  return {
    item,
    qty,
    rate,
    amount,
    gst,
    discount: num(get('discount')),
    unit: text(get('unit')),
    hsn: text(get('hsn')),
    date: dateOf(get('date')),
    party,
    gstin: text(get('gstin')),
    invoice,
    place: text(get('place')),
    due: dateOf(get('due'))
  }
}

function parseSheet(rows, fileDate, merges = []) {
  const info = scanSheetMeta(rows)
  const tables = []
  let index = 0
  while (index < rows.length) {
    if (!isLineHeader(rows[index], index, merges)) {
      index += 1
      continue
    }
    const map = headerMap(rows[index], index, merges)
    const records = []
    let cursor = index + 1
    let blanks = 0
    for (; cursor < rows.length; cursor += 1) {
      if (isLineHeader(rows[cursor], cursor, merges)) break
      const row = rows[cursor] || []
      if (row.every((cell) => !text(cell))) {
        blanks += 1
        if (records.length > 0 && blanks >= 2) break
        continue
      }
      blanks = 0
      // Totals can sit in column D or G, not only in column A.
      if (
        row.some((cell) =>
          /^(total|grand total|cgst|sgst|igst|round off|roundoff|subtotal|amount in words)/.test(
            norm(cell)
          )
        )
      ) {
        break
      }
      const record = readRecord(row, map)
      if (!record) continue
      // The taxable footer is an amount with no item and no quantity.
      if (!record.item && record.qty == null && record.amount != null) break
      record.date = record.date ?? info.date ?? fileDate ?? null
      record.party = record.party || info.party || ''
      record.invoice = record.invoice || info.invoice || ''
      record.place = record.place || info.place || ''
      record.gst = record.gst ?? info.gstRate ?? null
      records.push(record)
    }
    if (records.length > 0) tables.push({ headerRow: index, records, info })
    index = Math.max(cursor, index + 1)
  }
  return { tables, info }
}

function dateFromFileName(name) {
  const base = name.replace(/\.xlsx?$/i, '')
  const yearly = base.match(/(20\d{2})\s*-\s*(\d{2})/)
  if (yearly) return new Date(Number(yearly[1]), 3, 1)
  const monthly = base.match(/\b(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|septmeber|oct|october|nov|november|novemebr|dec|december)\b[^0-9]*(\d{2,4})/i)
  if (monthly) {
    const month = MONTHS[monthly[1].toLowerCase()] ?? MONTHS[monthly[1].slice(0, 3).toLowerCase()]
    let year = Number(monthly[2])
    if (year < 100) year += 2000
    if (month) return new Date(year, month - 1, 15)
  }
  return null
}

function quantile(values, p) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const position = (sorted.length - 1) * p
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  const weight = position - lower
  return sorted[lower] * (1 - weight) + sorted[upper] * weight
}

function rounded(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function distribution(values, digits = 2) {
  if (values.length === 0) return null
  return {
    count: values.length,
    min: rounded(Math.min(...values), digits),
    p10: rounded(quantile(values, 0.1), digits),
    p25: rounded(quantile(values, 0.25), digits),
    p50: rounded(quantile(values, 0.5), digits),
    p75: rounded(quantile(values, 0.75), digits),
    p90: rounded(quantile(values, 0.9), digits),
    p95: rounded(quantile(values, 0.95), digits),
    p99: rounded(quantile(values, 0.99), digits),
    max: rounded(Math.max(...values), digits)
  }
}

function countBy(values) {
  const counts = new Map()
  for (const value of values) {
    if (value == null || value === '') continue
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]))
}

function suffixOf(name) {
  const value = text(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  for (const suffix of ['private limited', 'pvt ltd', 'pvt. ltd', 'limited', 'ltd', 'llp', 'and sons', '& sons', 'enterprises', 'technologies', 'solutions', 'traders', 'industries', 'infotech', 'systems', 'services', 'associates', 'agency', 'company']) {
    if (value.includes(suffix)) return suffix
  }
  return 'other'
}

function stateFromGstin(gstin) {
  const value = text(gstin).toUpperCase()
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(value)) return null
  return value.slice(0, 2)
}

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function main() {
  if (!existsSync(source)) {
    console.error(`Source folder not found: ${source}`)
    process.exit(1)
  }
  mkdirSync(outDir, { recursive: true })

  const allFiles = walk(source)
  const xlsxFiles = allFiles.filter(
    (file) => extname(file).toLowerCase() === '.xlsx' && !basename(file).startsWith('~$')
  )
  const billFiles = includeAuxiliary
    ? xlsxFiles
    : xlsxFiles.filter((file) => !AUXILIARY.test(basename(file)))
  const auxiliaryFiles = xlsxFiles.filter((file) => AUXILIARY.test(basename(file)))

  const stats = {
    workbooks: xlsxFiles.length,
    billWorkbooks: billFiles.length,
    auxiliaryWorkbooks: auxiliaryFiles.length,
    sheets: 0,
    tables: 0,
    sheetsWithoutHeader: 0,
    records: 0,
    recordsWithDate: 0,
    recordsWithParty: 0,
    recordsWithItem: 0,
    recordsWithAmount: 0,
    recordsWithGst: 0,
    invalidDates: 0
  }

  const billDates = []
  const billLines = []
  const billTotals = []
  const billsByFy = new Map()
  const billsByMonth = new Map()
  const billsByParty = new Map()
  const invoices = new Set()
  const partyInfo = new Map()
  const itemHashes = new Set()
  const itemCounts = new Map()
  const itemInfo = new Map()
  const hsnChapters = []
  const units = []
  const qtyValues = []
  const rateValues = []
  const amountValues = []
  const gstValues = []
  const discountValues = []
  const zeroRate = { count: 0 }
  const freeItems = { count: 0 }
  const negative = { qty: 0, rate: 0, amount: 0 }
  const billsWithoutLines = { count: 0 }
  const billsWithoutInvoice = { count: 0 }
  const taxModes = []
  const sellerStates = []
  const keywordByRate = new Map()

  let processed = 0
  for (const file of billFiles) {
    processed += 1
    if (processed % 10 === 0 || processed === billFiles.length) {
      process.stderr.write(`read ${processed}/${billFiles.length} workbooks\n`)
    }
    const fileDate = dateFromFileName(basename(file))
    let workbook
    try {
      const buffer = readFileSync(file)
      workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellNF: false, cellText: false })
    } catch (error) {
      process.stderr.write(`skip ${basename(file)}: ${error.message}\n`)
      continue
    }

    for (const sheetName of workbook.SheetNames) {
      stats.sheets += 1
      const sheet = workbook.Sheets[sheetName]
      if (!sheet) continue
      const rows = XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        raw: true,
        defval: null,
        blankrows: true
      })
      const { tables } = parseSheet(rows, fileDate, sheet['!merges'] ?? [])
      if (tables.length === 0) {
        stats.sheetsWithoutHeader += 1
        continue
      }

      let tableIndex = 0
      for (const table of tables) {
        tableIndex += 1
        stats.tables += 1
        if (table.info.taxMode) taxModes.push(table.info.taxMode)
        const sellerState = stateFromGstin(table.info.sellerGstin)
        if (sellerState) sellerStates.push(sellerState)
        const bills = new Map()

        for (const record of table.records) {
          stats.records += 1
          if (record.date) stats.recordsWithDate += 1
          if (record.party) stats.recordsWithParty += 1
          if (record.item) stats.recordsWithItem += 1
          if (record.amount != null) stats.recordsWithAmount += 1
          if (record.gst != null) stats.recordsWithGst += 1
          if (record.date && record.date.getFullYear() < 2000) stats.invalidDates += 1

          if (record.item) {
            const itemHash = hash(norm(record.item))
            itemHashes.add(itemHash)
            itemCounts.set(itemHash, (itemCounts.get(itemHash) ?? 0) + 1)
            if (!itemInfo.has(itemHash)) {
              itemInfo.set(itemHash, {
                nameLength: record.item.length,
                keywords: KEYWORDS.filter((keyword) => norm(record.item).includes(keyword)),
                hsn: record.hsn.replace(/\D/g, '').slice(0, 2)
              })
            }
            const found = KEYWORDS.filter((keyword) => norm(record.item).includes(keyword))
            const hsn = record.hsn.replace(/\D/g, '')
            if (hsn.length >= 2) hsnChapters.push(hsn.slice(0, 2))
            if (record.unit) units.push(norm(record.unit))
            if (record.qty != null) {
              if (record.qty < 0) negative.qty += 1
              if (record.qty > 0) qtyValues.push(record.qty)
            }
            if (record.rate != null) {
              if (record.rate < 0) negative.rate += 1
              if (record.rate === 0) zeroRate.count += 1
              if (record.rate > 0) {
                rateValues.push(record.rate)
                for (const keyword of found) {
                  if (!keywordByRate.has(keyword)) keywordByRate.set(keyword, [])
                  keywordByRate.get(keyword).push(record.rate)
                }
              }
            }
            if (record.amount != null) {
              if (record.amount < 0) negative.amount += 1
              if (record.amount === 0) freeItems.count += 1
              amountValues.push(Math.abs(record.amount))
            }
            if (record.gst != null && record.gst >= 0 && record.gst <= 50) gstValues.push(record.gst)
            if (record.discount != null && record.discount > 0) discountValues.push(record.discount)
          }

          if (record.party) {
            const partyHash = hash(norm(record.party))
            const state =
              stateFromGstin(record.gstin) ??
              (record.place ? String(record.place).slice(0, 2) : null) ??
              (table.info.taxMode === 'intra' ? stateFromGstin(table.info.sellerGstin) : null) ??
              (table.info.buyerGstin ? stateFromGstin(table.info.buyerGstin) : null)
            if (!partyInfo.has(partyHash)) {
              partyInfo.set(partyHash, {
                nameLength: record.party.length,
                suffix: suffixOf(record.party),
                state,
                gstin: Boolean(record.gstin)
              })
            } else if (!partyInfo.get(partyHash).state && state) {
              partyInfo.get(partyHash).state = state
            }
          }

          const invoiceKey = record.invoice
            ? hash(norm(record.invoice))
            : `${hash(file)}|${hash(sheetName)}|${tableIndex}`
          if (record.invoice) invoices.add(invoiceKey)
          let bill = bills.get(invoiceKey)
          if (!bill) {
            bill = {
              key: invoiceKey,
              date: null,
              partyHash: null,
              lines: 0,
              total: 0,
              hasInvoice: Boolean(record.invoice)
            }
            bills.set(invoiceKey, bill)
          }
          if (record.item) {
            bill.lines += 1
            if (record.amount != null) bill.total += Math.abs(record.amount)
            else if (record.qty != null && record.rate != null) {
              const discount = record.discount ? record.discount / 100 : 0
              bill.total += record.qty * record.rate * (1 - discount)
            }
          } else if (record.amount != null && bill.lines === 0) {
            bill.total += Math.abs(record.amount)
          }
          if (!bill.date && record.date) bill.date = record.date
          if (!bill.partyHash && record.party) bill.partyHash = hash(norm(record.party))
        }

        for (const bill of bills.values()) {
          if (bill.date) {
            billDates.push(bill.date)
            billsByFy.set(fyOf(bill.date), (billsByFy.get(fyOf(bill.date)) ?? 0) + 1)
            billsByMonth.set(fyMonth(bill.date), (billsByMonth.get(fyMonth(bill.date)) ?? 0) + 1)
          }
          if (bill.lines > 0) billLines.push(bill.lines)
          else billsWithoutLines.count += 1
          if (bill.total > 0) billTotals.push(bill.total)
          if (bill.partyHash) {
            billsByParty.set(bill.partyHash, (billsByParty.get(bill.partyHash) ?? 0) + 1)
          }
          if (!bill.hasInvoice) billsWithoutInvoice.count += 1
        }
      }
    }
  }

  const billsPerParty = [...billsByParty.values()]
  const itemFrequency = [...itemCounts.values()]
  const partyStates = [...partyInfo.values()].map((party) => party.state).filter(Boolean)
  const partySuffixes = [...partyInfo.values()].map((party) => party.suffix)
  const partyNameLengths = [...partyInfo.values()].map((party) => party.nameLength)
  const partyGstin = {
    present: [...partyInfo.values()].filter((party) => party.gstin).length,
    missing: [...partyInfo.values()].filter((party) => !party.gstin).length
  }
  const keywordRates = Object.fromEntries(
    [...keywordByRate.entries()]
      .filter(([, values]) => values.length >= 5)
      .map(([keyword, values]) => [keyword, distribution(values, 0)])
  )

  const report = {
    generatedAt: new Date().toISOString(),
    source: {
      note: 'Aggregate only. No names, GSTINs, invoice numbers or raw rows are present in this file.',
      workbooks: stats.workbooks,
      billWorkbooks: stats.billWorkbooks,
      auxiliaryWorkbooks: stats.auxiliaryWorkbooks,
      sheets: stats.sheets,
      tables: stats.tables,
      sheetsWithoutHeader: stats.sheetsWithoutHeader,
      records: stats.records,
      recordsWithDate: stats.recordsWithDate,
      recordsWithParty: stats.recordsWithParty,
      recordsWithItem: stats.recordsWithItem,
      recordsWithAmount: stats.recordsWithAmount,
      recordsWithGst: stats.recordsWithGst,
      invalidDateRows: stats.invalidDates
    },
    dates: {
      min: billDates.length ? new Date(Math.min(...billDates.map((d) => d.getTime()))).toISOString().slice(0, 10) : null,
      max: billDates.length ? new Date(Math.max(...billDates.map((d) => d.getTime()))).toISOString().slice(0, 10) : null,
      billsByFy: Object.fromEntries([...billsByFy.entries()].sort()),
      billsByFyMonth: Object.fromEntries(
        [...billsByMonth.entries()].sort((a, b) => a[0] - b[0]).map(([month, count]) => [String(month), count])
      )
    },
    bills: {
      count: billLines.length + billsWithoutLines.count,
      uniqueInvoices: invoices.size,
      billsWithoutInvoice: billsWithoutInvoice.count,
      billsWithoutLines: billsWithoutLines.count,
      linesPerBill: distribution(billLines, 0),
      taxableTotal: distribution(billTotals, 0)
    },
    lines: {
      count: amountValues.length,
      qty: distribution(qtyValues, 2),
      rate: distribution(rateValues, 0),
      amount: distribution(amountValues, 0),
      gstPercent: distribution(gstValues, 1),
      discountPercent: distribution(discountValues, 1),
      gstBuckets: countBy(gstValues),
      units: countBy(units),
      hsnChapters: countBy(hsnChapters),
      descriptionLength: distribution(itemNameLengthsOf(itemInfo), 0),
      keywordCounts: countBy(KEYWORDS.flatMap((keyword) => [...itemInfo.values()].filter((item) => item.keywords.includes(keyword)).map(() => keyword)))
    },
    parties: {
      unique: partyInfo.size,
      billsPerParty: distribution(billsPerParty, 0),
      repeatDistribution: countBy(billsPerParty.map((count) => (count === 1 ? '1' : count === 2 ? '2' : count <= 5 ? '3-5' : count <= 10 ? '6-10' : '11+'))),
      nameLength: distribution(partyNameLengths, 0),
      suffixes: countBy(partySuffixes),
      stateCodes: countBy(partyStates),
      taxMode: countBy(taxModes),
      sellerStateCodes: countBy(sellerStates),
      gstin: {
        present: partyGstin.present,
        missing: partyGstin.missing,
        share: rounded(partyGstin.present / Math.max(1, partyGstin.present + partyGstin.missing), 3)
      }
    },
    items: {
      unique: itemHashes.size,
      frequency: distribution(itemFrequency, 0),
      repeatDistribution: countBy(itemFrequency.map((count) => (count === 1 ? '1' : count === 2 ? '2' : count <= 5 ? '3-5' : count <= 10 ? '6-10' : '11+'))),
      nameLength: distribution(itemNameLengthsOf(itemInfo), 0),
      keywordCounts: countBy(itemKeywordsOf(itemInfo)),
      hsnChapters: countBy(hsnChapters),
      rateByKeyword: keywordRates
    },
    tax: {
      averageGstPercent: rounded(gstValues.reduce((sum, value) => sum + value, 0) / Math.max(1, gstValues.length), 2),
      zeroRatedShare: rounded(gstValues.filter((value) => value === 0).length / Math.max(1, gstValues.length), 3),
      gstBuckets: countBy(gstValues)
    },
    anomalies: {
      negativeQty: negative.qty,
      negativeRate: negative.rate,
      negativeAmount: negative.amount,
      zeroRateLines: zeroRate.count,
      zeroAmountLines: freeItems.count,
      invalidDates: stats.invalidDates
    }
  }

  const jsonPath = join(outDir, 'bills-eda.json')
  writeFileSync(jsonPath, JSON.stringify(report, null, 2))
  const mdPath = join(outDir, 'bills-eda.md')
  writeFileSync(mdPath, renderMarkdown(report))

  console.log(`wrote ${jsonPath}`)
  console.log(`wrote ${mdPath}`)
  console.log(
    `workbooks=${report.source.billWorkbooks} tables=${report.source.tables} bills=${report.bills.count} invoices=${report.bills.uniqueInvoices} lines=${report.lines.count} parties=${report.parties.unique} items=${report.items.unique}`
  )
}

function itemNameLengthsOf(map) {
  return [...map.values()].map((item) => item.nameLength)
}

function itemKeywordsOf(map) {
  return [...map.values()].flatMap((item) => item.keywords)
}

function renderMarkdown(report) {
  const lines = []
  const row = (label, value) => lines.push(`| ${label} | ${value} |`)
  lines.push('# Bills EDA (aggregate)', '')
  lines.push(`Generated ${report.generatedAt}. Aggregate only: no client names, GSTINs, invoice numbers or rows.`, '')
  lines.push('## Coverage', '', '| Metric | Value |', '| --- | --- |')
  for (const [key, value] of Object.entries(report.source)) {
    if (key === 'note') continue
    row(key, value)
  }
  lines.push('', '## Dates', '', '| Metric | Value |', '| --- | --- |')
  row('earliest bill', report.dates.min ?? '—')
  row('latest bill', report.dates.max ?? '—')
  lines.push('', '### Bills by financial year', '', '| FY | Bills |', '| --- | --- |')
  for (const [fy, count] of Object.entries(report.dates.billsByFy)) row(fy, count)
  lines.push('', '### Bills by financial-year month (1 = April)', '', '| Month | Bills |', '| --- | --- |')
  for (const [month, count] of Object.entries(report.dates.billsByFyMonth)) row(month, count)
  lines.push('', '## Bills', '', '| Metric | Value |', '| --- | --- |')
  row('bills', report.bills.count)
  row('unique invoices', report.bills.uniqueInvoices)
  row('bills without invoice', report.bills.billsWithoutInvoice)
  row('bills without item lines', report.bills.billsWithoutLines)
  lines.push('', '### Lines per bill', '', '| p25 | p50 | p75 | p90 | p95 | p99 |', '| --- | --- | --- | --- | --- | --- |')
  const linesPerBill = report.bills.linesPerBill
  lines.push(`| ${linesPerBill?.p25 ?? '—'} | ${linesPerBill?.p50 ?? '—'} | ${linesPerBill?.p75 ?? '—'} | ${linesPerBill?.p90 ?? '—'} | ${linesPerBill?.p95 ?? '—'} | ${linesPerBill?.p99 ?? '—'} |`)
  lines.push('', '### Taxable bill total (₹)', '', '| p10 | p25 | p50 | p75 | p90 | p95 | p99 |', '| --- | --- | --- | --- | --- | --- | --- |')
  const total = report.bills.taxableTotal
  lines.push(`| ${total?.p10 ?? '—'} | ${total?.p25 ?? '—'} | ${total?.p50 ?? '—'} | ${total?.p75 ?? '—'} | ${total?.p90 ?? '—'} | ${total?.p95 ?? '—'} | ${total?.p99 ?? '—'} |`)
  lines.push('', '## Lines', '', '| Metric | p10 | p50 | p90 | p99 |', '| --- | --- | --- | --- | --- |')
  for (const [label, key] of [['qty', 'qty'], ['rate', 'rate'], ['amount', 'amount'], ['gst %', 'gstPercent'], ['discount %', 'discountPercent']]) {
    const entry = report.lines[key]
    lines.push(`| ${label} | ${entry?.p10 ?? '—'} | ${entry?.p50 ?? '—'} | ${entry?.p90 ?? '—'} | ${entry?.p99 ?? '—'} |`)
  }
  lines.push('', '### GST buckets (%)', '', '| GST | Lines |', '| --- | --- |')
  for (const [gst, count] of Object.entries(report.lines.gstBuckets)) row(gst, count)
  lines.push('', '### Units', '', '| Unit | Lines |', '| --- | --- |')
  for (const [unit, count] of Object.entries(report.lines.units).slice(0, 15)) row(unit, count)
  lines.push('', '### HSN chapters', '', '| Chapter | Lines |', '| --- | --- |')
  for (const [chapter, count] of Object.entries(report.lines.hsnChapters).slice(0, 15)) row(chapter, count)
  lines.push('', '### Item keywords', '', '| Keyword | Items |', '| --- | --- |')
  for (const [keyword, count] of Object.entries(report.lines.keywordCounts).slice(0, 25)) row(keyword, count)
  lines.push('', '## Parties', '', '| Metric | Value |', '| --- | --- |')
  row('unique parties', report.parties.unique)
  row('with GSTIN', report.parties.gstin.present)
  row('without GSTIN', report.parties.gstin.missing)
  row('GSTIN share', report.parties.gstin.share)
  lines.push('', '### Bills per party', '', '| Bucket | Parties |', '| --- | --- |')
  for (const [bucket, count] of Object.entries(report.parties.repeatDistribution)) row(bucket, count)
  lines.push('', '### Party suffixes', '', '| Suffix | Parties |', '| --- | --- |')
  for (const [suffix, count] of Object.entries(report.parties.suffixes).slice(0, 15)) row(suffix, count)
  lines.push('', '### Party state codes', '', '| State | Parties |', '| --- | --- |')
  for (const [state, count] of Object.entries(report.parties.stateCodes).slice(0, 20)) row(state, count)
  lines.push('', '## Items', '', '| Metric | Value |', '| --- | --- |')
  row('unique items', report.items.unique)
  lines.push('', '### Item frequency', '', '| Bucket | Items |', '| --- | --- |')
  for (const [bucket, count] of Object.entries(report.items.repeatDistribution)) row(bucket, count)
  lines.push('', '## Tax', '', '| Metric | Value |', '| --- | --- |')
  row('average GST %', report.tax.averageGstPercent)
  row('zero-rated share', report.tax.zeroRatedShare)
  lines.push('', '## Anomalies', '', '| Metric | Count |', '| --- | --- |')
  for (const [key, value] of Object.entries(report.anomalies)) row(key, value)
  return lines.join('\n')
}

main()
