import { readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { autoMap } from '../../src/shared/excel-import/automap'
import { detectHeaderRow, suggestTableRange } from '../../src/shared/excel-import/parse'
import { buildPlan } from '../../src/shared/excel-import/plan'
import { isTallyRegister, transformTallyRegister } from '../../src/shared/excel-import/tally'
import { DEFAULT_OPTIONS } from '../../src/shared/excel-import/types'
import type { CellValue, SheetData, WorkbookData } from '../../src/shared/excel-import/types'

/**
 * Corpus check for the Tally print adapter. It reads the client's workbooks
 * from CROWN_BILLS_DIR and never runs in CI. The assertions are counts, not
 * content: no party name, GSTIN or amount is written to the test output.
 */

const AUXILIARY = /^(hsn code|customer gstno|proforma invoice gst|dummy|extra|debitnote)/i

function walk(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

function readBook(file: string): WorkbookData {
  const workbook = XLSX.read(readFileSync(file), { type: 'buffer', cellDates: true })
  const sheets: SheetData[] = workbook.SheetNames.map((name) => {
    const matrix = XLSX.utils.sheet_to_json<CellValue[]>(workbook.Sheets[name], {
      header: 1,
      raw: true,
      defval: null,
      blankrows: true
    })
    const rows = matrix.map((row) => row.map((cell) => (cell === undefined ? null : cell)))
    let lastRow = rows.length - 1
    while (lastRow >= 0 && rows[lastRow].every((cell) => cell == null || String(cell).trim() === '')) {
      lastRow -= 1
    }
    const trimmed = rows.slice(0, lastRow + 1)
    const width = trimmed.reduce((max, row) => Math.max(max, row.length), 0)
    const padded = trimmed.map((row) => {
      const next = [...row]
      while (next.length < width) next.push(null)
      return next
    })
    return { name, rows: padded, rowCount: padded.length, colCount: width }
  })
  return { fileName: file, sheets: sheets.filter((sheet) => sheet.rowCount > 0) }
}

function bump(counts: Map<string, number>, code: string): void {
  counts.set(code, (counts.get(code) ?? 0) + 1)
}

function sorted(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) => left.localeCompare(right)))
}

describe.skipIf(!process.env.CROWN_BILLS_DIR)('Tally corpus', () => {
  it(
    'transforms every client workbook without throwing and reports the counts',
    { timeout: 600_000 },
    () => {
      const root = process.env.CROWN_BILLS_DIR as string
      const files = walk(root).filter(
        (file) => extname(file).toLowerCase() === '.xlsx' && !basename(file).startsWith('~$')
      )
      const registerFiles = files.filter((file) => !AUXILIARY.test(basename(file)))

      const notes = new Map<string, number>()
      const issues = new Map<string, number>()
      const skippedTypes = new Map<string, number>()
      const bills = new Set<string>()
      let tallyFiles = 0
      let nonTallyFiles = 0
      let proformaSkips = 0
      let mixedRateBills = 0
      const shapeFailures: string[] = []

      for (const file of files) {
        const book = readBook(file)
        if (!isTallyRegister(book)) {
          nonTallyFiles += 1
          continue
        }
        tallyFiles += 1
        const isRegister = !AUXILIARY.test(basename(file))
        const transformed = transformTallyRegister(book)
        if (transformed.sheets.length !== 1) {
          shapeFailures.push(`${relative(root, file)}: ${transformed.sheets.length} sheets`)
        }
        for (const note of transformed.notes ?? []) {
          if (!isRegister) continue
          bump(notes, note.code)
          if (note.code === 'DOCUMENT_SKIPPED' && /proforma/i.test(note.message)) proformaSkips += 1
          if (note.code === 'DOCUMENT_SKIPPED') {
            const type = note.message.match(
              /^Skipped "(Proforma Invoice|Debit Note|Credit Note|Delivery Challan|Bill of Supply)"/
            )?.[1]
            if (type) bump(skippedTypes, type)
          }
          if (note.code === 'RATE_MIXED') mixedRateBills += 1
          if (
            note.code === 'DOCUMENT_SKIPPED' &&
            /no tally line table|no item lines/i.test(note.message)
          ) {
            shapeFailures.push(`${relative(root, file)}: ${note.message}`)
          }
        }
        for (const issue of transformed.sourceIssues ?? []) {
          if (isRegister) bump(issues, issue.code)
        }

        if (isRegister) {
          for (const row of transformed.sheets[0].rows.slice(1)) {
            bills.add(`${basename(file)}|${String(row[0])}|${String(row[1])}|${String(row[2])}`)
          }
        }
      }

      console.log(
        'Tally corpus',
        JSON.stringify(
          {
            files: files.length,
            registerFiles: registerFiles.length,
            tallyFiles,
            nonTallyFiles,
            bills: bills.size,
            proformaSkips,
            mixedRateBills,
            notes: sorted(notes),
            skippedTypes: sorted(skippedTypes),
            issues: sorted(issues),
            shapeFailures
          },
          null,
          2
        )
      )

      const latest = transformTallyRegister(
        readBook(join(root, '2025-26CROWNinfotechGS BILL.xlsx'))
      )
      const latestSheet = latest.sheets[0]
      const latestRange = suggestTableRange(latestSheet.rows, latestSheet.name, 'SALES')
      const latestHeader = detectHeaderRow(latestSheet.rows, latestRange, 'SALES')
      const latestMapping = autoMap(
        latestSheet.rows,
        latestHeader,
        latestRange.startCol,
        latestRange.endCol,
        'SALES'
      )
      const latestPlan = buildPlan({
        target: 'SALES',
        rows: latestSheet.rows,
        range: latestRange,
        headerRow: latestHeader,
        mapping: latestMapping,
        options: { ...DEFAULT_OPTIONS, createMissingParties: true },
        parties: [],
        items: [],
        partyResolutions: {},
        companyStateCode: '27',
        roundOffMode: 'INVOICE',
        fileFy: '2025-26',
        outOfFyChoices: {},
        sourceIssues: latest.sourceIssues
      })
      console.log(
        'Tally 2025-26 plan',
        JSON.stringify({
          bills: latestPlan.stats.bills,
          lines: latestPlan.stats.lines,
          errors: latestPlan.stats.errors,
          warnings: latestPlan.stats.warnings,
          readyBills: latestPlan.stats.readyBills,
          canImport: latestPlan.canImport
        })
      )

      expect(shapeFailures).toEqual([])
      expect(tallyFiles).toBeGreaterThan(0)
      expect(bills.size).toBeGreaterThan(1700)
      expect(proformaSkips).toBe(2)
      expect(skippedTypes.get('Proforma Invoice')).toBe(2)
      expect(mixedRateBills).toBe(2)
      expect(latestPlan.stats.bills).toBe(140)
      expect(latestPlan.stats.lines).toBe(latestSheet.rows.length - 1)
      expect(latestPlan.canImport).toBe(true)
    }
  )
})
