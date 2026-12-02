#!/usr/bin/env node
/**
 * Generate synthetic purchase and sales bills from the aggregate EDA.
 *
 * This script never reads `crm/bills`. It reads `bills-eda.json`, which holds
 * only counts, quantiles and category totals, and builds a fictional ten-year
 * book: synthetic parties, a synthetic IT-hardware catalogue, purchases and
 * sales. The output is a set of importer-ready workbooks plus a JSON file the
 * seeding script can post through the app's own `vouchers:post` API.
 *
 * Usage:
 *   node scripts/synth-bills.mjs \
 *     --eda ../synthetic-data/eda/bills-eda.json \
 *     --out ../synthetic-data
 *
 * Financial years always run 1 April to 31 March. Ten completed years are
 * generated (2016-17 to 2025-26) plus the current partial year (2026-27, to
 * November 2026), because today is 2 December 2026.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as XLSX from 'xlsx'

const argv = process.argv.slice(2)
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : fallback
}

const edaPath = resolve(flag('eda', '../synthetic-data/eda/bills-eda.json'))
const outDir = resolve(flag('out', '../synthetic-data'))
const seed = Number(flag('seed', '20261202'))
const today = new Date(2026, 11, 2)

if (!existsSync(edaPath)) {
  console.error(`EDA not found: ${edaPath}\nRun scripts/bills-eda.mjs first.`)
  process.exit(1)
}
const eda = JSON.parse(readFileSync(edaPath, 'utf8'))
mkdirSync(outDir, { recursive: true })

/* ------------------------------------------------------------------ random */

