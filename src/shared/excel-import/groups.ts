import type { AccountGroupNature, AccountGroupRow } from '../contracts/masters'
import { cellText, normalizeHeader } from './parse'
import type { CellValue, ImportGroup, RowIssue, SheetData, SourceGroup } from './types'

/**
 * Mirrors `MAX_ACCOUNT_GROUP_DEPTH` in `src-tauri/src/masters/repo.rs`.
 *
 * The repository counts a primary group at depth 0, so six is the deepest a
 * child may sit. A seventh nested level is refused by the backend; the importer
 * refuses it first so one bad branch cannot stop the rest of the tree.
 */
export const MAX_GROUP_DEPTH = 6

const NAME_HEADERS = ['group name', 'ledger group', 'account group', 'group', 'name']
const PARENT_HEADERS = ['parent group', 'parent name', 'parent', 'under group', 'under']
const NATURE_HEADERS = ['group nature', 'nature', 'type']

const NATURE_WORDS: Record<string, AccountGroupNature> = {
  asset: 'ASSET',
  assets: 'ASSET',
  liability: 'LIABILITY',
  liabilities: 'LIABILITY',
  equity: 'EQUITY',
  capital: 'EQUITY',
  income: 'INCOME',
  revenue: 'INCOME',
  expense: 'EXPENSE',
  expenses: 'EXPENSE'
}

/**
 * The identity a group is matched on. The repository compares exact names, but
 * a Tally export and a hand-typed group differ in case and spacing often enough
 * that an exact-only match would create a near duplicate.
 */
export function groupKey(name: string): string {
  return normalizeHeader(name)
}

function headerColumn(row: CellValue[], aliases: string[]): number {
  return row.findIndex((cell) => aliases.includes(normalizeHeader(cellText(cell))))
}

function readNature(value: CellValue): AccountGroupNature | null {
  return NATURE_WORDS[normalizeHeader(cellText(value))] ?? null
}

/**
 * Read every group sheet in the workbook. A group sheet is a sheet whose header
 * names both a group and its parent, which keeps a bill sheet with a single
 * "Group" column from being mistaken for the tree. A sheet named for groups is
 * preferred, so a ledger list with Name and Parent columns cannot win by order.
 */
export function readGroupSheet(sheets: SheetData[]): SourceGroup[] {
  const named = sheets.filter((sheet) => normalizeHeader(sheet.name).includes('group'))
  return scanForGroups(named) ?? scanForGroups(sheets) ?? []
}

function scanForGroups(sheets: SheetData[]): SourceGroup[] | null {
  for (const sheet of sheets) {
    const headerLimit = Math.min(sheet.rows.length, 10)
    for (let headerRow = 0; headerRow < headerLimit; headerRow += 1) {
      const header = sheet.rows[headerRow] ?? []
      const nameCol = headerColumn(header, NAME_HEADERS)
      const parentCol = headerColumn(header, PARENT_HEADERS)
      if (nameCol < 0 || parentCol < 0) continue
      const natureCol = headerColumn(header, NATURE_HEADERS)
      const groups: SourceGroup[] = []
      for (let row = headerRow + 1; row < sheet.rows.length; row += 1) {
        const cells = sheet.rows[row] ?? []
        const name = cellText(cells[nameCol] ?? null)
        if (!name) continue
        const parentName = cellText(cells[parentCol] ?? null) || null
        groups.push({
          rowNumber: row + 1,
          name,
          parentName,
          nature: natureCol < 0 ? null : readNature(cells[natureCol] ?? null)
        })
      }
      if (groups.length > 0) return groups
    }
  }
  return null
}

function groupIssue(
  rowNumber: number,
  code: string,
  message: string,
  fix: string,
  severity: RowIssue['severity'] = 'error'
): RowIssue {
  return { rowNumber, field: 'group', severity, code, message, fix }
}

/** Names whose parent chain loops back on itself, or into another loop. */
function findCycles(
  sources: Map<string, SourceGroup>,
  existing: Map<string, AccountGroupRow>
): Set<string> {
  const cyclic = new Set<string>()
  for (const key of sources.keys()) {
    if (existing.has(key)) continue
    const path: string[] = []
    const seen = new Set<string>()
    let cursor: string | null = key
    while (cursor) {
      if (existing.has(cursor)) break
      if (seen.has(cursor)) {
        path.slice(path.indexOf(cursor)).forEach((name) => cyclic.add(name))
        break
      }
      seen.add(cursor)
      path.push(cursor)
      const node = sources.get(cursor)
      if (!node) break
      cursor = node.parentName ? groupKey(node.parentName) : null
    }
  }
  return cyclic
}

function existingAsGroup(row: AccountGroupRow): ImportGroup {
  return {
    key: groupKey(row.name),
    name: row.name,
    parentKey: null,
    nature: row.nature,
    depth: row.depth,
    status: 'reuse',
    existingGroupId: row.id,
    issues: []
  }
}

