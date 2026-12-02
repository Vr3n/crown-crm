#!/usr/bin/env node
/**
 * Seed a DEV-ONLY Crown Books instance with synthetic bills.
 *
 * This script is not part of the app and is never bundled. It has three gates
 * before it writes anything:
 *
 *   1. The target must be a debug build. It calls `debug_cpu_status`, a command
 *      that exists only under `#[cfg(debug_assertions)]`; a release build has
 *      no such command, so the probe fails and the script stops.
 *   2. The target must be an empty setup or the synthetic company. If the dev
 *      app is pointed at a real company, the script refuses.
 *   3. Without `--resume`, the company must have no parties yet. This prevents
 *      a second accidental seed of the same company.
 *
 * Use a scratch user-data folder so even the developer's own dev company is
 * untouched:
 *
 *   $env:CROWN_BOOKS_USER_DATA = "$env:TEMP\crown-synth-test"
 *   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9223"
 *   npm run dev:web
 *   src-tauri\target\debug\crown-books.exe
 *
 * Then:
 *
 *   node scripts/seed-synth.mjs --data ../synthetic-data/synthetic-data.json
 *   node scripts/seed-synth.mjs --data ... --resume   # after a failed run
 *
 * It posts through the app's own `vouchers:post`, so permissions, numbering,
 * GST, stock movements, ledger lines and idempotency are all exercised.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const argv = process.argv.slice(2)
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : fallback
}

const dataPath = resolve(flag('data', '../synthetic-data/synthetic-data.json'))
const port = Number(flag('cdp', '9223'))
const chunkSize = Number(flag('chunk', '25'))
const limit = Number(flag('limit', '0'))
const resume = argv.includes('--resume')

const SYNTHETIC_COMPANY = {
  name: 'Crown Synthetic Test Co',
  ownerFullName: 'Synthetic Owner',
  ownerEmail: 'owner@example.test',
  ownerPassword: 'Synthetic-Test-123!',
  stateCode: '27',
  gstin: '27AAACC1234D1Z5',
  booksBeginDate: '2016-04-01'
}
const SYNTHETIC_SLUG = 'crown-synthetic-test-co'

if (!existsSync(dataPath)) {
  fail(`Synthetic data not found: ${dataPath}\nRun scripts/synth-bills.mjs first.`)
}
const data = JSON.parse(readFileSync(dataPath, 'utf8'))
if (!Array.isArray(data.parties) || !Array.isArray(data.items) || !Array.isArray(data.bills)) {
  fail('That file is not a synthetic-data.json written by synth-bills.mjs.')
}

/* ----------------------------------------------------------------------- CDP */

class Cdp {
  constructor(url) {
    this.url = url
    this.nextId = 1
    this.pending = new Map()
  }

  async open() {
    this.socket = new WebSocket(this.url)
    this.socket.onmessage = (event) => {
      const message = JSON.parse(event.data)
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
    }
    await new Promise((resolveOpen, rejectOpen) => {
      this.socket.onopen = resolveOpen
      this.socket.onerror = () => rejectOpen(new Error('CDP connection failed'))
    })
  }

  send(method, params) {
    const id = this.nextId++
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const reply = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (reply.exceptionDetails) {
      const text = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text
      throw new Error(text)
    }
    return reply.result?.value
  }

  close() {
    this.socket?.close()
  }
}