function mulberry32(initial) {
  let state = initial >>> 0
  return function next() {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rng = mulberry32(seed)
const between = (min, max) => min + rng() * (max - min)
const pick = (items) => items[Math.floor(rng() * items.length)]
function weighted(entries) {
  const total = entries.reduce((sum, entry) => sum + entry[1], 0)
  let value = rng() * total
  for (const entry of entries) {
    value -= entry[1]
    if (value <= 0) return entry[0]
  }
  return entries[entries.length - 1][0]
}
function gaussian() {
  let u = 0
  let v = 0
  while (u === 0) u = rng()
  while (v === 0) v = rng()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}
function logNormal(median, sigma) {
  return Math.exp(Math.log(median) + sigma * gaussian())
}

/* ------------------------------------------------------------------- dates */

const FY_START = 2016
const FY_COMPLETE = 10
const PARTIAL = '2026-27'
const MONTH_WEIGHTS = [1.05, 0.9, 1.0, 1.0, 1.0, 1.05, 1.0, 1.0, 0.9, 1.05, 1.0, 1.25]

function fyList() {
  const years = []
  for (let index = 0; index < FY_COMPLETE; index += 1) {
    const start = FY_START + index
    years.push(`${start}-${String(start + 1).slice(2)}`)
  }
  years.push(PARTIAL)
  return years
}

function fyMonths(fy) {
  const start = Number(fy.slice(0, 4))
  const partial = fy === PARTIAL
  const last = partial ? 8 : 12
  const months = []
  for (let index = 0; index < last; index += 1) {
    months.push({ year: start, month: 4 + index > 12 ? 4 + index - 12 : 4 + index, index })
  }
  return months.map((entry) => {
    const year = entry.month >= 4 ? start : start + 1
    return { year, month: entry.month, index: entry.index }
  })
}

function businessDay(year, month, day) {
  const date = new Date(year, month - 1, day)
  if (date.getDay() === 0) date.setDate(date.getDate() + 1)
  return date
}

function iso(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Financial year from an ISO date: April to March. */
function fyOfIso(value) {
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const start = month >= 4 ? year : year - 1
  return `${start}-${String(start + 1).slice(2)}`
}

function displayDate(date) {
  const day = String(date.getDate()).padStart(2, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${day}-${month}-${date.getFullYear()}`
}

function addDays(date, days) {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

/* ----------------------------------------------------------------- parties */

const FIRST = [
  'Aarav', 'Veda', 'Nova', 'Orbit', 'Zenith', 'Prism', 'Meridian', 'Ananta',
  'Surya', 'Kaveri', 'Sahyadri', 'Neel', 'Agni', 'Vayu', 'Arya', 'Dhruv',
  'Isha', 'Kriya', 'Lumen', 'Matrix', 'Pinnacle', 'Quantum', 'Radiant',
  'Summit', 'Titan', 'Vertex', 'Vista', 'Wave', 'Yash', 'Zeal', 'Aum',
  'Bharat', 'Chandra', 'Devi', 'Eshan', 'Ganga', 'Hansa', 'Indra', 'Jyoti',
  'Kiran', 'Lakshmi', 'Mitra', 'Nakshatra', 'Om', 'Prakash', 'Ravi',
  'Shakti', 'Tara', 'Usha', 'Vishwa'
]
const BUSINESS = [
  'Enterprises', 'Traders', 'Agencies', 'Corporation', 'Solutions', 'Systems',
  'Services', 'Technologies', 'Infotech', 'Industries', 'Associates',
  'Distributors', 'Marketing', 'Consumables', 'Business', 'Trading Co',
  'Sales', 'Supplies', 'Network'
]
const SUFFIXES = [
  ['', 0.8],
  [' Pvt Ltd', 0.07],
  [' LLP', 0.02],
  [' Ltd', 0.02],
  [' & Sons', 0.015],
  [' Enterprises', 0.045],
  [' Services', 0.02],
  [' Solutions', 0.02]
]
const STATES = [
  ['27', 0.99],
  ['24', 0.003],
  ['33', 0.003],
  ['29', 0.002],
  ['07', 0.002]
]
const CREDIT_DAYS = [[0, 0.4], [15, 0.2], [30, 0.25], [45, 0.1], [60, 0.05]]
const GST_RATES = [[1800, 0.96], [2800, 0.02], [1200, 0.015], [500, 0.005]]

function makeName(used) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const head = pick(FIRST)
    const tail = pick(BUSINESS)
    const suffix = weighted(SUFFIXES)
    const name = `${head} ${tail}${suffix}`.replace(/\s+/g, ' ').trim()
    if (!used.has(name)) {
      used.add(name)
      return name
    }
  }
  const fallback = `Synthetic ${used.size + 1} Enterprises`
  used.add(fallback)
  return fallback
}

function gstinFor(state) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const digits = '0123456789'
  let body = state
  for (let index = 0; index < 5; index += 1) body += letters[Math.floor(rng() * 26)]
  for (let index = 0; index < 4; index += 1) body += digits[Math.floor(rng() * 10)]
  body += letters[Math.floor(rng() * 26)]
  body += letters[Math.floor(rng() * 26)]
  body += 'Z'
  body += digits[Math.floor(rng() * 10)]
  return body
}

function makeParties() {
  const used = new Set()
  const parties = []
  const counts = { customers: 500, suppliers: 180, both: 40 }
  for (let index = 0; index < counts.customers + counts.suppliers + counts.both; index += 1) {
    const isCustomer = index < counts.customers + counts.both
    const isSupplier = index >= counts.customers
    const name = makeName(used)
    const state = weighted(STATES)
    const gstin = rng() < 0.82 ? gstinFor(state) : null
    const creditDays = weighted(CREDIT_DAYS)
    parties.push({
      key: `P${String(index + 1).padStart(4, '0')}`,
      name,
      gstin,
      stateCode: state,
      isCustomer,
      isSupplier,
      creditDays,
      openingBalanceMinor: 0,
      openingBalanceDate: null
    })
  }
  return parties
}

/* ------------------------------------------------------------------- items */

const CATALOG = [
  { key: 'ink', base: 'Ink Cartridge', hsn: '3215', unit: 'Nos', service: false, rates: [900, 1600, 2400], variants: ['Black', 'Cyan', 'Magenta', 'Yellow', '003', '005'], weight: 193 },
  { key: 'ssd', base: 'SSD', hsn: '8523', unit: 'Nos', service: false, rates: [2100, 3200, 6500], variants: ['240GB', '512GB', '1TB'], weight: 191 },
  { key: 'ram', base: 'RAM', hsn: '8473', unit: 'Nos', service: false, rates: [1500, 2200, 4500], variants: ['8GB DDR4', '16GB DDR4', '32GB DDR4'], weight: 147 },
  { key: 'mouse', base: 'Mouse', hsn: '8471', unit: 'Nos', service: false, rates: [450, 900, 1600], variants: ['Optical', 'Wireless', 'Gaming'], weight: 140 },
  { key: 'hdd', base: 'Hard Disk', hsn: '8471', unit: 'Nos', service: false, rates: [2600, 3800, 7000], variants: ['1TB', '2TB', '4TB'], weight: 116 },
  { key: 'printer', base: 'Printer', hsn: '8443', unit: 'Nos', service: false, rates: [7500, 12000, 22000], variants: ['Laser', 'Inkjet', 'Multifunction'], weight: 109 },
  { key: 'monitor', base: 'Monitor', hsn: '8528', unit: 'Nos', service: false, rates: [4700, 6000, 10000], variants: ['22 inch', '24 inch', '27 inch'], weight: 105 },
  { key: 'laptop', base: 'Laptop', hsn: '8471', unit: 'Nos', service: false, rates: [26000, 38000, 62000], variants: ['14 inch', '15 inch', 'Business'], weight: 97 },
  { key: 'ups', base: 'UPS', hsn: '8504', unit: 'Nos', service: false, rates: [1800, 2800, 6000], variants: ['600VA', '1KVA', '2KVA'], weight: 89 },
  { key: 'keyboard', base: 'Keyboard', hsn: '8471', unit: 'Nos', service: false, rates: [500, 900, 1800], variants: ['USB', 'Wireless', 'Mechanical'], weight: 73 },
  { key: 'router', base: 'Router', hsn: '8517', unit: 'Nos', service: false, rates: [1100, 2200, 4500], variants: ['Wi-Fi', '4G', 'Dual Band'], weight: 64 },
  { key: 'service', base: 'Annual Maintenance Contract', hsn: '998313', unit: 'Month', service: true, rates: [1500, 4500, 12000], variants: ['Basic', 'Standard', 'Premium'], weight: 39 },
  { key: 'processor', base: 'Processor', hsn: '8471', unit: 'Nos', service: false, rates: [2800, 6000, 14000], variants: ['Core i3', 'Core i5', 'Core i7'], weight: 37 },
  { key: 'speaker', base: 'Speaker', hsn: '8518', unit: 'Nos', service: false, rates: [900, 1800, 4000], variants: ['Desktop', 'Headset', 'Soundbar'], weight: 32 },
  { key: 'camera', base: 'Camera', hsn: '8525', unit: 'Nos', service: false, rates: [1200, 2500, 6000], variants: ['CCTV', 'Webcam', 'IP Camera'], weight: 31 },
  { key: 'desktop', base: 'Desktop Computer', hsn: '8471', unit: 'Nos', service: false, rates: [18000, 28000, 45000], variants: ['Core i3', 'Core i5', 'Core i7'], weight: 26 },
  { key: 'cable', base: 'Cable', hsn: '8544', unit: 'Nos', service: false, rates: [300, 600, 1400], variants: ['HDMI', 'USB', 'Network'], weight: 25 },
  { key: 'battery', base: 'UPS Battery', hsn: '8507', unit: 'Nos', service: false, rates: [1000, 1800, 3500], variants: ['12V 7Ah', '12V 9Ah'], weight: 23 },
  { key: 'antivirus', base: 'Antivirus License', hsn: '998313', unit: 'Nos', service: true, rates: [500, 1200, 2500], variants: ['1 User', '3 User', '5 User'], weight: 21 },
  { key: 'switch', base: 'Network Switch', hsn: '8517', unit: 'Nos', service: false, rates: [2000, 3200, 6000], variants: ['8 Port', '16 Port', '24 Port'], weight: 18 },
  { key: 'maintenance', base: 'Maintenance Visit', hsn: '998714', unit: 'Visit', service: true, rates: [2000, 4000, 9000], variants: ['On-site', 'Quarterly', 'Emergency'], weight: 9 },
  { key: 'projector', base: 'Projector', hsn: '8528', unit: 'Nos', service: false, rates: [20000, 30000, 40000], variants: ['XGA', 'Full HD', 'Portable'], weight: 24 },
  { key: 'software', base: 'Software License', hsn: '998313', unit: 'Nos', service: true, rates: [10000, 18000, 24000], variants: ['Office', 'Accounting', 'Security'], weight: 7 },
  { key: 'toner', base: 'Toner Cartridge', hsn: '8443', unit: 'Nos', service: false, rates: [2000, 4000, 5500], variants: ['Black', 'Color'], weight: 10 },
  { key: 'repair', base: 'Repair Service', hsn: '998714', unit: 'Visit', service: true, rates: [1800, 4000, 5200], variants: ['Laptop', 'Printer', 'Desktop'], weight: 33 },
  { key: 'amc', base: 'Annual Maintenance', hsn: '998313', unit: 'Year', service: true, rates: [2250, 3000, 9000], variants: ['Network', 'Hardware', 'Software'], weight: 6 },
  { key: 'server', base: 'Server', hsn: '8471', unit: 'Nos', service: false, rates: [40000, 65000, 90000], variants: ['Entry', 'Mid', 'Tower'], weight: 12 }
]

function makeItems() {
  const items = []
  // The EDA's median bill is ₹3,256 and its p90 ₹24,576. The catalogue's raw
  // rates produce roughly twice that, so one global scale is applied rather
  // than tuning 82 items by hand.
  const RATE_SCALE = 0.5
  for (const category of CATALOG) {
    for (const [index, variant] of category.variants.entries()) {
      const base = category.rates[Math.min(index, category.rates.length - 1)]
      const jitter = 0.9 + rng() * 0.2
      const saleMinor = Math.max(10000, Math.round(base * jitter * RATE_SCALE * 100))
      items.push({
        key: `I${String(items.length + 1).padStart(4, '0')}`,
        category: category.key,
        name: `${category.base} ${variant}`,
        sku: `SYN-${category.key.toUpperCase()}-${String(index + 1).padStart(2, '0')}`,
        hsnSac: category.hsn,
        unit: category.unit,
        isService: category.service,
        gstRateBps: 1800,
        salePriceMinor: saleMinor,
        purchasePriceMinor: Math.round(saleMinor * (0.68 + rng() * 0.12)),
        salePriceIncludesTax: false,
        purchasePriceIncludesTax: false,
        openingQtyE4: category.service ? 0 : 1200000,
        openingRateMinor: Math.round(saleMinor * 0.72),
        weight: category.weight / category.variants.length
      })
    }
  }
  return items
}

/* ------------------------------------------------------------------- bills */

function lineCount() {
  return weighted([
    [1, 0.58],
    [2, 0.2],
    [3, 0.09],
    [4, 0.05],
    [5, 0.03],
    [6, 0.02],
    [8, 0.02],
    [11, 0.01]
  ])
}

function quantityFor(item) {
  if (item.isService) return 1
  if (['ink', 'mouse', 'cable', 'battery'].includes(item.category)) {
    return weighted([[1, 0.55], [2, 0.25], [3, 0.12], [5, 0.06], [10, 0.02]])
  }
  return weighted([[1, 0.78], [2, 0.14], [3, 0.05], [5, 0.02], [8, 0.01]])
}

function chooseItems(pool, count) {
  const chosen = []
  const used = new Set()
  const total = pool.reduce((sum, item) => sum + item.weight, 0)
  for (let attempt = 0; attempt < count * 4 && chosen.length < count; attempt += 1) {
    let value = rng() * total
    let found = pool[0]
    for (const item of pool) {
      value -= item.weight
      if (value <= 0) {
        found = item
        break
      }
    }
    if (used.has(found.key)) continue
    used.add(found.key)
    chosen.push(found)
  }
  return chosen
}

function makeLines(items, purchase) {
  const count = lineCount()
  const chosen = chooseItems(items, count)
  return chosen.map((item) => {
    const qty = quantityFor(item)
    const base = purchase ? item.purchasePriceMinor : item.salePriceMinor
    const rateMinor = Math.max(100, Math.round(base * (0.88 + rng() * 0.24)))
    const discountBps = rng() < 0.15 ? (rng() < 0.7 ? 500 : 1000) : 0
    const gstRateBps = weighted(GST_RATES)
    return {
      itemKey: item.key,
      description: item.name,
      hsn: item.hsnSac,
      uom: item.unit,
      qtyE4: Math.round(qty * 10000),
      rateMinor,
      discountBps,
      gstRateBps
    }
  })
}

function taxableOf(line) {
  return Math.round((line.qtyE4 / 10000) * line.rateMinor * (1 - line.discountBps / 10000))
}

function makeBills(parties, items, fyCounts) {
  const bills = []
  let sequence = 1
  const itemPool = items.filter((item) => !item.isService || true)
  for (const [fy, target] of Object.entries(fyCounts)) {
    const months = fyMonths(fy)
    const weights = months.map((entry) => MONTH_WEIGHTS[entry.index])
    const weightTotal = weights.reduce((sum, value) => sum + value, 0)
    let salesSequence = 1
    let purchaseSequence = 1
    for (const [monthIndex, month] of months.entries()) {
      const expected = Math.max(1, Math.round((target * weights[monthIndex]) / weightTotal))
      const count = Math.max(1, Math.round(expected * (0.9 + rng() * 0.2)))
      for (let index = 0; index < count; index += 1) {
        const date = businessDay(month.year, month.month, 1 + Math.floor(rng() * 28))
        if (date > today) continue
        const customer = weighted(parties.filter((party) => party.isCustomer).map((party, rank) => [party, 1 / (rank + 1) ** 0.75]))
        const lines = makeLines(itemPool, false)
        const creditDays = customer.creditDays
        bills.push({
          type: 'SALES',
          date: iso(date),
          dueDate: iso(addDays(date, creditDays)),
          partyKey: customer.key,
          placeOfSupplyStateCode: customer.stateCode,
          referenceNo: `SYN/${fy}/${String(salesSequence).padStart(4, '0')}`,
          supplierBillNo: null,
          narration: `Synthetic ${fy} sales invoice`,
          lines,
          fileFy: fy,
          outOfFy: false
        })
        salesSequence += 1
        sequence += 1
      }

      const purchaseCount = Math.max(1, Math.round(count * 0.3))
      for (let index = 0; index < purchaseCount; index += 1) {
        const date = businessDay(month.year, month.month, 1 + Math.floor(rng() * 28))
        if (date > today) continue
        const supplier = weighted(parties.filter((party) => party.isSupplier).map((party, rank) => [party, 1 / (rank + 1) ** 0.75]))
        const lines = makeLines(itemPool, true)
        bills.push({
          type: 'PURCHASE',
          date: iso(date),
          dueDate: iso(addDays(date, supplier.creditDays)),
          partyKey: supplier.key,
          placeOfSupplyStateCode: supplier.stateCode,
          referenceNo: null,
          supplierBillNo: `SYN-P/${fy}/${String(purchaseSequence).padStart(4, '0')}`,
          narration: `Synthetic ${fy} purchase bill`,
          lines,
          fileFy: fy,
          outOfFy: false
        })
        purchaseSequence += 1
        sequence += 1
      }
    }

    // A yearly export is filed under the year the office closed, not the year
    // each bill is dated. Keep two bills dated in the next year inside this
    // file. The importer must ask whether to move them or discard them.
    if (fy !== PARTIAL) {
      const nextStart = Number(fy.slice(0, 4)) + 1
      const nextFy = `${nextStart}-${String(nextStart + 1).slice(2)}`
      for (let index = 0; index < 2; index += 1) {
        const date = businessDay(nextStart, 4, 2 + index)
        if (date > today) continue
        const customer = weighted(
          parties
            .filter((party) => party.isCustomer)
            .map((party, rank) => [party, 1 / (rank + 1) ** 0.75])
        )
        bills.push({
          type: 'SALES',
          date: iso(date),
          dueDate: iso(addDays(date, customer.creditDays)),
          partyKey: customer.key,
          placeOfSupplyStateCode: customer.stateCode,
          referenceNo: `SYN/${nextFy}/${String(index + 1).padStart(4, '0')}`,
          supplierBillNo: null,
          narration: `Synthetic ${nextFy} invoice filed with ${fy}`,
          lines: makeLines(itemPool, false),
          fileFy: fy,
          outOfFy: true
        })
        sequence += 1
      }
    }
  }
  return bills
}

/* ------------------------------------------------------------------ output */

function lineRow(bill, line, index) {
  const amount = taxableOf(line)
  if (bill.type === 'SALES') {
    return [
      bill.referenceNo,
      displayDate(new Date(`${bill.date}T00:00:00`)),
      bill.partyName,
      bill.partyGstin ?? '',
      bill.placeOfSupplyStateCode,
      displayDate(new Date(`${bill.dueDate}T00:00:00`)),
      line.description,
      line.description,
      line.hsn,
      line.qtyE4 / 10000,
      line.uom,
      line.rateMinor / 100,
      line.discountBps / 100,
      line.gstRateBps / 100
    ]
  }
  return [
    bill.supplierBillNo,
    displayDate(new Date(`${bill.date}T00:00:00`)),
    bill.partyName,
    bill.partyGstin ?? '',
    bill.placeOfSupplyStateCode,
    displayDate(new Date(`${bill.dueDate}T00:00:00`)),
    line.description,
    line.description,
    line.hsn,
    line.qtyE4 / 10000,
    line.uom,
    line.rateMinor / 100,
    line.discountBps / 100,
    line.gstRateBps / 100
  ]
}

const SALES_HEADER = ['Invoice No', 'Invoice Date', 'Customer', 'Customer GSTIN', 'Place of Supply', 'Due Date', 'Item', 'Description', 'HSN/SAC', 'Quantity', 'Unit', 'Rate', 'Discount %', 'GST %']
const PURCHASE_HEADER = ['Supplier Bill No', 'Bill Date', 'Supplier', 'Supplier GSTIN', 'Place of Supply', 'Due Date', 'Item', 'Description', 'HSN/SAC', 'Quantity', 'Unit', 'Rate', 'Discount %', 'GST %']

function makeWorkbook(sales, purchases, title) {
  const workbook = XLSX.utils.book_new()
  const salesRows = [SALES_HEADER, ...sales.flatMap((bill) => bill.lines.map((line, index) => lineRow(bill, line, index)))]
  const purchaseRows = [PURCHASE_HEADER, ...purchases.flatMap((bill) => bill.lines.map((line, index) => lineRow(bill, line, index)))]
  const salesSheet = XLSX.utils.aoa_to_sheet(salesRows)
  const purchaseSheet = XLSX.utils.aoa_to_sheet(purchaseRows)
  for (const sheet of [salesSheet, purchaseSheet]) {
    sheet['!cols'] = [16, 13, 28, 20, 10, 13, 28, 28, 12, 10, 8, 12, 10, 8].map((wch) => ({ wch }))
  }
  XLSX.utils.book_append_sheet(workbook, salesSheet, 'Sales')
  XLSX.utils.book_append_sheet(workbook, purchaseSheet, 'Purchases')
  const note = XLSX.utils.aoa_to_sheet([
    ['Synthetic test data'],
    ['Generated from aggregate EDA only. No client rows are present.'],
    ['Title', `Synthetic bills ${title}`],
    ['File financial year', title],
    ['Financial year', '1 April to 31 March'],
    [
      'Out-of-year bills',
      'Bills dated outside this year stay in this file; the importer asks whether to move or discard them.'
    ],
    ['Rows', String(salesRows.length + purchaseRows.length - 2)]
  ])
  XLSX.utils.book_append_sheet(workbook, note, 'README')
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' })
}

function summarise(bills) {
  const byFy = new Map()
  const byFileFy = new Map()
  const totalByType = { SALES: 0, PURCHASE: 0 }
  const linesByType = { SALES: 0, PURCHASE: 0 }
  const totals = []
  for (const bill of bills) {
    const fy = fyOfIso(bill.date)
    const entry = byFy.get(fy) ?? { bills: 0, sales: 0, purchases: 0, lines: 0, taxable: 0, tax: 0 }
    const fileEntry = byFileFy.get(bill.fileFy) ?? { bills: 0, outOfFy: 0 }
    const taxable = bill.lines.reduce((sum, line) => sum + taxableOf(line), 0)
    const tax = bill.lines.reduce((sum, line) => sum + Math.round(taxableOf(line) * (line.gstRateBps / 10000)), 0)
    entry.bills += 1
    entry.lines += bill.lines.length
    entry.taxable += taxable
    entry.tax += tax
    if (bill.type === 'SALES') entry.sales += 1
    else entry.purchases += 1
    byFy.set(fy, entry)
    fileEntry.bills += 1
    if (bill.outOfFy) fileEntry.outOfFy += 1
    byFileFy.set(bill.fileFy, fileEntry)
    totalByType[bill.type] += taxable
    linesByType[bill.type] += bill.lines.length
    totals.push(taxable)
  }
  totals.sort((a, b) => a - b)
  const at = (p) => totals[Math.floor((totals.length - 1) * p)] ?? 0
  return {
    bills: bills.length,
    sales: bills.filter((bill) => bill.type === 'SALES').length,
    purchases: bills.filter((bill) => bill.type === 'PURCHASE').length,
    outOfFy: bills.filter((bill) => bill.outOfFy).length,
    lines: bills.reduce((sum, bill) => sum + bill.lines.length, 0),
    taxableTotal: totalByType.SALES + totalByType.PURCHASE,
    medianBill: Math.round(at(0.5) / 100),
    p90Bill: Math.round(at(0.9) / 100),
    byFy: Object.fromEntries([...byFy.entries()].sort()),
    byFileFy: Object.fromEntries([...byFileFy.entries()].sort())
  }
}

/* -------------------------------------------------------------------- main */

const parties = makeParties()
const items = makeItems()
const partyByKey = new Map(parties.map((party) => [party.key, party]))
const itemByKey = new Map(items.map((item) => [item.key, item]))
const fyCounts = {
  '2016-17': 360,
  '2017-18': 390,
  '2018-19': 420,
  '2019-20': 460,
  '2020-21': 430,
  '2021-22': 470,
  '2022-23': 500,
  '2023-24': 530,
  '2024-25': 560,
  '2025-26': 590,
  '2026-27': 450
}
const bills = makeBills(parties, items, fyCounts)

// Attach names and GSTINs for the workbooks and the JSON seed.
for (const bill of bills) {
  const party = partyByKey.get(bill.partyKey)
  bill.partyName = party.name
  bill.partyGstin = party.gstin
}

const sales = bills.filter((bill) => bill.type === 'SALES')
const purchases = bills.filter((bill) => bill.type === 'PURCHASE')

for (const fy of fyList()) {
  const fySales = sales.filter((bill) => bill.fileFy === fy)
  const fyPurchases = purchases.filter((bill) => bill.fileFy === fy)
  const buffer = makeWorkbook(fySales, fyPurchases, fy)
  writeFileSync(join(outDir, `synthetic-bills-${fy}.xlsx`), buffer)
}

writeFileSync(join(outDir, 'synthetic-bills-all.xlsx'), makeWorkbook(sales, purchases, 'All synthetic bills'))
writeFileSync(
  join(outDir, 'synthetic-data.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      seed,
      source: 'Aggregate EDA only; no client rows.',
      parties,
      items,
      bills
    },
    null,
    2
  )
)

const summary = summarise(bills)
const summaryLines = [
  '# Synthetic bills',
  '',
  `Generated ${new Date().toISOString()} from the aggregate EDA. Seed ${seed}.`,
  '',
  '| Metric | Synthetic | EDA reference |',
  '| --- | --- | --- |',
  `| Bills | ${summary.bills} | ${eda.bills.count} |`,
  `| Sales bills | ${summary.sales} | ${eda.bills.count} (all observed are sales) |`,
  `| Purchase bills | ${summary.purchases} | — |`,
  `| Item lines | ${summary.lines} | ${eda.lines.count} |`,
  `| Median bill (₹) | ${summary.medianBill} | ${eda.bills.taxableTotal.p50} |`,
  `| p90 bill (₹) | ${summary.p90Bill} | ${eda.bills.taxableTotal.p90} |`,
  `| Parties | ${parties.length} | ${eda.parties.unique} |`,
  `| Items | ${items.length} | ${eda.items.unique} (real descriptions, not masters) |`,
  '',
  '## Scenario coverage',
  '',
  `- A decade: ${fyList().filter((fy) => fy !== PARTIAL).join(', ')} complete, plus ${PARTIAL} to date.`,
  `- Out-of-year bills: ${summary.outOfFy}. They are dated in the next FY but remain inside the source file for the FY they were filed under, so the importer has to confirm a move or a discard.`,
  '- Every workbook is filed under its source financial year, matching the yearly export. The combined workbook is only for a single bulk test.',
  '',
  '## Bills by accounting date',
  '',
  '| FY | Bills | Sales | Purchases | Lines | Taxable ₹ | Tax ₹ |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...Object.entries(summary.byFy).map(
    ([fy, entry]) =>
      `| ${fy} | ${entry.bills} | ${entry.sales} | ${entry.purchases} | ${entry.lines} | ${Math.round(entry.taxable / 100).toLocaleString()} | ${Math.round(entry.tax / 100).toLocaleString()} |`
  ),
  '',
  '## Bills by source file',
  '',
  '| Source FY | Bills | Out-of-year |',
  '| --- | --- | --- |',
  ...Object.entries(summary.byFileFy).map(
    ([fy, entry]) => `| ${fy} | ${entry.bills} | ${entry.outOfFy} |`
  ),
  '',
  'Files: one workbook per source financial year, plus `synthetic-bills-all.xlsx`, `synthetic-data.json`.',
  'Import a workbook through Books → Import from Excel, or seed it with `scripts/seed-synth.mjs`.'
]
writeFileSync(join(outDir, 'synthetic-summary.md'), summaryLines.join('\n'))

console.log(`wrote ${outDir}`)
console.log(
  `bills=${summary.bills} sales=${summary.sales} purchases=${summary.purchases} lines=${summary.lines} parties=${parties.length} items=${items.length} median=₹${summary.medianBill}`
)