/**
 * Turn the sheet rows into the writes the run will make.
 *
 * Existing groups win over the sheet: their name is already unique and their
 * nature and depth are the ones the repository will enforce. A source tree that
 * cannot be written (missing parent, cycle, a seventh nested level) becomes a
 * blocked group with its own issue. Its descendants are blocked too, so the run
 * never invents an orphan.
 */
export function planGroups(source: SourceGroup[], existing: AccountGroupRow[]): ImportGroup[] {
  const sources = new Map<string, SourceGroup>()
  const duplicates: SourceGroup[] = []
  for (const row of source) {
    const key = groupKey(row.name)
    if (!key) continue
    if (sources.has(key)) {
      duplicates.push(row)
      continue
    }
    sources.set(key, row)
  }

  const existingByKey = new Map<string, AccountGroupRow>()
  for (const row of existing) {
    const key = groupKey(row.name)
    if (key && !existingByKey.has(key)) existingByKey.set(key, row)
  }

  const cyclic = findCycles(sources, existingByKey)
  const resolved = new Map<string, ImportGroup>()

  function build(key: string): ImportGroup {
    const cached = resolved.get(key)
    if (cached) return cached

    const sourceRow = sources.get(key)
    if (!sourceRow) throw new Error(`Unknown group: ${key}`)
    const existingRow = existingByKey.get(key)
    if (existingRow) {
      const reuse = existingAsGroup(existingRow)
      resolved.set(key, reuse)
      return reuse
    }

    const group: ImportGroup = {
      key,
      name: sourceRow.name,
      parentKey: sourceRow.parentName ? groupKey(sourceRow.parentName) : null,
      nature: sourceRow.nature ?? 'ASSET',
      depth: 0,
      status: 'create',
      existingGroupId: null,
      issues: []
    }
    resolved.set(key, group)

    const block = (code: string, message: string, fix: string): ImportGroup => {
      group.status = 'blocked'
      group.issues.push(groupIssue(sourceRow.rowNumber, code, message, fix))
      return group
    }

    if (cyclic.has(key)) {
      return block(
        'GROUP_CYCLE',
        `"${sourceRow.name}" sits inside a loop of its own parent groups.`,
        'Correct the Parent cell so the chain ends at a group with no parent.'
      )
    }

    const primary = group.parentKey === null
    if (primary) {
      if (!sourceRow.nature) {
        return block(
          'GROUP_NATURE_MISSING',
          `"${sourceRow.name}" has no parent, so it needs a nature.`,
          'Fill the Nature cell with Asset, Liability, Equity, Income or Expense.'
        )
      }
      group.nature = sourceRow.nature
      group.depth = 0
      return group
    }

    const parentSource = sources.get(group.parentKey as string)
    const parentExisting = existingByKey.get(group.parentKey as string)
    if (!parentSource && !parentExisting) {
      return block(
        'GROUP_PARENT_MISSING',
        `"${sourceRow.name}" is under "${sourceRow.parentName}", which is not in the sheet or in your groups.`,
        'Add the parent group to the sheet, or correct the Parent cell.'
      )
    }

    const parent = parentSource
      ? build(groupKey(parentSource.name))
      : existingAsGroup(parentExisting as AccountGroupRow)
    if (parent.status === 'blocked') {
      return block(
        'GROUP_PARENT_BLOCKED',
        `"${sourceRow.name}" is under "${parent.name}", which this import cannot create.`,
        'Fix the parent group first. This group is skipped with it.'
      )
    }

    group.depth = parent.depth + 1
    group.nature = parent.nature
    if (group.depth > MAX_GROUP_DEPTH) {
      return block(
        'GROUP_TOO_DEEP',
        `"${sourceRow.name}" would be level ${group.depth + 1}, deeper than the ${MAX_GROUP_DEPTH + 1} levels a group tree allows.`,
        'Flatten the branch, or move it under a group nearer the top.'
      )
    }
    return group
  }

  for (const key of sources.keys()) build(key)

  for (const row of duplicates) {
    const key = groupKey(row.name)
    const first = resolved.get(key)
    if (!first) continue
    first.issues.push(
      groupIssue(
        row.rowNumber,
        'GROUP_DUPLICATE_SOURCE',
        `"${row.name}" appears more than once in the group sheet. The first row is used.`,
        'Keep one row per group, or rename the duplicate.',
        'warning'
      )
    )
  }

  const order = new Map<string, number>()
  for (const row of source) {
    const key = groupKey(row.name)
    if (!order.has(key)) order.set(key, row.rowNumber)
  }

  return [...resolved.values()].sort((a, b) => {
    const blockedDelta = Number(a.status === 'blocked') - Number(b.status === 'blocked')
    if (blockedDelta !== 0) return blockedDelta
    if (a.depth !== b.depth) return a.depth - b.depth
    return (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0)
  })
}