async function connect() {
  let targets
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`)
    targets = await response.json()
  } catch {
    fail(
      `No DevTools endpoint on ${port}. Start the DEV app with\n` +
        `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=${port}`
    )
  }
  const target = targets.find(
    (entry) =>
      entry.type === 'page' &&
      !entry.url.includes('debug.html') &&
      (entry.url.startsWith('http://localhost') || entry.url.startsWith('http://127.0.0.1'))
  )
  if (!target) fail('No app page target found. Open the main window, not the debugger.')
  const cdp = new Cdp(target.webSocketDebuggerUrl)
  await cdp.open()
  return cdp
}

function fail(message) {
  console.error(`seed-synth: ${message}`)
  process.exit(1)
}

/* ---------------------------------------------------------------------- rpc */

async function rpc(cdp, channel, ...args) {
  const payload = JSON.stringify({ channel, args, traceId: `seed-${Date.now()}` })
  const result = await cdp.evaluate(
    `window.__TAURI_INTERNALS__.invoke('rpc', ${payload})`
  )
  if (!result || result.ok !== true) {
    const error = result?.error ?? { message: 'rpc returned no envelope' }
    const failure = new Error(`${channel}: ${error.code ?? 'ERROR'} ${error.message ?? ''}`)
    failure.code = error.code
    throw failure
  }
  return result.data
}

/** A chunk is one Runtime.evaluate that posts sequentially and stops on failure. */
async function rpcChunk(cdp, channel, inputs) {
  const payload = JSON.stringify({ channel, inputs })
  const script = `(async () => {
    const { channel, inputs } = ${payload};
    const out = [];
    for (const input of inputs) {
      const result = await window.__TAURI_INTERNALS__.invoke('rpc', { channel, args: [input] });
      out.push(result);
      if (!result || result.ok !== true) break;
    }
    return out;
  })()`
  const results = await cdp.evaluate(script)
  return Array.isArray(results) ? results : []
}

/* -------------------------------------------------------------------- gates */

async function assertDebugBuild(cdp) {
  const probe = await cdp.evaluate(
    `window.__TAURI_INTERNALS__.invoke('debug_cpu_status')
      .then(() => 'debug')
      .catch((error) => 'release:' + String(error))`
  )
  if (probe !== 'debug') {
    fail(
      'Refusing to seed: the target is not a debug build (the dev-only debug_cpu_status command is absent).\n' +
        'This seeder is for development only. Never point it at a production install.'
    )
  }
}

async function assertSyntheticCompany(cdp, status) {
  let current = status
  if (current === 'SETUP_REQUIRED') {
    await rpc(cdp, 'identity:setup', SYNTHETIC_COMPANY)
    current = 'AUTHENTICATED'
    console.log('setup: created the synthetic company')
  }
  if (current === 'LOGIN_REQUIRED') {
    try {
      await rpc(cdp, 'identity:login', {
        email: SYNTHETIC_COMPANY.ownerEmail,
        password: SYNTHETIC_COMPANY.ownerPassword
      })
      current = 'AUTHENTICATED'
    } catch {
      fail('The dev app is logged out and the synthetic owner could not sign in. Use a fresh scratch data folder.')
    }
  }
  if (current !== 'AUTHENTICATED') {
    fail(`Unexpected identity status: ${current}`)
  }
  const company = await rpc(cdp, 'identity:company')
  const synthetic =
    company?.name === SYNTHETIC_COMPANY.name ||
    company?.slug === SYNTHETIC_SLUG ||
    String(company?.name ?? '').startsWith('Crown Synthetic')
  if (!synthetic) {
    fail(
      `Refusing to seed "${company?.name ?? 'unknown company'}".\n` +
        'This seeder only writes to the synthetic test company.\n' +
        'Start the DEV app with a scratch CROWN_BOOKS_USER_DATA folder and let it run setup.'
    )
  }
  return company
}

/* ------------------------------------------------------------------- seeding */

function requestIdFor(bill) {
  return 'synth-' + createHash('sha1')
    .update(`${bill.type}|${bill.date}|${bill.referenceNo ?? bill.supplierBillNo}|${bill.partyKey}`)
    .digest('hex')
    .slice(0, 24)
}

async function createParties(cdp, parties, existingByName) {
  const ids = new Map()
  for (const party of parties) {
    const existing = existingByName.get(party.name)
    if (existing) ids.set(party.key, existing)
  }
  const pending = parties.filter((party) => !ids.has(party.key))
  for (let offset = 0; offset < pending.length; offset += 25) {
    const chunk = pending.slice(offset, offset + 25).map((party) => ({
      name: party.name,
      gstin: party.gstin,
      stateCode: party.stateCode,
      isCustomer: party.isCustomer,
      isSupplier: party.isSupplier,
      creditDays: party.creditDays,
      openingBalanceMinor: 0,
      openingBalanceDate: null
    }))
    const results = await rpcChunk(cdp, 'parties:create', chunk)
    results.forEach((result, index) => {
      if (!result?.ok) {
        const party = pending[offset + index]
        fail(`party ${party?.name}: ${result?.error?.message ?? 'failed'}`)
      }
      ids.set(pending[offset + index].key, result.data.id)
    })
    process.stdout.write(`parties ${Math.min(offset + 25, pending.length)}/${pending.length}\n`)
  }
  return ids
}

async function createItems(cdp, items, existingBySku, unitId) {
  const ids = new Map()
  for (const item of items) {
    const existing = item.sku ? existingBySku.get(item.sku) : null
    if (existing) ids.set(item.key, existing)
  }
  const pending = items.filter((item) => !ids.has(item.key))
  for (let offset = 0; offset < pending.length; offset += 25) {
    const chunk = pending.slice(offset, offset + 25).map((item) => ({
      name: item.name,
      sku: item.sku,
      hsnSac: item.hsnSac,
      uomId: unitId,
      gstRateBps: item.gstRateBps,
      isService: item.isService,
      salePriceMinor: item.salePriceMinor,
      purchasePriceMinor: item.purchasePriceMinor,
      salePriceIncludesTax: false,
      purchasePriceIncludesTax: false,
      openingQtyE4: item.openingQtyE4,
      openingRateMinor: item.openingRateMinor
    }))
    const results = await rpcChunk(cdp, 'items:create', chunk)
    results.forEach((result, index) => {
      if (!result?.ok) {
        const item = pending[offset + index]
        fail(`item ${item?.name}: ${result?.error?.message ?? 'failed'}`)
      }
      ids.set(pending[offset + index].key, result.data.id)
    })
    process.stdout.write(`items ${Math.min(offset + 25, pending.length)}/${pending.length}\n`)
  }
  return ids
}

async function seed() {
  const cdp = await connect()
  try {
    await assertDebugBuild(cdp)

    const status = await rpc(cdp, 'identity:status')
    await assertSyntheticCompany(cdp, status)

    const units = await rpc(cdp, 'units:list', { includeInactive: false })
    const unit = units.find((entry) => entry.name === 'Nos' || entry.symbol === 'nos')
    if (!unit) fail('The seeded company has no Nos unit; setup did not complete.')

    const parties = await rpc(cdp, 'parties:list', { role: 'BOTH', includeInactive: true })
    const items = await rpc(cdp, 'items:list', { includeInactive: true })
    if (!resume && (parties.length > 0 || items.length > 0)) {
      fail(
        'This company already has parties or items. Use a fresh scratch CROWN_BOOKS_USER_DATA folder,\n' +
          'or pass --resume to continue an interrupted run.'
      )
    }

    const partyIds = await createParties(
      cdp,
      data.parties,
      new Map(parties.map((party) => [party.name, party.id]))
    )
    const itemIds = await createItems(
      cdp,
      data.items,
      new Map(items.filter((item) => item.sku).map((item) => [item.sku, item.id])),
      unit.id
    )

    const hasOpening = data.items.some((item) => item.openingQtyE4 > 0)
    if (hasOpening) {
      try {
        await rpc(cdp, 'vouchers:postOpening', { date: SYNTHETIC_COMPANY.booksBeginDate })
        console.log('opening: posted the opening stock')
      } catch (error) {
        console.log(`opening: skipped (${error.message})`)
      }
    }

    const bills = limit > 0 ? data.bills.slice(0, limit) : data.bills
    let posted = 0
    const failures = []
    for (let offset = 0; offset < bills.length; offset += chunkSize) {
      const chunk = bills.slice(offset, offset + chunkSize)
      const inputs = chunk.map((bill) => {
        const partyId = partyIds.get(bill.partyKey)
        if (!partyId) throw new Error(`missing party id for ${bill.partyKey}`)
        return {
          requestId: requestIdFor(bill),
          type: bill.type,
          date: bill.date,
          dueDate: bill.dueDate,
          partyId,
          placeOfSupplyStateCode: bill.placeOfSupplyStateCode,
          narration: bill.narration,
          referenceNo: bill.referenceNo,
          supplierBillNo: bill.supplierBillNo,
          supplierBillMissing: false,
          lines: bill.lines.map((line) => {
            const itemId = itemIds.get(line.itemKey)
            if (!itemId) throw new Error(`missing item id for ${line.itemKey}`)
            return {
              itemId,
              description: line.description,
              hsn: line.hsn,
              uom: line.uom,
              qtyE4: line.qtyE4,
              rateMinor: line.rateMinor,
              rateIncludesTax: false,
              discountBps: line.discountBps,
              gstRateBps: line.gstRateBps
            }
          })
        }
      })

      const results = await rpcChunk(cdp, 'vouchers:post', inputs)
      results.forEach((result, index) => {
        if (result?.ok) posted += 1
        else failures.push({ bill: chunk[index], error: result?.error })
      })
      if (results.some((result) => !result?.ok)) break
      process.stdout.write(`posted ${Math.min(offset + chunkSize, bills.length)}/${bills.length}\n`)
    }

    const [voucherSummary, partySummary, itemSummary, trialBalance, stock] = await Promise.all([
      rpc(cdp, 'vouchers:summary', { from: '2016-04-01', to: '2026-12-02' }),
      rpc(cdp, 'parties:summary'),
      rpc(cdp, 'items:summary'),
      rpc(cdp, 'reports:trialBalance'),
      rpc(cdp, 'reports:stock')
    ])

    const result = {
      seededAt: new Date().toISOString(),
      company: SYNTHETIC_COMPANY.name,
      posted,
      failed: failures.length,
      firstFailure: failures[0]
        ? {
            type: failures[0].bill.type,
            date: failures[0].bill.date,
            reference: failures[0].bill.referenceNo ?? failures[0].bill.supplierBillNo,
            error: failures[0].error
          }
        : null,
      partySummary,
      itemSummary,
      voucherSummary,
      trialBalanceRows: Array.isArray(trialBalance) ? trialBalance.length : null,
      stockRows: Array.isArray(stock) ? stock.length : null
    }
    writeFileSync(resolve(dirname(dataPath), 'seed-result.json'), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    if (failures.length > 0) {
      console.error(
        `\n${failures.length} bill(s) failed. Fix the cause and rerun with --resume; request ids are stable.`
      )
      process.exitCode = 2
    }
  } finally {
    cdp.close()
  }
}

seed().catch((error) => {
  console.error(`seed-synth: ${error.message}`)
  process.exit(1)
})
