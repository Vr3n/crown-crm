#!/usr/bin/env node
/**
 * Print the structure of one dummy workbook. Safe for `dummy.xlsx`; never run
 * it on a client workbook unless you intend to see the rows.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as XLSX from 'xlsx'

const path = resolve(process.argv[2] ?? 'bills/dummy.xlsx')
const workbook = XLSX.read(readFileSync(path), { type: 'buffer', cellDates: true })
console.log(`file: ${path}`)
console.log(`sheets: ${workbook.SheetNames.length}`)
for (const name of workbook.SheetNames) {
  const sheet = workbook.Sheets[name]
  console.log(`\n=== sheet: ${JSON.stringify(name)} ref=${sheet['!ref'] ?? 'empty'}`)
  if (sheet['!merges']) console.log(`merges: ${JSON.stringify(sheet['!merges'])}`)
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: true })
  const limit = 45
  for (let index = 0; index < Math.min(rows.length, limit); index += 1) {
    const row = rows[index]
    const cells = row.map((cell) => {
      if (cell == null) return ''
      if (cell instanceof Date) return cell.toISOString().slice(0, 10)
      return String(cell).replace(/\s+/g, ' ').trim()
    })
    console.log(`r${index + 1}: ${cells.join(' | ')}`)
  }
  if (rows.length > limit) console.log(`… ${rows.length - limit} more rows`)
}
